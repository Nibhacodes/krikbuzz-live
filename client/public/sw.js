const CACHE_NAME = "krikbuzz-live-v2";
const SHELL_ASSETS = ["/", "/index.html", "/manifest.json", "/icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    event.request.method !== "GET" ||
    url.pathname.startsWith("/api") ||
    url.pathname.startsWith("/ws")
  ) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res.ok && url.origin === self.location.origin) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return res;
      })
      .catch(() => caches.match(event.request).then((hit) => hit || caches.match("/index.html")))
  );
});

// Handle click on wicket notification -> ALWAYS focus this app tab & open Live Feed
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "/?tab=feed";

  event.waitUntil(
    (async () => {
      const allClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      const appClient = allClients.find(
        (c) => c.url.startsWith(self.location.origin) && "focus" in c
      );

      if (appClient) {
        try {
          await appClient.focus();
        } catch {
          // Ignore if OS blocks focus steal
        }
        appClient.postMessage({ type: "OPEN_LIVE_FEED" });
        return;
      }

      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })()
  );
});

self.addEventListener("push", (event) => {
  const data = event.data ? event.data.json() : { title: "WICKET!", body: "A wicket just fell!" };
  event.waitUntil(
    self.registration.showNotification(data.title || "Krikbuzz Live", {
      body: data.body || "Live match update",
      icon: "/icon.svg",
      badge: "/icon.svg",
      data: { url: "/?tab=feed" },
    })
  );
});