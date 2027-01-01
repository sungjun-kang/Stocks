"""월말 자산 스냅샷 — update.py 실행 때마다 이번 달 행을 최신 값으로 덮어씀.
그 달 마지막 실행 값이 월말 값이 되고, 12월 행이 그해 결산값이 됨.

연간 수익 = 주가·환율 변동 + 받은 배당 + 예금 이자(경과분 추정) + 매도 차익
새로 넣은 돈 = 총자산 변화 − 수익  (추정)
"""
import csv
import datetime as dt
import json
import re
from pathlib import Path

import yaml

DATA = Path(__file__).resolve().parent.parent / "data"
SNAP = DATA / "snapshots.csv"
FIELDS = ["month", "date", "fx", "total_krw", "us_krw", "acc_krw", "dep_krw",
          "us_cost_usd", "acc_cost_krw", "div_cum_krw", "realized_cum_krw", "dep_int_cum_krw",
          "target", "cpi"]
INTEREST_TAX = 0.154


def _ymd(v):
    if isinstance(v, dt.date):
        return v
    try:
        return dt.date.fromisoformat(str(v)[:10])
    except Exception:
        return None


def _months_between(a, b):
    return (b.year - a.year) * 12 + (b.month - a.month)


def dep_balance(d, today):
    """사이트(app.js depCalc)와 같은 잔액 계산"""
    if d.get("type") == "적금":
        m, start, mat = float(d.get("monthly_krw") or 0), _ymd(d.get("start")), _ymd(d.get("maturity"))
        if start and mat and not d.get("amount_krw"):
            n = max(0, _months_between(start, mat))
            return m * min(n, max(0, _months_between(start, today) + 1))
    return float(d.get("amount_krw") or 0)


def fx_on(rates, keys, date, default):
    best = None
    for k in keys:
        if k <= date:
            best = k
        else:
            break
    return rates[best] if best else default


def take(market):
    today = dt.datetime.now(dt.timezone.utc).date()  # UTC 날짜: 12/31 미국 마감 직후 실행도 12월로 기록
    cfg = yaml.safe_load((DATA / "holdings.yml").read_text(encoding="utf-8")) or {}
    acc = yaml.safe_load((DATA / "accounts.yml").read_text(encoding="utf-8")) or {}
    assets = yaml.safe_load((DATA / "assets.yml").read_text(encoding="utf-8")) or {}
    try:
        rates = json.loads((DATA / "fx.json").read_text(encoding="utf-8"))
    except Exception:
        rates = {}
    keys = sorted(rates)
    fx = float(rates[keys[-1]]) if keys else float(cfg.get("fx_krw") or 1350)
    price = lambda t: float((market.get(t) or {}).get("price") or 0)

    us_usd = us_cost = 0.0
    avg = {}
    for h in cfg.get("holdings", []):
        q = float(h.get("shares") or 0)
        us_usd += q * price(h["ticker"])
        us_cost += q * float(h.get("avg_cost") or 0)
        avg[h["ticker"]] = float(h.get("avg_cost") or 0)
    acc_v = acc_cost = 0.0
    for a in acc.get("accounts", []):
        for h in a.get("holdings", []):
            q = float(h.get("shares") or 0)
            acc_v += q * (price(h["ticker"]) or float(h.get("avg_cost") or 0))   # 시세 없는 종목(금현물 등)은 평단
            acc_cost += q * float(h.get("avg_cost") or 0)
            avg.setdefault(h["ticker"], float(h.get("avg_cost") or 0))

    deps = assets.get("deposits") or []
    dep_v = sum(dep_balance(d, today) for d in deps)
    dep_int_year = sum(dep_balance(d, today) * float(d.get("rate") or 0) * (1 if d.get("tax_free") else 1 - INTEREST_TAX)
                       for d in deps)

    div_cum = 0.0
    with open(DATA / "dividends.csv", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            amt = float(r.get("amount") or r.get("amount_usd") or 0)
            cur = (r.get("currency") or ("USD" if r.get("amount_usd") else "KRW")).upper()
            div_cum += amt * (fx_on(rates, keys, r["date"], fx) if cur == "USD" else 1)
    realized = 0.0
    try:
        with open(DATA / "trades.csv", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                if r.get("side") == "매도" and r.get("ticker") in avg:
                    m = re.search(r"평단\s*([\d.]+)", r.get("memo") or "")   # 매도 당시 평단이 메모에 있으면 사용
                    gain = (float(r["price"]) - (float(m.group(1)) if m else avg[r["ticker"]])) * float(r["qty"])
                    realized += gain * (fx_on(rates, keys, r["date"], fx) if (r.get("currency") or "").upper() == "USD" else 1)
    except FileNotFoundError:
        pass

    rows = []
    if SNAP.exists():
        with open(SNAP, encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
    month = today.strftime("%Y-%m")
    rows = [r for r in rows if r["month"] != month]
    prev = rows[-1] if rows else None
    dep_int_cum = 0.0
    if prev:
        days = (today - dt.date.fromisoformat(prev["date"])).days
        dep_int_cum = float(prev["dep_int_cum_krw"]) + dep_int_year * max(0, days) / 365

    bm = assets.get("benchmark") or {}
    us_krw = us_usd * fx
    rows.append({
        "month": month, "date": today.isoformat(), "fx": round(fx, 2),
        "total_krw": round(us_krw + acc_v + dep_v), "us_krw": round(us_krw), "acc_krw": round(acc_v),
        "dep_krw": round(dep_v), "us_cost_usd": round(us_cost, 2), "acc_cost_krw": round(acc_cost),
        "div_cum_krw": round(div_cum), "realized_cum_krw": round(realized), "dep_int_cum_krw": round(dep_int_cum),
        "target": round(float(bm.get("base_rate") or 0) + float(bm.get("spread", 0.02)), 4),
        "cpi": round(float(bm.get("cpi") or 0), 4),
    })
    with open(SNAP, "w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=FIELDS)
        w.writeheader()
        w.writerows(rows)
    print(f"스냅샷 {month}: 총자산 {rows[-1]['total_krw']:,}원")
