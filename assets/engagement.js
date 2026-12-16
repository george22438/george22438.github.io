(function () {
  var NS = "thegarciareport";
  var BASE = "https://abacus.jasoncameron.dev";

  function ready(fn) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", fn);
    } else {
      fn();
    }
  }

  ready(function () {
    var root = document.querySelector("[data-like-slug]");
    if (!root) return;
    var slug = root.getAttribute("data-like-slug");
    if (!slug) return;

    var btn = root.querySelector(".glove-like");
    var countEl = root.querySelector(".glove-like-count");
    if (!btn || !countEl) return;

    var storageKey = "tgr-liked:" + slug;
    var liked = false;
    try {
      liked = localStorage.getItem(storageKey) === "1";
    } catch (e) {}

    function setLikedUI(on) {
      btn.classList.toggle("is-liked", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    }

    function setCount(n) {
      countEl.textContent = String(n);
    }

    setLikedUI(liked);

    fetch(BASE + "/get/" + encodeURIComponent(NS) + "/" + encodeURIComponent("like-" + slug))
      .then(function (r) {
        return r.json();
      })
      .then(function (data) {
        if (data && typeof data.value === "number") setCount(data.value);
      })
      .catch(function () {});

    btn.addEventListener("click", function () {
      if (liked) return;
      liked = true;
      setLikedUI(true);
      try {
        localStorage.setItem(storageKey, "1");
      } catch (e) {}
      var current = parseInt(countEl.textContent, 10);
      if (!isNaN(current)) setCount(current + 1);
      fetch(BASE + "/hit/" + encodeURIComponent(NS) + "/" + encodeURIComponent("like-" + slug))
        .then(function (r) {
          return r.json();
        })
        .then(function (data) {
          if (data && typeof data.value === "number") setCount(data.value);
        })
        .catch(function () {});
    });
  });
})();

/* ---- Share button (Dec 16, 2026): phone share sheet when available, copy-link fallback ---- */
(function () {
  function ready(fn) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", fn);
    else fn();
  }
  ready(function () {
    var btn = document.querySelector(".tgr-share");
    if (!btn) return;
    var status = document.querySelector(".tgr-share-status");
    var t = null;
    function canon() {
      var l = document.querySelector('link[rel="canonical"]');
      return (l && l.href) || location.href.split("#")[0];
    }
    function title() {
      var h = document.querySelector("article h1, main h1");
      return (h && h.textContent.replace(/\s+/g, " ").trim()) || document.title;
    }
    function say(msg) {
      if (!status) return;
      status.textContent = msg;
      status.classList.add("is-on");
      clearTimeout(t);
      t = setTimeout(function () { status.classList.remove("is-on"); status.textContent = ""; }, 2600);
    }
    function fallback(url) {
      var ta = document.createElement("textarea");
      ta.value = url;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "0";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) {}
      document.body.removeChild(ta);
      say(ok ? "Link copied" : "Copy this link: " + url);
    }
    function copy(url) {
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(url).then(function () { say("Link copied"); }, function () { fallback(url); });
      } else fallback(url);
    }
    btn.addEventListener("click", function () {
      var url = canon();
      if (navigator.share) {
        navigator.share({ title: title(), url: url }).catch(function (e) {
          if (!e || e.name !== "AbortError") copy(url);
        });
        return;
      }
      copy(url);
    });
  });
})();
