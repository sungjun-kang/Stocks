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
DIV_FIELDS = ["date", "ticker", "amount", "currency", "reinvest_ticker", "shares_bought", "price_usd", "memo", "account"]
TRADE_FIELDS = ["date", "ticker", "side", "qty", "price", "currency", "memo", "account"]
ACCOUNTS = DATA / "accounts.yml"


# ── 파싱 ────────────────────────────────────────────────
def num(s):
    return float(s.replace(",", "")) if s else 0.0


def grab(pattern, text):
    m = re.search(pattern, text)
    return m.group(1).strip() if m else None


def add_business_days(d, n):
    while n:
        d += dt.timedelta(days=1)
        if d.weekday() < 5:
            n -= 1
    return d


def split_blocks(text):
    parts = re.split(r"(?=\[(?:NH투자증권|삼성증권)\])", text)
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
    # 국내 ETF 분배금 입금 (삼성증권 <분배금 입금안내>)
    if "분배금" in block and "세후" in block:
        name = grab(r"종목명\s*:\s*(.+)", block)
        net = grab(r"세후\s*분배금액\s*:\s*([\d,]+)", block)
        if not (name and net):
            return None
        bm = re.search(r"기준일\s*:\s*(\d{4})\D+(\d{1,2})\D+(\d{1,2})", block)
        base = dt.date(int(bm[1]), int(bm[2]), int(bm[3])) if bm else None
        pay = add_business_days(base, 2) if base else msg_date   # 국내 ETF 분배금은 기준일 + 2영업일 지급
        return {"type": "kdiv", "date": pay, "base": base, "name": name.strip(), "code": grab(r"종목코드\s*:\s*(\d{6})", block),
                "net": num(net), "gross": num(grab(r"세전\s*분배금액\s*:\s*([\d,]+)", block)) or num(net),
                "tax": num(grab(r"세금\s*:\s*([\d,]+)", block))}
    # 삼성증권 <주식체결안내>: 종목명·수량·가격만 있음 (종목코드·주문번호 없음)
    if "주식체결안내" in block:
        m = re.search(r"(매수|매도)\s*([\d,]+)\s*주\s+([\d,]+)\s*원", block)
        if not m:
            return None
        lines = [l.strip() for l in block.splitlines() if l.strip()]
        name = next((l for l in lines if not re.search(r"\[|체결|\*|^\d|매수|매도", l)), None)
        seq = grab(r"체결\s*\((\d+)차\)", block) or "1"
        if not name:
            return None
        return {"type": "ktrade", "date": msg_date, "code": None, "name": name, "side": m[1], "qty": num(m[2]),
                "price": num(m[3]), "order": "", "seq": seq}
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
    # NH 환전내역 안내 (달러 배당을 원화로 바꾸는 등)
    if "환전구분" in block:
        side = grab(r"환전구분\s*:\s*(\S+)", block) or ""
        cur = grab(r"통화명\s*:\s*([A-Z]{3})", block) or "USD"
        fx_amt = num(grab(r"외화금액\s*:\s*[A-Z]{0,3}\s*([\d,.]+)", block))
        krw = num(grab(r"원화금액\s*:\s*([\d,]+)", block))
        rate = num(grab(r"환율\s*:\s*([\d,.]+)", block))
        md = re.search(r"환전일자\s*:\s*(\d{1,2})월\s*(\d{1,2})일", block)
        if not (fx_amt and krw):
            return None
        date = infer_year(int(md[1]), int(md[2]), msg_date) if md else msg_date
        return {"type": "fx", "date": date, "side": side, "currency": cur, "fx_amount": fx_amt, "krw": krw,
                "rate": rate, "pref": grab(r"우대율\s*:\s*(\d+%)", block) or ""}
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
    broker = "samsung" if "삼성증권" in text else "nh"
    items, bad = [], 0
    for b in split_blocks(text):
        if not re.search(r"권리유형|매매구분|주문체결|주식체결안내|분배금|환전구분", b):
            continue
        it = parse_block(b, ref)
        if it:
            it["broker"] = broker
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


ACCOUNT_ALIASES = {"연금": "pension", "연금저축": "pension", "pension": "pension",
                   "isa": "isa", "아이에스에이": "isa", "isa계좌": "isa"}


