// 앱(홈 화면 설치)용 서비스워커: 항상 최신 데이터를 먼저 받고, 오프라인일 때만 마지막 화면을 보여줌
const CACHE = "dividend-tracker-v1";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || !req.url.startsWith("http")) return;
  if (new URL(req.url).hostname === "api.github.com") return;   // 시세 업데이트 버튼 등은 캐시하지 않음
  e.respondWith(
    fetch(req).then((res) => {
      if (res.ok) {
        const key = req.url.replace(/[?&]v=\d+/, "");               // 캐시 무효화용 ?v= 는 빼고 저장
        caches.open(CACHE).then((c) => c.put(key, res.clone()));
      }
      return res;
    }).catch(() => caches.match(req.url.replace(/[?&]v=\d+/, "")).then((r) => r || caches.match("./")))
  );
});
