/* The Garcia Report service worker. Cache version is injected at build time.
 *
 * Speed strategy (2026-12-15):
 *  - HTML pages: stale-while-revalidate. A cached page opens instantly; the SW refreshes it in the background
 *    (conditional request) so the next view is current. Never-seen pages go to the network as before.
 *  - Main nav pages + app shell (CSS, JS, fonts, logo) are precached at install.
 *  - Static same-origin assets: versioned (?v=) files are cache-first, others stale-while-revalidate.
 *  - Live data is NEVER cached here: Firebase/Firestore/RTDB/API calls are cross-origin (ignored by this worker)
 *    and same-origin JSON fetches (card JSON, pool.json) are not navigations/assets, so they hit the network.
 *    Data pages fetch their live data in the page itself on every load.
 */
var VERSION = "20261216184259";
var PREFIX = "tgr-";
var PAGES = PREFIX + "pages-" + VERSION;
var STATIC = PREFIX + "static-" + VERSION;
var OFFLINE_URL = "/offline.html";
var MAX_PAGES = 150;
var MAX_STATIC = 400;
// Firebase web SDK files are versioned and immutable; cache them (code only, no data) so Play pages boot fast.
var SDK_PREFIX = "https://www.gstatic.com/firebasejs/";
var PRECACHE_PAGES = [
  "/", "/tiktok-snippets/", "/rankings/", "/fantasy/", "/pickem/", "/dynasty/",
  "/pickem/leaderboard/", "/ufc/", "/boxing/", "/live/",
  "/interviews/", "/next-card/", "/next-boxing-card/", "/film-room/"
];
// Pages whose HTML itself carries time-sensitive content: try the network first (short timeout), cache as fallback.
var FRESH_FIRST = ["/live/"];
var FRESH_TIMEOUT_MS = 2500;
var PRECACHE_STATIC = [
  "/assets/logo.png", "/assets/icon-192.png", "/assets/favicon.png",
  "/assets/fonts/inter-latin.woff2", "/assets/fonts/bebas-neue-latin.woff2",
  "/assets/fonts/inter-latin-ext.woff2", "/assets/fonts/bebas-neue-latin-ext.woff2"
];

function cacheable(res) {
  return res && res.ok && res.status === 200 && res.type === "basic";
}
function isHtml(res) {
  var ct = res.headers.get("content-type") || "";
  return ct.indexOf("text/html") !== -1;
}
// One cache entry per page path (query strings and #hashes don't change a static page's HTML).
function pageKey(url) {
  return new Request(url.origin + url.pathname);
}
function trim(cacheName, max) {
  return caches.open(cacheName).then(function (c) {
    return c.keys().then(function (keys) {
      var extra = keys.length - max;
      var jobs = [];
      for (var i = 0; i < extra; i++) jobs.push(c.delete(keys[i]));
      return Promise.all(jobs);
    });
  });
}

// Fetch a page fresh (conditional) and store it. Resolves to the response (or null on failure).
function refreshPage(url) {
  var key = pageKey(url);
  return fetch(new Request(key.url, { cache: "no-cache", credentials: "same-origin" }))
    .then(function (res) {
      if (cacheable(res) && !res.redirected && isHtml(res)) {
        var copy = res.clone();
        return caches.open(PAGES).then(function (c) { return c.put(key, copy); }).then(function () { return res; });
      }
      return null;
    })
    .catch(function () { return null; });
}

// Pull every same-origin /assets/ file a page references into the static cache (reusing older caches' copies).
function cacheAssetsOf(res, baseUrl) {
  return res.clone().text().then(function (html) {
    var found = {};
    var re = /(?:src|href)=["']([^"']+)["']/g, m;
    while ((m = re.exec(html))) {
      var u;
      try { u = new URL(m[1], baseUrl); } catch (e) { continue; }
      if (u.origin !== self.location.origin) continue;
      if (u.pathname.indexOf("/assets/") !== 0) continue;
      if (!/\.(css|js|woff2|png)$/.test(u.pathname)) continue;
      found[u.href] = 1;
    }
    return caches.open(STATIC).then(function (cache) {
      return Promise.all(Object.keys(found).map(function (href) {
        var req = new Request(href);
        return cache.match(req).then(function (have) {
          if (have) return;
          return caches.match(req).then(function (old) {
            if (old) return cache.put(req, old);
            return fetch(req).then(function (r) { if (cacheable(r)) return cache.put(req, r); });
          });
        }).catch(function () {});
      }));
    });
  }).catch(function () {});
}

self.addEventListener("install", function (event) {
  event.waitUntil(
    Promise.all([
      // offline fallback + main nav pages (+ the CSS/JS/fonts they use)
      caches.open(PAGES).then(function (pages) {
        var list = [OFFLINE_URL].concat(PRECACHE_PAGES);
        return Promise.all(list.map(function (p) {
          var url = new URL(p, self.location.origin);
          return fetch(new Request(url.href, { cache: "reload" }))
            .then(function (res) {
              if (!cacheable(res) || res.redirected) return;
              return pages.put(pageKey(url), res.clone()).then(function () {
                return p === OFFLINE_URL ? null : cacheAssetsOf(res, url.href);
              });
            })
            .catch(function () {});
        }));
      }),
      caches.open(STATIC).then(function (cache) {
        return Promise.all(PRECACHE_STATIC.map(function (p) {
          var req = new Request(new URL(p, self.location.origin).href);
          return cache.match(req).then(function (have) {
            if (have) return;
            return caches.match(req).then(function (old) {
              if (old) return cache.put(req, old);
              return fetch(req).then(function (r) { if (cacheable(r)) return cache.put(req, r); });
            });
          }).catch(function () {});
        }));
      })
    ]).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.map(function (key) {
          if (key.indexOf(PREFIX) === 0 && key !== PAGES && key !== STATIC) {
            return caches.delete(key);
          }
        })
      );
    }).then(function () { return self.clients.claim(); })
  );
});

