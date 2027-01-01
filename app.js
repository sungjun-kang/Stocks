// 배당 트래커 — data/ 의 파일을 읽어 화면과 복리 예측을 그립니다.
Chart.defaults.maintainAspectRatio = false;
const GROWTH_CAP = 0.10, GROWTH_FLOOR = -0.05, GROWTH_DEFAULT = 0.03;
// 주가 상승률(최근 5년 CAGR) 반영 범위 — 보수적으로 연 10% 상한, -5% 하한
const PRICE_CAP = 0.10, PRICE_FLOOR = -0.05;
const priceG = (t) => { const c = S.market?.tickers?.[t]?.price_cagr; return c == null ? (S.growth[t] ?? 0) : Math.min(PRICE_CAP, Math.max(PRICE_FLOOR, c)); };
const COLORS = ["#2563eb", "#16a34a", "#d97706", "#9333ea", "#dc2626", "#0891b2", "#65a30d", "#db2777"];
const S = { cfg: null, acc: null, assets: null, sim: null, market: null, records: [], fxRates: {}, fxKeys: [], growth: {}, charts: {} };

const $ = (id) => document.getElementById(id);
const krw = (v) => "₩" + Math.round(v).toLocaleString("ko-KR");
const usd = (v) => "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (v) => (v == null ? "-" : (v * 100).toFixed(1) + "%");
const fx = () => +$("in-fx").value || S.cfg.fx_krw || 1350;
const tax = () => (+$("in-tax").value || 0) / 100;

async function load(path) {
  const r = await fetch(path + "?v=" + Date.now());
  if (!r.ok) throw new Error(path);
  return r.text();
}

function parseCSV(text) {
  const [head, ...rows] = text.trim().split(/\r?\n/);
  const keys = head.split(",");
  return rows.filter((l) => l.trim()).map((l) => {
    const v = l.split(",");
    return Object.fromEntries(keys.map((k, i) => [k.trim(), (v[i] || "").trim()]));
  });
}

async function init() {
  S.cfg = jsyaml.load(await load("data/holdings.yml"));
  try { S.acc = jsyaml.load(await load("data/accounts.yml")); } catch { S.acc = null; }
  try { S.assets = jsyaml.load(await load("data/assets.yml")); } catch { S.assets = null; }
  try { S.snaps = parseCSV(await load("data/snapshots.csv")); } catch { S.snaps = []; }
  loadDeposits();
  try { S.records = parseCSV(await load("data/dividends.csv")); } catch { S.records = []; }
  try { S.market = JSON.parse(await load("data/market.json")); } catch { S.market = null; }
  try { S.fxRates = JSON.parse(await load("data/fx.json")); S.fxKeys = Object.keys(S.fxRates).sort(); } catch { S.fxRates = {}; S.fxKeys = []; }

  // 환율: data/fx.json 의 최신 환율(시세 업데이트 때 함께 받음). 없을 때만 holdings.yml 의 고정값
  const lastFx = S.fxKeys.length ? S.fxRates[S.fxKeys[S.fxKeys.length - 1]] : null;
  $("in-fx").value = lastFx ? Math.round(lastFx * 100) / 100 : (S.cfg.fx_krw ?? 1350);
  S.fxDate = lastFx ? S.fxKeys[S.fxKeys.length - 1] : null;
  $("in-tax").value = Math.round((S.cfg.tax_rate ?? 0.15) * 100);
  const m = location.hostname.match(/^([^.]+)\.github\.io$/);
  const repo = location.pathname.split("/").filter(Boolean)[0];
  if (m && repo) $("edit-link").href = `https://github.com/${m[1]}/${repo}/edit/main/data/dividends.csv`;

  if (!S.market) {
    $("notice").hidden = false;
    $("notice").innerHTML = "시세 데이터(data/market.json)가 아직 없습니다. GitHub 저장소의 <b>Actions → update-market → Run workflow</b>를 한 번 실행해 주세요.";
    renderRecords();
    return;
  }
  renderUpdated();

  for (const t of allTickers()) {
    const g = S.market.tickers[t]?.growth_5y;
    S.growth[t] = g == null ? GROWTH_DEFAULT : Math.min(GROWTH_CAP, Math.max(GROWTH_FLOOR, g));
  }
  for (const a of S.acc?.accounts || []) for (const h of a.holdings) {
    const g = h.growth ?? S.market.tickers[h.ticker]?.growth_5y;
    S.growth[h.ticker] = g == null ? GROWTH_DEFAULT : Math.min(GROWTH_CAP, Math.max(GROWTH_FLOOR, g));
  }
  buildControls();
  bindDepTable();
  $("in-real")?.addEventListener("change", () => { renderProjection(); renderGoals(); });
  $("in-cons")?.addEventListener("change", renderAll);
  renderAll();
  document.querySelectorAll(".controls input, .controls select").forEach((el) => el.addEventListener("input", renderAll));
}

const allTickers = () => [...new Set(S.cfg.holdings.flatMap((h) => [h.ticker, h.reinvest || h.ticker]))];
const mk = (t) => S.market.tickers[t] || {};
// 지급월: holdings.yml 의 pay_months 우선, 없으면 자동 추정값
const payMonths = (t) => S.cfg.holdings.find((h) => h.ticker === t)?.pay_months || mk(t).pay_months || [];

function buildControls() {
  $("in-contrib-t").innerHTML = allTickers().map((t) => `<option>${t}</option>`).join("");
  $("in-contrib-t").value = allTickers().includes("SCHD") ? "SCHD" : allTickers()[0];
  const accName = Object.fromEntries((S.acc?.accounts || []).flatMap((a) => a.holdings.map((h) => [h.ticker, h.name || h.ticker])));
  $("growth").innerHTML = [...allTickers(), ...accTickers()].map((t) =>
    `<label>${esc(accName[t] || t)}<input type="number" step="0.5" data-t="${t}" value="${(S.growth[t] * 100).toFixed(1)}"></label>`).join("");
  $("acc-controls").innerHTML = (S.acc?.accounts || []).map((a) =>
    `<label>${esc(a.name)} 월 납입(원)<input type="number" step="50000" data-acc="${a.id}" value="${a.monthly_krw || 0}"></label>`).join("")
    + (S.acc ? `<label class="chk"><input id="in-conv" type="checkbox" checked> 계좌 잔고를 배당 ETF로 전환한 것으로 계산</label>
       <label>전환 시 분배율 %<input id="in-convy" type="number" step="0.1" value="3.0"></label>` : "");
  $("acc-controls").querySelectorAll("input").forEach((el) => el.addEventListener("input", renderAll));
  $("growth").querySelectorAll("input").forEach((el) => el.addEventListener("input", () => {
    S.growth[el.dataset.t] = (+el.value || 0) / 100; renderAll();
  }));
  $("in-pricemode").addEventListener("change", () => { $("lbl-price").hidden = $("in-pricemode").value !== "custom"; });
}

function renderAll() {
  renderSummary();
  renderAccounts();
  renderMonths();
  renderProjection();
  renderGoals();
  renderRecords();
  renderFinTax();
  renderAssets();
  renderSettle();
  renderGrowthBasis();
}

function renderSummary() {
  let value = 0, annual = 0, cost = 0, costValue = 0;
  const rows = S.cfg.holdings.map((h) => {
    const d = mk(h.ticker), v = h.shares * (d.price || 0), a = h.shares * (d.dps_forward || 0) * (1 - tax());
    value += v; annual += a;
    const c = h.avg_cost ? h.shares * h.avg_cost : null, pl = c != null ? v - c : null;
    if (c != null) { cost += c; costValue += v; }
    const plCls = pl == null ? "" : pl > 0 ? "up" : pl < 0 ? "down" : "";
    const plCell = pl == null ? `<td>-</td><td>-</td>` :
      `<td class="${plCls}">${pl > 0 ? "+" : pl < 0 ? "-" : ""}${usd(Math.abs(pl))}</td><td class="${plCls}">${pl > 0 ? "+" : ""}${((pl / c) * 100).toFixed(2)}%</td>`;
    return `<tr><td><b>${h.ticker}</b> <span class="muted">${d.name || ""}</span></td><td>${h.shares}</td>
      <td>${h.avg_cost ? usd(+h.avg_cost) : "-"}</td><td>${usd(d.price || 0)}</td><td>${krw(v * fx())}</td>${plCell}<td>${h.avg_cost && d.dps_forward ? pct(d.dps_forward / h.avg_cost) : "-"}</td><td>${usd(d.dps_forward || 0)}</td>
      <td>${d.price ? pct((d.dps_forward || 0) / d.price) : "-"}</td><td>${krw(a * fx())}</td>
      <td>${payMonths(h.ticker).join("·")}월</td><td>${pct(d.growth_5y)}</td><td>${divTo() ? `→ ${esc(divTo().name)}` : h.reinvest || h.ticker}</td>
      <td>${nextPayText(h.ticker, d)}</td></tr>`;
  });
  $("holdings").innerHTML = `<tr><th>종목</th><th>수량</th><th>평단</th><th>주가</th><th>평가액</th><th>평가손익</th><th>수익률</th><th title="평단 기준 배당률">YOC</th><th>주당 연배당</th><th>배당률</th>
    <th>연배당(세후)</th><th>지급월*</th><th>5년 배당성장</th><th>재투자</th><th>다음 지급/배당락</th></tr>` + rows.join("");
  S.usValueKrw = value * fx();
  const usPl = costValue - cost;
  $("acct-us-title").innerHTML = `${esc(usAccountName())} <span class="muted">평가액 ${krw(value * fx())} (${usd(value)})${cost ? ` · 손익 <span class="${usPl >= 0 ? "up" : "down"}">${usPl >= 0 ? "+" : "-"}${usd(Math.abs(usPl))} (${usPl >= 0 ? "+" : ""}${((usPl / cost) * 100).toFixed(2)}%)</span>` : ""}</span>`;
  $("k-value").textContent = krw(value * fx());
  const tpl = costValue - cost;
  $("k-value-usd").innerHTML = usd(value) + (cost ? ` · 손익 <span class="${tpl >= 0 ? "up" : "down"}">${tpl >= 0 ? "+" : "-"}${usd(Math.abs(tpl))} (${tpl >= 0 ? "+" : ""}${((tpl / cost) * 100).toFixed(2)}%)</span>` : "");
  $("k-annual").textContent = krw(annual * fx());
  $("k-annual-usd").textContent = usd(annual);
  $("k-monthly").textContent = krw((annual * fx()) / 12);
  $("k-yield").textContent = "포트폴리오 배당률(세후) " + pct(value ? annual / value : 0);
}

