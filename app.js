// 배당 트래커 — data/ 의 파일을 읽어 화면과 복리 예측을 그립니다.
Chart.defaults.maintainAspectRatio = false;
const GROWTH_CAP = 0.10, GROWTH_FLOOR = -0.05, GROWTH_DEFAULT = 0.03;
const YEARS = [1, 3, 5, 10];
const COLORS = ["#2563eb", "#16a34a", "#d97706", "#9333ea", "#dc2626", "#0891b2", "#65a30d", "#db2777"];
const S = { cfg: null, market: null, records: [], fxRates: {}, fxKeys: [], growth: {}, charts: {} };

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
  try { S.records = parseCSV(await load("data/dividends.csv")); } catch { S.records = []; }
  try { S.market = JSON.parse(await load("data/market.json")); } catch { S.market = null; }
  try { S.fxRates = JSON.parse(await load("data/fx.json")); S.fxKeys = Object.keys(S.fxRates).sort(); } catch { S.fxRates = {}; S.fxKeys = []; }

  $("in-fx").value = S.cfg.fx_krw ?? 1350;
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
  buildControls();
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
  $("growth").innerHTML = allTickers().map((t) =>
    `<label>${t}<input type="number" step="0.5" data-t="${t}" value="${(S.growth[t] * 100).toFixed(1)}"></label>`).join("");
  $("growth").querySelectorAll("input").forEach((el) => el.addEventListener("input", () => {
    S.growth[el.dataset.t] = (+el.value || 0) / 100; renderAll();
  }));
  $("in-pricemode").addEventListener("change", () => { $("lbl-price").hidden = $("in-pricemode").value !== "custom"; });
}

function renderAll() {
  renderSummary();
  renderMonths();
  renderProjection();
  renderRecords();
}