// HTML navigations: serve the cached copy immediately, refresh it in the background.
function handleNavigation(event) {
  var req = event.request;
  var url = new URL(req.url);
  var key = pageKey(url);
  return caches.open(PAGES).then(function (cache) {
    return cache.match(key).then(function (hit) {
      if (hit && FRESH_FIRST.indexOf(url.pathname) !== -1) {
        var timeout = new Promise(function (resolve) { setTimeout(function () { resolve(hit); }, FRESH_TIMEOUT_MS); });
        var live = fetch(req).then(function (res) {
          if (cacheable(res) && !res.redirected && isHtml(res)) {
            var copy = res.clone();
            event.waitUntil(cache.put(key, copy));
          }
          return res;
        }).catch(function () { return hit; });
        return Promise.race([live, timeout]);
      }
      if (hit) {
        event.waitUntil(refreshPage(url).then(function () { return trim(PAGES, MAX_PAGES); }));
        return hit;
      }
      // Not cached yet: go to the network (same as before), and remember the page for next time.
      return fetch(req)
        .then(function (res) {
          if (cacheable(res) && !res.redirected && isHtml(res)) {
            var copy = res.clone();
            event.waitUntil(cache.put(key, copy).then(function () { return trim(PAGES, MAX_PAGES); }));
          }
          return res;
        })
        .catch(function () {
          return cache.match(OFFLINE_URL).then(function (off) { return off || Response.error(); });
        });
    });
  });
}

// Same-origin CSS/JS/images/fonts: versioned URLs (?v=...) never change -> cache-first; others stale-while-revalidate.
function handleStatic(event) {
  var req = event.request;
  var versioned = /[?&]v=/.test(req.url);
  return caches.open(STATIC).then(function (cache) {
    return cache.match(req).then(function (hit) {
      if (hit && versioned) return hit;
      var network = fetch(req)
        .then(function (res) {
          if (cacheable(res)) {
            var copy = res.clone();
            cache.put(req, copy).then(function () { return trim(STATIC, MAX_STATIC); }).catch(function () {});
          }
          return res;
        })
        .catch(function () {
          return hit || cache.match(req, { ignoreSearch: true }).then(function (h) {
            return h || Response.error();
          });
        });
      if (hit) {
        event.waitUntil(network.catch(function () {}));
        return hit;
      }
      return network;
    });
  });
}

// Immutable Firebase SDK scripts (cross-origin, versioned path): cache-first.
function handleSdk(event) {
  var req = event.request;
  return caches.open(STATIC).then(function (cache) {
    return cache.match(req).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (res) {
        if (res && (res.ok || res.type === "opaque")) cache.put(req, res.clone()).catch(function () {});
        return res;
      });
    });
  });
}

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);

  if (req.url.indexOf(SDK_PREFIX) === 0 && req.destination === "script") {
    event.respondWith(handleSdk(event));
    return;
  }
  // Never touch other cross-origin requests (Firebase data, Giscus, YouTube, like counter, analytics).
  if (url.origin !== self.location.origin) return;
  if (url.pathname === "/sw.js") return;

  if (req.mode === "navigate") {
    event.respondWith(handleNavigation(event));
    return;
  }
  var dest = req.destination;
  if (dest === "video" || dest === "audio" || req.headers.has("range")) return;
  if (
    dest === "style" || dest === "script" || dest === "image" || dest === "font" ||
    url.pathname.indexOf("/assets/") === 0
  ) {
    event.respondWith(handleStatic(event));
  }
});

// Pages ask us to warm likely next pages (tap/touch, links in view, nav tabs). Only HTML pages, only same-origin.
self.addEventListener("message", function (event) {
  var d = event.data;
  if (!d || d.type !== "warm" || !Array.isArray(d.urls)) return;
  var jobs = d.urls.slice(0, 40).map(function (u) {
    var url;
    try { url = new URL(u, self.location.origin); } catch (e) { return null; }
    if (url.origin !== self.location.origin) return null;
    if (/\.[a-z0-9]{2,5}$/i.test(url.pathname) && !/\.html$/i.test(url.pathname)) return null;
    return caches.open(PAGES).then(function (c) {
      return c.match(pageKey(url)).then(function (have) {
        if (have && !d.refresh) return;
        return refreshPage(url);
      });
    });
  }).filter(Boolean);
  event.waitUntil(Promise.all(jobs).then(function () { return trim(PAGES, MAX_PAGES); }));
});

// Dynasty draft alerts: tapping a notification opens (or focuses) that league's Draft tab.
self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var url = (event.notification.data && event.notification.data.url) || "/dynasty/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
      var base = url.split("#")[0];
      for (var i = 0; i < list.length; i++) {
        if (list[i].url.split("#")[0] === base && "focus" in list[i]) return list[i].focus();
      }
      return self.clients.openWindow ? self.clients.openWindow(url) : null;
    })
  );
});