class Accounts:
    """data/accounts.yml (연금저축·ISA) — 계좌 블록 안의 한 줄만 고쳐서 주석·형식을 그대로 둠."""

    def __init__(self):
        self.text = ACCOUNTS.read_text(encoding="utf-8") if ACCOUNTS.exists() else ""
        self._reload()

    def _reload(self):
        import yaml
        self.data = (yaml.safe_load(self.text) or {}) if self.text else {}

    def accounts(self):
        return self.data.get("accounts", []) or []

    def name(self, aid):
        return next((a.get("name", aid) for a in self.accounts() if a.get("id") == aid), aid)

    def find_name(self, name, broker=None):
        key = re.sub(r"\s+", "", name or "")
        return [(a, h) for a in self.accounts() for h in (a.get("holdings") or [])
                if re.sub(r"\s+", "", str(h.get("name", ""))) == key
                and (broker is None or (a.get("broker") or "nh") == broker)]

    def ids(self, broker=None):
        return [a.get("id") for a in self.accounts() if broker is None or (a.get("broker") or "nh") == broker]

    def default_id(self, broker="nh"):
        ids = self.ids(broker)
        d = (self.data.get("routing") or {}).get("default_domestic")
        return d if d in ids else ("isa" if "isa" in ids else (ids[0] if ids else None))

    def find(self, code, broker=None):
        return [(a, h) for a in self.accounts() for h in (a.get("holdings") or [])
                if str(h.get("ticker", "")).split(".")[0] == code
                and (broker is None or (a.get("broker") or "nh") == broker)]

    def _block(self, aid):
        lines = self.text.split("\n")
        start = next((i for i, l in enumerate(lines) if re.match(r"^\s*-\s*id:\s*" + re.escape(aid) + r"\s*(#.*)?$", l)), None)
        if start is None:
            return lines, None, None
        end = next((i for i in range(start + 1, len(lines)) if re.match(r"^\s*-\s*id:", l := lines[i])), len(lines))
        return lines, start, end

    def _hline(self, aid, ticker):
        lines, s, e = self._block(aid)
        if s is None:
            return lines, None
        idx = next((i for i in range(s, e) if re.search(r"\{\s*ticker:\s*" + re.escape(ticker) + r"\s*,", lines[i])), None)
        return lines, idx

    def add_holding(self, aid, ticker, name):
        lines, s, e = self._block(aid)
        if s is None:
            return False
        safe = re.sub(r"[,:{}\[\]#*!|>'\"%@`]", " ", name).strip() or ticker
        row = f"      - {{ ticker: {ticker}, name: {safe}, shares: 0, weight: 0, growth: 0.05 }}"
        last = max((i for i in range(s, e) if re.search(r"^\s*-\s*\{\s*ticker:", lines[i])), default=None)
        if last is not None:
            lines.insert(last + 1, row)
        else:
            h = next((i for i in range(s, e) if re.match(r"^\s*holdings:", lines[i])), None)
            if h is None:
                lines.insert(e, "    holdings:"); h = e
            lines[h] = re.sub(r"holdings:.*$", "holdings:", lines[h])
            lines.insert(h + 1, row)
        self.text = "\n".join(lines)
        self._reload()
        return True

    def update(self, aid, ticker, delta, price):
        lines, i = self._hline(aid, ticker)
        if i is None:
            return None
        line = lines[i]
        m = re.search(r"shares:\s*([\d.]+)", line)
        before = float(m[1]); after = max(before + delta, 0)
        line = re.sub(r"(shares:\s*)[\d.]+", lambda x: x[1] + fmt_qty(after), line, count=1)
        om = re.search(r"avg_cost:\s*([\d.]+)", line)
        old_avg = float(om[1]) if om else None
        new_avg = old_avg
        if delta > 0 and price:
            base = old_avg if (old_avg is not None and before > 0) else price
            new_avg = (base * before + price * delta) / after if after else price
            v = f"{new_avg:.2f}".rstrip("0").rstrip(".")
            line = re.sub(r"(avg_cost:\s*)[\d.]+", lambda x: x[1] + v, line, count=1) if om else \
                re.sub(r"(shares:\s*[\d.]+)", lambda x: x[1] + f", avg_cost: {v}", line, count=1)
        wm = re.search(r"weight:\s*([\d.]+)", line)
        if after == 0 and not (wm and float(wm[1]) > 0):
            lines.pop(i)          # 다 팔았고 적립 계획(weight)도 없으면 종목 줄 삭제
        else:
            lines[i] = line
        self.text = "\n".join(lines)
        self._reload()
        return before, after, old_avg, new_avg

    def save(self):
        if self.text:
            ACCOUNTS.write_text(self.text, encoding="utf-8")


