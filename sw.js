// Service worker: lớp gắn header đăng nhập vào luồng video.
// Trình duyệt xin "stream/<fileId>" kèm Range khi tua; ở đây ta chuyển
// thành yêu cầu tới Google Drive API kèm Authorization và trả nguyên
// đoạn 206 về cho thẻ <video>. Video đi thẳng Google -> điện thoại.
const CACHE = "phim-drive-v2";
const SHELL = ["./", "index.html", "styles.css", "app.js", "config.js",
  "manifest.webmanifest", "icon-192.png", "icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Token do trang chính ghi vào IndexedDB (sống sót khi SW khởi động lại).
function idbGet(key) {
  return new Promise((resolve) => {
    const open = indexedDB.open("drive-movie", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("kv");
    open.onsuccess = () => {
      const req = open.result.transaction("kv").objectStore("kv").get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    };
    open.onerror = () => resolve(null);
  });
}

async function handleStream(request, fileId) {
  const saved = await idbGet("token");
  if (!saved || !saved.token || saved.exp < Date.now()) {
    return new Response("Phiên đăng nhập đã hết hạn", { status: 401 });
  }
  const headers = { Authorization: "Bearer " + saved.token };
  const range = request.headers.get("range");
  if (range) headers.Range = range;
  let resp;
  try {
    resp = await fetch(
      "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(fileId) + "?alt=media",
      { headers, redirect: "follow" }
    );
  } catch (e) {
    return new Response("Không nối được tới Google Drive: " + e.message, { status: 502 });
  }
  const out = new Headers();
  for (const h of ["content-type", "content-length", "content-range"]) {
    const v = resp.headers.get(h);
    if (v) out.set(h, v);
  }
  out.set("Accept-Ranges", "bytes");
  out.set("Cache-Control", "no-store");
  return new Response(resp.body, { status: resp.status, headers: out });
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  const m = url.pathname.match(/\/stream\/([^/]+)$/);
  if (m && url.origin === self.location.origin) {
    e.respondWith(handleStream(e.request, decodeURIComponent(m[1])));
    return;
  }
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;
  // App shell: dùng bản cache cho nhanh, cập nhật ngầm khi có mạng.
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(e.request, { ignoreSearch: true });
      const network = fetch(e.request)
        .then((resp) => { if (resp.ok) cache.put(e.request, resp.clone()); return resp; })
        .catch(() => cached);
      return cached || network;
    })
  );
});