function chart(id, cfg) {
  S.charts[id]?.destroy();
  S.charts[id] = new Chart($(id), cfg);
}

function renderMonths() {
  const labels = Array.from({ length: 12 }, (_, i) => i + 1 + "월");
  const total = labels.map(() => 0);
  for (const h of S.cfg.holdings) {
    const d = mk(h.ticker), months = payMonths(h.ticker);
    const per = months.length ? (h.shares * (d.dps_forward || 0) * (1 - tax()) * fx()) / months.length : 0;
    for (const m of months) total[m - 1] += per;
  }
  chart("c-months", { type: "bar",
    data: { labels, datasets: [{ label: "예상 배당", data: total.map(Math.round), backgroundColor: COLORS[0] }] },
    options: { plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => krw(c.raw) } } },
      scales: { y: { ticks: { callback: (v) => (v / 10000).toLocaleString() + "만" } } } } });
}

// ── 연금저축·ISA 계좌 ─────────────────────────────────────
const accTickers = () => (S.acc?.accounts || []).flatMap((a) => a.holdings.map((h) => h.ticker));
// 월배당 ETF는 최근 12개월 합계, 그 외는 최근 1회 × 연 지급횟수
const dpsOf = (t) => { const d = mk(t); return d.freq === 12 && d.dps_ttm ? d.dps_ttm : (d.dps_forward || 0); };
const accMonthly = (a) => { const el = document.querySelector(`[data-acc="${a.id}"]`); return el ? (+el.value || 0) : (a.monthly_krw || 0); };
// 계좌 종목 현재가: 시세가 없는 종목(예: KRX 금현물)은 평단을 그대로 써서 손익 0으로 둠
const accPrice = (h) => mk(h.ticker).price || +h.avg_cost || 0;
const noQuote = (h) => !mk(h.ticker).price;
const nowYear = new Date().getFullYear();
// 다음 배당일: 야후 예정일이 이미 지났으면 지급월로 다음 지급월을 추정해 "예상"으로 표시
function nextPayText(t, d) {
  const today = new Date().toISOString().slice(0, 10), known = d.next_pay || d.next_ex;
  if (known && known >= today) return known;
  const months = payMonths(t).map(Number).sort((a, b) => a - b);
  if (!months.length) return known || "-";
  const m = new Date().getMonth() + 1, nxt = months.find((x) => x > m);
  return `<span class="muted" title="지급월 기준 추정">${nxt ? nowYear : nowYear + 1}-${String(nxt ?? months[0]).padStart(2, "0")} 예상</span>`;
}
const ageAt = (year) => (S.acc?.birth_year ? year - S.acc.birth_year : null);
const yearLabel = (y) => { const a = ageAt(nowYear + y); return `${nowYear + y}년${a != null ? ` (${a}세)` : ""}`; };
const man = (v) => (Math.round(v / 10000)).toLocaleString("ko-KR") + "만";

const usAccountName = () => S.cfg?.account_name || "미국주식";
// 미국주식 세후 배당을 재매수 대신 보낼 계좌 (holdings.yml dividends_to)
const divTo = () => (S.cfg?.dividends_to && S.acc?.accounts.find((a) => a.id === S.cfg.dividends_to)) || null;
const usNetAnnualKrw = () => S.cfg.holdings.reduce((s, h) => s + h.shares * (mk(h.ticker).dps_forward || 0), 0) * (1 - tax()) * fx();
const accYearly = (a) => accMonthly(a) * 12 + (divTo()?.id === a.id ? usNetAnnualKrw() : 0);
const signed = (v, f) => `${v > 0 ? "+" : v < 0 ? "-" : ""}${f(Math.abs(v))}`;
const cls = (v) => (v > 0 ? "up" : v < 0 ? "down" : "");

function renderAccounts() {
  if (!S.acc) { $("acc-tables").innerHTML = ""; return; }
  const html = S.acc.accounts.map((a) => {
    const held = a.holdings.some((h) => +h.shares > 0);
    let tv = 0, tc = 0, tcv = 0, td = 0;
    const rows = a.holdings.filter((h) => +h.shares > 0).map((h) => {
      const d = mk(h.ticker), q = +h.shares || 0, v = q * accPrice(h), dv = q * dpsOf(h.ticker);
      const c = h.avg_cost ? q * h.avg_cost : null, pl = c != null ? v - c : null;
      tv += v; td += dv; if (c != null) { tc += c; tcv += v; }
      const w = h.weight ?? 1 / a.holdings.length;
      return `<tr><td><b>${esc(h.name || d.name || h.ticker)}</b> <span class="muted">${esc(h.ticker.replace(".KS", ""))}</span></td>
        <td>${q.toLocaleString()}</td><td>${h.avg_cost ? krw(+h.avg_cost) : "-"}</td><td>${d.price ? krw(d.price) : `<span class="muted" title="시세를 받아올 수 없는 종목이라 평단으로 계산해요">시세 없음</span>`}</td>
        <td>${krw(v)}</td>
        <td class="${cls(pl || 0)}">${pl == null ? "-" : signed(pl, krw)}</td>
        <td class="${cls(pl || 0)}">${pl == null || !c ? "-" : signed((pl / c) * 100, (x) => x.toFixed(2) + "%")}</td>
        <td>${h.avg_cost && dpsOf(h.ticker) ? pct(dpsOf(h.ticker) / h.avg_cost) : "-"}</td>
        <td>${d.price ? pct(dpsOf(h.ticker) / d.price) : "-"}</td>
        <td>${accMonthly(a) ? krw(accMonthly(a) * w) : "-"}</td><td>${krw(dv)}</td></tr>`;
    }).join("");
    const pl = tcv - tc;
    const fromDiv = divTo()?.id === a.id ? usNetAnnualKrw() : 0;
    const title = `${esc(a.name)} <span class="muted">평가액 ${krw(tv)}${tc ? ` · 손익 <span class="${cls(pl)}">${signed(pl, krw)} (${signed((pl / tc) * 100, (x) => x.toFixed(2) + "%")})</span>` : ""}${accMonthly(a) ? ` · 월 납입 ${krw(accMonthly(a))}` : ""}${fromDiv ? ` · 미국주식 배당 이체 연 약 ${krw(fromDiv)}` : ""}</span>`;
    if (!held && (accMonthly(a) || fromDiv)) {
      const buys = a.holdings.filter((h) => (h.weight ?? 1) > 0).map((h) => esc(h.name || h.ticker)).join(", ");
      const plan = accMonthly(a) ? `월 ${krw(accMonthly(a))} 적립` : `미국주식 배당(연 약 ${krw(fromDiv)})을 받을 때마다 매수`;
      return `<div class="acct"><h3>${title}</h3><p class="muted">아직 보유 종목이 없어요 — 계획: ${buys} ${plan} (예측에는 반영)</p></div>`;
    }
    return `<div class="acct"><h3>${title}</h3><div class="scroll"><table>
      <tr><th>종목</th><th>수량</th><th>평단</th><th>현재가</th><th>평가액</th><th>평가손익</th><th>수익률</th><th title="평단 기준 분배율">YOC</th><th>분배율</th><th>월 납입</th><th>연 분배 예상</th></tr>
      ${rows}</table></div></div>`;
  });
  $("acc-tables").innerHTML = html.join("");
  const p = S.acc.accounts.find((a) => a.tax_credit_rate);
  $("acc-note").innerHTML = p ? `${esc(p.name)} 세액공제: 연 납입 ${man(Math.min(accYearly(p), p.tax_credit_limit_krw || 6e6))}원 × ${(p.tax_credit_rate * 100).toFixed(1)}% =
    <b>${krw(Math.min(accYearly(p), p.tax_credit_limit_krw || 6e6) * p.tax_credit_rate)}</b> 환급 예상${accYearly(p) < (p.tax_credit_limit_krw || 6e6) ? ` (한도까지 ${man((p.tax_credit_limit_krw || 6e6) - accYearly(p))}원 남음)` : ""}${p.reinvest_tax_credit ? " (예측에서는 다음 해 1월 재투자)" : ""}.
    국내 ETF 계좌 안 분배금은 같은 ETF로 재투자된다고 가정합니다.` : "";
}