function renderSummary() {
  let value = 0, annual = 0;
  const rows = S.cfg.holdings.map((h) => {
    const d = mk(h.ticker), v = h.shares * (d.price || 0), a = h.shares * (d.dps_forward || 0) * (1 - tax());
    value += v; annual += a;
    return `<tr><td><b>${h.ticker}</b> <span class="muted">${d.name || ""}</span></td><td>${h.shares}</td>
      <td>${usd(d.price || 0)}</td><td class="${(d.change_pct || 0) > 0 ? "up" : (d.change_pct || 0) < 0 ? "down" : ""}">${d.change_pct == null ? "-" : (d.change_pct > 0 ? "+" : "") + d.change_pct.toFixed(2) + "%"}</td><td>${krw(v * fx())}</td><td>${usd(d.dps_forward || 0)}</td>
      <td>${d.price ? pct((d.dps_forward || 0) / d.price) : "-"}</td><td>${krw(a * fx())}</td>
      <td>${payMonths(h.ticker).join("·")}월</td><td>${pct(d.growth_5y)}</td><td>${h.reinvest || h.ticker}</td>
      <td>${d.next_pay || d.next_ex || "-"}</td></tr>`;
  });
  $("holdings").innerHTML = `<tr><th>종목</th><th>수량</th><th>주가</th><th>일간</th><th>평가액</th><th>주당 연배당</th><th>배당률</th>
    <th>연배당(세후)</th><th>지급월*</th><th>5년 배당성장</th><th>재투자</th><th>다음 지급/배당락</th></tr>` + rows.join("");
  $("k-value").textContent = krw(value * fx());
  $("k-value-usd").textContent = usd(value);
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
  const datasets = S.cfg.holdings.map((h, i) => {
    const d = mk(h.ticker), months = payMonths(h.ticker);
    const per = months.length ? (h.shares * (d.dps_forward || 0) * (1 - tax()) * fx()) / months.length : 0;
    return { label: h.ticker, data: labels.map((_, m) => (months.includes(m + 1) ? Math.round(per) : 0)),
      backgroundColor: COLORS[i % COLORS.length], stack: "s" };
  });
  chart("c-months", { type: "bar", data: { labels, datasets },
    options: { scales: { x: { stacked: true }, y: { stacked: true, ticks: { callback: (v) => (v / 10000).toLocaleString() + "만" } } },
      plugins: { tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${krw(c.raw)}` } } } } });
}

// ── 복리 시뮬레이션 (월 단위) ─────────────────────────────
function simulate() {
  const st = {};
  for (const t of allTickers()) {
    const d = mk(t);
    st[t] = { shares: 0, price: d.price || 0, dps: d.dps_forward || 0, months: payMonths(t) };
  }
  for (const h of S.cfg.holdings) st[h.ticker].shares += h.shares;
  const reinvest = Object.fromEntries(S.cfg.holdings.map((h) => [h.ticker, h.reinvest || h.ticker]));
  const mode = $("in-pricemode").value, customP = (+$("in-price").value || 0) / 100;
  const contribUsd = (+$("in-contrib").value || 0) / fx(), contribT = $("in-contrib-t").value;
  const snap = () => {
    let a = 0, v = 0;
    for (const s of Object.values(st)) { a += s.shares * s.dps * (1 - tax()); v += s.shares * s.price; }
    return { annual: a, value: v };
  };
  const out = [{ m: 0, ...snap() }];
  const startMonth = new Date().getMonth(); // 0-11
  for (let m = 1; m <= 120; m++) {
    const cal = ((startMonth + m) % 12) + 1;
    const buys = [];
    for (const [t, s] of Object.entries(st)) {
      if (!s.shares || !s.months.includes(cal)) continue;
      const amt = (s.shares * s.dps * (1 - tax())) / s.months.length;
      const tgt = reinvest[t] || t;
      if (st[tgt].price) buys.push([tgt, amt / st[tgt].price]);
    }
    for (const [t, q] of buys) st[t].shares += q;
    if (contribUsd && st[contribT].price) st[contribT].shares += contribUsd / st[contribT].price;
    for (const [t, s] of Object.entries(st)) {
      const g = S.growth[t] ?? 0;
      const p = mode === "same" ? g : mode === "flat" ? 0 : customP;
      s.dps *= Math.pow(1 + g, 1 / 12);
      s.price *= Math.pow(1 + p, 1 / 12);
    }
    if (m % 12 === 0) out.push({ m, ...snap() });
  }
  return out;
}

function renderProjection() {
  const res = simulate(), now = res[0];
  const rows = YEARS.map((y) => {
    const r = res[y], gx = now.annual ? r.annual / now.annual : 0;
    return `<tr><td>${y}년 후</td><td>${krw(r.annual * fx())}</td><td>${krw((r.annual * fx()) / 12)}</td>
      <td>${usd(r.annual)}</td><td>${krw(r.value * fx())}</td><td>×${gx.toFixed(2)}</td></tr>`;
  });
  $("proj").innerHTML = `<tr><th>시점</th><th>연 배당(세후)</th><th>월 평균</th><th>연 배당(USD)</th><th>평가액</th><th>현재 대비</th></tr>
    <tr><td>현재</td><td>${krw(now.annual * fx())}</td><td>${krw((now.annual * fx()) / 12)}</td><td>${usd(now.annual)}</td>
    <td>${krw(now.value * fx())}</td><td>×1.00</td></tr>` + rows.join("");
  chart("c-proj", { type: "line",
    data: { labels: res.map((r) => (r.m / 12) + "년"),
      datasets: [{ label: "월 평균 배당(세후, 원)", data: res.map((r) => Math.round((r.annual * fx()) / 12)),
        borderColor: COLORS[0], backgroundColor: COLORS[0], tension: 0.25 }] },
    options: { scales: { y: { ticks: { callback: (v) => (v / 10000).toLocaleString() + "만" } } },
      plugins: { tooltip: { callbacks: { label: (c) => krw(c.raw) } } } } });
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
  $("k-received-n").textContent = `${rec.length}건` + (krwOnly ? ` · 원화 ${krw(krwOnly)}` : "") + (usdOnly ? ` · 달러 ${usd(usdOnly)}` : "");
  $("records").innerHTML = rec.length
    ? `<tr><th>날짜</th><th>종목</th><th>받은 금액</th><th>원화 환산</th><th>적용 환율</th><th>재매수</th><th>수량</th><th>매수가</th><th>메모</th></tr>` +
      rec.map((r) => `<tr><td>${esc(r.date)}</td><td>${esc(r.ticker)}</td>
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
  const labels = [...new Set(rec.map((r) => r.date.slice(0, 7)))].sort();
  const tickers = [...new Set([...S.cfg.holdings.map((h) => h.ticker), ...rec.map((r) => r.ticker)])];
  const datasets = tickers.map((t, i) => ({
    label: t, stack: "s", backgroundColor: COLORS[i % COLORS.length],
    data: labels.map((m) => Math.round(rec.filter((r) => r.ticker === t && r.date.startsWith(m)).reduce((s, r) => s + r.krw, 0))),
  })).filter((d) => d.data.some((v) => v));
  chart("c-actual", { type: "bar", data: { labels: labels.map((l) => l.slice(2).replace("-", ".")), datasets },
    options: { plugins: { tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${krw(c.raw)}` } } },
      scales: { x: { stacked: true }, y: { stacked: true, ticks: { callback: (v) => (v / 10000).toLocaleString() + "만" } } } } });
}

// ── 시세 신선도 + 수동 업데이트 ─────────────────────────
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const REPO = (() => {
  const m = location.hostname.match(/^([^.]+)\.github\.io$/), r = location.pathname.split("/").filter(Boolean)[0];
  return m && r ? `${m[1]}/${r}` : "sungjun-kang/Stocks";
})();
const TOKEN_KEY = "dt_gh_token";
const getToken = () => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } };
const setToken = (v) => { try { v ? localStorage.setItem(TOKEN_KEY, v) : localStorage.removeItem(TOKEN_KEY); } catch {} };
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

async function gh(path, opts = {}) {
  const r = await fetch(`https://api.github.com/repos/${REPO}${path}`, {
    ...opts,
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${getToken()}`, "X-GitHub-Api-Version": "2022-11-28", ...(opts.headers || {}) },
  });
  if (r.status === 401 || r.status === 403 || r.status === 404) {
    const e = new Error("토큰 권한을 확인하세요 (Actions: Read and write, Stocks 저장소)"); e.auth = true; throw e;
  }
  if (!r.ok) throw new Error(`GitHub API ${r.status}`);
  return r.status === 204 ? null : r.json();
}

async function manualRefresh() {
  if (!getToken()) { $("token-dlg").showModal(); return; }
  const btn = $("btn-refresh"), st = $("refresh-status");
  const before = S.market?.updated;
  btn.disabled = true;
  try {
    const started = new Date(Date.now() - 5000).toISOString();
    st.textContent = "업데이트 요청 중…";
    await gh("/actions/workflows/update.yml/dispatches", { method: "POST", body: JSON.stringify({ ref: "main" }) });
    // 실행 완료 대기 (최대 6분)
    let run = null;
    for (let i = 0; i < 72; i++) {
      await sleep(5000);
      const data = await gh(`/actions/workflows/update.yml/runs?event=workflow_dispatch&per_page=3`);
      run = data.workflow_runs.find((r) => r.created_at >= started.slice(0, 19)) || null;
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
    if (e.auth) { setToken(null); }
  } finally {
    btn.disabled = false;
  }
}

$("btn-refresh").addEventListener("click", manualRefresh);
$("token-save").addEventListener("click", (ev) => {
  const v = $("token-input").value.trim();
  if (!v) { ev.preventDefault(); return; }
  setToken(v); $("token-input").value = "";
  setTimeout(manualRefresh, 0);
});
// 페이지를 열어둔 동안 5분마다 최신 데이터 확인
setInterval(() => { if (!document.hidden && S.market) reloadMarket().catch(() => {}); else renderUpdated(); }, 5 * 60 * 1000);

init().catch((e) => {
  $("notice").hidden = false;
  $("notice").textContent = "데이터를 불러오지 못했습니다: " + e.message;
});
