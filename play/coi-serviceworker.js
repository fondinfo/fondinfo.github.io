/* Minimal Cross-Origin Isolation Service Worker for SharedArrayBuffer on static hosts (e.g. GitHub Pages). */
if (typeof window === "undefined") {
  self.addEventListener("install", () => self.skipWaiting());
  self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

  const isSafari =
    typeof navigator !== "undefined" &&
    /^((?!chrome|android|crios|fxios|edgios).)*safari/i.test(navigator.userAgent);
  const coepHeader = isSafari ? "require-corp" : "credentialless";

  self.addEventListener("fetch", event => {
    const req = event.request;
    if (req.cache === "only-if-cached" && req.mode !== "same-origin") return;
    if (new URL(req.url).origin !== self.location.origin) return;

    event.respondWith(
      fetch(req)
        .then(res => {
          if (res.status === 0) return res;
          const headers = new Headers(res.headers);
          headers.set("Cross-Origin-Embedder-Policy", coepHeader);
          headers.set("Cross-Origin-Opener-Policy", "same-origin");
          headers.set("Cross-Origin-Resource-Policy", "same-origin");
          return new Response(res.body, {
            status: res.status,
            statusText: res.statusText,
            headers,
          });
        })
        .catch(err => {
          console.error("COI SW fetch error:", err);
          throw err;
        })
    );
  });
} else {
  (() => {
    if (window.crossOriginIsolated) {
      sessionStorage.removeItem("coiReloaded");
      return;
    }
    if (!window.isSecureContext || !("serviceWorker" in navigator)) return;

    const scriptSrc = document.currentScript && document.currentScript.src
      ? document.currentScript.src
      : new URL("coi-serviceworker.js", location.href).href;

    const reloadOnce = () => {
      if (sessionStorage.getItem("coiReloaded")) return;
      sessionStorage.setItem("coiReloaded", "1");
      location.reload();
    };

    navigator.serviceWorker.register(scriptSrc).then(reg => {
      if (reg.active && !navigator.serviceWorker.controller) {
        reloadOnce();
        return;
      }
      const sw = reg.installing || reg.waiting;
      if (sw) {
        sw.addEventListener("statechange", e => {
          if (e.target.state === "activated") reloadOnce();
        });
      }
    }).catch(err => console.warn("COI Service Worker unavailable:", err));
  })();
}