// ── 복리 시뮬레이션 (월 단위, 미국 직접보유 + 연금·ISA) ─────────
function simulate(years = 40) {
  const F = fx(), T = tax();
  const mode = $("in-pricemode").value, customP = (+$("in-price").value || 0) / 100;
  const priceG = (g) => (mode === "same" ? g : mode === "flat" ? 0 : customP);
  // 미국 직접보유 (USD)
  const st = {};
  for (const t of allTickers()) {
    const d = mk(t);
    st[t] = { shares: 0, price: d.price || 0, dps: d.dps_forward || 0, months: payMonths(t) };
  }
  for (const h of S.cfg.holdings) st[h.ticker].shares += h.shares;
  const reinvest = Object.fromEntries(S.cfg.holdings.map((h) => [h.ticker, h.reinvest || h.ticker]));
  const contribUsd = (+$("in-contrib").value || 0) / F, contribT = $("in-contrib-t").value;
  // 계좌 (KRW)
  const acc = (S.acc?.accounts || []).map((a) => ({
    a, monthly: accMonthly(a), paidThisYear: 0,
    pos: a.holdings.map((h) => ({ t: h.ticker, w: h.weight ?? 1 / a.holdings.length, shares: +h.shares || 0,
      price: accPrice(h), dps: dpsOf(h.ticker), months: mk(h.ticker).pay_months?.length ? mk(h.ticker).pay_months : [3, 6, 9, 12] })),
  }));
  const buy = (ac, krwAmt) => { for (const p of ac.pos) if (p.price) p.shares += (krwAmt * p.w) / p.price; };
  const snap = (m) => {
    let net = 0, gross = 0, v = 0;
    for (const s of Object.values(st)) { gross += s.shares * s.dps; v += s.shares * s.price; }
    net = gross * (1 - T);
    const accs = {};
    for (const ac of acc) accs[ac.a.id] = {
      dist: ac.pos.reduce((s, p) => s + p.shares * p.dps, 0), value: ac.pos.reduce((s, p) => s + p.shares * p.price, 0) };
    const tGross = acc.filter((ac) => ac.a.taxable).reduce((s, ac) => s + accs[ac.a.id].dist, 0);
    return { m, dNet: net * F, dGross: gross * F, dValue: v * F, acc: accs, tGross };
  };
  const out = [snap(0)];
  const startMonth = new Date().getMonth();
  for (let m = 1; m <= years * 12; m++) {
    const cal = ((startMonth + m) % 12) + 1;
    const buys = [];
    for (const [t, s] of Object.entries(st)) {
      if (!s.shares || !s.months.includes(cal)) continue;
      const amt = (s.shares * s.dps * (1 - T)) / s.months.length;
      const tgt = reinvest[t] || t;
      if (st[tgt].price) buys.push([tgt, amt / st[tgt].price]);
    }
    const until = S.cfg.dividends_to_until_age, ageNow = ageAt(nowYear + Math.floor((m - 1) / 12));
    const dAcc = divTo() && !(until && ageNow != null && ageNow >= until) && acc.find((ac) => ac.a.id === divTo().id);
    if (dAcc) {
      // 배당을 재매수하지 않고 계좌로 이체 (계좌 납입 → 세액공제 대상). 실제 계획이라 보수적 계산에서도 반영
      const krwAmt = buys.reduce((s, [t, q]) => s + q * st[t].price, 0) * F;
      if (krwAmt) { buy(dAcc, krwAmt); dAcc.paidThisYear += krwAmt; }
    } else if (!conservative()) for (const [t, q] of buys) st[t].shares += q;  // 보수적 계산: 받은 배당은 재투자하지 않음
    if (contribUsd && st[contribT]?.price) st[contribT].shares += contribUsd / st[contribT].price;
    for (const ac of acc) {
      const keep = ac.a.taxable ? 1 - (ac.a.div_tax ?? DOMESTIC_DIV_TAX) : 1;  // 일반계좌는 분배금 원천징수 후 재투자
      if (!conservative()) for (const p of ac.pos) if (p.shares && p.months.includes(cal) && p.price) p.shares += (p.shares * p.dps * keep / p.months.length) / p.price;
      if (cal === 1 && ac.a.reinvest_tax_credit && ac.a.tax_credit_rate && ac.paidThisYear) {
        buy(ac, Math.min(ac.paidThisYear, ac.a.tax_credit_limit_krw || 6e6) * ac.a.tax_credit_rate);
        ac.paidThisYear = 0;
      }
      if (ac.monthly) { buy(ac, ac.monthly); ac.paidThisYear += ac.monthly; }
    }
    for (const [t, s] of Object.entries(st)) {
      const g = S.growth[t] ?? 0;
      s.dps *= Math.pow(1 + g, 1 / 12);
      s.price *= Math.pow(1 + priceG(g), 1 / 12);
    }
    for (const ac of acc) for (const p of ac.pos) {
      const g = S.growth[p.t] ?? 0;
      p.dps *= Math.pow(1 + g, 1 / 12);
      p.price *= Math.pow(1 + priceG(g), 1 / 12);
    }
    if (m % 12 === 0) out.push(snap(m));
  }
  return out;
}

const DOMESTIC_DIV_TAX = 0.154;  // 국내 상장 ETF 분배금 배당소득세 (일반계좌)
// 계좌에서 꺼내 쓸 때 세율: 연금저축은 나이별 연금소득세(연 1,500만 원 초과 시 16.5% 분리과세), 그 외는 withdraw_tax
const PENSION_SEP_LIMIT = 15000000;
function accTax(ac, annualKrw, age) {
  if (ac.pension_tax) {
    if (annualKrw > PENSION_SEP_LIMIT) return 0.165;
    return age != null && age >= 80 ? 0.033 : age != null && age >= 70 ? 0.044 : 0.055;
  }
  return ac.withdraw_tax ?? 0;
}

// ── 배당성장률 산정 근거 ─────────────────────────────────
function renderGrowthBasis() {
  const el = $("growth-basis"); if (!el || !S.market) return;
  const accName = Object.fromEntries((S.acc?.accounts || []).flatMap((a) => a.holdings.map((h) => [h.ticker, h])));
  const tickers = [...new Set([...allTickers(), ...accTickers()])].filter((t) => mk(t).price);   // 시세 없는 종목(금현물 등)은 제외
  const years = [...new Set(tickers.flatMap((t) => Object.keys(mk(t).div_annual || {})))].sort().slice(-8);
  const thisYear = String(nowYear);
  const p1 = (v) => (v == null ? "-" : `${v >= 0 ? "" : ""}${(v * 100).toFixed(1)}%`);
  const fmtDps = (t, v) => (v == null ? "-" : t.endsWith(".KS") ? Math.round(v).toLocaleString() : v.toFixed(2));
  const rows = tickers.map((t) => {
    const d = mk(t), b = d.growth_basis, g5 = d.growth_5y, applied = S.growth[t] ?? 0, h = accName[t];
    let how;
    if (h && h.growth != null) {
      const ann = d.div_annual || {}, ys = Object.keys(ann).filter((y) => y < thisYear).sort();
      const last2 = ys.slice(-2), r1 = last2.length === 2 && ann[last2[0]] ? ann[last2[1]] / ann[last2[0]] - 1 : null;
      how = `상장 ${ys[0] || "?"}년이라 5년 이력 부족 → accounts.yml 가정값 ${p1(h.growth)}` + (r1 != null ? ` (참고: ${last2[0]}→${last2[1]} ${p1(r1)})` : "");
    } else if (g5 == null) how = `배당 이력 5년 미만 → 기본값 ${p1(GROWTH_DEFAULT)}`;
    else if (g5 > GROWTH_CAP) how = `5년 CAGR ${p1(g5)} → 상한 ${p1(GROWTH_CAP)} 적용`;
    else if (g5 < GROWTH_FLOOR) how = `5년 CAGR ${p1(g5)} → 하한 ${p1(GROWTH_FLOOR)} 적용`;
    else how = "5년 CAGR 그대로";
    const edited = h?.growth == null && g5 != null && Math.abs(applied - Math.min(GROWTH_CAP, Math.max(GROWTH_FLOOR, g5))) > 1e-6;
    const basis = b ? `${b.start_year} ${fmtDps(t, b.start)} → ${b.end_year} ${fmtDps(t, b.end)}` : "-";
    const cells = years.map((y) => {
      const v = (d.div_annual || {})[y], n = (d.div_count || {})[y];
      const partial = y === thisYear;
      return `<td class="${partial ? "muted" : ""}" title="${n ? n + "회 지급" : ""}${partial ? " (올해, 진행 중)" : ""}">${fmtDps(t, v)}</td>`;
    }).join("");
    return `<tr><td><b>${esc(h?.name || t)}</b>${h ? ` <span class="muted">${esc(t.replace(".KS", ""))}</span>` : ""}</td>
      <td>${basis}</td><td>${p1(g5)}</td><td><b>${p1(applied)}</b>${edited ? ' <span class="muted">(직접 수정)</span>' : ""}</td>
      <td class="muted left">${how}</td><td title="${d.price_basis ? `${d.price_basis.start} ${fmtDps(t, d.price_basis.start_price)} → 현재 ${fmtDps(t, d.price_basis.end_price)} (${d.price_basis.years}년)` : ""}">${p1(d.price_cagr)} → <b>${p1(priceG(t))}</b></td>${cells}</tr>`;
  }).join("");
  el.innerHTML = `<tr><th>종목</th><th>기준 (연 주당배당)</th><th>5년 CAGR</th><th>적용값</th><th class="left">산정 방식</th><th>주가 5년 CAGR → 적용</th>
    ${years.map((y) => `<th>${y}${y === thisYear ? "*" : ""}</th>`).join("")}</tr>${rows}`;
}

// 보수적 계산: 배당은 '지금까지의 배당성장률'만큼만 매년 증가 (재투자 효과·잔고 전환 가정 없음)
const conservative = () => $("in-cons")?.checked ?? true;

// 연도별 '쓸 수 있는' 월 현금흐름 (원, 세후): 연금은 수령 나이 전에는 제외, 전환 가정 시 잔고×분배율
function flows(r) {
  const y = r.m / 12, conv = $("in-conv")?.checked, cy = (+$("in-convy")?.value || 0) / 100;
  const age = ageAt(nowYear + y);
  const parts = { direct: r.dNet / 12 };
  let locked = 0;
  for (const ac of S.acc?.accounts || []) {
    const s = r.acc[ac.id]; if (!s) continue;
    const annual = conv && !conservative() ? Math.max(s.dist, s.value * cy) : s.dist;
    const flow = (annual * (1 - accTax(ac, annual, age))) / 12;
    if (ac.withdraw_age && age != null && age < ac.withdraw_age) { parts[ac.id] = 0; locked += flow; }
    else parts[ac.id] = flow;
  }
  const total = Object.values(parts).reduce((a, b) => a + b, 0);
  return { ...parts, total, locked };
}

