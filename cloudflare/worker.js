// 배당봇 스케줄러 (Cloudflare Worker, Cron Trigger "* * * * *")
// GitHub Actions의 정기 실행은 자주 밀리거나 빠지기 때문에, 실행 신호만 여기서 정확히 보냅니다.
//
// 1분마다:
//   - Discord #배당기록 채널에 봇이 아직 반응하지 않은 메시지가 있으면
//     즉시 👀(접수) 반응을 달고 GitHub의 discord-sync 워크플로우를 실행합니다.
//     처리가 끝나면 GitHub 쪽에서 👀를 지우고 ✅/⚠️/❓ 반응과 결과 답글을 남깁니다.
//   - 미국 장중(평일 13~21시 UTC)에는 17분·47분에, 장 마감 후에는 23:17 UTC에 시세 업데이트를 실행합니다.
//
// 필요한 설정 (Worker → Settings → Variables and Secrets):
//   DISCORD_BOT_TOKEN  (Secret)  Discord 봇 토큰
//   DISCORD_CHANNEL_ID (Secret)  #배당기록 채널 ID
//   GITHUB_TOKEN       (Secret)  Fine-grained 토큰 — Stocks 저장소, Actions: Read and write
//   GITHUB_REPO        (Text)    sungjun-kang/Stocks
//   KAKAO_KEY          (Secret)  휴대폰 알림 전달용 비밀 키 (아무 긴 문자열)
//
// 카톡 알림 자동 전달 (휴대폰 MacroDroid → 이 Worker):
//   POST https://<worker 주소>/kakao?key=<KAKAO_KEY>   본문: 알림 내용 그대로 (text/plain)
//   → Discord 채널에 "📩 카톡 자동 전달" 메시지로 올리고 바로 discord-sync 실행

const DISCORD = "https://discord.com/api/v10";
const FWD_PREFIX = "📩 카톡 자동 전달";

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env, new Date(event.scheduledTime)));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/kakao") return kakao(request, env, url, ctx);
    if (url.pathname.startsWith("/api/")) return api(request, env, url);
    // 그 외 주소는 작동 여부만 보여줍니다 (외부에서 실행시킬 수 없음).
    return new Response("배당봇 스케줄러 작동 중 ✅", { headers: { "content-type": "text/plain; charset=utf-8" } });
  },
};

const text = (body, status = 200) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

async function kakao(request, env, url, ctx) {
  const keyOk = !!env.KAKAO_KEY && url.searchParams.get("key") === env.KAKAO_KEY;
  // 브라우저로 이 주소를 열면 설정 확인만 함 (아무것도 기록하지 않음)
  if (request.method === "GET") {
    if (!env.KAKAO_KEY) return text("⚠️ Cloudflare에 KAKAO_KEY 가 등록되지 않았어요 (Settings → Variables and Secrets)");
    return text(keyOk ? "✅ 키 확인 완료 — MacroDroid에 이 주소를 그대로 쓰면 돼요" : "❌ 키가 맞지 않아요", keyOk ? 200 : 403);
  }
  if (request.method !== "POST") return text("POST only", 405);
  if (!keyOk) return text("forbidden", 403);
  let body = (await request.text()).replace(/\r/g, "").trim();
  // JSON으로 보내도 받기 ({"text": "..."} 또는 {"title": "...", "text": "..."})
  try { const j = JSON.parse(body); if (j && typeof j === "object") body = [j.title, j.text || j.content].filter(Boolean).join("\n"); } catch {}
  if (!/권리유형|매매구분|NH투자증권|삼성증권/.test(body)) return text("ignored (not a broker alert)");
  const content = `${FWD_PREFIX}\n${body}`.slice(0, 1990);
  const headers = { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "User-Agent": "DiscordBot (dividend-tracker, 1.0)", "Content-Type": "application/json" };
  // 같은 알림이 여러 번 오면(알림 갱신 등) 한 번만 올림
  const recent = await (await fetch(`${DISCORD}/channels/${env.DISCORD_CHANNEL_ID}/messages?limit=20`, { headers })).json();
  if (Array.isArray(recent) && recent.some((m) => m.content === content)) return text("duplicate");
  const r = await fetch(`${DISCORD}/channels/${env.DISCORD_CHANNEL_ID}/messages`,
    { method: "POST", headers, body: JSON.stringify({ content, allowed_mentions: { parse: [] } }) });
  if (!r.ok) return text(`discord ${r.status}`, 502);
  const msg = await r.json();
  await fetch(`${DISCORD}/channels/${env.DISCORD_CHANNEL_ID}/messages/${msg.id}/reactions/${encodeURIComponent("👀")}/@me`, { method: "PUT", headers });
  ctx.waitUntil(dispatch(env, "discord-sync.yml").catch((e) => console.log("dispatch error", e.message)));
  return text("ok");
}

async function tick(env, now) {
  const out = { time: now.toISOString(), discord: null, market: null };
  try {
    out.discord = await checkDiscord(env);
  } catch (e) {
    out.discord = "error: " + e.message;
  }
  const d = now.getUTCDay(), h = now.getUTCHours(), m = now.getUTCMinutes();
  const weekday = d >= 1 && d <= 5;
  const marketSlot = weekday && ((h >= 13 && h <= 21 && (m === 17 || m === 47)) || (h === 23 && m === 17));
  if (marketSlot) {
    try {
      await dispatch(env, "update.yml");
      out.market = "dispatched";
    } catch (e) {
      out.market = "error: " + e.message;
    }
  } else out.market = "not scheduled now";
  console.log(JSON.stringify(out));
  return out;
}

