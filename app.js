"use strict";
const $ = (id) => document.getElementById(id);
const VIDEO_EXT = ["mp4", "mkv", "webm", "mov", "m4v", "ts", "avi"];
const SUB_EXT = ["srt", "vtt"];

let tokenClient = null;
let authWaiters = [];
let library = { videos: [], subs: [], rootName: "" };
let currentFilter = "all";
let nowPlaying = null;
let subTrackEl = null;
let lastSave = 0;

const clientId = () => localStorage.getItem("dm_client_id") || window.APP_CONFIG.CLIENT_ID || "";
const rootFolderName = () =>
  localStorage.getItem("dm_root_folder") || window.APP_CONFIG.ROOT_FOLDER_NAME || "Pikpak";
const savedToken = () => {
  try { return JSON.parse(localStorage.getItem("dm_token") || "null"); } catch { return null; }
};
const tokenValid = () => { const t = savedToken(); return t && t.exp > Date.now() + 60000; };

// ---------- IndexedDB: chia sẻ token cho service worker ----------
function idbSet(key, value) {
  return new Promise((resolve) => {
    const open = indexedDB.open("drive-movie", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("kv");
    open.onsuccess = () => {
      const tx = open.result.transaction("kv", "readwrite");
      if (value === null) tx.objectStore("kv").delete(key);
      else tx.objectStore("kv").put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    };
    open.onerror = () => resolve();
  });
}

// ---------- Đăng nhập Google (GIS, quyền chỉ đọc) ----------
function initAuth() {
  if (!clientId() || !window.google?.accounts?.oauth2) return false;
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: clientId(),
    scope: window.APP_CONFIG.SCOPE,
    callback: (resp) => {
      const waiters = authWaiters; authWaiters = [];
      if (resp.error) { waiters.forEach((w) => w.reject(new Error(resp.error))); return; }
      const saved = { token: resp.access_token, exp: Date.now() + (resp.expires_in || 3600) * 1000 };
      localStorage.setItem("dm_token", JSON.stringify(saved));
      idbSet("token", saved);
      waiters.forEach((w) => w.resolve(saved.token));
      onSignedIn();
    },
    error_callback: (err) => {
      const waiters = authWaiters; authWaiters = [];
      waiters.forEach((w) => w.reject(new Error(err?.type || "popup_closed")));
    },
  });
  return true;
}
function requestToken(prompt) {
  return new Promise((resolve, reject) => {
    if (!tokenClient && !initAuth()) { reject(new Error("no_client_id")); return; }
    authWaiters.push({ resolve, reject });
    tokenClient.requestAccessToken({ prompt: prompt ?? "" });
  });
}
async function ensureToken(interactive) {
  if (tokenValid()) return savedToken().token;
  if (!interactive) throw new Error("token_expired");
  return requestToken("");
}
function signOut() {
  const t = savedToken();
  if (t && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(t.token, () => {});
  localStorage.removeItem("dm_token");
  idbSet("token", null);
  location.reload();
}

// ---------- Drive API ----------
async function driveFetch(url) {
  const token = await ensureToken(false);
  const resp = await fetch(url, { headers: { Authorization: "Bearer " + token } });
  if (resp.status === 401) { showReauthBanner(); throw new Error("401"); }
  if (!resp.ok) throw new Error("Drive API " + resp.status);
  return resp;
}
async function driveList(q) {
  const files = [];
  let pageToken = "";
  do {
    const params = new URLSearchParams({
      q, pageSize: "1000", spaces: "drive",
      fields: "nextPageToken,files(id,name,mimeType,size,modifiedTime,thumbnailLink,videoMediaMetadata(durationMillis,width,height))",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const data = await (await driveFetch("https://www.googleapis.com/drive/v3/files?" + params)).json();
    files.push(...(data.files || []));
    pageToken = data.nextPageToken || "";
  } while (pageToken);
  return files;
}
const extOf = (name) => (name.split(".").pop() || "").toLowerCase();
const baseOf = (name) => name.replace(/\.[^.]+$/, "").toLowerCase();

async function loadLibrary() {
  setBanner("Đang tải thư viện từ Google Drive…");
  const esc = rootFolderName().replace(/'/g, "\\'");
  const roots = await driveList(
    `name='${esc}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  const videos = [], subs = [];
  if (roots.length) {
    const queue = roots.map((r) => ({ id: r.id, path: r.name }));
    let guard = 0;
    while (queue.length && guard++ < 200) {
      const folder = queue.shift();
      const children = await driveList(`'${folder.id}' in parents and trashed=false`);
      for (const f of children) {
        if (f.mimeType === "application/vnd.google-apps.folder") {
          queue.push({ id: f.id, path: folder.path + "/" + f.name });
        } else if (f.mimeType.startsWith("video/") || VIDEO_EXT.includes(extOf(f.name))) {
          videos.push({ ...f, folder: folder.path });
        } else if (SUB_EXT.includes(extOf(f.name))) {
          subs.push({ ...f, folder: folder.path });
        }
      }
    }
  } else {
    const all = await driveList("mimeType contains 'video/' and trashed=false");
    videos.push(...all.map((f) => ({ ...f, folder: "" })));
  }
  library = { videos, subs, rootName: rootFolderName() };
  localStorage.setItem("dm_library", JSON.stringify(library));
  setBanner("");
  renderLibrary();
}

// ---------- Hiển thị thư viện ----------
const positions = () => {
  try { return JSON.parse(localStorage.getItem("dm_pos") || "{}"); } catch { return {}; }
};
function fmtSize(n) {
  n = Number(n || 0);
  if (n >= 2 ** 30) return (n / 2 ** 30).toFixed(2) + " GiB";
  if (n >= 2 ** 20) return (n / 2 ** 20).toFixed(0) + " MiB";
  return n + " B";
}
function fmtDur(ms) {
  if (!ms) return "";
  const s = Math.round(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}g${String(m).padStart(2, "0")}` : `${m} phút`;
}
function fmtClock(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + ":" : "") + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
}

const thumbObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    thumbObserver.unobserve(e.target);
    loadThumb(e.target);
  }
}, { rootMargin: "300px" });

async function loadThumb(el) {
  const link = el.dataset.thumb;
  if (!link || !tokenValid()) return;
  try {
    const resp = await fetch(link.replace(/=s\d+$/, "=s640"), {
      headers: { Authorization: "Bearer " + savedToken().token },
    });
    if (!resp.ok) return;
    const url = URL.createObjectURL(await resp.blob());
    el.innerHTML = `<img alt="" src="${url}">` + el.querySelector(".badge")?.outerHTML +
      (el.querySelector(".progress")?.outerHTML || "");
  } catch { /* giữ placeholder */ }
}

function renderLibrary() {
  const q = $("searchInput").value.trim().toLowerCase();
  const sort = $("sortSelect").value;
  const pos = positions();
  let items = library.videos.filter((v) => {
    if (currentFilter === "mp4" && extOf(v.name) !== "mp4") return false;
    if (currentFilter === "mkv" && extOf(v.name) !== "mkv") return false;
    if (currentFilter === "continue" && !pos[v.id]) return false;
    if (q && !(v.name + " " + v.folder).toLowerCase().includes(q)) return false;
    return true;
  });
  items.sort((a, b) =>
    sort === "name" ? a.name.localeCompare(b.name)
    : sort === "size" ? Number(b.size || 0) - Number(a.size || 0)
    : String(b.modifiedTime).localeCompare(String(a.modifiedTime)));

  $("libMeta").textContent =
    `${library.videos.length} phim · thư mục ${library.rootName} · stream thẳng từ Google`;
  $("grid").innerHTML = "";
  $("emptyMsg").hidden = items.length > 0;
  for (const v of items) {
    const meta = v.videoMediaMetadata || {};
    const res = meta.height ? (meta.height >= 2000 ? "4K" : meta.height + "p") : "";
    const p = pos[v.id];
    const pct = p && p.dur ? Math.min(100, (p.t / p.dur) * 100) : 0;
    const card = document.createElement("button");
    card.className = "movie";
    card.innerHTML = `
      <div class="thumb" data-thumb="${v.thumbnailLink || ""}">
        <span class="ext">${extOf(v.name).toUpperCase()}</span>
        ${res || meta.durationMillis ? `<span class="badge">${[res, fmtDur(meta.durationMillis)].filter(Boolean).join(" · ")}</span>` : ""}
        ${pct ? `<span class="progress" style="width:${pct}%"></span>` : ""}
      </div>
      <div class="info">
        <div class="name"></div>
        <div class="meta">${fmtSize(v.size)}${v.folder ? " · " + v.folder : ""}${p ? " · còn " + fmtClock(p.dur - p.t) : ""}</div>
      </div>`;
    card.querySelector(".name").textContent = v.name;
    card.addEventListener("click", () => play(v));
    $("grid").appendChild(card);
    const thumb = card.querySelector(".thumb");
    if (v.thumbnailLink) thumbObserver.observe(thumb);
  }
}

// ---------- Trình phát ----------
async function play(video) {
  if (!tokenValid()) { showReauthBanner(); return; }
  nowPlaying = video;
  $("playerOverlay").hidden = false;
  document.body.style.overflow = "hidden";
  $("nowTitle").textContent = video.name;
  const meta = video.videoMediaMetadata || {};
  $("nowMeta").textContent = [fmtSize(video.size), meta.height ? meta.height + "p" : "",
    fmtDur(meta.durationMillis)].filter(Boolean).join(" · ");
  $("playerMsg").hidden = true;
  const el = $("video");
  el.querySelectorAll("track").forEach((t) => t.remove());
  subTrackEl = null;
  $("subBtn").hidden = true;
  await idbSet("token", savedToken());
  el.src = "stream/" + encodeURIComponent(video.id);
  el.playbackRate = Number(document.querySelector("#speedGroup .active")?.dataset.speed || 1);
  el.play().catch(() => {});
  attachSubtitle(video);
}
function closePlayer() {
  const el = $("video");
  savePosition();
  el.pause();
  el.removeAttribute("src");
  el.load();
  nowPlaying = null;
  $("playerOverlay").hidden = true;
  document.body.style.overflow = "";
  renderLibrary();
}
function savePosition() {
  const el = $("video");
  if (!nowPlaying || !el.duration || el.currentTime < 5) return;
  const pos = positions();
  if (el.currentTime > el.duration - 30) delete pos[nowPlaying.id];
  else pos[nowPlaying.id] = { t: el.currentTime, dur: el.duration, at: Date.now() };
  localStorage.setItem("dm_pos", JSON.stringify(pos));
}
async function attachSubtitle(video) {
  const sub = library.subs.find((s) => baseOf(s.name) === baseOf(video.name))
    || library.subs.find((s) => s.folder === video.folder && library.subs.filter((x) => x.folder === video.folder).length === 1);
  if (!sub) return;
  try {
    const resp = await driveFetch(
      `https://www.googleapis.com/drive/v3/files/${sub.id}?alt=media`);
    let text = await resp.text();
    if (extOf(sub.name) === "srt") {
      text = "WEBVTT\n\n" + text.replace(/\r+/g, "")
        .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
    }
    const track = document.createElement("track");
    track.kind = "subtitles"; track.label = "Phụ đề"; track.srclang = "vi";
    track.src = URL.createObjectURL(new Blob([text], { type: "text/vtt" }));
    track.default = true;
    $("video").appendChild(track);
    subTrackEl = track;
    track.addEventListener("load", () => { track.track.mode = "showing"; });
    $("subBtn").hidden = false;
    $("subBtn").textContent = "Phụ đề: bật";
  } catch { /* không có phụ đề cũng không sao */ }
}

$("video").addEventListener("loadedmetadata", () => {
  const el = $("video");
  const p = nowPlaying && positions()[nowPlaying.id];
  if (p && p.t > 10 && p.t < el.duration - 30) {
    el.currentTime = p.t;
    toast("Tiếp tục từ " + fmtClock(p.t));
  }
});
$("video").addEventListener("timeupdate", () => {
  if (Date.now() - lastSave > 5000) { lastSave = Date.now(); savePosition(); }
});
$("video").addEventListener("pause", savePosition);
$("video").addEventListener("ended", savePosition);
$("video").addEventListener("error", async () => {
  if (!nowPlaying) return;
  const msg = $("playerMsg");
  const code = $("video").error?.code || "?";
  msg.hidden = false;
  if (!tokenValid()) {
    msg.textContent = "Phiên đăng nhập đã hết hạn. Bấm Đăng nhập lại ở trên, phim sẽ tiếp tục đúng vị trí.";
    return;
  }
  msg.textContent = "Không phát được, đang kiểm tra luồng stream…";
  // Phân biệt lỗi codec với lỗi stream: xin thử 64 KiB đầu file qua
  // chính đường stream của trình phát.
  let probe = "không rõ";
  try {
    const resp = await fetch("stream/" + encodeURIComponent(nowPlaying.id), {
      headers: { Range: "bytes=0-65535" },
    });
    probe = "HTTP " + resp.status;
    resp.body?.cancel();
    if (resp.status === 206 || resp.status === 200) {
      msg.textContent = `Stream tốt (${probe}) nhưng trình duyệt không giải mã được file .${extOf(nowPlaying.name)} này (mã lỗi ${code}), thường do codec HEVC/DTS trong mkv. Thử một file mp4 để đối chứng, hoặc mở file này bằng VLC/PotPlayer.`;
      return;
    }
  } catch (e) { probe = "lỗi mạng/CORS: " + e.message; }
  msg.textContent = `Không phát được và luồng stream cũng lỗi (${probe}, mã lỗi trình phát ${code}). Đăng nhập lại rồi thử lại; nếu vẫn vậy gửi tôi dòng này.`;
});
setInterval(() => {
  const el = $("video");
  if (!nowPlaying || !el.duration) { $("bufferInfo").textContent = ""; return; }
  let ahead = 0;
  for (let i = 0; i < el.buffered.length; i++) {
    if (el.buffered.start(i) <= el.currentTime && el.currentTime <= el.buffered.end(i)) {
      ahead = el.buffered.end(i) - el.currentTime;
    }
  }
  $("bufferInfo").textContent = ahead > 0 ? "Đệm trước " + Math.round(ahead) + "s" : "";
}, 1000);

// ---------- Giao diện phụ ----------
let toastTimer = null;
function toast(text) {
  const el = $("toast");
  el.textContent = text; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}
function setBanner(text) {
  const b = $("banner");
  b.hidden = !text;
  b.textContent = text || "";
}
function showReauthBanner() {
  const b = $("banner");
  b.hidden = false;
  b.innerHTML = "Phiên đăng nhập Google đã hết hạn (token sống 1 giờ).";
  const btn = document.createElement("button");
  btn.className = "primaryBtn"; btn.textContent = "Đăng nhập lại";
  btn.addEventListener("click", async () => {
    try {
      await requestToken("");
      setBanner("");
      if (nowPlaying) { const v = nowPlaying, t = $("video").currentTime; await play(v); $("video").addEventListener("loadedmetadata", () => { $("video").currentTime = t; }, { once: true }); }
    } catch { toast("Chưa đăng nhập được, thử lại nhé."); }
  });
  b.appendChild(btn);
}
function refreshAuthUI() {
  const hasId = !!clientId();
  $("setupCard").hidden = hasId;
  $("welcome").hidden = hasId && tokenValid();
  $("authBtn").textContent = tokenValid() ? "Đã đăng nhập" : "Đăng nhập Google";
  $("refreshBtn").hidden = !tokenValid();
}
async function onSignedIn() {
  refreshAuthUI();
  $("welcome").hidden = true;
  $("library").hidden = false;
  const cached = localStorage.getItem("dm_library");
  if (cached) {
    try { library = JSON.parse(cached); renderLibrary(); } catch { /* tải mới bên dưới */ }
  }
  try { await loadLibrary(); }
  catch (e) { if (String(e.message) !== "401") setBanner("Không tải được thư viện: " + e.message); }
}

// Hết hạn token thì nhắc đăng nhập lại, giữ nguyên vị trí phim.
setInterval(() => {
  if (savedToken() && !tokenValid() && $("banner").hidden) showReauthBanner();
  refreshAuthUI();
}, 30000);

$("authBtn").addEventListener("click", async () => {
  if (!clientId()) { $("setupCard").hidden = false; $("clientIdInput").focus(); return; }
  try { await requestToken(""); }
  catch (e) {
    toast(e.message === "access_denied"
      ? "Tài khoản này chưa được thêm làm test user trong OAuth app."
      : "Đăng nhập chưa thành công: " + e.message);
  }
});
$("saveClientIdBtn").addEventListener("click", () => {
  const v = $("clientIdInput").value.trim();
  if (!v.endsWith(".apps.googleusercontent.com")) { toast("Client ID trông chưa đúng định dạng."); return; }
  localStorage.setItem("dm_client_id", v);
  tokenClient = null;
  refreshAuthUI();
  toast("Đã lưu Client ID. Bấm Đăng nhập Google.");
});
$("refreshBtn").addEventListener("click", () => loadLibrary().catch((e) => setBanner(e.message)));
$("searchInput").addEventListener("input", renderLibrary);
$("sortSelect").addEventListener("change", renderLibrary);
$("filterChips").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-filter]");
  if (!btn) return;
  currentFilter = btn.dataset.filter;
  document.querySelectorAll("#filterChips .chip").forEach((c) => c.classList.toggle("active", c === btn));
  renderLibrary();
});
$("backBtn").addEventListener("click", closePlayer);
$("restartBtn").addEventListener("click", () => { $("video").currentTime = 0; $("video").play().catch(() => {}); });
$("speedGroup").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-speed]");
  if (!btn) return;
  document.querySelectorAll("#speedGroup button").forEach((b) => b.classList.toggle("active", b === btn));
  $("video").playbackRate = Number(btn.dataset.speed);
});
$("subBtn").addEventListener("click", () => {
  if (!subTrackEl) return;
  const on = subTrackEl.track.mode !== "showing";
  subTrackEl.track.mode = on ? "showing" : "hidden";
  $("subBtn").textContent = "Phụ đề: " + (on ? "bật" : "tắt");
});
$("pipBtn").addEventListener("click", async () => {
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else await $("video").requestPictureInPicture();
  } catch { toast("Thiết bị này không hỗ trợ PiP trong trình duyệt."); }
});
$("fsBtn").addEventListener("click", () => {
  const el = $("video");
  if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
  else if (el.webkitEnterFullscreen) el.webkitEnterFullscreen();
});
document.addEventListener("keydown", (e) => {
  if ($("playerOverlay").hidden) return;
  const el = $("video");
  if (e.key === "Escape") closePlayer();
  if (e.key === "ArrowRight") el.currentTime += 10;
  if (e.key === "ArrowLeft") el.currentTime -= 10;
  if (e.key === " ") { e.preventDefault(); el.paused ? el.play() : el.pause(); }
});