function renderProjection() {
  const res = simulate(40);
  S.sim = res;
  const accs = S.acc?.accounts || [];
  const show = [0, 1, 3, 5, 10, 20, 30].filter((y) => res[y]);
  $("proj").innerHTML = `<tr><th>시점</th><th>월 배당 (세후)</th><th>연 배당 (세후)</th><th>총 평가액</th></tr>` + show.map((y) => {
    const r = res[y], f = flows(r);
    const accVal = accs.reduce((s, a) => s + (r.acc[a.id]?.value || 0), 0);
    return `<tr><td>${y ? `${y}년 후` : "현재"} <span class="muted">${yearLabel(y)}</span></td>
      <td><b>${krw(f.total)}</b></td><td>${krw(f.total * 12)}</td><td>${krw(r.dValue + accVal)}</td></tr>`;
  }).join("");
  const labels = res.map((r) => `${nowYear + r.m / 12}`);
  const goals = S.acc?.goals_monthly_krw || [1e6, 3e6, 5e6];
  const real = $("in-real")?.checked, infl = S.acc?.inflation ?? 0.025;
  const vals = res.map((r) => Math.round(flows(r).total / (real ? Math.pow(1 + infl, r.m / 12) : 1)));
  const GOAL = [{ c: "#16a34a", w: 2 }, { c: "#c2410c", w: 3.5 }, { c: "#991b1b", w: 4 }, { c: "#111827", w: 4 }];
  const goalSets = goals.map((g, i) => ({
    type: "line", label: `목표 ${man(g)}`, data: labels.map(() => g), borderColor: GOAL[i % GOAL.length].c,
    backgroundColor: GOAL[i % GOAL.length].c, borderDash: [8, 4], borderWidth: GOAL[i % GOAL.length].w, pointRadius: 0, order: -1, pointStyle: "line",
  }));
  // 5년마다 세로 점선 (막대 색은 하나)
  const fiveYearLines = { id: "fiveYearLines", afterDatasetsDraw(c) {
    const { ctx, chartArea: ar, scales: { x } } = c;
    ctx.save(); ctx.strokeStyle = "rgba(100,116,139,.7)"; ctx.lineWidth = 1; ctx.setLineDash([3, 4]);
    ctx.fillStyle = "rgba(100,116,139,.9)"; ctx.font = "11px sans-serif"; ctx.textAlign = "left";
    labels.forEach((l, i) => {
      if (i === 0 || (+l - nowYear) % 5) return;
      const px = (x.getPixelForValue(i - 1) + x.getPixelForValue(i)) / 2;
      ctx.beginPath(); ctx.moveTo(px, ar.top); ctx.lineTo(px, ar.bottom); ctx.stroke();
      ctx.fillText(`${l}`, px + 3, ar.top + 11);
    });
    ctx.restore();
  } };
  chart("c-proj", { type: "bar",
    data: { labels, datasets: [
      { label: `월 배당 (세후${real ? ", 현재가치" : ""})`, data: vals, backgroundColor: "#2563eb", borderRadius: 2, pointStyle: "rect" },
      ...goalSets ] },
    plugins: [fiveYearLines],
    options: {
      scales: { y: { ticks: { callback: (v) => man(v) } } },
      plugins: {
        legend: { labels: { usePointStyle: true, boxWidth: 18, padding: 12 } },
        tooltip: { callbacks: {
          title: (it) => { const y = +it[0].label; const a = ageAt(y); return `${y}년${a != null ? ` (${a}세)` : ""}`; },
          label: (c) => `${c.dataset.label}: ${krw(c.raw)}`,
        } },
      },
    } });
  const p = accs.find((a) => a.withdraw_age);
  $("proj-note").textContent = `${conservative() ? "보수적 계산: 배당은 종목별 지금까지의 배당성장률만큼만 매년 증가, 받은 배당은 재투자하지 않음 · " : ""}막대 = 그 해의 월 배당(세후, 연 배당 ÷ 12)${real ? `, 물가 ${(infl * 100).toFixed(1)}%를 빼 현재가치로 환산` : " · 명목 금액(물가 미반영)"} · 미국주식 + 국내 ETF 계좌 합계` + (p ? ` · ${p.name}은 ${p.withdraw_age}세(${S.acc.birth_year + p.withdraw_age}년)부터 합계에 포함` : "");
}

// ── 목표 달성 진행률 ─────────────────────────────────────
function renderGoals() {
  if (!S.sim) return;
  const goals = S.acc?.goals_monthly_krw || [1e6, 3e6, 5e6], infl = S.acc?.inflation ?? 0.025;
  // 현재 = 지금 실제로 나오는 배당 (전환 가정·수령 제한 없이)
  const s0 = S.sim[0];
  const age0 = ageAt(nowYear);
  const cur = s0.dNet / 12 + (S.acc?.accounts || []).reduce((s, a) => {
    const d = s0.acc[a.id]?.dist || 0;
    return s + (d * (1 - accTax(a, d, age0))) / 12;
  }, 0);
  const eta = (g, real) => { for (const r of S.sim) { const y = r.m / 12; if (flows(r).total >= (real ? g * Math.pow(1 + infl, y) : g)) return y; } return null; };
  $("goal-current").innerHTML = `현재 월 배당 (세후) <b>${krw(cur)}</b>`;
  $("goals").innerHTML = goals.map((g) => {
    const p = Math.min(100, (cur / g) * 100), e = eta(g, false), er = eta(g, true);
    return `<div class="goal"><div class="goal-top"><b>월 ${man(g)}원</b><span>${p.toFixed(1)}%</span></div>
      <div class="bar"><div style="width:${p}%"></div></div>
      <div class="muted">예상 도달 <b>${e == null ? "40년 이내 어려움" : yearLabel(e)}</b>
        · 현재가치 기준 ${er == null ? "40년 이내 어려움" : yearLabel(er)}</div></div>`;
  }).join("");
  const p = (S.acc?.accounts || []).find((a) => a.withdraw_age);
  $("goal-note").textContent = `미국주식 + 연금저축 + ISA 합산, 아래 예측 설정 기준. 현재가치 기준은 물가 ${(infl * 100).toFixed(1)}% 반영.`
    + (p ? ` ${p.name}은 ${p.withdraw_age}세(${S.acc.birth_year + p.withdraw_age}년)부터 수령 가능해 그 전에는 합계에서 뺍니다.` : "")
    + ($("in-conv")?.checked ? " 계좌는 잔고를 배당 ETF로 전환했다고 가정합니다." : "")
    + ` 세금: 미국주식 배당은 원천징수 ${Math.round(tax() * 100)}%를 뗀 금액으로 재투자,`
    + " 연금·ISA 계좌 안 분배금은 과세이연으로 전액 재투자하고 꺼내 쓸 때 연금소득세(5.5~3.3%, 연 1,500만 원 초과 16.5%)·ISA 9.9%를 뺍니다.";
}

// ── 예금 · 적금 · 현금 (사이트에서 편집 → 💾 저장 시 GitHub Actions가 data/assets.yml 에 기록) ──
const INTEREST_TAX = 0.154;
const DEP_TYPES = ["예금", "적금", "CMA", "파킹통장", "현금", "기타"];
const DRAFT_KEY = "dt_deposits_draft";
const ymd = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : "");
const monthsBetween = (a, b) => {
  const x = new Date(a), y = new Date(b);
  return (y.getFullYear() - x.getFullYear()) * 12 + (y.getMonth() - x.getMonth()) + (y.getDate() >= x.getDate() ? 0 : -1);
};
const todayStr = () => new Date().toISOString().slice(0, 10);
const depNetRate = (d) => (+d.rate || 0) * (d.tax_free ? 1 : 1 - INTEREST_TAX);

// 적금(단리, 매월 납입): 만기 원금, 이자, 현재 납입액 계산
function depCalc(d) {
  const rate = +d.rate || 0, taxK = d.tax_free ? 1 : 1 - INTEREST_TAX;
  const mat = ymd(d.maturity), today = todayStr();
  if (d.type === "적금") {
    const m = +d.monthly_krw || 0, start = ymd(d.start);
    if (start && mat) {
      const N = Math.max(0, monthsBetween(start, mat));
      const paidN = Math.min(N, Math.max(0, monthsBetween(start, today) + 1));
      const balance = +d.amount_krw || m * paidN;
      const gross = m * rate * (N * (N + 1) / 2) / 12;
      return { balance, payout: m * N + gross * taxK, interestNet: gross * taxK, note: `${paidN}/${N}회 납입` };
    }
    const n = mat ? Math.max(0, monthsBetween(today, mat)) : 12;
    const balance = +d.amount_krw || 0;
    const gross = balance * rate * n / 12 + m * rate * (n * (n + 1) / 2) / 12;
    return { balance, payout: balance + m * n + gross * taxK, interestNet: gross * taxK, note: mat ? `남은 ${n}회` : "" };
  }
  const balance = +d.amount_krw || 0;
  if (mat) {
    const n = Math.max(0, monthsBetween(today, mat));
    const net = balance * rate * n / 12 * taxK;
    return { balance, payout: balance + net, interestNet: net, note: `${n}개월 남음` };
  }
  return { balance, payout: null, interestNet: balance * rate * taxK, note: "" };
}
const depBalance = (d) => depCalc(d).balance;
const depositInterestGross = () => (S.deps || []).filter((d) => !d.tax_free)
  .reduce((s, d) => s + depBalance(d) * (+d.rate || 0), 0);

function loadDeposits() {
  S.deps = (S.assets?.deposits || []).map((d) => ({ ...d, maturity: ymd(d.maturity), start: ymd(d.start) }));
  try {
    const draft = JSON.parse(localStorage.getItem(DRAFT_KEY) || "null");
    if (draft?.deposits) { S.deps = draft.deposits; S.depDirty = true; }
  } catch {}
}

function depStatus(text) { $("dep-status").textContent = text || (S.depDirty ? "● 저장 안 된 변경사항이 있어요" : ""); }

function depCalcCells(d, cpi) {
  const c = depCalc(d), nr = depNetRate(d), real = nr - cpi;
  return `<td class="c-nr">${pct(nr)}</td>
      <td class="c-real ${real >= 0 ? "ok" : "danger"}">${real >= 0 ? "+" : ""}${(real * 100).toFixed(2)}%p</td>
      <td class="c-pay">${c.payout != null ? `<b>${krw(c.payout)}</b><div class="muted small0">${c.note}</div>` : `${krw(c.interestNet)}<div class="muted small0">연 이자</div>`}</td>`;
}

