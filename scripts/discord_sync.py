"""Discord #배당기록 채널에 붙여넣은 NH투자증권 카톡 알림을 읽어 기록을 갱신합니다.

- 배당(해외증권 권리발생 안내)  → data/dividends.csv 추가
- 체결(해외주식 체결집계 내역)  → data/holdings.yml 수량 변경 + data/trades.csv 추가
처리한 메시지에는 ✅(성공) / ❓(못 읽음) 반응과 결과 답글을 남깁니다.
계좌번호·이름은 저장하지 않습니다.

환경변수: DISCORD_BOT_TOKEN, DISCORD_CHANNEL_ID
"""
import csv
import datetime as dt
import json
import os
import re
import sys
import urllib.parse
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
HOLDINGS = DATA / "holdings.yml"
DIVIDENDS = DATA / "dividends.csv"
TRADES = DATA / "trades.csv"
STATE = DATA / "discord_state.json"
KST = dt.timezone(dt.timedelta(hours=9))
API = "https://discord.com/api/v10"
DIV_FIELDS = ["date", "ticker", "amount", "currency", "reinvest_ticker", "shares_bought", "price_usd", "memo"]
TRADE_FIELDS = ["date", "ticker", "side", "qty", "price", "currency", "memo", "account"]
ACCOUNTS = DATA / "accounts.yml"


# ── 파싱 ────────────────────────────────────────────────
def num(s):
    return float(s.replace(",", "")) if s else 0.0


def grab(pattern, text):
    m = re.search(pattern, text)
    return m.group(1).strip() if m else None


def split_blocks(text):
    parts = re.split(r"(?=\[NH투자증권\])", text)
    return [p for p in parts if p.strip()]


def date_override(text):
    """붙여넣은 글 맨 앞에 2026-11-10 / 2026.11.10 / 11/10 처럼 날짜를 적으면 그 날짜를 사용."""
    first = text.strip().splitlines()[0] if text.strip() else ""
    m = re.match(r"^\s*(\d{4})[-./](\d{1,2})[-./](\d{1,2})\s*$", first)
    if m:
        return dt.date(int(m[1]), int(m[2]), int(m[3]))
    return None


def infer_year(month, day, ref):
    d = dt.date(ref.year, month, day)
    return d.replace(year=ref.year - 1) if d > ref + dt.timedelta(days=1) else d


def parse_block(block, msg_date):
    if "권리유형" in block:
        ticker = grab(r"종목\s*:\s*\[([A-Z0-9.\-]+)\]", block)
        kind = grab(r"권리유형\s*:\s*(\S+)", block) or ""
        if not ticker or "배당" not in kind:
            return None
        cur = grab(r"통화코드\s*:\s*([A-Z]{3})", block) or "USD"
        gross = num(grab(r"외화배정금액\s*:\s*([\d,.]+)", block))
        tax = num(grab(r"외화세액\s*:\s*([\d,.]+)", block))
        net = grab(r"외화실지급액\s*:\s*([\d,.]+)", block)
        krw_tax = num(grab(r"원화세액\s*:\s*([\d,]+)\s*원", block))
        stock_qty = num(grab(r"주식배정수량\s*:\s*([\d,.]+)", block))
        if net is None and not stock_qty:
            return None
        return {"type": "dividend", "date": msg_date, "ticker": ticker, "currency": cur,
                "amount": num(net), "gross": gross, "tax": tax, "krw_tax": krw_tax, "stock_qty": stock_qty}
    # 국내주식·ETF 체결 (연금저축·ISA): 계좌번호가 없어 종목코드로 계좌를 찾음
    if "주문체결" in block and "종목코드" in block:
        code = grab(r"종목코드\s*:\s*([0-9A-Z]{6})", block)
        kind = grab(r"체결종류\s*:\s*(\S+)", block) or grab(r"\]\s*(매수|매도)\s*주문체결", block) or ""
        side = "매수" if "매수" in kind else "매도" if "매도" in kind else None
        qty = num(grab(r"체결수량\s*:\s*([\d,.]+)", block))
        price = num(grab(r"체결단가\s*:\s*([\d,.]+)", block))
        if not (code and side and qty):
            return None
        return {"type": "ktrade", "date": msg_date, "code": code, "name": grab(r"종\s*목\s*명\s*:\s*(.+)", block) or code,
                "side": side, "qty": qty, "price": price, "order": grab(r"주문번호\s*:\s*(\d+)", block) or ""}
    if "매매구분" in block:
        ticker = grab(r"\(([A-Z0-9.\-]+)\s+[A-Z]{2}\)", block)
        side = grab(r"매매구분\s*:\s*(매수|매도)", block)
        qty = num(grab(r"체결수량\s*:\s*([\d,.]+)", block))
        price = num(grab(r"체결가격\s*:\s*([\d,.]+)", block))
        cur = grab(r"거래통화\s*:\s*([A-Z]{3})", block) or "USD"
        md = re.search(r"주문일자\s*:\s*(\d{1,2})월\s*(\d{1,2})일", block)
        if not (ticker and side and qty):
            return None
        date = infer_year(int(md[1]), int(md[2]), msg_date) if md else msg_date
        return {"type": "trade", "date": date, "ticker": ticker, "side": side, "qty": qty,
                "price": price, "currency": cur}
    return None