def apply_ktrade(it, acc, trades):
    d, code = it["date"].isoformat(), it["code"]
    tag = f"주문 {it['order']}" if it["order"] else \
        (f"체결 {d} {it['side']}{fmt_qty(it['qty'])}@{it['price']:.0f} {it.get('seq', '1')}차" if it.get("seq") else "")
    if tag and any(tag in (r.get("memo") or "") for r in trades):
        return [f"↩️ {it['name']} {it['side']} ({tag}) 은 이미 기록돼 있어 건너뜀"]
    broker = it.get("broker", "nh")
    hits, note = (acc.find(code, broker) if code else acc.find_name(it["name"], broker)), ""
    if not hits and not code:
        return [f"⚠️ [{broker}] '{it['name']}' 은 국내 ETF 계좌 표에 없는 종목이라 반영하지 않았어요 (알림에 종목코드가 없어 자동 추가 불가). 종목코드를 알려주시면 추가할게요."]
    if not hits:
        gold_id = (acc.data.get("routing") or {}).get("gold")
        aid = gold_id if (code.startswith("M04") and gold_id in acc.ids()) else acc.default_id(broker)
        ticker = f"{code}.KS"
        if not aid or not acc.add_holding(aid, ticker, it["name"]):
            return [f"⚠️ {it['name']}({code}) 을 넣을 계좌가 없어요 (data/accounts.yml 확인)."]
        note = f"\n🆕 처음 보는 종목이라 **{acc.name(aid)}**에 새로 추가했어요 (시세는 다음 업데이트부터)."
    elif len(hits) == 1:
        aid, ticker = hits[0][0]["id"], hits[0][1]["ticker"]
    else:
        ids = [a["id"] for a, _ in hits]
        aid = acc.default_id(broker) if acc.default_id(broker) in ids else ids[0]
        ticker = next(h["ticker"] for a, h in hits if a["id"] == aid)
        note = f"\n🔀 {', '.join(acc.name(i) for i in ids)} 모두에 있는 종목이라 **{acc.name(aid)}**에 반영했어요."
    if note:
        note += " 다른 계좌라면 이 답글에 `연금` 또는 `ISA` 라고 답장하세요."
    sign = 1 if it["side"] == "매수" else -1
    res = acc.update(aid, ticker, sign * it["qty"], it["price"])
    if not res:
        return [f"⚠️ {it['name']} 수량을 갱신하지 못했어요."]
    before, after, old_avg, new_avg = res
    trades.append({"date": d, "ticker": ticker, "side": it["side"], "qty": fmt_qty(it["qty"]),
                   "price": f"{it['price']:.0f}", "currency": "KRW", "memo": tag, "account": aid})
    avg = f" · 평단 {old_avg:,.0f}→**{new_avg:,.0f}원**" if (sign > 0 and old_avg and before > 0) else \
        (f" · 평단 {new_avg:,.0f}원" if sign > 0 and new_avg else "")
    return [f"{'🟢' if sign > 0 else '🔴'} [{acc.name(aid)}] {it['name']} {it['side']} {fmt_qty(it['qty'])}주 @ {it['price']:,.0f}원 ({d})"
            f" · 보유 {fmt_qty(before)}→**{fmt_qty(after)}주**{avg}" + (f" `{tag}`" if tag else "") + note]


def apply_kdiv(it, acc, divs):
    broker = it.get("broker", "nh")
    hits = acc.find(it["code"], broker) if it.get("code") else acc.find_name(it["name"], broker)
    if not hits:
        return [f"⚠️ [{broker}] '{it['name']}' 분배금: 국내 ETF 계좌 표에 없는 종목이라 기록하지 않았어요."]
    a, h = hits[0]
    d = it["date"].isoformat()
    base = it["base"].isoformat() if it.get("base") else ""
    memo = f"세전 {it['gross']:.0f} 세금 {it['tax']:.0f}" + (f" 기준일 {base}" if base else "")
    if any(r.get("account") == a["id"] and r["ticker"] == h["ticker"] and base and f"기준일 {base}" in (r.get("memo") or "") for r in divs):
        return [f"↩️ [{a['name']}] {it['name']} 분배금(기준일 {base})은 이미 기록돼 있어 건너뜀"]
    # 같은 달 '월 합계'로 넣어둔 기록이 있으면 이 상세 기록으로 교체
    summ = [r for r in divs if r.get("account") == a["id"] and r["date"][:7] == d[:7] and "월 합계" in (r.get("memo") or "")]
    replaced = [r for r in summ if abs(num(r["amount"]) - it["net"]) < 1.5]
    for r in replaced:
        divs.remove(r)
    divs.append({"date": d, "ticker": h["ticker"], "amount": f"{it['net']:.0f}", "currency": "KRW",
                 "reinvest_ticker": h["ticker"], "shares_bought": "", "price_usd": "", "memo": memo, "account": a["id"]})
    return [f"💰 [{a['name']}] {it['name']} 분배금 {d} · 세후 **{it['net']:,.0f}원** (세전 {it['gross']:,.0f}원, 세금 {it['tax']:,.0f}원)"
            + (" — 월 합계 기록을 상세 기록으로 교체" if replaced else "")]