function renderDepTable(cpi) {
  // 다시 그린 뒤에도 입력 중이던 칸에 커서를 유지
  const ae = document.activeElement, keep = ae?.closest?.("#dep-table tr[data-i]") && ae.dataset.k
    ? { i: ae.closest("tr").dataset.i, k: ae.dataset.k, s: ae.selectionStart, e: ae.selectionEnd } : null;
  const opt = (v) => DEP_TYPES.map((t) => `<option ${t === v ? "selected" : ""}>${t}</option>`).join("");
  const dateAttr = 'type="text" inputmode="numeric" maxlength="10" placeholder="2027-06-30" class="w-date" data-date="1"';
  const rows = S.deps.map((d, i) => {
    const c = depCalc(d), isSav = d.type === "적금";
    return `<tr data-i="${i}">
      <td><button type="button" class="del" data-del="${i}" title="이 줄 삭제">✕</button></td>
      <td><select data-k="type">${opt(d.type || "예금")}</select></td>
      <td><input data-k="name" value="${esc(d.name || "")}" placeholder="이름" class="w-name"></td>
      <td><input data-k="amount_krw" type="number" step="10000" value="${+d.amount_krw || ""}" placeholder="${isSav && c.balance ? Math.round(c.balance) : "0"}" class="w-num"></td>
      <td><input data-k="rate" type="number" step="0.01" value="${d.rate ? +(d.rate * 100).toFixed(3) : ""}" placeholder="0" class="w-pct"></td>
      <td>${isSav ? `<input data-k="monthly_krw" type="number" step="10000" value="${+d.monthly_krw || ""}" placeholder="월 납입" class="w-num">` : '<span class="muted">-</span>'}</td>
      <td>${isSav ? `<input data-k="start" ${dateAttr} value="${ymd(d.start)}">` : '<span class="muted">-</span>'}</td>
      <td><input data-k="maturity" ${dateAttr} value="${ymd(d.maturity)}"></td>
      <td><input data-k="tax_free" type="checkbox" ${d.tax_free ? "checked" : ""} title="비과세"></td>
      ${depCalcCells(d, cpi)}</tr>`;
  });
  $("dep-table").innerHTML = `<tr><th></th><th>유형</th><th>이름</th><th>현재 잔액</th><th>연 이자율 %</th><th>월 납입액</th><th>가입일</th><th>만기일</th><th>비과세</th>
    <th>세후 금리</th><th>실질 금리</th><th>만기 예상 수령 (세후)</th></tr>`
    + (rows.length ? rows.join("") : `<tr><td colspan="12" class="muted">아래 ＋ 버튼으로 예금·적금을 추가하세요.</td></tr>`);
  if (keep) {
    const el = document.querySelector(`#dep-table tr[data-i="${keep.i}"] [data-k="${keep.k}"]`);
    if (el) { el.focus({ preventScroll: true }); try { if (keep.s != null) el.setSelectionRange(keep.s, keep.e); } catch {} }
  }
  updateDepTotals();
}
function updateDepTotals() {
  const total = S.deps.reduce((s, d) => s + depBalance(d), 0);
  const monthly = S.deps.filter((d) => d.type === "적금").reduce((s, d) => s + (+d.monthly_krw || 0), 0);
  $("dep-total").innerHTML = `합계 <b>${krw(total)}</b>${monthly ? ` · 적금 월 납입 <b>${krw(monthly)}</b>` : ""}`;
}

function onDepEdit(ev) {
  const tr = ev.target.closest("tr[data-i]"); if (!tr) return;
  const d = S.deps[+tr.dataset.i], k = ev.target.dataset.k; if (!k) return;
  let v = ev.target.type === "checkbox" ? ev.target.checked : ev.target.value;
  if (k === "rate") v = v === "" ? 0 : +v / 100;
  else if (["amount_krw", "monthly_krw"].includes(k)) v = v === "" ? 0 : +v;
  // 날짜: YYYY-MM-DD 형식의 실제 날짜만 반영 (비우면 삭제)
  if (k === "start" || k === "maturity") {
    const ok = !v || (/^(19|20|21)\d{2}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(v)) && new Date(v).toISOString().slice(0, 10) === v);
    ev.target.classList.toggle("bad", !ok);
    if (!ok) return;
  }
  d[k] = v;
  if (k === "type") {
    if (v !== "적금") { delete d.monthly_krw; delete d.start; }
    else { d.start = d.start || todayStr(); }
    markDirty(true);
    return;
  }
  markDirty(false, +tr.dataset.i);
}
// rebuild=true: 표 전체를 다시 그림(행 추가·삭제·유형 변경). false: 입력칸은 그대로 두고 계산 칸·합계·지표만 갱신
function markDirty(rebuild = true, row = null) {
  S.depDirty = true;
  try { localStorage.setItem(DRAFT_KEY, JSON.stringify({ deposits: S.deps, at: Date.now() })); } catch {}
  clearTimeout(S.depTimer);
  S.depTimer = setTimeout(() => {
    S.depKeepTable = !rebuild;
    renderAssets();
    S.depKeepTable = false;
    if (!rebuild && row != null) {
      const tr = document.querySelector(`#dep-table tr[data-i="${row}"]`);
      const cpi = +(S.assets?.benchmark?.cpi) || 0;
      if (tr) {
        tr.querySelectorAll(".c-nr,.c-real,.c-pay").forEach((td) => td.remove());
        tr.insertAdjacentHTML("beforeend", depCalcCells(S.deps[row], cpi));
        const amt = tr.querySelector('[data-k="amount_krw"]'), c = depCalc(S.deps[row]);
        if (amt && S.deps[row].type === "적금") amt.placeholder = c.balance ? Math.round(c.balance) : "0";
      }
    }
  }, 0);
}

async function saveDeposits() {
  if (!getPw()) { S.afterPw = saveDeposits; showGate("저장하려면 비밀번호를 다시 입력하세요"); return; }
  const btn = $("dep-save"); btn.disabled = true;
  const payload = JSON.stringify(S.deps.map((d) => {
    const o = { type: d.type || "예금", name: d.name || d.type || "예금", amount_krw: +d.amount_krw || 0, rate: +d.rate || 0 };
    if (o.type === "적금") { o.monthly_krw = +d.monthly_krw || 0; if (d.start) o.start = d.start; }
    if (d.maturity) o.maturity = d.maturity;
    if (d.tax_free) o.tax_free = true;
    return o;
  }));
  try {
    const started = new Date(Date.now() - 5000).toISOString().slice(0, 19);
    depStatus("저장 요청 중…");
    await runWorkflow("save-assets.yml", { deposits: payload });
    let run = null;
    for (let i = 0; i < 60; i++) {
      await sleep(4000);
      run = (await workflowRuns("save-assets.yml")).find((r) => r.created_at >= started) || null;
      depStatus(!run ? "저장 대기 중…" : run.status === "completed" ? "사이트에 반영 중…" : "저장 중…");
      if (run?.status === "completed") break;
    }
    if (!run || run.conclusion !== "success") throw new Error("저장 실패 — 입력값을 확인하거나 GitHub Actions 로그를 보세요");
    S.depDirty = false;
    try { localStorage.removeItem(DRAFT_KEY); } catch {}
    depStatus("✅ 저장 완료 — 모든 기기에 1~2분 안에 반영돼요");
    setTimeout(() => depStatus(), 6000);
  } catch (e) {
    depStatus("⚠️ " + e.message + " (이 기기에는 임시 저장돼 있어요)");
    if (e.auth) { setPw(null); S.afterPw = saveDeposits; showGate("비밀번호가 바뀌었어요. 다시 입력하면 바로 저장돼요"); }
  } finally { btn.disabled = false; }
}

function bindDepTable() {
  const t = $("dep-table");
  t.addEventListener("change", onDepEdit);
  // 날짜 칸: 숫자만 입력하면 2027-06-30 형식으로 자동 변환
  t.addEventListener("input", (ev) => {
    if (!ev.target.dataset?.date) return;
    const dgt = ev.target.value.replace(/\D/g, "").slice(0, 8);
    ev.target.value = dgt.length > 6 ? `${dgt.slice(0, 4)}-${dgt.slice(4, 6)}-${dgt.slice(6)}` : dgt.length > 4 ? `${dgt.slice(0, 4)}-${dgt.slice(4)}` : dgt;
  });
  t.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-del]"); if (!btn) return;
    const d = S.deps[+btn.dataset.del];
    if (!confirm(`'${d?.name || d?.type || "이 줄"}'을(를) 삭제할까요? (💾 저장을 눌러야 최종 반영)`)) return;
    S.deps.splice(+btn.dataset.del, 1); markDirty(true);
  });
  $("dep-add").addEventListener("click", () => { S.deps.push({ type: "예금", name: "", amount_krw: 0, rate: 0 }); markDirty(); });
  $("dep-add-sav").addEventListener("click", () => {
    S.deps.push({ type: "적금", name: "", amount_krw: 0, rate: 0, monthly_krw: 0, start: todayStr(), maturity: "" }); markDirty();
  });
  $("dep-save").addEventListener("click", saveDeposits);
  $("dep-undo").addEventListener("click", () => {
    try { localStorage.removeItem(DRAFT_KEY); } catch {}
    S.depDirty = false; S.assets && (S.deps = null); loadDeposits(); renderAssets();
  });
}

