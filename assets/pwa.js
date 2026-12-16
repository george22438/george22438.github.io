(function () {
  // Service worker registration
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(function () {});
    });
  }

  var DISMISS_KEY = "tgr-install-dismissed";
  var VISITS_KEY = "tgr-visits";
  var SESSION_KEY = "tgr-install-shown";
  var DISMISS_DAYS = 30;

  function ls(get, key, val) {
    try {
      if (get) return localStorage.getItem(key);
      localStorage.setItem(key, val);
    } catch (e) { return null; }
  }
  function ss(get, key, val) {
    try {
      if (get) return sessionStorage.getItem(key);
      sessionStorage.setItem(key, val);
    } catch (e) { return null; }
  }

  // Never show the install hint inside social in-app browsers (TikTok etc.): they can't install PWAs
  // and the popup just covers the content visitors came for.
  var ua0 = navigator.userAgent || "";
  if (/musical_ly|tiktok|bytedance|trill/i.test(ua0)) return;

  var isStandalone =
    window.navigator.standalone === true ||
    (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
  if (isStandalone) return; // installed app: no hint, and the "Get the app" tile stays hidden

  // Count visits once per browser session.
  var visits = parseInt(ls(true, VISITS_KEY) || "0", 10);
  if (!ss(true, "tgr-visit-counted")) {
    visits += 1;
    ls(false, VISITS_KEY, String(visits));
    ss(false, "tgr-visit-counted", "1");
  }

  var ua = navigator.userAgent || "";
  var isIOS =
    /iphone|ipad|ipod/i.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  var isIOSSafari =
    isIOS && /safari/i.test(ua) &&
    !/crios|fxios|edgios|opios|gsa\/|fban|fbav|instagram|line\/|twitter|snapchat|pinterest/i.test(ua);

  var banner = null;
  var deferredPrompt = null;
  var hideTimer = null;

  function remove() {
    if (!banner) return;
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    banner.classList.remove("is-visible");
    var b = banner;
    banner = null;
    setTimeout(function () { if (b.parentNode) b.parentNode.removeChild(b); }, b.classList.contains("install-inline") ? 0 : 300);
  }

  function dismiss() {
    ls(false, DISMISS_KEY, String(Date.now()));
    remove();
  }

  function promptInstall() {
    if (!deferredPrompt) return remove();
    var p = deferredPrompt;
    deferredPrompt = null;
    p.prompt();
    p.userChoice.then(function (choice) {
      if (choice && choice.outcome === "dismissed") dismiss();
      else remove();
    }).catch(remove);
  }

  // Dec 16, 2026: the automatic hint no longer floats over the page. It sits in the page flow at the top of
  // the content (never over story text, fighter rows, fight rows or the tab bar), only from the second visit,
  // once per session, and only while the visitor is still at the top of the page so nothing shifts under them.
  // Tapping "Get the app" in the More sheet (manual) shows the same card as a small floating card on request.
  function show(mode, manual) {
    if (banner) return;
    if (!manual) {
      if (ss(true, SESSION_KEY) || visits < 2) return;
      var dismissedAt = parseInt(ls(true, DISMISS_KEY) || "0", 10);
      if (dismissedAt && Date.now() - dismissedAt < DISMISS_DAYS * 864e5) return;
      if ((window.pageYOffset || document.documentElement.scrollTop || 0) > 40) return;
    }
    var host = document.querySelector("main");
    if (!manual && !host) return;
    if (!manual) ss(false, SESSION_KEY, "1");
    banner = document.createElement("div");
    banner.className = "install-hint" + (manual ? "" : " install-inline");
    banner.setAttribute("role", manual ? "dialog" : "region");
    banner.setAttribute("aria-label", "Install The Garcia Report");
    var shareIcon =
      '<svg class="install-share" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">' +
      '<path fill="currentColor" d="M12 2l4 4-1.4 1.4L13 5.8V15h-2V5.8L9.4 7.4 8 6l4-4zM5 10h3v2H6v8h12v-8h-2v-2h3a1 1 0 011 1v10a1 1 0 01-1 1H5a1 1 0 01-1-1V11a1 1 0 011-1z"/></svg>';
    var text =
      mode === "ios"
        ? "Get The Garcia Report app: tap <strong>Share</strong> " + shareIcon +
          " then <strong>Add to Home Screen</strong>."
        : mode === "manual"
          ? "Get the app: open your browser menu and pick <strong>Install app</strong> or <strong>Add to Home screen</strong>."
          : "Get The Garcia Report app on your home screen.";
    banner.innerHTML =
      '<img class="install-icon" src="/assets/icon-192.png" alt="" width="40" height="40" />' +
      '<p class="install-text">' + text + "</p>" +
      (mode === "prompt" ? '<button type="button" class="install-btn">Install app</button>' : "") +
      '<button type="button" class="install-close" aria-label="Dismiss">&times;</button>';
    if (manual) document.body.appendChild(banner);
    else host.insertBefore(banner, host.firstChild);
    banner.querySelector(".install-close").addEventListener("click", manual ? remove : dismiss);
    var btn = banner.querySelector(".install-btn");
    if (btn) btn.addEventListener("click", promptInstall);
    if (manual) {
      requestAnimationFrame(function () {
        requestAnimationFrame(function () { if (banner) banner.classList.add("is-visible"); });
      });
      hideTimer = setTimeout(remove, 12000);
    } else {
      banner.classList.add("is-visible");
    }
  }

  // "Get the app" tile in the phone More sheet: always available in a phone browser (not in the installed app).
  function manualInstall(e) {
    e.preventDefault();
    var x = document.querySelector(".tgr-sheet:not([hidden]) [data-close]");
    if (x) x.click();
    if (deferredPrompt) return promptInstall();
    remove();
    show(isIOS ? "ios" : "manual", true);
  }
  [].forEach.call(document.querySelectorAll("[data-install]"), function (el) {
    el.hidden = false;
    el.addEventListener("click", manualInstall);
  });

  if (isIOSSafari) show("ios");

  window.addEventListener("beforeinstallprompt", function (e) {
    e.preventDefault();
    deferredPrompt = e;
    show("prompt");
  });

  window.addEventListener("appinstalled", function () {
    ls(false, DISMISS_KEY, String(Date.now() + 3650 * 864e5));
    remove();
    [].forEach.call(document.querySelectorAll("[data-install]"), function (el) { el.hidden = true; });
  });
})();