$("settingsBtn").addEventListener("click", () => {
  $("settingsClientId").value = clientId();
  $("settingsRootFolder").value = rootFolderName();
  $("settingsDialog").showModal();
});
$("closeSettingsBtn").addEventListener("click", () => $("settingsDialog").close());
$("saveSettingsBtn").addEventListener("click", () => {
  const v = $("settingsClientId").value.trim();
  if (v) localStorage.setItem("dm_client_id", v);
  localStorage.setItem("dm_root_folder", $("settingsRootFolder").value.trim() || "Pikpak");
  tokenClient = null;
  $("settingsDialog").close();
  refreshAuthUI();
  if (tokenValid()) loadLibrary().catch(() => {});
});
$("signOutBtn").addEventListener("click", signOut);

// ---------- Khởi động ----------
(async function boot() {
  if ("serviceWorker" in navigator) {
    try {
      await navigator.serviceWorker.register("sw.js");
      await navigator.serviceWorker.ready;
      // Lần đầu cài, trang chưa được SW điều khiển thì luồng stream chưa
      // đi qua lớp gắn header: tải lại một lần duy nhất.
      if (!navigator.serviceWorker.controller && !sessionStorage.getItem("dm_sw_reloaded")) {
        sessionStorage.setItem("dm_sw_reloaded", "1");
        location.reload();
        return;
      }
    } catch { /* vẫn xem được thư viện, stream sẽ báo lỗi rõ */ }
  }
  const t = savedToken();
  if (t) idbSet("token", t);
  refreshAuthUI();
  const waitGis = setInterval(() => {
    if (window.google?.accounts?.oauth2) { clearInterval(waitGis); initAuth(); }
  }, 200);
  setTimeout(() => clearInterval(waitGis), 10000);
  if (tokenValid()) onSignedIn();
  else if (clientId()) $("welcome").hidden = false;
})();
