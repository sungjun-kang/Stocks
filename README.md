# 배당 트래커

배당금 기록 + 배당 재투자(DRIP) 복리 예측(1·3·5·10년) 사이트입니다. 시세와 배당 정보는 매일 자동으로 갱신되고, 배당락일과 지급일에는 Discord로 알림을 보냅니다.

> ⚠️ GitHub Pages 사이트는 **공개**됩니다. 보유 수량과 배당 기록을 누구나 볼 수 있습니다.

## 1. 설치 (처음 한 번)

1. GitHub에서 새 저장소를 만듭니다. 이름은 예를 들어 `dividend-tracker`로 하고, **Public**으로 설정합니다.
2. 이 폴더의 파일을 모두 업로드합니다. `.github` 폴더도 포함해야 합니다.
   - 웹 업로드로 숨김 폴더가 올라가지 않으면 다음 순서로 만듭니다.
   - **Add file → Create new file**을 누르고, 파일명을 `.github/workflows/update.yml`로 입력합니다.
   - 내용을 붙여넣습니다.
3. **Settings → Pages**에서 Source를 `Deploy from a branch`, Branch를 `main` / `(root)`로 선택하고 저장합니다.
4. **Actions** 탭에서 워크플로우를 실행합니다.
   - 처음이라면 "I understand… enable"을 누릅니다.
   - **update-market → Run workflow**를 실행하면 `data/market.json`이 생성됩니다.
5. 1~2분 뒤 `https://<아이디>.github.io/dividend-tracker`에 접속합니다.

## 2. Discord 알림 연결 (선택)

1. Discord에서 본인 서버의 알림 받을 채널로 갑니다.
2. **채널 편집 → 연동 → 웹후크 → 새 웹후크**를 누르고 **웹후크 URL 복사**를 합니다.
3. GitHub 저장소에서 **Settings → Secrets and variables → Actions → New repository secret**을 누릅니다.
   - Name: `DISCORD_WEBHOOK_URL`
   - Secret: 복사한 URL

알림이 오는 시점은 두 가지입니다.

- 📌 **배당락 감지**: 주당 배당, 세후 예상 금액, 재매수 예상 수량
- 💰 **지급일 당일**: 세후 금액, 재매수 예상 수량, 기록 파일 편집 링크

ETF(SCHD 등)는 Yahoo가 지급일을 주지 않는 경우가 많아서 배당락 알림만 올 수 있습니다.

## 3. 평소 사용법

| 할 일 | 방법 |
|---|---|
| 배당 입금 + 재매수 후 기록 | `data/dividends.csv` 편집 (GitHub 웹/모바일 앱 연필 아이콘)에서 한 줄 추가 |
| 보유 수량 변경 | `data/holdings.yml`의 `shares` 수정 |
| 재투자 대상 변경 | `holdings.yml`의 `reinvest` 수정 (예: AVGO → SCHD) |

`dividends.csv` 한 줄 형식:
```
날짜,종목,금액,통화,재매수종목,매수수량,매수가USD,메모
2027-01-09,MO,470000,KRW,MO,,,원화로 받은 경우
2027-01-09,MO,301.92,USD,MO,5.3,57.00,달러로 받은 경우 (수령일 환율로 원화 환산)
```

> 팁: 배당 재매수 후 `dividends.csv`에 기록할 때 `holdings.yml`의 수량도 함께 올려주세요. 그래야 예측이 실제 수량 기준으로 계산됩니다.

## 4. 계산 방식

- 연 배당(선행) = 최근 1회 배당 × 연 지급횟수
- 매월: 지급월에 해당하는 종목의 배당(세후)으로 재투자 대상 종목을 매수합니다.
- 배당성장률 기본값은 최근 5년 CAGR입니다. 범위는 −5%~10%로 제한하며, 화면에서 종목별로 바꿀 수 있습니다.
- 주가 상승률은 세 가지 중 고를 수 있습니다: 배당성장률과 동일(배당률 유지), 0%, 직접 입력.
- 환율은 `holdings.yml`의 `fx_krw`(기본 1,350원)로 고정이며 화면에서 바꿀 수 있습니다.

## 로컬 미리보기

```bash
python -m http.server 8000   # http://localhost:8000
```
(파일을 더블클릭해서 열면 데이터를 못 읽습니다.)

## 5. Discord로 기록하기 (NH투자증권 카톡 알림)

`#배당기록` 채널에 카톡 알림을 그대로 붙여넣으면 15분 안에 반영됩니다. 바로 반영하려면 Actions → **discord-sync → Run workflow**를 누르세요.

| 붙여넣는 알림 | 반영 내용 |
|---|---|
| 해외증권 권리발생 안내 (배당) | `dividends.csv`에 세후 외화실지급액 기록. 같은 종목 ±5일 안에 있는 증권사 화면 원화 기록은 교체 |
| 해외주식 체결집계 내역 안내 (매수/매도) | `holdings.yml` 수량 변경 + `trades.csv` 기록. 10일 안의 재투자 대상 배당 기록에 재매수 수량 연결 |

- 한 메시지에 알림 여러 개를 붙여넣어도 됩니다.
- 배당 날짜는 붙여넣은 날을 씁니다. 늦게 붙여넣을 때는 첫 줄에 `2026-11-10`처럼 지급일을 적으세요.
- 결과: ✅ 처리, ⚠️ 일부만 처리, ❓ 못 읽음. 봇이 답글로 내용을 알려줍니다.
- 계좌번호와 이름은 저장하지 않습니다.
- 필요한 Secrets: `DISCORD_BOT_TOKEN`, `DISCORD_CHANNEL_ID`. 봇 설정에서 Message Content Intent를 켜야 합니다.