// ── 자산 현황 · 물가 방어 (기준금리 + 2%p) ───────────────────
function renderAssets() {
  const sec = $("assets-section");
  if (!S.assets || !S.market) { sec.hidden = true; return; }
  const F = fx(), T = tax();
  const bm = S.assets.benchmark || {}, cpi = +bm.cpi || 0, target = (+bm.base_rate || 0) + +(bm.spread ?? 0.02);
  // 자산별: 금액, 세후 현금흐름, 성장률
  const parts = [];
  for (const h of S.cfg.holdings) {
    const d = mk(h.ticker), v = h.shares * (d.price || 0) * F;
    if (v) parts.push({ cat: 'us', v, cost: h.shares * (+h.avg_cost || 0) * F, cash: h.shares * (d.dps_forward || 0) * (1 - T) * F, g: S.growth[h.ticker] ?? 0, pg: priceG(h.ticker), div: true });
  }
  for (const a of S.acc?.accounts || []) for (const h of a.holdings) {
    const v = (+h.shares || 0) * accPrice(h);
    if (v) parts.push({ cat: 'acc', v, cost: (+h.shares || 0) * (+h.avg_cost || 0), cash: (+h.shares || 0) * dpsOf(h.ticker), g: S.growth[h.ticker] ?? 0, pg: priceG(h.ticker), div: true });
  }
  const deps = S.deps || [];
  for (const d of deps) { const v = depBalance(d); if (v) parts.push({ cat: 'dep', v, cash: v * depNetRate(d), g: 0, div: false }); }
  const sum = (f, xs = parts) => xs.reduce((s, p) => s + f(p), 0);
  const total = sum((p) => p.v), cash = sum((p) => p.cash);
  const divs = parts.filter((p) => p.div), divCash = sum((p) => p.cash, divs);
  const byCat = (c) => sum((p) => p.v, parts.filter((p) => p.cat === c));
  const usV = byCat("us"), accV = byCat("acc"), depV = byCat("dep");
  const cashYield = total ? cash / total : 0;
  const divGrowth = divCash ? sum((p) => p.cash * p.g, divs) / divCash : 0;
  const divYield = total ? divCash / total : 0;   // 배당금만 (예금 이자·주가 상승 제외)
  const priceUp = sum((p) => p.v * (p.pg || 0));            // 1년 주가 상승 기대액 (최근 5년 주가 CAGR, 상한 10%)
  const expTotal = total ? (cash + priceUp) / total : 0;     // 세후 배당·이자 + 주가 상승
  // 실제 수익률(매수 이후): 평가손익 + 지금까지 받은 배당 ÷ 매입원금
  const stocks = parts.filter((p) => p.div && p.cost > 0);
  const costSum = sum((p) => p.cost, stocks), gain = sum((p) => p.v - p.cost, stocks);
  const received = (S.records || []).map(normRecord).reduce((s_, r) => s_ + r.krw, 0);
  const actualRet = costSum ? (gain + received) / costSum : 0;

  if (S.depKeepTable) updateDepTotals(); else renderDepTable(cpi);
  depStatus();

  // 상단 카드: 총 자산 = 주식(미국 + 연금·ISA) + 현금(예금·적금·비상금)
  const stockV = usV + accV;
  $("k-total").textContent = krw(total);
  $("k-total-sub").innerHTML = `주식 ${krw(stockV)} (${total ? ((stockV / total) * 100).toFixed(0) : 0}%) · 현금 ${krw(depV)} (${total ? ((depV / total) * 100).toFixed(0) : 0}%)`;
  $("k-value").textContent = krw(stockV);

  // 자산 구성
  $("asset-mix").innerHTML = [[usAccountName(), usV], ["국내 계좌 (ETF·금현물)", accV], ["현금 (예금·적금·비상금)", depV]].map(([n, v], i) =>
    `<div><span class="dot" style="background:${COLORS[i]}"></span>${n} <b>${krw(v)}</b> <span class="muted">${total ? ((v / total) * 100).toFixed(1) : 0}%</span></div>`).join("")
    + `<div>총 자산 <b>${krw(total)}</b></div>`;

  const sign = (x) => (x >= 0 ? "+" : "");
  const vs = (val, bench, label) => {
    const ok = val >= bench;
    return `<div class="vs ${ok ? "ok" : "danger"}">${ok ? "✅" : "❌"} ${label} ${(bench * 100).toFixed(2)}% ${ok ? "이상" : "미만"} <span class="muted">(${sign(val - bench)}${((val - bench) * 100).toFixed(2)}%p)</span></div>`;
  };
  const card = (title, val, checks, desc) => {
    const pass = checks.every(([b]) => val >= b);
    return `<div class="infl-card ${pass ? "pass" : "fail"}"><div class="muted">${title}</div>
      <div class="infl-val">${(val * 100).toFixed(2)}%</div>
      ${checks.map(([b, l]) => vs(val, b, l)).join("")}
      <div class="infl-desc">${desc}</div></div>`;
  };
  // 연도별 목표 총자산 표(연간 결산 아래)에 쓰는 값
  S.goalK = { total, target, cpi, expTotal, divYield,
    yearlyAdd: 12 * ((S.acc?.accounts || []).reduce((s_, a) => s_ + accMonthly(a), 0)
      + (S.deps || []).filter((d) => d.type === "적금").reduce((s_, d) => s_ + (+d.monthly_krw || 0), 0)) };
  const cashRate = depV ? sum((p) => p.cash, parts.filter((p) => p.cat === "dep")) / depV : 0;
  $("infl-cards").innerHTML =
    card("총 자산 기대 수익률 (배당 + 주가)", expTotal, [[target, "기준금리+2%p"], [cpi, "물가상승률"]],
      `세후 배당·이자 ${krw(cash)} + 주가 상승 ${krw(priceUp)} = 1년에 약 <b>${krw(total * expTotal)}</b> 늘어날 것으로 예상돼요.
       기준금리+2%p를 지키려면 <b>${krw(total * target)}</b>, 물가만 따라가려면 ${krw(total * cpi)}가 필요해요.`)
    + `<div class="infl-card ${actualRet >= 0 ? "pass" : "fail"}"><div class="muted">주식 실제 수익률 (매수 이후 누적)</div>
      <div class="infl-val">${sign(actualRet)}${(actualRet * 100).toFixed(2)}%</div>
      <div class="vs ${gain >= 0 ? "ok" : "danger"}">평가손익 ${sign(gain)}${krw(gain)}</div>
      <div class="vs ok">받은 배당 +${krw(received)}</div>
      <div class="infl-desc">매입원금 ${krw(costSum)} 기준. 기간이 쌓인 누적값이라 연 수익률(기준금리+2%p)과 바로 비교하진 않아요. 미국주식 원금은 현재 환율로 환산해요.</div></div>`
    + card("배당금만으로 (이자·주가 제외)", divYield, [[target, "기준금리+2%p"], [cpi, "물가상승률"]],
      `1년 세후 배당 <b>${krw(divCash)}</b> ÷ 총 자산이에요. 배당만으로 기준금리+2%p(${krw(total * target)})를 채우려면
       1년에 <b>${krw(Math.max(0, total * target - divCash))}</b>(월 ${krw(Math.max(0, total * target - divCash) / 12)})가 더 필요하고,
       물가만 따라가려면 ${divCash >= total * cpi ? "이미 충분해요" : `${krw(total * cpi - divCash)} 더 필요해요`}.`)
    + card("총 자산 현금흐름 수익률", cashYield, [[cpi, "물가상승률"]],
      `1년에 들어오는 세후 배당·이자 <b>${krw(cash)}</b> ÷ 총 자산이에요. 물가보다 높으면 원금을 안 쓰고도 물가만큼 쓸 수 있어요.`)
    + card("배당 성장률", divGrowth, [[cpi, "물가상승률"]],
      "배당금이 매년 늘어나는 속도예요. 물가보다 빠르면 배당의 <b>구매력이 커져요</b>.");
  $("infl-sub").innerHTML = depV ? `현금 ${krw(depV)}의 세후 수익률은 <b>${pct(cashRate)}</b> — 물가 대비
    <span class="${cashRate >= cpi ? "ok" : "danger"}">${sign(cashRate - cpi)}${((cashRate - cpi) * 100).toFixed(2)}%p</span>
    (현금 비중이 커질수록 총 자산 수익률이 낮아져요)` : "";
  $("infl-note").textContent = `평가 기준: 주가는 마지막 거래일 종가(시세 ${S.market?.updated ? new Date(S.market.updated).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "-"} 수집), 환율은 ${S.fxDate || "-"} ${fx().toLocaleString("ko-KR")}원, 시세 없는 금현물은 국제 금값 환산. `
    + `기준값: 기준금리 ${(bm.base_rate * 100).toFixed(2)}%, 소비자물가 ${(cpi * 100).toFixed(1)}% (${ymd(bm.updated) || "-"} 기준, data/assets.yml). `
    + "총 자산 = 주식(미국주식 + 국내 ETF·금현물 계좌) + 현금(예금·적금·비상금). 기대 수익률은 세후 배당·이자 + 주가 상승(종목별 최근 5년 주가 연평균, 보수적으로 −5%~10% 범위로 제한), 현금은 이자만. 배당 성장률은 '종목별 연 배당성장률' 설정의 배당금 가중 평균."
    + (depV ? "" : " 예금이 0원이라 주식만 기준으로 계산됐어요.");
}

// ── 금융소득종합과세 (일반계좌 이자·배당 세전 연 2천만 원) ─────────
const FIN_LIMIT = 20000000, FIN_WARN = 15000000;
const accById = (id) => (S.acc?.accounts || []).find((a) => a.id === id);
function grossKrw(r) {
  if (r.account) {
    const a = accById(r.account);
    if (a && !a.taxable) return 0;                       // 연금·ISA 안 분배금은 금융소득종합과세 제외
    if (a?.taxable) {  // 일반계좌 국내 ETF 분배금: 알림의 세전 금액, 없으면 세후 ÷ (1 - 원천징수율)
      const g = /세전\s*([\d.]+)/.exec(r.memo || "");
      return g ? +g[1] : (+r.amount || 0) / (1 - (a.div_tax ?? DOMESTIC_DIV_TAX));
    }
  }
  const n = normRecord(r);
  const m = /세전\s*([\d.]+)/.exec(r.memo || "");
  if (n.currency === "USD") return (m ? +m[1] : n.amount / (1 - tax())) * n.rate;
  return n.amount / (1 - tax()); // 원화 기록은 세후 금액 (2026-12 세전→세후 변환 완료)
}
function renderFinTax() {
  const F = fx(), year = String(nowYear), mon = new Date().getMonth() + 1;
  const recs = S.records.filter((r) => r.date.startsWith(year));
  const other = (S.acc?.other_financial_income_krw || 0) + depositInterestGross();
  const ytd = recs.reduce((s, r) => s + grossKrw(r), 0) + other;
  let rest = 0;
  for (const h of S.cfg.holdings) {
    const months = payMonths(h.ticker), per = months.length ? h.shares * (mk(h.ticker).dps_forward || 0) / months.length * F : 0;
    for (const mm of months) {
      if (mm < mon) continue;
      if (mm === mon && recs.some((r) => r.ticker === h.ticker && +r.date.slice(5, 7) === mon)) continue;
      rest += per;
    }
  }
  for (const a of (S.acc?.accounts || []).filter((x) => x.taxable)) for (const h of a.holdings) {
    const months = mk(h.ticker).pay_months?.length ? mk(h.ticker).pay_months : [];
    const per = months.length ? (+h.shares || 0) * dpsOf(h.ticker) / months.length : 0;
    for (const mm of months) {
      if (mm < mon) continue;
      if (mm === mon && recs.some((r) => r.account === a.id && +r.date.slice(5, 7) === mon)) continue;
      rest += per;
    }
  }
  const est = ytd + rest, p = Math.min(100, (est / FIN_LIMIT) * 100), pY = Math.min(100, (ytd / FIN_LIMIT) * 100);
  const level = est >= FIN_LIMIT ? "danger" : est >= FIN_WARN ? "warn" : "ok";
  // 미래: 미국주식 세전 배당 + 기타 금융소득이 처음 1,500만/2,000만을 넘는 해
  const first = (lim) => { for (const r of S.sim || []) if (r.dGross + (r.tGross || 0) + other >= lim) return r.m / 12; return null; };
  const y15 = first(FIN_WARN), y20 = first(FIN_LIMIT);
  $("fin").innerHTML = `
    <div class="goal-top"><b>${year}년 금융소득 (세전)</b><span class="${level}">${level === "danger" ? "⛔ 2천만 원 초과 예상" : level === "warn" ? "⚠️ 1,500만 원 초과 — 주의" : "✅ 여유"}</span></div>
    <div class="bar fin"><div class="ytd" style="width:${pY}%"></div><div class="rest" style="width:${p - pY}%"></div><i style="left:75%"></i></div>
    <div class="fin-nums"><span>받은 금액 <b>${krw(ytd)}</b></span><span>남은 예상 <b>${krw(rest)}</b></span>
      <span>올해 합계 예상 <b>${krw(est)}</b> / 2,000만 (${((est / FIN_LIMIT) * 100).toFixed(1)}%)</span></div>
    <div class="fin-future">
      <div><span class="muted">1,500만 원 넘는 해 (주의)</span><b>${y15 == null ? "40년 이내 없음" : y15 === 0 ? "올해" : yearLabel(y15)}</b></div>
      <div><span class="muted">2,000만 원 넘는 해 (종합과세)</span><b>${y20 == null ? "40년 이내 없음" : y20 === 0 ? "올해" : yearLabel(y20)}</b></div>
    </div>`;
}