EXCHANGES = DATA / "exchanges.csv"
FX_FIELDS = ["date", "side", "currency", "fx_amount", "rate", "krw", "memo"]


def apply_fx(it):
    rows = read_csv(EXCHANGES, FX_FIELDS)
    d = it["date"].isoformat()
    if any(r["date"] == d and abs(num(r["fx_amount"]) - it["fx_amount"]) < 0.005 and num(r["krw"]) == it["krw"] for r in rows):
        return [f"↩️ 환전 {d} {it['currency']} {it['fx_amount']:,.2f} 은 이미 기록돼 있어 건너뜀"]
    rows.append({"date": d, "side": it["side"], "currency": it["currency"], "fx_amount": f"{it['fx_amount']:.2f}",
                 "rate": f"{it['rate']:.2f}" if it["rate"] else "", "krw": str(int(it["krw"])),
                 "memo": f"NH 환전 · 우대 {it['pref']}" if it["pref"] else "NH 환전"})
    rows.sort(key=lambda r: r["date"])
    write_csv(EXCHANGES, FX_FIELDS, rows)
    arrow = f"{it['currency']} {it['fx_amount']:,.2f} → ₩{int(it['krw']):,}" if "매도" in it["side"] else f"₩{int(it['krw']):,} → {it['currency']} {it['fx_amount']:,.2f}"
    return [f"💱 환전 {d} · {it['side']} **{arrow}** (환율 {it['rate']:,.2f}{', 우대 ' + it['pref'] if it['pref'] else ''})"]


def move_trade(order, target, acc, trades):
    """봇 답글에 '연금'/'ISA' 라고 답장하면 그 주문을 다른 계좌로 옮김."""
    tag = f"주문 {order}"
    rows = [r for r in trades if tag in (r.get("memo") or "")]
    if not rows:
        return [f"⚠️ {tag} 기록을 찾지 못했어요."]
    if target not in [a.get("id") for a in acc.accounts()]:
        return [f"⚠️ '{target}' 계좌가 data/accounts.yml 에 없어요."]
    out = []
    for r in rows:
        src, t, q, price = r.get("account") or "", r["ticker"], num(r["qty"]), num(r["price"])
        if src == target:
            out.append(f"↩️ {tag} 은 이미 **{acc.name(target)}** 기록이에요."); continue
        sign = 1 if r["side"] == "매수" else -1
        name = next((h.get("name", t) for a, h in acc.find(t.split(".")[0]) if a["id"] == src), t)
        moved_from = acc.update(src, t, -sign * q, None) if src else None
        if acc._hline(target, t)[1] is None:
            acc.add_holding(target, t, name)
        res = acc.update(target, t, sign * q, price)
        r["account"] = target
        out.append(f"🔁 {tag} {name} {fmt_qty(q)}주: **{acc.name(src) if src else '?'} → {acc.name(target)}**"
                   + (f" · {acc.name(src)} {fmt_qty(moved_from[0])}→{fmt_qty(moved_from[1])}주" if moved_from else "")
                   + (f" · {acc.name(target)} {fmt_qty(res[0])}→{fmt_qty(res[1])}주" if res else ""))
    return out


def apply(items, h, divs, trades, acc=None):
    """항목을 반영하고 결과 문장 목록을 돌려줍니다."""
    out = []
    for it in items:
        if it["type"] == "ktrade":
            out += apply_ktrade(it, acc or Accounts(), trades)
            continue
        if it["type"] == "kdiv":
            out += apply_kdiv(it, acc or Accounts(), divs)
            continue
        if it["type"] == "fx":
            out += apply_fx(it)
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
        "**해외주식 체결집계 내역 안내** 또는 **매수/매도 주문체결 알림**(국내 ETF), **환전내역 안내** 카톡을 그대로 붙여넣어 주세요.\n"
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
        text = dc.text_of(m)
        ref = m.get("referenced_message") or {}
        target = ACCOUNT_ALIASES.get(re.sub(r"\s+", "", text).lower())
        om = re.search(r"주문 (\d+)", ref.get("content") or "")
        if target and om and (ref.get("author") or {}).get("bot"):
            lines = move_trade(om[1], target, acc, trades)
            changed = True
            try:
                dc.unreact(m["id"], "👀"); dc.react(m["id"], "✅"); dc.reply(m["id"], "\n".join(lines))
            except RuntimeError as e:
                print(e)
            state["last_id"] = m["id"]
            continue
        items, bad = parse_message(text, ts)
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
