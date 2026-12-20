"""일회성: 2025-12-31 출발점(연초 총자산)을 매매기록으로 역산해 snapshots.csv 에 넣음.
보유수량: 노션 매수기록(MO·VZ·AVGO) + 2026년 첫 배당 입금액 ÷ 주당 배당으로 추정(SCHD·MSFT·GOOGL·삼성 SOL).
실행: python scripts/backfill_2025.py [--write]
"""
import csv, json, sys
from pathlib import Path
import yfinance as yf
sys.path.insert(0, str(Path(__file__).resolve().parent))
import snapshot

DATA = snapshot.DATA
fx = json.loads((DATA / "fx.json").read_text())
keys = sorted(fx)
fx_on = lambda d: snapshot.fx_on(fx, keys, d, 1440)
FX0 = fx_on("2025-12-31")

def close(sym):
    h = yf.Ticker(sym).history(start="2025-12-15", end="2026-01-01", auto_adjust=False).dropna(subset=["Close"])
    return float(h["Close"].iloc[-1]), h.index[-1].date().isoformat()

def divs(sym, a, b):
    d = yf.Ticker(sym).dividends
    d = d[(d.index.strftime("%Y-%m-%d") >= a) & (d.index.strftime("%Y-%m-%d") <= b)]
    return [(i.date().isoformat(), float(v)) for i, v in d.items()]

rec = list(csv.DictReader(open(DATA / "dividends.csv", encoding="utf-8")))
first = lambda t: next(r for r in sorted(rec, key=lambda r: r["date"]) if r["ticker"] == t)

def shares_from_div(t, window):
    r = first(t); amt = float(r["amount"]); ds = divs(t, *window)
    ps = ds[-1][1] if ds else 0
    if t.endswith(".KS"):
        return amt / ps if ps else None, r, ds
    return (amt / fx_on(r["date"]) / ps if ps else None), r, ds   # 증권사 원화 기록은 세전 금액

est = {}
for t, w in [("446720.KS", ("2025-12-01", "2025-12-31")), ("SCHD", ("2026-03-01", "2026-03-31")),
             ("MSFT", ("2026-02-01", "2026-02-28")), ("GOOGL", ("2026-03-01", "2026-03-15"))]:
    n, r, ds = shares_from_div(t, w)
    est[t] = n
    print(f"{t}: 첫 배당 {r['date']} {r['amount']} {r['currency']} / 주당 {ds} → {n}")

# SCHD: 3월 보유분에서 AVGO 12월 배당(1월 재매수)으로 산 주식 차감
avgo_dec = divs("AVGO", "2025-12-01", "2025-12-31")
schd_p, _ = close("SCHD")
bought = (229 * avgo_dec[-1][1] * 0.85 / schd_p) if avgo_dec else 0
print(f"AVGO 12월 배당 {avgo_dec} → SCHD 재매수 약 {bought:.1f}주")

hold_us = {  # 2025-12-31 보유수량, 그 시점 평단(USD)
    "MO": (303, 59.8491), "VZ": (360, 41.1826), "AVGO": (229, 247.6914),
    "SCHD": (max(0, round(est["SCHD"] or 0) - int(bought)), 31.0895),   # 재매수는 정수 주
    "MSFT": (round(est["MSFT"] or 3), 490.4733), "GOOGL": (round(est["GOOGL"] or 3), 303),
}
sam = round(est["446720.KS"] or 0)
us_usd = us_cost = 0
for t, (q, a) in hold_us.items():
    p, d = close(t); us_usd += q * p; us_cost += q * a
    print(f"  {t} {q}주 × ${p:.2f} ({d}) 평단 ${a}")
p_sol, d_sol = close("446720.KS")
acc_v, acc_cost = sam * p_sol, sam * 11589.24
print(f"  삼성 SOL {sam}주 × {p_sol:,.0f} ({d_sol})")
dep = 20_000_000 + 4_600_000  # 주택청약 + 비상금 (적금은 2026-11 시작)
row = {"month": "2025-12", "date": "2025-12-31", "fx": round(FX0, 2),
       "total_krw": round(us_usd * FX0 + acc_v + dep), "us_krw": round(us_usd * FX0), "acc_krw": round(acc_v),
       "dep_krw": dep, "us_cost_usd": round(us_cost, 2), "acc_cost_krw": round(acc_cost),
       "div_cum_krw": 0, "realized_cum_krw": 0, "dep_int_cum_krw": 0, "target": 0.045, "cpi": 0.021}
print("출발점:", row)
if "--write" in sys.argv:
    rows = list(csv.DictReader(open(snapshot.SNAP, encoding="utf-8"))) if snapshot.SNAP.exists() else []
    rows = sorted([r for r in rows if r["month"] != "2025-12"] + [row], key=lambda r: r["month"])
    w = csv.DictWriter(open(snapshot.SNAP, "w", encoding="utf-8", newline=""), fieldnames=snapshot.FIELDS)
    w.writeheader(); w.writerows(rows)
    # 2026-12 행을 다시 만들어 예금 이자 경과분이 출발점부터 계산되게 함
    snapshot.take(json.loads((DATA / "market.json").read_text())["tickers"])
    print("저장 완료")