// ── 실제 수령 배당 ─────────────────────────────────────
// 원화(KRW)로 받은 건은 그대로, 달러(USD)로 받은 건은 수령일 환율(data/fx.json)로 원화 환산
function fxOn(date) {
  const keys = S.fxKeys;
  if (!keys.length) return { rate: fx(), exact: false };
  let lo = 0, hi = keys.length - 1, best = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= date) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  if (best < 0) return { rate: fx(), exact: false };
  return { rate: S.fxRates[keys[best]], exact: true };
}

function normRecord(r) {
  // 예전 형식(amount_usd)도 읽기
  const currency = (r.currency || (r.amount_usd ? "USD" : "KRW")).toUpperCase();
  const amount = +(r.amount || r.amount_usd || 0);
  if (currency === "USD") {
    const f = fxOn(r.date);
    return { ...r, currency, amount, krw: amount * f.rate, rate: f.rate, exactFx: f.exact };
  }
  return { ...r, currency, amount, krw: amount };
}

function renderRecords() {
  const rec = S.records.map(normRecord).sort((a, b) => b.date.localeCompare(a.date));
  const totalKrw = rec.reduce((s, r) => s + r.krw, 0);
  const krwOnly = rec.filter((r) => r.currency === "KRW").reduce((s, r) => s + r.amount, 0);
  const usdOnly = rec.filter((r) => r.currency === "USD").reduce((s, r) => s + r.amount, 0);
  $("k-received").textContent = krw(totalKrw);
  if ($("records-sum")) $("records-sum").textContent = `${rec.length}건 · ${krw(totalKrw)} (펼치기 ▾)`;
  $("k-received-n").textContent = `${rec.length}건` + (krwOnly ? ` · 원화 ${krw(krwOnly)}` : "") + (usdOnly ? ` · 달러 ${usd(usdOnly)}` : "");
  $("records").innerHTML = rec.length
    ? `<tr><th>날짜</th><th>계좌</th><th>종목</th><th>받은 금액</th><th>원화 환산</th><th>적용 환율</th><th>재매수</th><th>수량</th><th>매수가</th><th>메모</th></tr>` +
      rec.map((r) => `<tr><td>${esc(r.date)}</td><td class="muted">${esc(accById(r.account)?.name || usAccountName())}</td><td>${esc(r.ticker)}</td>
        <td>${r.currency === "USD" ? usd(r.amount) : krw(r.amount)}</td>
        <td>${krw(r.krw)}</td>
        <td>${r.currency === "USD" ? r.rate.toLocaleString("ko-KR", { maximumFractionDigits: 2 }) + (r.exactFx ? "" : " (고정)") : "-"}</td>
        <td>${esc(r.reinvest_ticker)}</td><td>${esc(r.shares_bought)}</td>
        <td>${r.price_usd ? usd(+r.price_usd) : ""}</td><td>${esc(r.memo)}</td></tr>`).join("")
    : `<tr><td class="muted">아직 기록이 없습니다.</td></tr>`;

  const empty = !rec.length;
  $("actual-empty").hidden = !empty;
  $("c-actual").parentElement.hidden = empty;
  if (empty) return;
  // 연도별 1~12월 막대 + 전년 같은 달(연한 색) 비교. 기본은 올해
  const years = [...new Set(rec.map((r) => +r.date.slice(0, 4)))];
  if (!years.includes(nowYear)) years.push(nowYear);
  years.sort();
  const y = S.actualYear && years.includes(S.actualYear) ? S.actualYear : nowYear;
  const byMonth = (yy) => Array.from({ length: 12 }, (_, i) => {
    const m = `${yy}-${String(i + 1).padStart(2, "0")}`;
    return Math.round(rec.filter((r) => r.date.startsWith(m)).reduce((s_, r) => s_ + r.krw, 0));
  });
  const cur = byMonth(y), prev = byMonth(y - 1), hasPrev = prev.some((v) => v);
  const sumC = cur.reduce((a, b) => a + b, 0), upto = y === nowYear ? new Date().getMonth() + 1 : 12;
  const sumP = prev.reduce((a, b) => a + b, 0), sumPto = prev.slice(0, upto).reduce((a, b) => a + b, 0);
  $("actual-years").innerHTML = years.map((yy) => `<button type="button" data-y="${yy}" class="${yy === y ? "on" : ""}">${yy}</button>`).join("");
  $("actual-years").querySelectorAll("button").forEach((b) => b.onclick = () => { S.actualYear = +b.dataset.y; renderRecords(); });
  const diff = sumPto ? ((sumC / sumPto - 1) * 100) : null;
  $("actual-sum").innerHTML = `${y}년 합계 <b>${krw(sumC)}</b>` +
    (hasPrev ? ` · ${y - 1}년 ${y === nowYear ? `같은 기간(${upto === 1 ? "1월" : `1~${upto}월`}) ${krw(sumPto)}` : krw(sumP)}` +
      (diff != null && sumC ? ` (<span class="${diff >= 0 ? "up" : "down"}">${diff >= 0 ? "+" : ""}${diff.toFixed(1)}%</span>)` : "") : "") +
    (y === nowYear && !sumC ? ` — 올해 첫 배당을 기다리는 중이에요` : "");
  const datasets = [{ label: `${y}년`, data: cur, backgroundColor: COLORS[1] }];
  if (hasPrev) datasets.unshift({ label: `${y - 1}년`, data: prev, backgroundColor: "rgba(22,163,74,0.22)" });
  chart("c-actual", { type: "bar",
    data: { labels: Array.from({ length: 12 }, (_, i) => `${i + 1}월`), datasets },
    options: { plugins: { legend: { display: hasPrev, labels: { boxWidth: 12 } }, tooltip: { callbacks: { label: (c) => `${c.dataset.label} ${krw(c.raw)}` } } },
      scales: { y: { beginAtZero: true, ticks: { callback: (v) => (v / 10000).toLocaleString() + "만" } } } } });
}

