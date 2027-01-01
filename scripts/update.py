"""시세·배당 데이터 수집 + Discord 알림.

GitHub Actions가 매일 실행합니다. 결과는 data/market.json 에 저장됩니다.
환경변수 DISCORD_WEBHOOK_URL 이 있으면 배당락/지급일 알림을 보냅니다.
"""
import datetime as dt
import json
import os
from pathlib import Path

import requests
import yaml
import yfinance as yf

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
MARKET = DATA / "market.json"

cfg = yaml.safe_load((DATA / "holdings.yml").read_text(encoding="utf-8"))
TAX = float(cfg.get("tax_rate", 0.15))
FX = float(cfg.get("fx_krw", 1350))
holdings = {h["ticker"]: h for h in cfg["holdings"]}
DIV_TO = cfg.get("dividends_to")  # 배당을 재매수 대신 보낼 계좌 id (예: pension)
tickers = set(holdings) | {h.get("reinvest", h["ticker"]) for h in holdings.values()}
# 연금저축·ISA 계좌의 국내 ETF도 함께 수집
_acc = DATA / "accounts.yml"
if _acc.exists():
    for a in (yaml.safe_load(_acc.read_text(encoding="utf-8")) or {}).get("accounts", []):
        tickers |= {h["ticker"] for h in a.get("holdings", [])}
        if a.get("id") == DIV_TO:
            DIV_TO = a.get("name", DIV_TO)
tickers = sorted(tickers)

prev = json.loads(MARKET.read_text(encoding="utf-8")) if MARKET.exists() else {}
prev_t = prev.get("tickers", {})
today = dt.datetime.now(dt.timezone.utc).date()


def to_date(v):
    if v is None:
        return None
    if isinstance(v, list):
        v = v[0] if v else None
    if isinstance(v, dt.datetime):
        return v.date()
    if isinstance(v, dt.date):
        return v
    try:
        return dt.date.fromisoformat(str(v)[:10])
    except ValueError:
        return None


def growth_5y(divs):
    """최근 완료 연도 기준 5년 배당 CAGR."""
    if divs.empty:
        return None
    annual = divs.groupby(divs.index.year).sum()
    end_y = today.year - 1
    start_y = end_y - 5
    if end_y not in annual or start_y not in annual or annual[start_y] <= 0:
        return None
    return float((annual[end_y] / annual[start_y]) ** (1 / 5) - 1)


