"""사이트의 예금·적금 표에서 보낸 내용을 data/assets.yml 에 저장합니다.

save-assets 워크플로우가 실행하며, 입력(JSON 배열)을 검증한 뒤 deposits 부분만 바꿉니다.
benchmark(기준금리·물가) 값은 그대로 둡니다.
"""
import datetime as dt
import json
import re
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
PATH = ROOT / "data" / "assets.yml"
TYPES = {"예금", "적금", "CMA", "파킹통장", "현금", "기타"}
MAX_ROWS = 50


def clean_date(v):
    if not v:
        return None
    s = str(v).strip()[:10]
    try:
        return dt.date.fromisoformat(s).isoformat()
    except ValueError:
        raise SystemExit(f"날짜 형식 오류: {v!r} (YYYY-MM-DD)")


def num(v, lo, hi, name):
    try:
        x = float(v or 0)
    except (TypeError, ValueError):
        raise SystemExit(f"{name} 숫자 오류: {v!r}")
    if not lo <= x <= hi:
        raise SystemExit(f"{name} 범위 오류: {x}")
    return x


def clean_row(r):
    if not isinstance(r, dict):
        raise SystemExit("행 형식 오류")
    typ = str(r.get("type") or "기타").strip()
    if typ not in TYPES:
        typ = "기타"
    name = re.sub(r"[\r\n{}\[\]#:,\"']", " ", str(r.get("name") or typ)).strip()[:30] or typ
    row = {
        "name": name,
        "type": typ,
        "amount_krw": round(num(r.get("amount_krw"), 0, 1e13, "금액")),
        "rate": round(num(r.get("rate"), 0, 1, "금리"), 5),
    }
    if typ == "적금":
        row["monthly_krw"] = round(num(r.get("monthly_krw"), 0, 1e11, "월 납입액"))
        if r.get("start"):
            row["start"] = clean_date(r.get("start"))
    if r.get("maturity"):
        row["maturity"] = clean_date(r.get("maturity"))
    if r.get("tax_free"):
        row["tax_free"] = True
    return row


def flow(row):
    parts = []
    for k, v in row.items():
        if isinstance(v, bool):
            parts.append(f"{k}: {'true' if v else 'false'}")
        elif isinstance(v, (int, float)):
            parts.append(f"{k}: {v}")
        else:
            parts.append(f"{k}: {v}")
    return "  - { " + ", ".join(parts) + " }"


def main():
    raw = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        rows = json.loads(raw)
    except json.JSONDecodeError as e:
        raise SystemExit(f"JSON 오류: {e}")
    if not isinstance(rows, list) or len(rows) > MAX_ROWS:
        raise SystemExit("deposits 는 50개 이하의 배열이어야 합니다")
    deposits = [clean_row(r) for r in rows]

    cur = yaml.safe_load(PATH.read_text(encoding="utf-8")) if PATH.exists() else {}
    bm = (cur or {}).get("benchmark") or {"base_rate": 0.0325, "cpi": 0.027, "spread": 0.02}
    upd = bm.get("updated")
    out = [
        "# 예금·적금·현금 등 주식 외 자산 (원화)",
        "# 사이트의 '예금 · 적금 · 현금' 표에서 수정하고 💾 저장을 누르면 이 파일이 자동으로 바뀝니다.",
        "",
        "# 물가 방어 기준값 — 발표가 바뀌면 숫자와 날짜만 고쳐주세요",
        "benchmark:",
        f"  base_rate: {bm.get('base_rate', 0.0325)}     # 한국은행 기준금리",
        f"  cpi: {bm.get('cpi', 0.027)}            # 소비자물가 상승률 (전년동월비)",
        f"  spread: {bm.get('spread', 0.02)}          # 목표 = 기준금리 + 2%p",
        f"  updated: {upd.isoformat() if hasattr(upd, 'isoformat') else (upd or dt.date.today().isoformat())}",
        "",
        "# type: 예금/적금/CMA/파킹통장/현금/기타, amount_krw: 현재 잔액, rate: 연 이자율(세전)",
        "# 적금: monthly_krw 월 납입액, start 가입일, maturity 만기일",
        "deposits:" + ("" if deposits else " []"),
        *[flow(r) for r in deposits],
        "",
    ]
    PATH.write_text("\n".join(out), encoding="utf-8")
    yaml.safe_load(PATH.read_text(encoding="utf-8"))  # 다시 읽혀야 정상
    print(f"saved {len(deposits)} rows")


if __name__ == "__main__":
    main()
