/**
 * AirLocal Service Worker
 * - 앱 셸(HTML, CSS, JS, 아이콘)만 캐시하여 PWA 설치 및 빠른 실행 지원
 * - Firebase / Google API / 외부 네트워크 요청은 항상 네트워크로 통과
 */

const CACHE_NAME = "airlocal-v2";
const APP_SHELL = [
  "./",
  "./index.html",
  "./config.js",
  "./manifest.json",
  "./css/styles.css",
  "./js/app.js",
  "./js/firebase-init.js",
  "./js/device-utils.js",
  "./js/presence.js",
  "./js/webrtc.js",
  "./js/storage-fallback.js",
  "./js/history.js",
  "./js/zip.js",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png",
  "./icons/icon.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // 외부 도메인(Firebase SDK CDN, Firestore, Storage, Google Auth 등)은 캐시하지 않음
  if (url.origin !== self.location.origin) {
    return;
  }

  // config.js는 사용자가 수정할 수 있으므로 항상 네트워크 우선
  if (url.pathname.endsWith("/config.js")) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          return response;
        })
        .catch(() => caches.match(request))
    );
    return;
  }

  // 앱 셸은 네트워크 우선 + 실패 시 캐시 폴백 (업데이트 즉시 반영)
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.status === 200) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
        }
        return response;
      })
      .catch(() =>
        caches.match(request).then((cached) => cached || caches.match("./index.html"))
      )
  );
});