async function checkDiscord(env) {
  const headers = { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "User-Agent": "DiscordBot (dividend-tracker, 1.0)" };
  const r = await fetch(`${DISCORD}/channels/${env.DISCORD_CHANNEL_ID}/messages?limit=20`, { headers });
  if (!r.ok) throw new Error(`Discord ${r.status}`);
  const msgs = await r.json();
  // 봇이 반응(👀/✅/⚠️/❓)을 단 적 없는, 사람이 쓴 메시지(또는 카톡 자동 전달) = 아직 처리 안 된 메시지
  const isInput = (m) => !m.author?.bot || (m.content || "").startsWith(FWD_PREFIX);
  const pending = msgs.filter((m) => isInput(m) && !(m.reactions || []).some((x) => x.me));
  if (!pending.length) return "no new messages";
  for (const m of pending) {
    await fetch(`${DISCORD}/channels/${env.DISCORD_CHANNEL_ID}/messages/${m.id}/reactions/${encodeURIComponent("👀")}/@me`,
      { method: "PUT", headers });
  }
  await dispatch(env, "discord-sync.yml");
  return `${pending.length} new message(s) → 👀 + discord-sync dispatched`;
}

// ── 사이트용 API: 비밀번호가 맞을 때만 GitHub Actions 실행 (GitHub 토큰은 Worker 안에만 있음) ──
const SITE_ORIGIN = "https://sungjun-kang.github.io";
const ALLOWED = { "update.yml": [], "save-assets.yml": ["deposits"] };
const fails = new Map();   // IP별 연속 실패 횟수 (비밀번호 무작위 대입 방지, 10회 실패 시 15분 잠금)

const cors = (origin) => ({
  "Access-Control-Allow-Origin": origin === SITE_ORIGIN || /^http:\/\/localhost(:\d+)?$/.test(origin || "") ? origin : SITE_ORIGIN,
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Vary": "Origin",
});

async function sameSecret(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((v) => crypto.subtle.digest("SHA-256", enc.encode(String(v)))));
  const u = new Uint8Array(x), w = new Uint8Array(y);
  let d = 0; for (let i = 0; i < u.length; i++) d |= u[i] ^ w[i];
  return d === 0;
}

async function api(request, env, url) {
  const h = cors(request.headers.get("Origin"));
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...h, "content-type": "application/json; charset=utf-8" } });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: h });

  // 실행 상태 조회 (공개 저장소라 비밀번호 없이 가능)
  if (url.pathname === "/api/runs" && request.method === "GET") {
    const wf = url.searchParams.get("workflow");
    if (!(wf in ALLOWED)) return json({ error: "workflow" }, 400);
    const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${wf}/runs?event=workflow_dispatch&per_page=3`, { headers: ghHeaders(env) });
    const d = await r.json();
    return json({ runs: (d.workflow_runs || []).map((x) => ({ created_at: x.created_at, status: x.status, conclusion: x.conclusion })) });
  }

  if ((url.pathname === "/api/dispatch" || url.pathname === "/api/login") && request.method === "POST") {
    if (!env.SITE_PASSWORD) return json({ error: "Cloudflare에 SITE_PASSWORD 가 등록되지 않았어요" }, 500);
    const ip = request.headers.get("CF-Connecting-IP") || "?";
    const f = fails.get(ip);
    if (f && f.n >= 10 && Date.now() - f.t < 15 * 60 * 1000) return json({ error: "비밀번호를 너무 많이 틀렸어요. 15분 뒤에 다시 시도하세요" }, 429);
    let body; try { body = await request.json(); } catch { return json({ error: "bad json" }, 400); }
    if (!(await sameSecret(body.password || "", env.SITE_PASSWORD))) {
      fails.set(ip, { n: (f && Date.now() - f.t < 15 * 60 * 1000 ? f.n : 0) + 1, t: Date.now() });
      await new Promise((r) => setTimeout(r, 800));
      return json({ error: "비밀번호가 틀렸어요" }, 401);
    }
    fails.delete(ip);
    if (url.pathname === "/api/login") return json({ ok: true });   // 사이트 입장용 비밀번호 확인
    const wf = body.workflow;
    if (!(wf in ALLOWED)) return json({ error: "workflow" }, 400);
    const inputs = {};
    for (const k of ALLOWED[wf]) if (typeof body.inputs?.[k] === "string") inputs[k] = body.inputs[k].slice(0, 60000);
    try { await dispatch(env, wf, inputs); } catch (e) { return json({ error: String(e.message || e) }, 502); }
    return json({ ok: true });
  }
  return json({ error: "not found" }, 404);
}

const ghHeaders = (env) => ({
  Authorization: `Bearer ${env.GITHUB_TOKEN}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "dividend-tracker-worker",
});

async function dispatch(env, workflow, inputs) {
  const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${workflow}/dispatches`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      "User-Agent": "dividend-tracker-worker",
    },
    body: JSON.stringify(inputs && Object.keys(inputs).length ? { ref: "main", inputs } : { ref: "main" }),
  });
  if (r.status !== 204) throw new Error(`GitHub ${r.status} ${await r.text()}`);
}