def fetch(sym):
    t = yf.Ticker(sym)
    hist = t.history(period="10d").dropna(subset=["Close"])  # 장중·휴장일의 빈 값(NaN) 제외
    if hist.empty:
        raise ValueError("가격 없음")
    price = float(hist["Close"].iloc[-1])
    divs = t.dividends
    prev_close = float(hist["Close"].iloc[-2]) if len(hist) > 1 else price
    out = {"price": round(price, 4), "prev_close": round(prev_close, 4),
           "change_pct": round((price / prev_close - 1) * 100, 2) if prev_close else 0.0,
           "growth_5y": None, "freq": 0, "pay_months": [],
           "dps_forward": 0.0, "dps_ttm": 0.0, "last_ex": None, "last_amount": None,
           "next_ex": None, "next_pay": None}
    # 주가 상승률: 최근 5년 종가 기준 연평균(CAGR). 배당 제외(배당은 따로 계산), 분할은 반영된 가격
    try:
        h5 = t.history(period="5y", auto_adjust=False).dropna(subset=["Close"])
        if len(h5) > 200:
            yrs = (h5.index[-1] - h5.index[0]).days / 365.25
            p0, p1 = float(h5["Close"].iloc[0]), float(h5["Close"].iloc[-1])
            if p0 > 0 and yrs >= 1:
                out["price_cagr"] = float((p1 / p0) ** (1 / yrs) - 1)
                out["price_basis"] = {"start": h5.index[0].date().isoformat(), "start_price": round(p0, 4),
                                      "end_price": round(p1, 4), "years": round(yrs, 1)}
    except Exception as e:
        print(f"[{sym}] 5년 주가 없음: {e}")
    ex, pay = None, None
    try:
        cal = t.calendar or {}
        if isinstance(cal, dict):
            ex, pay = to_date(cal.get("Ex-Dividend Date")), to_date(cal.get("Dividend Date"))
            out["next_ex"] = ex.isoformat() if ex else None
            out["next_pay"] = pay.isoformat() if pay else None
    except Exception as e:  # ETF 등은 calendar 가 없을 수 있음
        print(f"[{sym}] calendar 없음: {e}")
    if not divs.empty:
        # 연 지급횟수: 최근 배당 간격의 중앙값으로 판단 (365일 창은 날짜가 밀리면 5회로 잘못 셈)
        recent = divs.iloc[-9:]
        gaps = sorted((b - a).days for a, b in zip(recent.index[:-1], recent.index[1:]))
        if gaps:
            raw = 365 / gaps[len(gaps) // 2]
            freq = min((1, 2, 4, 12), key=lambda f: abs(f - raw))
        else:
            freq = 1
        last_n = divs.iloc[-freq:]
        out["freq"] = freq
        out["ex_months"] = sorted({int(d.month) for d in last_n.index})
        # 지급월 = 배당락월 + (지급일과 배당락일의 월 차이). 예: VZ 배당락 1월 → 지급 2월
        offset = (pay.month - ex.month) % 12 if (ex and pay) else 0
        out["pay_months"] = sorted({(m - 1 + offset) % 12 + 1 for m in out["ex_months"]})
        out["dps_ttm"] = round(float(last_n.sum()), 4)
        out["last_amount"] = round(float(divs.iloc[-1]), 4)
        out["last_ex"] = divs.index[-1].date().isoformat()
        # 최근 배당 × 연 지급횟수 = 선행 연배당 (최근 인상분 반영)
        out["dps_forward"] = round(out["last_amount"] * freq, 4)
        out["growth_5y"] = growth_5y(divs)
        # 산정 근거: 연도별 주당 배당 합계(최근 8년)와 CAGR 계산에 쓴 시작·끝 연도
        annual = divs.groupby(divs.index.year).sum()
        out["div_annual"] = {str(int(y)): round(float(v), 4) for y, v in annual.items() if y >= today.year - 8}
        out["div_count"] = {str(int(y)): int(c) for y, c in divs.groupby(divs.index.year).count().items() if y >= today.year - 8}
        end_y, start_y = today.year - 1, today.year - 6
        if end_y in annual and start_y in annual:
            out["growth_basis"] = {"start_year": int(start_y), "start": round(float(annual[start_y]), 4),
                                   "end_year": int(end_y), "end": round(float(annual[end_y]), 4)}
    try:
        out["name"] = t.info.get("shortName") or sym
    except Exception:
        out["name"] = prev_t.get(sym, {}).get("name", sym)
    return out


def estimate(sym, info, market):
    """보유 수량 기준 세후 배당액과 재매수 예상 수량."""
    h = holdings.get(sym)
    if not h or not info.get("last_amount"):
        return None
    amt = h["shares"] * info["last_amount"] * (1 - TAX)
    if DIV_TO:
        return amt, None, None, None
    target = h.get("reinvest", sym)
    tprice = market.get(target, {}).get("price")
    qty = amt / tprice if tprice else None
    return amt, target, tprice, qty


def update_fx():
    """달러로 받은 배당의 원화 환산용: 기록 시작일부터 오늘까지 일별 원/달러 환율 → data/fx.json"""
    import csv
    path = DATA / "dividends.csv"
    dates = [r["date"] for r in csv.DictReader(path.open(encoding="utf-8")) if r.get("date")]
    if not dates:
        return
    start = (dt.date.fromisoformat(min(dates)) - dt.timedelta(days=10)).isoformat()
    hist = yf.Ticker("KRW=X").history(start=start)
    if hist.empty:
        print("환율 수집 실패 — fx.json 유지")
        return
    rates = {d.date().isoformat(): round(float(v), 2) for d, v in hist["Close"].items()}
    (DATA / "fx.json").write_text(json.dumps(rates, indent=0), encoding="utf-8")
    print(f"환율 {len(rates)}일치 저장")


def notify(msg):
    url = os.environ.get("DISCORD_WEBHOOK_URL")
    print(msg)
    if url:
        r = requests.post(url, json={"content": msg}, timeout=15)
        print("discord:", r.status_code)


GOLD_Q = ((yaml.safe_load(_acc.read_text(encoding="utf-8")) or {}).get("gold_quote") or {}) if _acc.exists() else {}


def gold_gram():
    """KRX 금현물 1g 가격 추정: 국제 금값(GC=F, 달러/온스) × 원달러 ÷ 31.1035, 기준일 실제가로 국내 프리미엄 보정."""
    gc = yf.Ticker("GC=F").history(period="3mo")["Close"].dropna()
    fx_ = yf.Ticker("KRW=X").history(period="3mo")["Close"].dropna()
    both = (gc.tz_localize(None).rename("gc").to_frame().join(fx_.tz_localize(None).rename("fx"), how="inner"))
    both.index = both.index.normalize()
    both = both[~both.index.duplicated(keep="last")]
    g = both["gc"] * both["fx"] / 31.1035
    adj = 1.0
    ref_d, ref_p = GOLD_Q.get("ref_date"), GOLD_Q.get("ref_price")
    if ref_d and ref_p:
        upto = g[g.index <= str(ref_d)]
        if len(upto):
            adj = float(ref_p) / float(upto.iloc[-1])
    price, prev_close = float(g.iloc[-1]) * adj, float(g.iloc[-2]) * adj
    return {"price": round(price, 1), "prev_close": round(prev_close, 1),
            "change_pct": round((price / prev_close - 1) * 100, 2), "name": "KRX 금현물(1g, 국제 금값 환산)",
            "dps_forward": 0, "last_amount": 0, "freq": 0, "pay_months": [], "next_ex": None, "next_pay": None,
            "gold_adj": round(adj, 4)}


def main():
    market = {}
    gold = None
    for s in tickers:
        if s.startswith("M04"):           # KRX 금현물은 야후에 없음 → 국제 금값으로 환산
            try:
                gold = gold or gold_gram()
                market[s] = dict(gold)
            except Exception as e:
                print(f"[{s}] 금 시세 실패: {e} — 이전 값 유지")
                if s in prev_t:
                    market[s] = prev_t[s]
            continue
        try:
            market[s] = fetch(s)
        except Exception as e:
            print(f"[{s}] 수집 실패: {e} — 이전 값 유지")
            if s in prev_t:
                market[s] = prev_t[s]

    if not market:
        raise SystemExit("시세를 하나도 받지 못했습니다 — market.json 을 덮어쓰지 않습니다.")

    repo = os.environ.get("GITHUB_REPOSITORY")
    edit_link = f"https://github.com/{repo}/edit/main/data/dividends.csv" if repo else "data/dividends.csv"
    messages = []
    notified = set(prev.get("notified", []))
    fresh = []

    def once(key, text):
        if key not in notified:
            notified.add(key)
            fresh.append(key)
            messages.append(text)
    for s, info in market.items():
        est = estimate(s, info, market)
        if not est:
            continue
        amt, target, tprice, qty = est
        qty_txt = (f"{target} 약 {qty:.3f}주 (현재가 ${tprice:,.2f})" if qty else target) if target else f"재매수 없이 {DIV_TO} 계좌로 이체"
        # 1) 새 배당락 감지
        new_ex = info.get("last_ex")
        if new_ex and new_ex != prev_t.get(s, {}).get("last_ex") and prev_t:
            if (today - dt.date.fromisoformat(new_ex)).days <= 7:
                pay = f", 지급 예정일 {info['next_pay']}" if info.get("next_pay") else ""
                once(f"ex:{s}:{new_ex}",
                    f"📌 **{s} 배당락** ({new_ex}{pay})\n"
                    f"주당 ${info['last_amount']} × {holdings[s]['shares']}주 → 세후 약 **${amt:,.2f}** "
                    f"(₩{amt * FX:,.0f})\n계획: {qty_txt}")
        # 2) 지급일 당일
        if info.get("next_pay") == today.isoformat():
            once(f"pay:{s}:{today.isoformat()}",
                f"💰 **{s} 배당 지급일** — 세후 약 ${amt:,.2f} (₩{amt * FX:,.0f})\n"
                f"계획: {qty_txt}\n입금 후 기록하기 👉 {edit_link}")

    if messages:
        notify("\n\n".join(messages))

    try:
        update_fx()
    except Exception as e:
        print(f"환율 업데이트 실패: {e}")

    # NaN·무한대가 있으면 사이트가 파일을 못 읽으므로 이전 값으로 대체
    import math

    def clean(v, old=None):
        if isinstance(v, float) and not math.isfinite(v):
            return old if isinstance(old, (int, float)) and math.isfinite(old) else None
        if isinstance(v, dict):
            return {k: clean(x, (old or {}).get(k) if isinstance(old, dict) else None) for k, x in v.items()}
        if isinstance(v, list):
            return [clean(x) for x in v]
        return v

    market = {s_: clean(v, prev_t.get(s_)) for s_, v in market.items()}
    MARKET.write_text(json.dumps({
        "updated": dt.datetime.now(dt.timezone.utc).isoformat(timespec="minutes"),
        "tickers": market,
        "notified": sorted(notified)[-200:],
    }, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")

    # 월말 자산 스냅샷 (연간 결산용)
    try:
        import sys
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import snapshot
        snapshot.take(market)
    except Exception as e:
        print(f"스냅샷 실패: {e}")


if __name__ == "__main__":
    main()