def parse_message(text, msg_date):
    """반환: (인식한 항목 목록, 못 읽은 블록 수)"""
    override = date_override(text)
    ref = override or msg_date
    items, bad = [], 0
    for b in split_blocks(text):
        if not re.search(r"권리유형|매매구분|주문체결", b):
            continue
        it = parse_block(b, ref)
        if it:
            items.append(it)
        else:
            bad += 1
    if not items and not bad and text.strip():
        bad = 1
    return items, bad


# ── 파일 갱신 ────────────────────────────────────────────
def read_csv(path, fields):
    if not path.exists():
        return []
    with path.open(encoding="utf-8") as f:
        return [{k: r.get(k, "") or "" for k in fields} for r in csv.DictReader(f)]


def write_csv(path, fields, rows):
    with path.open("w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fields, lineterminator="\n")
        w.writeheader()
        w.writerows(rows)


def fmt_qty(q):
    return str(int(q)) if float(q).is_integer() else f"{q:.4f}".rstrip("0")


class Holdings:
    def __init__(self):
        self.text = HOLDINGS.read_text(encoding="utf-8")

    def _pat(self, t):
        return re.compile(r"(\{\s*ticker:\s*" + re.escape(t) + r"\s*,\s*shares:\s*)([\d.]+)")

    def shares(self, t):
        m = self._pat(t).search(self.text)
        return float(m[2]) if m else None

    def reinvest(self, t):
        m = re.search(r"\{\s*ticker:\s*" + re.escape(t) + r"\s*,[^}]*reinvest:\s*([A-Z0-9.\-]+)", self.text)
        return m[1] if m else t

    def avg_cost(self, t):
        m = re.search(r"\{\s*ticker:\s*" + re.escape(t) + r"\s*,[^}]*avg_cost:\s*([\d.]+)", self.text)
        return float(m[1]) if m else None

    def set_avg_cost(self, t, value):
        v = f"{value:.4f}".rstrip("0").rstrip(".")
        pat = re.compile(r"(\{\s*ticker:\s*" + re.escape(t) + r"\s*,[^}]*avg_cost:\s*)([\d.]+)")
        if pat.search(self.text):
            self.text = pat.sub(lambda m: m[1] + v, self.text, count=1)
        else:  # avg_cost 칸이 없으면 shares 뒤에 추가
            self.text = self._pat(t).sub(lambda m: m[0] + f", avg_cost: {v}", self.text, count=1)

    def add(self, t, delta):
        cur = self.shares(t)
        if cur is None:
            new = max(delta, 0)
            line = f"  - {{ ticker: {t}, shares: {fmt_qty(new)}, reinvest: {t} }}\n"
            self.text = self.text.rstrip("\n") + "\n" + line
            return 0.0, new
        new = max(cur + delta, 0)
        self.text = self._pat(t).sub(lambda m: m[1] + fmt_qty(new), self.text, count=1)
        return cur, new

    def save(self):
        HOLDINGS.write_text(self.text, encoding="utf-8")


class Accounts:
    """data/accounts.yml (연금저축·ISA) 의 보유 수량·평단 갱신 — 주석과 형식은 그대로 둠."""

    def __init__(self):
        import yaml
        self.text = ACCOUNTS.read_text(encoding="utf-8") if ACCOUNTS.exists() else ""
        self.data = yaml.safe_load(self.text) or {} if self.text else {}

    def find(self, code):
        hits = []
        for a in self.data.get("accounts", []):
            for h in a.get("holdings", []):
                if str(h.get("ticker", "")).split(".")[0] == code:
                    hits.append((a, h))
        return hits

    def _line(self, ticker):
        return re.compile(r"(\{\s*ticker:\s*" + re.escape(ticker) + r"\s*,[^}]*?shares:\s*)([\d.]+)")

    def update(self, ticker, delta, price):
        m = self._line(ticker).search(self.text)
        if not m:
            return None
        before = float(m[2]); after = max(before + delta, 0)
        self.text = self._line(ticker).sub(lambda x: x[1] + fmt_qty(after), self.text, count=1)
        avg_pat = re.compile(r"(\{\s*ticker:\s*" + re.escape(ticker) + r"\s*,[^}]*?avg_cost:\s*)([\d.]+)")
        old = avg_pat.search(self.text)
        old_avg = float(old[2]) if old else None
        new_avg = old_avg
        if delta > 0 and price:
            new_avg = ((old_avg if old_avg is not None else price) * before + price * delta) / after if after else price
            v = f"{new_avg:.2f}".rstrip("0").rstrip(".")
            if old:
                self.text = avg_pat.sub(lambda x: x[1] + v, self.text, count=1)
            else:
                self.text = self._line(ticker).sub(lambda x: x[0] + f", avg_cost: {v}", self.text, count=1)
        return before, after, old_avg, new_avg

    def save(self):
        if self.text:
            ACCOUNTS.write_text(self.text, encoding="utf-8")


def apply_ktrade(it, acc, trades):
    d, code = it["date"].isoformat(), it["code"]
    if it["order"] and any(f"주문 {it['order']}" in (r.get("memo") or "") for r in trades):
        return [f"↩️ {it['name']} {it['side']} (주문 {it['order']}) 은 이미 기록돼 있어 건너뜀"]
    hits = acc.find(code)
    if not hits:
        return [f"⚠️ {it['name']}({code}) 은 연금저축·ISA 표에 없는 종목이라 반영하지 않았어요. 사이트 data/accounts.yml 에 종목을 추가해 주세요."]
    if len(hits) > 1:
        return [f"⚠️ {it['name']}({code}) 이 여러 계좌({', '.join(a['name'] for a, _ in hits)})에 있어 어느 계좌인지 알 수 없어요. 수량을 직접 고쳐주세요."]
    a, h = hits[0]
    sign = 1 if it["side"] == "매수" else -1
    res = acc.update(h["ticker"], sign * it["qty"], it["price"])
    if not res:
        return [f"⚠️ {it['name']} 수량을 갱신하지 못했어요."]
    before, after, old_avg, new_avg = res
    trades.append({"date": d, "ticker": h["ticker"], "side": it["side"], "qty": fmt_qty(it["qty"]),
                   "price": f"{it['price']:.0f}", "currency": "KRW",
                   "memo": f"주문 {it['order']}" if it["order"] else "", "account": a.get("id", "")})
    avg = f" · 평단 {old_avg:,.0f}→**{new_avg:,.0f}원**" if (sign > 0 and old_avg and new_avg) else (f" · 평단 {new_avg:,.0f}원" if sign > 0 and new_avg else "")
    return [f"{'🟢' if sign > 0 else '🔴'} [{a['name']}] {it['name']} {it['side']} {fmt_qty(it['qty'])}주 @ {it['price']:,.0f}원 ({d})"
            f" · 보유 {fmt_qty(before)}→**{fmt_qty(after)}주**{avg}"]


def apply(items, h, divs, trades, acc=None):
    """항목을 반영하고 결과 문장 목록을 돌려줍니다."""
    out = []
    for it in items:
        if it["type"] == "ktrade":
            out += apply_ktrade(it, acc or Accounts(), trades)
            continue
        d = it["date"].isoformat()
        t = it["ticker"]
        if it["type"] == "dividend":
            memo = f"세전 {it['gross']:.2f} 세액 {it['tax']:.2f}"
            if it["krw_tax"]:
                memo += f" 원화세액 {int(it['krw_tax'])}원"
            row = {"date": d, "ticker": t, "amount": f"{it['amount']:.2f}", "currency": it["currency"],
                   "reinvest_ticker": h.reinvest(t), "shares_bought": "", "price_usd": "", "memo": memo}
            # 같은 종목 ±5일 기록 확인: 증권사 화면에서 옮긴 원화 기록은 교체, 완전히 같은 건 건너뜀
            near = [r for r in divs if r["ticker"] == t and
                    abs((dt.date.fromisoformat(r["date"]) - it["date"]).days) <= 5]
            dup = [r for r in near if r["currency"] == row["currency"] and abs(num(r["amount"]) - it["amount"]) < 0.01]
            if dup:
                out.append(f"↩️ {t} 배당 {d} 은 이미 기록돼 있어 건너뜀")
                continue
            replaced = [r for r in near if r["memo"] == "증권사 내배당"]
            for r in replaced:
                divs.remove(r)
            divs.append(row)
            msg = f"💰 {t} 배당 {d} · 세후 **{it['currency']} {it['amount']:,.2f}** (세전 {it['gross']:,.2f})"
            if replaced:
                msg += " — 기존 원화 기록을 달러 기록으로 교체"
            out.append(msg)
            if it["stock_qty"]:
                before, after = h.add(t, it["stock_qty"])
                out.append(f"📦 {t} 주식배당 {fmt_qty(it['stock_qty'])}주 · {fmt_qty(before)}→{fmt_qty(after)}주")
        else:
            sign = 1 if it["side"] == "매수" else -1
            same = [r for r in trades if r["date"] == d and r["ticker"] == t and r["side"] == it["side"]
                    and abs(num(r["qty"]) - it["qty"]) < 1e-9 and abs(num(r["price"]) - it["price"]) < 1e-6]
            if same:
                out.append(f"↩️ {t} {it['side']} {fmt_qty(it['qty'])}주 ({d}) 는 이미 기록돼 있어 건너뜀")
                continue
            old_avg = h.avg_cost(t)
            before, after = h.add(t, sign * it["qty"])
            avg_txt = ""
            if sign > 0 and it["price"]:
                # 이동평균: (기존 평단 × 기존 수량 + 체결가 × 체결 수량) / 새 수량
                new_avg = ((old_avg or it["price"]) * before + it["price"] * it["qty"]) / after if after else it["price"]
                h.set_avg_cost(t, new_avg)
                avg_txt = f" · 평단 ${old_avg or 0:,.2f}→**${new_avg:,.2f}**" if old_avg else f" · 평단 ${new_avg:,.2f}"
            trades.append({"date": d, "ticker": t, "side": it["side"], "qty": fmt_qty(it["qty"]),
                           "price": f"{it['price']:.4f}".rstrip("0").rstrip("."), "currency": it["currency"], "memo": ""})
            msg = (f"{'🟢' if sign > 0 else '🔴'} {t} {it['side']} {fmt_qty(it['qty'])}주 @ {it['price']:,.2f} {it['currency']}"
                   f" ({d}) · 보유 {fmt_qty(before)}→**{fmt_qty(after)}주**{avg_txt}")
            # 매수면 최근 10일 안의, 이 종목으로 재투자 예정인 배당 기록에 재매수 수량을 연결
            if sign > 0:
                cands = [r for r in divs if r["reinvest_ticker"] == t and not r["shares_bought"] and
                         0 <= (it["date"] - dt.date.fromisoformat(r["date"])).days <= 10]
                if cands:
                    r = max(cands, key=lambda r: r["date"])
                    r["shares_bought"], r["price_usd"] = fmt_qty(it["qty"]), f"{it['price']:.2f}"
                    msg += f" · {r['ticker']} {r['date']} 배당 재매수로 연결"
            out.append(msg)
    return out


# ── Discord ─────────────────────────────────────────────
class Discord:
    def __init__(self, token, channel):
        self.ch = channel
        self.s = requests.Session()
        self.s.headers.update({"Authorization": f"Bot {token}",
                               "User-Agent": "DiscordBot (https://github.com/sungjun-kang/Stocks, 1.0)"})

    def _req(self, method, path, **kw):
        for _ in range(3):
            r = self.s.request(method, API + path, timeout=20, **kw)
            if r.status_code == 429:
                import time
                time.sleep(float(r.json().get("retry_after", 1)) + 0.2)
                continue
            if r.status_code >= 400:
                raise RuntimeError(f"Discord {method} {path} → {r.status_code} {r.text[:200]}")
            return r.json() if r.content else None
        raise RuntimeError("Discord rate limit")

    def messages_after(self, after):
        msgs, cursor = [], after or "0"
        while True:
            batch = self._req("GET", f"/channels/{self.ch}/messages", params={"after": cursor, "limit": 100})
            if not batch:
                break
            batch.sort(key=lambda m: int(m["id"]))
            msgs.extend(batch)
            cursor = batch[-1]["id"]
            if len(batch) < 100:
                break
        return msgs

    def text_of(self, m):
        text = m.get("content") or ""
        for a in m.get("attachments", []):  # 길게 붙여넣으면 message.txt 첨부로 바뀜
            if a.get("filename", "").endswith(".txt"):
                r = requests.get(a["url"], timeout=20)
                if r.ok:
                    text += "\n" + r.content.decode("utf-8", "replace")
        return text

    def react(self, mid, emoji):
        self._req("PUT", f"/channels/{self.ch}/messages/{mid}/reactions/{urllib.parse.quote(emoji)}/@me")

    def unreact(self, mid, emoji):
        try:
            self._req("DELETE", f"/channels/{self.ch}/messages/{mid}/reactions/{urllib.parse.quote(emoji)}/@me")
        except RuntimeError:
            pass  # 👀 가 없으면 무시

    def reply(self, mid, content):
        payload = {"content": content[:1990], "allowed_mentions": {"parse": []}}
        if mid:
            payload["message_reference"] = {"message_id": mid, "fail_if_not_exists": False}
        self._req("POST", f"/channels/{self.ch}/messages", json=payload)


# ── 금융소득종합과세 경고 (일반계좌 이자·배당 세전 연 2,000만 원) ──
FIN_THRESHOLDS = [(15_000_000, "⚠️ 주의"), (20_000_000, "⛔ 초과")]


def ytd_financial_income(divs, year):
    """올해 받은 배당의 세전 원화 합계 (+ accounts.yml 의 기타 금융소득)."""
    fx_path = DATA / "fx.json"
    rates = json.loads(fx_path.read_text()) if fx_path.exists() else {}
    keys = sorted(rates)
    import yaml
    hold = yaml.safe_load(HOLDINGS.read_text(encoding="utf-8")) or {}
    tax, fixed = float(hold.get("tax_rate", 0.15)), float(hold.get("fx_krw", 1350))
    acc_path = DATA / "accounts.yml"
    other = (yaml.safe_load(acc_path.read_text(encoding="utf-8")) or {}).get("other_financial_income_krw", 0) if acc_path.exists() else 0

    def rate_on(d):
        best = None
        for k in keys:
            if k <= d:
                best = k
            else:
                break
        return rates[best] if best else fixed

    total = float(other or 0)
    for r in divs:
        if not r["date"].startswith(str(year)):
            continue
        amt = num(r["amount"])
        if r["currency"] == "USD":
            m = re.search(r"세전\s*([\d.]+)", r["memo"] or "")
            total += (float(m[1]) if m else amt / (1 - tax)) * rate_on(r["date"])
        else:
            total += amt / (1 - tax)
    return total


def fin_alert(divs, state):
    year = dt.datetime.now(KST).year
    total = ytd_financial_income(divs, year)
    lines = []
    for limit, label in FIN_THRESHOLDS:
        key = f"fin:{year}:{limit}"
        if total >= limit and key not in state.setdefault("alerts", []):
            state["alerts"].append(key)
            lines.append(f"{label} **{year}년 금융소득(세전) {total / 10000:,.0f}만 원** — 금융소득종합과세 기준 2,000만 원의 "
                         f"{total / 20_000_000 * 100:.0f}%예요. 남은 배당 일정과 ISA·연금 활용을 점검하세요.")
    return lines


FWD_PREFIX = "📩 카톡 자동 전달"

HELP = ("❓ 읽을 수 있는 알림을 찾지 못했어요. NH투자증권 **해외증권 권리발생 안내**(배당), "
        "**해외주식 체결집계 내역 안내** 또는 **매수/매도 주문체결 알림**(국내 ETF) 카톡을 그대로 붙여넣어 주세요.\n"
        "늦게 붙여넣는 배당 알림은 첫 줄에 `2026-11-10` 처럼 실제 지급일을 적어주세요.")


def main():
    token, channel = os.environ.get("DISCORD_BOT_TOKEN"), os.environ.get("DISCORD_CHANNEL_ID")
    if not token or not channel:
        sys.exit("DISCORD_BOT_TOKEN / DISCORD_CHANNEL_ID 가 없습니다.")
    dc = Discord(token, channel)
    state = json.loads(STATE.read_text()) if STATE.exists() else {}
    first_run = "last_id" not in state

    # 사람이 쓴 메시지 + Worker가 올린 카톡 자동 전달 메시지
    msgs = [m for m in dc.messages_after(state.get("last_id"))
            if not m["author"].get("bot") or (m.get("content") or "").startswith(FWD_PREFIX)]
    h = Holdings()
    acc = Accounts()
    divs, trades = read_csv(DIVIDENDS, DIV_FIELDS), read_csv(TRADES, TRADE_FIELDS)
    changed = False
    for m in msgs:
        ts = dt.datetime.fromisoformat(m["timestamp"].replace("Z", "+00:00")).astimezone(KST).date()
        items, bad = parse_message(dc.text_of(m), ts)
        lines = apply(items, h, divs, trades, acc) if items else []
        changed |= bool(items)
        if items:
            lines += fin_alert(divs, state)
        if bad:
            lines.append(HELP if not items else f"❓ 알림 {bad}건은 읽지 못했어요.")
        try:
            dc.unreact(m["id"], "👀")
            dc.react(m["id"], "✅" if items and not bad else ("⚠️" if items else "❓"))
            if lines:
                dc.reply(m["id"], "\n".join(lines))
        except RuntimeError as e:
            print(e)
        state["last_id"] = m["id"]
        print(f"[{m['id']}] items={len(items)} bad={bad}")

    if first_run:
        dc.reply(None, "🤖 배당봇 연결 완료! 이 채널에 NH투자증권 배당·체결 카톡 알림을 붙여넣으면 "
                       "15분 안에 사이트 기록에 반영돼요.")
        if not msgs:
            state["last_id"] = state.get("last_id") or str((int(dt.datetime.now(dt.timezone.utc).timestamp() * 1000)
                                                             - 1420070400000) << 22)
    if changed:
        divs.sort(key=lambda r: r["date"])
        trades.sort(key=lambda r: r["date"])
        write_csv(DIVIDENDS, DIV_FIELDS, divs)
        write_csv(TRADES, TRADE_FIELDS, trades)
        h.save()
        acc.save()
    STATE.write_text(json.dumps(state), encoding="utf-8")


if __name__ == "__main__":
    main()