// ── 시세 신선도 + 수동 업데이트 ─────────────────────────
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const REPO = (() => {
  const m = location.hostname.match(/^([^.]+)\.github\.io$/), r = location.pathname.split("/").filter(Boolean)[0];
  return m && r ? `${m[1]}/${r}` : "sungjun-kang/Stocks";
})();
// 저장·시세 업데이트는 Cloudflare Worker가 비밀번호를 확인한 뒤 GitHub Actions를 실행 (토큰은 Worker 안에만 있음)
const WORKER = "https://dividend-bot.starstar96.workers.dev";
const PW_KEY = "dt_site_pw";
const getPw = () => { try { return localStorage.getItem(PW_KEY); } catch { return null; } };
const setPw = (v) => { try { v ? localStorage.setItem(PW_KEY, v) : localStorage.removeItem(PW_KEY); localStorage.removeItem("dt_gh_token"); } catch {} };
async function runWorkflow(workflow, inputs) {
  const r = await fetch(`${WORKER}/api/dispatch`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: getPw(), workflow, inputs }) });
  const d = await r.json().catch(() => ({}));
  if (r.status === 401) { const e = new Error(d.error || "비밀번호가 틀렸어요"); e.auth = true; throw e; }
  if (!r.ok) throw new Error(d.error || `서버 오류 ${r.status}`);
}
async function workflowRuns(workflow) {
  const r = await fetch(`${WORKER}/api/runs?workflow=${workflow}`);
  if (!r.ok) throw new Error(`상태 확인 실패 ${r.status}`);
  return (await r.json()).runs;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function usMarketOpen(now = new Date()) {
  // 뉴욕 시간 기준 평일 09:30~16:00 (공휴일은 고려하지 않음)
  const ny = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
  const d = ny.getDay(), mins = ny.getHours() * 60 + ny.getMinutes();
  return d >= 1 && d <= 5 && mins >= 570 && mins < 960;
}

function ago(iso) {
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  if (m < 1) return "방금";
  if (m < 60) return `${m}분 전`;
  if (m < 1440) return `${Math.floor(m / 60)}시간 전`;
  return `${Math.floor(m / 1440)}일 전`;
}

function renderUpdated() {
  if (!S.market) return;
  const t = new Date(S.market.updated);
  const open = usMarketOpen();
  const staleMin = (Date.now() - t) / 60000;
  const stale = open ? staleMin > 90 : staleMin > 60 * 30;
  $("updated").innerHTML = `시세 ${t.toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}
    (<span class="${stale ? "stale" : ""}">${ago(S.market.updated)}</span>) · 미국장 ${open ? "🟢 열림" : "⚪ 닫힘"}`;
}

async function reloadMarket() {
  S.market = JSON.parse(await load("data/market.json"));
  try { S.fxRates = JSON.parse(await load("data/fx.json")); S.fxKeys = Object.keys(S.fxRates).sort(); } catch {}
  renderUpdated();
  renderAll();
}


async function manualRefresh() {
  if (!getPw()) { S.afterPw = manualRefresh; showGate("비밀번호를 다시 입력하세요"); return; }
  const btn = $("btn-refresh"), st = $("refresh-status");
  const before = S.market?.updated;
  btn.disabled = true;
  try {
    const started = new Date(Date.now() - 5000).toISOString();
    st.textContent = "업데이트 요청 중…";
    await runWorkflow("update.yml");
    // 실행 완료 대기 (최대 6분)
    let run = null;
    for (let i = 0; i < 72; i++) {
      await sleep(5000);
      run = (await workflowRuns("update.yml")).find((r) => r.created_at >= started.slice(0, 19)) || null;
      st.textContent = !run ? "실행 대기 중…" : run.status === "completed" ? "시세 반영 중…" : "시세 받는 중…";
      if (run && run.status === "completed") break;
    }
    if (!run || run.conclusion !== "success") throw new Error("업데이트 실패 — GitHub Actions 로그를 확인하세요");
    // 사이트 반영 대기 (GitHub Pages 배포, 최대 3분)
    for (let i = 0; i < 36; i++) {
      await sleep(5000);
      try {
        const m = JSON.parse(await load("data/market.json"));
        if (m.updated !== before) { await reloadMarket(); st.textContent = "✅ 업데이트 완료"; setTimeout(() => (st.textContent = ""), 5000); return; }
      } catch {}
    }
    st.textContent = "완료 — 사이트 반영이 늦어지고 있어요. 잠시 후 새로고침하세요.";
  } catch (e) {
    st.textContent = "⚠️ " + e.message;
    if (e.auth) { setPw(null); S.afterPw = manualRefresh; showGate("비밀번호가 바뀌었어요. 다시 입력하세요"); }
  } finally {
    btn.disabled = false;
  }
}

$("btn-refresh").addEventListener("click", manualRefresh);

// 페이지를 열어둔 동안 5분마다 최신 데이터 확인
setInterval(() => { if (!document.hidden && S.market) reloadMarket().catch(() => {}); else renderUpdated(); }, 5 * 60 * 1000);

// ── 입장 비밀번호: 처음 한 번 확인하면 이 브라우저가 기억. 저장·업데이트도 같은 비밀번호로 자동 확인 ──
async function checkPw(pw) {
  const r = await fetch(`${WORKER}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: pw }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `서버 오류 ${r.status}`);
}
function showGate(msg) {
  document.body.classList.add("locked");
  $("gate").hidden = false; $("gate-msg").textContent = msg || ""; $("gate-input").focus();
}
$("gate").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const pw = $("gate-input").value; if (!pw) return;
  $("gate-btn").disabled = true; $("gate-msg").textContent = "확인 중…";
  try {
    await checkPw(pw);
    setPw(pw); $("gate-input").value = "";
    $("gate").hidden = true; document.body.classList.remove("locked");
    if (!S.started) start();
    if (S.afterPw) { const f = S.afterPw; S.afterPw = null; setTimeout(f, 0); }
  } catch (e) { $("gate-msg").textContent = "⚠️ " + e.message; }
  finally { $("gate-btn").disabled = false; }
});
function start() {
  S.started = true;
  init().catch((e) => {
    $("notice").hidden = false;
    $("notice").textContent = "데이터를 불러오지 못했습니다: " + e.message;
  });
}
if (getPw()) start(); else showGate();


// ── 연간 결산: 월말 스냅샷(data/snapshots.csv, 매 업데이트 때 자동 기록) 두 시점 비교 ──
function settleBetween(a, b) {
  const n = (r, k) => +r[k] || 0, fxm = (n(a, "fx") + n(b, "fx")) / 2;
  const usRet = n(b, "us_krw") - n(a, "us_krw") - (n(b, "us_cost_usd") - n(a, "us_cost_usd")) * fxm;
  const accRet = n(b, "acc_krw") - n(a, "acc_krw") - (n(b, "acc_cost_krw") - n(a, "acc_cost_krw"));
  const div = n(b, "div_cum_krw") - n(a, "div_cum_krw"), int = n(b, "dep_int_cum_krw") - n(a, "dep_int_cum_krw");
  const real = n(b, "realized_cum_krw") - n(a, "realized_cum_krw");
  const price = usRet + accRet + real, income = div + int, ret = price + income;
  const start = n(a, "total_krw"), end = n(b, "total_krw");
  const added = end - start - (ret - int);                 // 예금 이자는 잔액에 아직 안 붙어 있어 제외
  const base = start + added / 2;                          // 중간에 넣은 돈은 절반 기간만 굴렀다고 봄
  return { start, end, added, price, income, ret, rate: base > 0 ? ret / base : 0 };
}

function renderSettle() {
  const el = $("settle"); if (!el) return;
  const rows = (S.snaps || []).filter((r) => r.month).sort((a, b) => a.month.localeCompare(b.month));
  if (!rows.length) { $("settle-section").hidden = true; return; }
  const byM = Object.fromEntries(rows.map((r) => [r.month, r]));
  const first = rows[0], last = rows[rows.length - 1];
  const sgn = (x) => (x >= 0 ? "+" : "−") + krw(Math.abs(x));
  const mark = (rate, b) => (b ? `${rate >= b ? "✅" : "❌"} <span class="muted">${(b * 100).toFixed(2)}%</span>` : "-");
  const years = [...new Set(rows.map((r) => +r.month.slice(0, 4)))];
  const out = [];
  for (const y of years) {
    const a = byM[`${y - 1}-12`];
    let b = byM[`${y}-12`] || (last.month.startsWith(String(y)) ? last : null);
    if (!a || !b) continue;
    const s = settleBetween(a, b), done = b.month === `${y}-12`;
    // 진행 중인 해는 지난 날짜만큼만 목표를 나눠서 비교 (예: 3월 말이면 연 목표의 약 1/4)
    const frac = done ? 1 : Math.max(1, (new Date(b.date) - new Date(`${y - 1}-12-31`)) / 864e5) / 365;
    b = { ...b, target: +b.target * frac, cpi: +b.cpi * frac };
    out.push(`<tr><td><b>${y}년</b>${done ? "" : ` <span class="muted">(${b.date}까지 진행 중)</span>`}</td>
      <td>${krw(s.start)}</td><td>${krw(s.end)}</td><td>${sgn(s.added)}</td>
      <td>${sgn(s.income)}</td><td>${sgn(s.price)}</td><td><b>${sgn(s.ret)}</b></td>
      <td><b class="${s.rate >= +b.target ? "ok" : "danger"}">${(s.rate * 100).toFixed(2)}%</b></td>
      <td>${mark(s.rate, +b.target)}</td><td>${mark(s.rate, +b.cpi)}</td></tr>`);
  }
  el.innerHTML = `<tr><th>연도</th><th>연초 총자산</th><th>연말 총자산</th><th>새로 넣은 돈</th><th>배당·이자</th><th>주가·환율</th><th>순수익</th><th>수익률</th><th>기준금리+2%p</th><th>물가</th></tr>`
    + (out.join("") || `<tr><td colspan="10" class="muted">출발점 ${first.month} 총자산 <b>${krw(+first.total_krw)}</b> 기록됨 —
      ${+first.month.slice(0, 4) + 1}년 1월부터 진행 중인 결산이 보이고, ${+first.month.slice(0, 4) + 1}년 12월 31일에 첫 확정 결산이 나와요.</td></tr>`);
  renderGoalPath(rows, byM);
  const hist = rows.slice(-13).map((r) => `${r.month} ${krw(+r.total_krw)}`).join(" · ");
  $("settle-note").innerHTML = `월말 기록: ${hist}<br>매 시세 업데이트 때 이번 달 값을 덮어써서, 그 달 마지막 값이 월말 값이 돼요(12월 값 = 결산).
    순수익 = 주가·환율 변동 + 받은 배당 + 예금 이자(경과분 추정) + 매도 차익. 새로 넣은 돈은 총자산 변화에서 순수익을 뺀 추정값이고,
    수익률은 새로 넣은 돈이 연중 절반 기간만 굴렀다고 보고 계산해요. 기준값은 그해 12월 data/assets.yml 기준.`;
}


// ── 연도별 목표 총자산: 연초 총자산이 기준금리+2%p 만큼 불어나야 '돈을 지킨 것' (+ 그해 새로 넣는 돈) ──
function renderGoalPath(rows, byM) {
  const el = $("goal-path"), K = S.goalK; if (!el || !K) return;
  const decs = rows.filter((r) => r.month.endsWith("-12"));
  if (!decs.length) { el.innerHTML = ""; return; }
  const out = [];
  // 지난 해: 실제 결산과 비교
  for (const e of decs) {
    const y = +e.month.slice(0, 4), a = byM[`${y - 1}-12`]; if (!a) continue;
    const st = settleBetween(a, e), t = +e.target || K.target;
    const goal = st.start * (1 + t) + st.added * (1 + t / 2);
    out.push(`<tr><td><b>${y}년</b> <span class="muted">결산</span></td><td>${krw(goal)}</td><td class="muted">-</td>
      <td><b>${krw(st.end)}</b></td><td class="${st.end >= goal ? "ok" : "danger"}">${st.end >= goal ? "✅" : "❌"} ${st.end >= goal ? "+" : "−"}${krw(Math.abs(st.end - goal))}</td></tr>`);
  }
  // 앞으로: 마지막 12월 총자산에서 출발, 매년 새로 넣는 돈(ISA·연금 월 납입 + 적금)은 연중 절반 기간만 굴렀다고 봄
  const last = decs[decs.length - 1], y0 = +last.month.slice(0, 4), C = K.yearlyAdd;
  let goal = +last.total_krw, exp = +last.total_krw;
  const now = rows[rows.length - 1];
  for (let i = 1; i <= 30; i++) {
    goal = goal * (1 + K.target) + C * (1 + K.target / 2);
    exp = exp * (1 + K.expTotal) + C * (1 + K.expTotal / 2);
    if (i > 10 && i % 5) continue;
    const y = y0 + i, age = ageAt(y), cur = i === 1 && now.month.startsWith(String(y)) ? now : null;
    out.push(`<tr${i === 1 ? ' class="hl"' : ""}><td><b>${y}년</b>${age != null ? ` <span class="muted">(${age}세)</span>` : ""}</td>
      <td>${krw(goal)}</td><td>${krw(exp)}</td>
      <td>${cur ? `${krw(+cur.total_krw)} <span class="muted">(${cur.date} 현재)</span>` : '<span class="muted">-</span>'}</td><td class="muted">-</td></tr>`);
  }
  el.innerHTML = `<tr><th>연도</th><th>연말 목표 총자산<br><span class="muted">기준금리+2%p ${(K.target * 100).toFixed(2)}%</span></th>
    <th>연말 예상 총자산<br><span class="muted">기대 수익률 ${(K.expTotal * 100).toFixed(2)}%</span></th><th>실제</th><th>목표 대비</th></tr>` + out.join("");
  $("goal-note").innerHTML = `목표 = 연초 총자산 × (1 + 기준금리+2%p) + 그해 새로 넣는 돈(연 ${krw(C)}: ISA 등 월 납입 + 적금, 연중 절반 기간 운용 가정).
    이 선보다 연말 총자산이 크면 돈의 가치를 지킨 거예요. 예상은 지금 기대 수익률이 계속된다고 본 값이고, 배당금만(${(K.divYield * 100).toFixed(2)}%)으로는 목표 증가분의 일부만 채워요.
    기준금리·적립액이 바뀌면 목표도 다시 계산돼요. 10년 뒤부터는 5년 간격.`;
}