/* ---- Speed layer (2026-12-15): instant tap feedback, page warming, slow-load progress bar ---- */
(function () {
  var doc = document;
  function sameOriginPage(a) {
    if (!a || !a.href || a.target === "_blank" || a.hasAttribute("download")) return null;
    var u;
    try { u = new URL(a.href, location.href); } catch (e) { return null; }
    if (u.origin !== location.origin) return null;
    if (u.pathname === location.pathname && u.search === location.search && u.hash) return null; // in-page anchor
    if (/\.[a-z0-9]{2,5}$/i.test(u.pathname) && !/\.html$/i.test(u.pathname)) return null;
    return u;
  }

  // 1) Instant pressed state on touch/mouse down (cleared on up/cancel/scroll).
  var pressed = null;
  function clearPressed() { if (pressed) { pressed.classList.remove("tgr-pressed"); pressed = null; } }
  doc.addEventListener("pointerdown", function (e) {
    clearPressed();
    var a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!a || a.classList.contains("tgr-tab") || a.hasAttribute("data-sheet")) return;
    if (!sameOriginPage(a)) return;
    pressed = a;
    a.classList.add("tgr-pressed");
  }, { passive: true });
  ["pointerup", "pointercancel", "dragstart", "scroll"].forEach(function (t) {
    doc.addEventListener(t, clearPressed, { passive: true, capture: t === "scroll" });
  });

  // 2) Thin progress bar if a tapped page takes more than ~120ms (standalone apps have no browser spinner).
  var bar = null, barTimer = null;
  function showBar() {
    if (bar) return;
    bar = doc.createElement("div");
    bar.setAttribute("aria-hidden", "true");
    bar.style.cssText = "position:fixed;top:0;left:0;height:3px;width:0;background:#e10600;z-index:2147483000;" +
      "box-shadow:0 0 6px rgba(225,6,0,.7);transition:width 8s cubic-bezier(.1,.7,.2,1);pointer-events:none";
    doc.documentElement.appendChild(bar);
    bar.getBoundingClientRect();
    bar.style.width = "85%";
  }
  function hideBar() {
    clearTimeout(barTimer);
    barTimer = null;
    if (bar && bar.parentNode) bar.parentNode.removeChild(bar);
    bar = null;
  }
  window.addEventListener("pageshow", function () { hideBar(); clearPressed(); });
  doc.addEventListener("click", function (e) {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!a || a.hasAttribute("data-sheet")) return;
    var u = sameOriginPage(a);
    if (!u) return;
    setTimeout(function () {
      if (e.defaultPrevented) return;
      clearTimeout(barTimer);
      barTimer = setTimeout(showBar, 120);
    }, 0);
  });

  // 3) Warm likely next pages in the service worker's cache.
  var conn = navigator.connection || {};
  var saver = conn.saveData || /(^|-)2g$/.test(conn.effectiveType || "");
  function warm(urls, refresh) {
    if (!urls.length || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.ready.then(function (reg) {
      var sw = navigator.serviceWorker.controller || reg.active;
      if (sw) sw.postMessage({ type: "warm", urls: urls, refresh: !!refresh });
    }).catch(function () {});
  }
  function hrefs(sel) {
    var out = {};
    doc.querySelectorAll(sel).forEach(function (a) {
      var u = sameOriginPage(a);
      if (u) out[u.origin + u.pathname] = 1;
    });
    return Object.keys(out);
  }
  function idle(fn) {
    if (window.requestIdleCallback) requestIdleCallback(fn, { timeout: 4000 });
    else setTimeout(fn, 1500);
  }
  var WARM_KEY = "tgr-warm-at", WARM_EVERY = 3 * 60 * 1000;
  function warmNav() {
    var last = 0;
    try { last = parseInt(localStorage.getItem(WARM_KEY) || "0", 10) || 0; } catch (e) {}
    var due = Date.now() - last > WARM_EVERY;
    if (due) { try { localStorage.setItem(WARM_KEY, String(Date.now())); } catch (e) {} }
    warm(hrefs(".tgr-tab[href], .tgr-tile[href], .site-header nav a[href]").slice(0, 24), due);
  }
  window.addEventListener("load", function () { if (!saver) idle(warmNav); });
  doc.addEventListener("visibilitychange", function () {
    if (doc.visibilityState !== "visible" || saver) return;
    if ("serviceWorker" in navigator) navigator.serviceWorker.getRegistration().then(function (r) { if (r) r.update().catch(function () {}); }).catch(function () {});
    warmNav();
  });

  // Touch/hover: start fetching the page the moment a finger lands on a link.
  var touched = {};
  function onDown(e) {
    var a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    var u = a && sameOriginPage(a);
    if (!u) return;
    var k = u.origin + u.pathname;
    if (u.pathname === location.pathname || touched[k]) return;
    touched[k] = 1;
    warm([k], false);
  }
  doc.addEventListener("touchstart", onDown, { passive: true });
  doc.addEventListener("mousedown", onDown, { passive: true });

  // Links scrolling into view (articles, cards): warm up to 20 per page.
  if ("IntersectionObserver" in window && !saver) {
    var seen = 0, queue = [], flushT = null;
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (!en.isIntersecting) return;
        io.unobserve(en.target);
        var u = sameOriginPage(en.target);
        if (!u || u.pathname === location.pathname || seen >= 20) return;
        seen++;
        queue.push(u.origin + u.pathname);
      });
      if (queue.length && !flushT) flushT = setTimeout(function () { var q = queue; queue = []; flushT = null; warm(q, false); }, 400);
    }, { rootMargin: "0px 0px 200px 0px" });
    window.addEventListener("load", function () {
      idle(function () {
        var n = 0;
        doc.querySelectorAll("main a[href], .tgr-tile[href]").forEach(function (a) { if (n++ < 120 && sameOriginPage(a)) io.observe(a); });
      });
    });
  }
})();
