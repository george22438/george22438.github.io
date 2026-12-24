/* The Garcia Report — Dynasty League (phone-first).
 * Pages: /dynasty/ (sign in, my dynasty leagues, create, join) and /dynasty/league/?code=XXXXXX (one league:
 * Standings / My Gym / Free Agents / Trades / Chat / Draft / League tabs; Chat is coaches-only, dynastyChat/<CODE>).
 * Accounts = the Pick'em username + 4-digit PIN (Firebase email/password, pk-<name>@pickem.invalid), same as
 * Fantasy Leagues. Data: Realtime Database dynasty/<CODE> (rules: pickem-backend/dynasty/dynasty-rules.js are
 * the real gate). Scoring is written only by pickem-backend/dynasty/score-dynasty.js. */
(function () {
  "use strict";
  var seedEl = document.getElementById("dy-seed");
  var app = document.getElementById("dy-app");
  if (!seedEl || !app) return;
  var SEED = JSON.parse(seedEl.textContent);
  var MODE = SEED.mode; // "hub" | "league"
  var D = window.TGRDynasty;
  var SEASON = SEED.season || {};
  var LS_NAME = "tgrPickemName";
  var NAME_RE = /^[A-Za-z0-9_]{3,20}$/;
  var TEAM_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/;
  var PIN_RE = /^\d{4}$/;
  var CODE_RE = /^[A-Z0-9]{6,10}$/;
  var CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  var MAX_SLOTS = 5;
  var WARMUP_MS = 60000;
  var BLOCK = /(garciareport|thegarcia|tgrofficial|tgradmin|tgrstaff|[a4]dm[i1l]n|m[o0]d[e3]r[a4]t[o0]r|j[a4]k[e3]p[a4][uv][l1i]|f[u]+[c]?k|fvck|phuck|sh[i1]t|b[i1]tch|cunt|d[i1]ck|c[o0]cksuck|pussy|wh[o0]re|slut|twat|wank|[a4]ssh[o0]l|b[a4]st[a4]rd|p[o0]rn|p[e3]n[i1]s|v[a4]g[i1]n[a4]|n[a4]z[i1]|h[i1]tl[e3]r|n[i1]gg|n[i1]g[a4]|f[a4]gg|f[a4]g[o0]t|r[e3]t[a4]rd|k[i1]k[e3]|ch[i1]nk|w[e3]tb[a4]ck|b[e3][a4]n[e3]r|tr[a4]nny|dyk[e3]|sp[i1]ck|g[o0][o0]k|r[a4]gh[e3][a4]d|t[o0]w[e3]lh[e3][a4]d)/;

  var fbApp, auth, rdb, fsdb;
  var me = null, authReady = false, legacyNoPin = false, joinStep = "name", joinName = "";
  var RESERVED = {};
  var serverOffset = 0;
  var POOL = [], POOL_BY = {}, poolReady = false;
  var LOCKS = {};
  var L = { code: null, data: null, loaded: false };
  var myLeagues = null;
  var FA_PAGE = 80, DF_PAGE = 60, DQ_PAGE = 40;
  var ui = { tab: null, faQ: "", faSport: "all", faDiv: "", faSoon: false, faLimit: FA_PAGE, dfQ: "", dfSport: "all", dfDiv: "", dfSoon: false, dfLimit: DF_PAGE, dfFeed: "latest", handoff: null, dqQ: "", dqSport: "all", dqDiv: "", dqLimit: DQ_PAGE, dqOpen: false, qOpen: false, qAll: false, confirm: null, swapFor: null, gymSport: "all", gymSort: "draft", openGym: null, editGym: false, openRound: 1, msg: null };
  var pending = false, autoBackoff = 0;
  var Q = { list: [], loaded: false, ref: null, uid: null }; // my private pre-draft queue (dynastyQueue/{CODE}/{uid})
  var AUTOLOG = window.TGRDyAutoLog = []; // auto-picks this page made (for tests and support)
  var FORM_KEEP = {};

  // ---------- helpers
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function $(id) { return document.getElementById(id); }
  // status lines survive a re-render for a few seconds (a database update right after a tap would otherwise wipe an error)
  var STATUS_KEEP = {};
  function setStatus(id, text, kind) { STATUS_KEEP[id] = { text: text || "", kind: kind || "", at: Date.now() }; var el = $(id); if (!el) return; el.textContent = text || ""; el.className = "lg-status" + (kind ? " lg-status-" + kind : ""); }
  function restoreStatus() { var now = Date.now(); Object.keys(STATUS_KEEP).forEach(function (id) { var s = STATUS_KEEP[id]; if (now - s.at > 8000) { delete STATUS_KEEP[id]; return; } var el = $(id); if (el && !el.textContent && s.text) { el.textContent = s.text; el.className = "lg-status" + (s.kind ? " lg-status-" + s.kind : ""); } }); }
  function folded(s) { return String(s || "").toLowerCase().replace(/[ _.\-]/g, ""); }
  function reservedForMe(s) { var u = RESERVED[folded(s)]; return !!(u && me && u === me.uid); }
  function nameBlocked(s) { return BLOCK.test(folded(s)) && !reservedForMe(s); }
  // Gym names also block "The Garcia Report" look-alikes (same list as the RTDB rules); only the site's own account may use them
  var GYM_IMP = /(g[a4]rc[i1l][a4]r[e3]p[o0]rt|th[e3]g[a4]rc[i1l][a4]|^tgr$|^tgr(official|hq|staff|team)|^g[a4]rc[i1][a4]r[e3]p)/;
  function siteOwner() { return !!(me && RESERVED.thegarciareport && RESERVED.thegarciareport === me.uid); }
  function gymNameError(s) {
    var e = nameError(s, 2, 24, "Gym name"); if (e) return e;
    if (GYM_IMP.test(folded(String(s).trim())) && !siteOwner()) return "That Gym name is too close to The Garcia Report. Try another one.";
    return null;
  }
  function nameError(s, min, max, what) {
    s = String(s || "").trim();
    if (s.length < min || s.length > max) return what + " must be " + min + "\u2013" + max + " characters.";
    if (!TEAM_RE.test(s)) return what + " can use letters, numbers, spaces, _ . - (start with a letter or number).";
    if (nameBlocked(s)) return "That " + what.replace(/^(?!Gym)\w/, function (ch) { return ch.toLowerCase(); }) + " isn't allowed. Try another one.";
    return null;
  }
  function serverNow() { return Date.now() + serverOffset; }
  function sv() { return firebase.database.ServerValue.TIMESTAMP; }
  function leagueUrl(code) { return "/dynasty/league/?code=" + encodeURIComponent(code); }
  function absLeagueUrl(code) { return location.origin + leagueUrl(code); }
  function fmtDate(ms) { try { return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" }); } catch (e) { return ""; } }
  function fmtWhen(ms) { try { return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); } catch (e) { return ""; } }
  // ---------- draft schedule (Dec 14, 2026): meta/draftAt = ms epoch; entered and shown in Pacific time
  var PT_TZ = "America/Los_Angeles";
  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function tzParts(ms, tz) {
    var o = {};
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms)).forEach(function (p) { o[p.type] = p.value; });
    return o;
  }
  function ptOffsetMs(ms) { var p = tzParts(ms, PT_TZ); return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000; }
  /** "2027-01-01" + "21:00" in Pacific time -> ms epoch (handles PST/PDT) */
  function ptToMs(dateStr, timeStr) {
    var d = String(dateStr || "").split("-").map(Number), t = String(timeStr || "").split(":").map(Number);
    if (d.length !== 3 || t.length < 2 || d.some(isNaN) || t.some(isNaN)) return NaN;
    var wall = Date.UTC(d[0], d[1] - 1, d[2], t[0], t[1]);
    return wall - ptOffsetMs(wall - ptOffsetMs(wall));
  }
  function ptDateVal(ms) { var p = tzParts(ms, PT_TZ); return p.year + "-" + p.month + "-" + p.day; }
  function ptTimeVal(ms) { var p = tzParts(ms, PT_TZ); return pad2(+p.hour % 24) + ":" + p.minute; }
  function fmtPT(ms) { try { return new Date(ms).toLocaleString("en-US", { timeZone: PT_TZ, weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) + " PT"; } catch (e) { return ""; } }
  function fmtLocal(ms) { try { return new Date(ms).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }); } catch (e) { return ""; } }
  function viewerIsPT(ms) { return ptOffsetMs(ms) === -new Date(ms).getTimezoneOffset() * 60000; }
  /** "17d 04h 12m" / "4h 12m 05s" / "12m 05s" */
  function cdText(ms) {
    if (ms <= 0) return "";
    var s = Math.floor(ms / 1000), d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    if (d > 0) return d + "d " + pad2(h) + "h " + pad2(m) + "m";
    if (h > 0) return h + "h " + pad2(m) + "m " + pad2(sec) + "s";
    return m + "m " + pad2(sec) + "s";
  }
  function list(v) { if (!v) return []; return Array.isArray(v) ? v.filter(function (x) { return x != null; }) : Object.keys(v).sort(function (a, b) { return Number(a) - Number(b); }).map(function (k) { return v[k]; }).filter(function (x) { return x != null; }); }
  function plural(n, w) { return n + " " + w + (n === 1 ? "" : "s"); }
  function signed(n) { n = Number(n) || 0; return (n > 0 ? "+" : n < 0 ? "\u2212" : "") + Math.abs(n); }
  function dur(ms) {
    if (ms <= 0) return "0s";
    var s = Math.floor(ms / 1000), d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d > 0) return d + "d " + h + "h";
    if (h > 0) return h + "h " + m + "m";
    return m + ":" + String(s % 60).padStart(2, "0");
  }
  function sportChip(s) { return s === "boxing" ? '<span class="dy-chip dy-chip-box">\uD83E\uDD4A Boxing</span>' : '<span class="dy-chip dy-chip-ufc">UFC</span>'; }
  function loadScript(src) { return new Promise(function (res, rej) { var s = document.createElement("script"); s.async = false; s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s); }); }
  var SDK = "https://www.gstatic.com/firebasejs/10.14.1/";
  function ensureSdk() {
    if (window.firebase && firebase.database && firebase.auth && firebase.firestore) return Promise.resolve();
    // Start every SDK download at once (Dec 18, 2026 speed fix). The files used to load in two steps:
    // firebase-app first, then auth/database/firestore. loadScript marks injected scripts async=false,
    // so scripts injected together execute in insertion order and firebase-app still runs first.
    return Promise.all(["firebase-app-compat.js", "firebase-auth-compat.js", "firebase-database-compat.js", "firebase-firestore-compat.js"].map(function (f) { return loadScript(SDK + f); }));
  }
  function hasPinProvider(user) { return !!(user && user.providerData && user.providerData.some(function (p) { return p.providerId === "password"; })); }
  function pinEmail(name) { return "pk-" + name.toLowerCase() + "@pickem.invalid"; }
  function pinPassword(name, pin) { return "TGR-PK-" + name.toLowerCase() + "-" + pin; }

  // ---------- season
  function seasonStartMs() { return Date.parse(SEASON.seasonStartAt || (SEASON.seasonStart + "T00:00:00-08:00")); }
  function seasonEndMs() { return SEASON.seasonEnd ? Date.parse(SEASON.seasonEnd + "T23:59:59-08:00") : null; }
  function seasonBannerHtml(champ) {
    var now = serverNow(), st = seasonStartMs(), en = seasonEndMs();
    if (champ) {
      return '<div class="dy-champ" role="status"><span class="dy-champ-cup" aria-hidden="true">\uD83C\uDFC6</span><div><strong>' + esc(SEASON.season) + ' Champion</strong><span class="dy-champ-gym">' + esc(champ.gym) + '</span><span class="dy-champ-sub">Coach ' + esc(champ.coach) + " \u00b7 " + esc(signed(champ.pts)) + " pts</span></div></div>";
    }
    if (now < st) return '<div class="dy-season"><span class="dy-season-k">Season ' + esc(SEASON.season) + ' starts in</span><strong class="dy-cd" data-cd="' + st + '">' + dur(st - now) + '</strong><span class="dy-season-s">Points count from Jan 1, ' + esc(SEASON.season) + '. Build your Gym now.</span></div>';
    if (en && now < en) return '<div class="dy-season"><span class="dy-season-k">Season ' + esc(SEASON.season) + ' ends in</span><strong class="dy-cd" data-cd="' + en + '">' + dur(en - now) + '</strong><span class="dy-season-s">Ends after ' + esc(SEASON.seasonEndLabel || "UFC's last card of the year") + ".</span></div>";
    if (en && now >= en) return '<div class="dy-season"><span class="dy-season-k">Season ' + esc(SEASON.season) + ' is over</span><strong>Champion being crowned</strong></div>';
    return '<div class="dy-season dy-season-live"><span class="dy-season-k">Season ' + esc(SEASON.season) + ' is live</span><strong>Most points wins</strong><span class="dy-season-s">Ends after ' + esc(SEASON.seasonEndLabel || "UFC's last card of the year") + ".</span></div>";
  }
  function rulesHtml() {
    var m = meta(), trwMin = Number(m.trw) || D.TRADE_REVIEW_MIN, texMin = Number(m.tex) || D.TRADE_EXPIRE_MIN;
    var trwTxt = trwMin % 60 === 0 ? (trwMin / 60) + "-hour" : trwMin + "-minute";
    var texTxt = texMin % 60 === 0 ? plural(texMin / 60, "hour") : plural(texMin, "minute");
    return '<div class="dy-card dy-rules"><h3>Scoring</h3><ul class="dy-rule-list">' + D.RULES.map(function (r) {
      return '<li><span>' + esc(r.label) + '</span><strong class="' + (r.pts > 0 ? "dy-pos" : r.pts < 0 ? "dy-neg" : "") + '">' + signed(r.pts) + "</strong></li>";
    }).join("") + "</ul>" +
      '<p class="dy-fine">Every fight a fighter on your Gym has counts, UFC and boxing. Points go to the Gym that had the fighter when his fight started; dropping him later doesn\'t remove them. Totals can go negative.</p>' +
      '<p class="dy-fine">Season ' + esc(SEASON.season) + ": cards from Jan 1 through " + esc(SEASON.seasonEndLabel || "UFC's last card of the year") + ". Most points wins the championship. It's a dynasty: Gyms keep their fighters next season and points reset.</p>" +
      matchupsRulesNote() +
      '<p class="dy-fine">Free agency: any fighter not on a Gym is a free agent. Drop and add any time you have an open spot (20 max). Fighters lock when their own fight starts and unlock once results are in.</p>' +
      '<p class="dy-fine">Trades: offer up to ' + D.TRADE_MAX + ' fighters for up to ' + D.TRADE_MAX + ' on the Trades tab. Offers expire after ' + esc(texTxt) + '. Accepted trades get a ' + esc(trwTxt) + ' commissioner review (the commissioner can veto with a reason or approve early), then go through on their own. Fighters lock when their own fight starts; if a trade is ready while a fighter is locked, it is held and processes automatically once his card is scored.</p></div>';
  }

  // ---------- Firebase + account (same username + PIN as Pick'em / Fantasy)
  function initFirebase() {
    fbApp = firebase.apps.length ? firebase.app() : firebase.initializeApp(SEED.firebase);
    auth = fbApp.auth(); rdb = fbApp.database(); fsdb = fbApp.firestore();
    rdb.ref(".info/serverTimeOffset").on("value", function (s) { serverOffset = Number(s.val()) || 0; });
    rdb.ref("reserved/names").once("value").then(function (s) { RESERVED = s.val() || {}; }).catch(function () {});
  }
  var slotsPrefetch = null; // { uid, p } league-slot read started while the profile read is still running
  function watchAuth(cb, onUser) {
    auth.onAuthStateChanged(function (user) {
      legacyNoPin = false;
      if (!user) { slotsPrefetch = null; me = null; earlyMe = null; setSignedMarker(null); authReady = true; cb(); return; }
      if (onUser) { try { onUser(user); } catch (e) {} }
      if (MODE === "hub" && hasPinProvider(user)) slotsPrefetch = { uid: user.uid, p: rdb.ref("userDynasty/" + user.uid).once("value").catch(function () { return null; }) };
      if (slotsPrefetch) {
        // second pass (Dec 18, 2026): also start the per-league reads now, instead of after the profile read
        var sp = slotsPrefetch;
        sp.rows = sp.p.then(function (s) { return s ? readLeagueRows(sp.uid, s.val() || {}) : null; }).catch(function () { return null; });
      }
      fsdb.collection("players").doc(user.uid).get().then(function (s) {
        if (s.exists && hasPinProvider(user)) { me = { uid: user.uid, name: s.data().name }; try { localStorage.setItem(LS_NAME, me.name); } catch (e) {} }
        else { me = null; legacyNoPin = !!(s.exists && !hasPinProvider(user)); }
      }).catch(function () { me = null; }).then(function () { earlyMe = null; setSignedMarker(me ? me.uid : null); authReady = true; cb(); });
    });
  }
  function pinField(id, label) { return '<div class="lg-pin-field"><label for="' + id + '">' + label + '</label><input id="' + id + '" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" placeholder="\u2022\u2022\u2022\u2022" /></div>'; }
  function accountHtml() {
    if (!authReady) return '<div class="lg-account dy-account"><p class="lg-muted">Connecting\u2026</p></div>';
    if (me) return '<div class="lg-account lg-account-in dy-account"><span>Coach <strong>' + esc(me.name) + '</strong></span> <button type="button" class="lg-link" data-act="signout">Sign out</button></div>';
    if (legacyNoPin) return '<div class="lg-account dy-account"><p>Your Pick\'em username doesn\'t have a PIN yet. <a href="/pickem/">Set a PIN on Pick\'em</a>, then come back here.</p></div>';
    var body;
    if (joinStep === "name") {
      body = '<label for="dy-uname"><strong>Sign in or pick a username</strong> <span class="lg-muted">Same username + PIN as Pick\'em and Fantasy. No email needed.</span></label>' +
        '<div class="lg-row"><input id="dy-uname" type="text" maxlength="20" autocomplete="username" autocapitalize="off" spellcheck="false" placeholder="Username" /><button type="button" class="lg-btn" data-act="uname">Continue</button></div>';
    } else if (joinStep === "signin") {
      body = '<p><strong>Welcome back, ' + esc(joinName) + '.</strong> Enter your 4-digit PIN.</p><div class="lg-row">' + pinField("dy-pin", "PIN") + '<button type="button" class="lg-btn" data-act="signin">Sign in</button></div><button type="button" class="lg-link" data-act="back">Use a different username</button>';
    } else {
      body = '<p><strong>' + esc(joinName) + '</strong> is free. Choose a 4-digit PIN so you can sign in from any device.</p><div class="lg-row">' + pinField("dy-pin", "PIN") + pinField("dy-pin2", "Confirm PIN") + '<button type="button" class="lg-btn" data-act="create">Create account</button></div><button type="button" class="lg-link" data-act="back">Use a different username</button>';
    }
    return '<div class="lg-account dy-account" id="dy-account">' + body + '<p class="lg-status" id="dy-acct-status" role="status"></p></div>';
  }
  function friendlyAuthError(err, wrong) {
    var code = err && err.code;
    if (code === "auth/invalid-credential" || code === "auth/wrong-password" || code === "auth/user-not-found" || code === "auth/invalid-login-credentials") return wrong;
    if (code === "auth/too-many-requests") return "Too many tries. Please wait a few minutes and try again.";
    if (code === "auth/network-request-failed") return "Couldn't connect. Check your connection and try again.";
    return "Something went wrong. Please try again.";
  }
  function accountAction(act) {
    if (act === "signout") { auth.signOut(); setSignedMarker(null); try { localStorage.removeItem(LS_NAME); } catch (x) {} return true; }
    if (act === "back") { joinStep = "name"; joinName = ""; render(true); return true; }
    if (act === "uname") {
      var name = ($("dy-uname").value || "").trim();
      if (!NAME_RE.test(name)) { setStatus("dy-acct-status", "Use 3\u201320 letters, numbers or underscores (no spaces).", "err"); return true; }
      var blockedName = nameBlocked(name);
      setStatus("dy-acct-status", "Checking\u2026");
      fsdb.collection("usernames").doc(name.toLowerCase()).get().then(function (snap) {
        joinName = name;
        if (!snap.exists) { if (blockedName) { joinName = ""; return setStatus("dy-acct-status", "That username isn't allowed. Try another one.", "err"); } joinStep = "create"; render(true); return; }
        if (snap.data().pinSet === true) { joinStep = "signin"; render(true); return; }
        setStatus("dy-acct-status", "That username is taken. If it's yours, open Pick'em on the device where you chose it and set a PIN there.", "err");
      }).catch(function () { setStatus("dy-acct-status", "Couldn't check that username right now. Try again.", "err"); });
      return true;
    }
    if (act === "signin") {
      var pin = ($("dy-pin").value || "").trim();
      if (!PIN_RE.test(pin)) { setStatus("dy-acct-status", "Enter your 4-digit PIN.", "err"); return true; }
      setStatus("dy-acct-status", "Signing in\u2026");
      auth.signInWithEmailAndPassword(pinEmail(joinName), pinPassword(joinName, pin)).then(function () { joinStep = "name"; joinName = ""; })
        .catch(function (err) { setStatus("dy-acct-status", friendlyAuthError(err, "That PIN doesn't match this username. Try again."), "err"); });
      return true;
    }
    if (act === "create") {
      var p1 = ($("dy-pin").value || "").trim(), p2 = ($("dy-pin2").value || "").trim();
      if (!PIN_RE.test(p1)) { setStatus("dy-acct-status", "Your PIN must be 4 digits.", "err"); return true; }
      if (p1 !== p2) { setStatus("dy-acct-status", "Those PINs don't match.", "err"); return true; }
      var nm = joinName, lower = nm.toLowerCase();
      setStatus("dy-acct-status", "Saving\u2026");
      var start = auth.currentUser ? Promise.resolve(auth.currentUser) : auth.signInAnonymously().then(function (c) { return c.user; });
      start.then(function (user) {
        if (hasPinProvider(user)) return user;
        var cred = firebase.auth.EmailAuthProvider.credential(pinEmail(nm), pinPassword(nm, p1));
        return user.linkWithCredential(cred).then(function (r) { return r.user; });
      }).then(function (user) {
        var ts = firebase.firestore.FieldValue.serverTimestamp();
        var uref = fsdb.collection("usernames").doc(lower), pref = fsdb.collection("players").doc(user.uid);
        return fsdb.runTransaction(function (tx) {
          return tx.get(uref).then(function (snap) {
            if (snap.exists) throw new Error("taken");
            tx.set(uref, { uid: user.uid, createdAt: ts, pinSet: true });
            tx.set(pref, { name: nm, nameLower: lower, createdAt: ts });
          });
        }).then(function () { return user.getIdToken(true); });
      }).then(function () {
        me = { uid: auth.currentUser.uid, name: nm };
        try { localStorage.setItem(LS_NAME, nm); } catch (x) {}
        joinStep = "name"; joinName = "";
        afterAuth();
      }).catch(function (err) {
        var code = err && err.code;
        if ((err && err.message === "taken") || code === "auth/credential-already-in-use" || code === "auth/email-already-in-use" || code === "auth/provider-already-linked") setStatus("dy-acct-status", "That username is taken. Go back and try another one.", "err");
        else if (code === "permission-denied") setStatus("dy-acct-status", "That username isn't allowed or is taken. Try another one.", "err");
        else setStatus("dy-acct-status", friendlyAuthError(err, "Couldn't save right now. Please try again."), "err");
      });
      return true;
    }
    return false;
  }

  // ---------- fighter pool (static JSON built from verified sources) + locks
  function loadPool() {
    return fetch(SEED.poolUrl, { cache: "force-cache" }).then(function (r) { return r.json(); }).then(function (j) {
      // compact rows: [id, name, sport(u|b), division, record, rankLabel, value]
      POOL = (j.f || []).map(function (r) { return { id: r[0], n: r[1], s: r[2] === "b" ? "boxing" : "ufc", d: r[3] || "", r: r[4] || "", rk: r[5] || "", v: r[6] || 0, p: r[7] || "", q: (r[1] + " " + (r[3] || "")).toLowerCase() }; });
      POOL_BY = {}; POOL.forEach(function (f) { POOL_BY[f.id] = f; });
      poolReady = true;
    }).catch(function () { poolReady = true; });
  }
  function fighter(fid) { return POOL_BY[fid] || { id: fid, n: fid.replace(/-/g, " ").replace(/\b\w/g, function (c) { return c.toUpperCase(); }), s: "ufc", d: "", r: "", rk: "", v: 0 }; }
  function lockInfo(fid) {
    var l = LOCKS[fid]; if (!l || typeof l.at !== "number") return null;
    return { locked: serverNow() >= l.at, at: typeof l.cardAt === "number" ? l.cardAt : l.at };
  }
  function divisionsFor(sport) {
    var seen = {}, out = [];
    POOL.forEach(function (f) { if ((sport === "all" || f.s === sport) && f.d && !seen[f.d]) { seen[f.d] = 1; out.push(f.d); } });
    return out.sort();
  }

  // ---------- my dynasty leagues
  function readLeagueRows(uid, slots) {
    return Promise.all(Object.keys(slots).map(function (slot) {
      var code = slots[slot];
      return Promise.all([rdb.ref("dynasty/" + code + "/meta").once("value"), rdb.ref("dynasty/" + code + "/members/" + uid).once("value")]).then(function (r) {
        return { slot: slot, code: code, meta: r[0].val(), member: r[1].val() };
      }).catch(function () { return { slot: slot, code: code, meta: null, member: null }; });
    }));
  }
  function loadMyLeagues() {
    if (!me) { myLeagues = null; return Promise.resolve(); }
    var slotsRead;
    if (slotsPrefetch && slotsPrefetch.uid === me.uid) { slotsRead = slotsPrefetch.p.then(function (s) { return s || rdb.ref("userDynasty/" + me.uid).once("value"); }); }
    else slotsRead = rdb.ref("userDynasty/" + me.uid).once("value");
    var preRows = (slotsPrefetch && slotsPrefetch.uid === me.uid && slotsPrefetch.rows) ? slotsPrefetch.rows : null;
    slotsPrefetch = null;
    var uid = me.uid;
    var rowsRead = preRows ? preRows.then(function (rows) { return rows || slotsRead.then(function (s) { return readLeagueRows(uid, s.val() || {}); }); })
      : slotsRead.then(function (s) { return readLeagueRows(uid, s.val() || {}); });
    return rowsRead.then(function (rows) {
      if (rows) {
        (function () {
        rows.forEach(function (r) { if (!r.meta || !r.member) rdb.ref("userDynasty/" + me.uid + "/" + r.slot).remove().catch(function () {}); });
        myLeagues = rows.filter(function (r) { return r.meta && r.member; });
        })();
      }
    }).catch(function () { myLeagues = []; });
  }

  // ---------- Manage a dynasty league from "My dynasty leagues" (Dec 14, 2026): delete (commissioner) / leave (member, lobby only)
  var DY_SHEET = null;
  function closeDySheet() {
    Array.prototype.forEach.call(document.querySelectorAll(".lg-sheet, .lg-sheet-bg"), function (el) { el.remove(); });
    document.body.style.overflow = DY_SHEET ? DY_SHEET.prevOverflow : "";
    DY_SHEET = null;
  }
  function openDySheet(o) {
    closeDySheet();
    DY_SHEET = { prevOverflow: document.body.style.overflow, busy: false };
    document.body.style.overflow = "hidden";
    var bg = document.createElement("div"); bg.className = "lg-sheet-bg"; bg.setAttribute("data-sheet-close", "1");
    var sh = document.createElement("div"); sh.className = "lg-sheet"; sh.setAttribute("role", "dialog"); sh.setAttribute("aria-modal", "true"); sh.setAttribute("aria-labelledby", "lg-sheet-title");
    sh.innerHTML = '<h2 id="lg-sheet-title">' + esc(o.title) + "</h2><p>" + o.body + "</p>" +
      (o.typeName != null ? '<label class="lg-sheet-type" for="lg-sheet-typename">To confirm, type the league name <strong>' + esc(o.typeName) + '</strong></label><input id="lg-sheet-typename" class="lg-sheet-typeinput" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="done" />' : "") +
      '<div class="lg-sheet-actions"><button type="button" class="lg-btn lg-sheet-danger" data-sheet-go="1"' + (o.typeName != null ? " disabled" : "") + ">" + esc(o.confirm) + "</button>" +
      '<button type="button" class="lg-btn lg-sheet-cancel" data-sheet-close="1">Cancel</button></div><p class="lg-status" id="lg-sheet-status" role="status"></p>';
    document.body.appendChild(bg); document.body.appendChild(sh);
    sh.addEventListener("click", function (e) {
      var t = e.target.closest("[data-sheet-go]");
      if (!t || !DY_SHEET || DY_SHEET.busy) return;
      if (t.disabled) return;
      if (o.typeName != null && !sheetNameMatches(o.typeName)) return; // typed league name required before a delete
      DY_SHEET.busy = true; t.disabled = true;
      var st = document.getElementById("lg-sheet-status"); if (st) st.textContent = "Working\u2026";
      o.run().then(function () { closeDySheet(); return loadMyLeagues(); }).then(function () { render(); })
        .catch(function (err) { if (DY_SHEET) DY_SHEET.busy = false; t.disabled = false; if (st) { st.textContent = (err && err.userMsg) || "That didn't work. Check your connection and try again."; st.className = "lg-status err"; } });
    });
    var cancel = sh.querySelector(".lg-sheet-cancel"); if (cancel) cancel.focus();
    var tin = sh.querySelector("#lg-sheet-typename");
    if (tin) tin.addEventListener("input", function () { var go = sh.querySelector("[data-sheet-go]"); if (go && DY_SHEET && !DY_SHEET.busy) go.disabled = !sheetNameMatches(o.typeName); });
  }
  // Delete confirmation (Dec 21, 2026): the typed name must match the league name (ignoring capital letters and extra spaces).
  function sheetNameMatches(name) {
    var tin = document.getElementById("lg-sheet-typename"); if (!tin) return false;
    var norm = function (x) { return String(x || "").replace(/\s+/g, " ").trim().toLowerCase(); };
    return norm(name) !== "" && norm(tin.value) === norm(name);
  }
  document.addEventListener("click", function (e) {
    if (DY_SHEET && e.target.closest && e.target.closest("[data-sheet-close]")) closeDySheet();
  });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && DY_SHEET) closeDySheet(); });
  function clearMyDynastySlots(code) {
    return rdb.ref("userDynasty/" + me.uid).once("value").then(function (s) {
      var slots = s.val() || {}, p = {};
      Object.keys(slots).forEach(function (k) { if (slots[k] === code) p["userDynasty/" + me.uid + "/" + k] = null; });
      return Object.keys(p).length ? rdb.ref().update(p) : null;
    });
  }
  function deleteDynastyLeague(code) {
    return rdb.ref("dynasty/" + code + "/meta").once("value").then(function (s) {
      var m = s.val();
      if (!m) return clearMyDynastySlots(code);
      if (m.commish !== me.uid) { var e = new Error("commish"); e.userMsg = "Only the commissioner can delete this league."; throw e; }
      // Other members' slots are freed the next time they open the Dynasty page (a slot whose league is gone is removed).
      var p = {}; p["dynasty/" + code] = null; p["dynastyIndex/" + code] = null; p["dynastyQueue/" + code] = null; p["dynastyTrades/" + code] = null; p["dynastyTradeBox/" + code] = null; p["dynastyChat/" + code] = null; // queues, trade offers and the chat go with the league
      return rdb.ref().update(p).then(function () { return clearMyDynastySlots(code); });
    });
  }
  function leaveDynastyFromList(code) {
    return Promise.all([rdb.ref("dynasty/" + code + "/meta").once("value"), rdb.ref("dynasty/" + code + "/members/" + me.uid).once("value")]).then(function (r) {
      var m = r[0].val(), mm = r[1].val();
      if (!m || !mm) return clearMyDynastySlots(code);
      if (m.status !== "lobby") { var e = new Error("started"); e.userMsg = "You can only leave a dynasty league while it's still in the lobby."; throw e; }
      var p = {};
      p["dynasty/" + code + "/members/" + me.uid] = null;
      p["dynasty/" + code + "/seats/" + mm.seat] = null;
      p["userDynasty/" + me.uid + "/" + mm.slot] = null;
      p["dynastyQueue/" + code + "/" + me.uid] = null;
      p["dynasty/" + code + "/looks/" + mm.seat] = null;
      return rdb.ref().update(p);
    });
  }
  function openDynastyManage(b) {
    var code = b.getAttribute("data-code"), kind = b.getAttribute("data-kind");
    var name = "<strong>" + esc(b.getAttribute("data-name")) + "</strong>";
    if (kind === "ai") openDySheet({ title: "Delete this A.I. league?", body: name + " will be deleted, with its draft, Gyms and season, and your dynasty spot freed. This can't be undone.", confirm: "Delete league", typeName: b.getAttribute("data-name") || "", run: function () { return deleteDynastyLeague(code); } });
    else if (kind === "commish") openDySheet({ title: "Delete this league for everyone?", body: "You're the commissioner of " + name + ". Deleting it removes the league, its draft, every Gym and the whole season <strong>for every coach</strong>, and frees everyone's dynasty spot. This can't be undone.", confirm: "Delete league for everyone", typeName: b.getAttribute("data-name") || "", run: function () { return deleteDynastyLeague(code); } });
    else if (kind === "leave") openDySheet({ title: "Leave this league?", body: "You'll leave " + name + " and your dynasty spot is freed. The league stays for the other coaches.", confirm: "Leave league", run: function () { return leaveDynastyFromList(code); } });
  }

  function statusLabel(st) { return st === "lobby" ? "Lobby" : st === "drafting" ? "Drafting now" : st === "season" ? "Season " + SEASON.season : st || ""; }
  // Last "My dynasty leagues" list per coach, kept on this device so a returning coach sees it right away
  // while the fresh list loads (Dec 18, 2026 speed fix). Only the fields the list shows are stored.
  var MYL_KEY = "tgrDynastyMyLeagues:";
  var myLeaguesShown = null; // uid whose remembered list is on screen while the fresh one loads
  var earlyMe = null; // uid shown from the saved marker before Firebase confirmed the sign-in
  function readMyLeaguesCache(uid) {
    try {
      var v = JSON.parse(localStorage.getItem(MYL_KEY + uid) || "null");
      if (!Array.isArray(v)) return null;
      return v.filter(function (r) { return r && typeof r.code === "string" && r.meta && r.member; }).slice(0, MAX_SLOTS);
    } catch (e) { return null; }
  }
  function writeMyLeaguesCache(uid, rows) {
    try {
      localStorage.setItem(MYL_KEY + uid, JSON.stringify(rows.map(function (r) {
        return { slot: r.slot, code: r.code, meta: { name: r.meta.name || "", status: r.meta.status || "", commish: r.meta.commish || "", aiGyms: r.meta.aiGyms ? 1 : 0 }, member: { gym: r.member.gym || "" } };
      })));
    } catch (e) {}
  }
  // second pass (Dec 18, 2026): uid of the PIN coach who was signed in on this device when the page last
  // checked. Lets the saved list show as soon as the page script runs, before the Firebase libraries load.
  // Cleared on sign-out and whenever Firebase reports no signed-in coach.
  var SIGNED_KEY = "tgrDynastySignedInUid";
  function setSignedMarker(uid) { try { if (uid) localStorage.setItem(SIGNED_KEY, uid); else localStorage.removeItem(SIGNED_KEY); } catch (e) {} }
  // Reads Firebase Auth's saved session straight from IndexedDB (no SDK needed). Resolves the saved uid, or null.
  function storedAuthUid() {
    return new Promise(function (resolve) {
      var done = false;
      var finish = function (v) { if (!done) { done = true; resolve(v); } };
      try {
        if (!window.indexedDB) return finish(null);
        var req = indexedDB.open("firebaseLocalStorageDb");
        req.onerror = function () { finish(null); };
        req.onupgradeneeded = function () { try { req.transaction.abort(); } catch (e) {} finish(null); };
        req.onsuccess = function () {
          var db = req.result;
          try {
            if (!db.objectStoreNames.contains("firebaseLocalStorage")) { db.close(); return finish(null); }
            var all = db.transaction("firebaseLocalStorage", "readonly").objectStore("firebaseLocalStorage").getAll();
            all.onsuccess = function () {
              var uid = null;
              (all.result || []).forEach(function (e) {
                var k = e && e.fbase_key;
                if (typeof k === "string" && k.indexOf("firebase:authUser:") === 0 && e.value && e.value.uid && !e.value.isAnonymous) {
                  var pd = e.value.providerData || [];
                  if (pd.some(function (x) { return x && x.providerId === "password"; })) uid = e.value.uid;
                }
              });
              db.close(); finish(uid);
            };
            all.onerror = function () { db.close(); finish(null); };
          } catch (e) { try { db.close(); } catch (x) {} finish(null); }
        };
        setTimeout(function () { finish(null); }, 3000);
      } catch (e) { finish(null); }
    });
  }
  function showEarlyRememberedLeagues() {
    if (MODE !== "hub") return;
    var uid = ""; try { uid = localStorage.getItem(SIGNED_KEY) || ""; } catch (e) {}
    if (!uid || !readMyLeaguesCache(uid)) return;
    storedAuthUid().then(function (savedUid) {
      // only if Firebase's own saved session is still this coach, and Firebase hasn't already answered
      if (!savedUid || savedUid !== uid || authReady || myLeagues != null || me) return;
      var cached = readMyLeaguesCache(uid);
      if (!cached || !cached.length) return;
      var name = ""; try { name = localStorage.getItem(LS_NAME) || ""; } catch (e) {}
      me = { uid: uid, name: name }; earlyMe = uid;
      myLeagues = cached; myLeaguesShown = uid;
      render();
    });
  }
  function showRememberedLeagues(user) {
    if (MODE !== "hub" || !user || !hasPinProvider(user) || myLeagues != null) return;
    var cached = readMyLeaguesCache(user.uid);
    if (!cached || !cached.length) return;
    var name = ""; try { name = localStorage.getItem(LS_NAME) || ""; } catch (e) {}
    if (!me) me = { uid: user.uid, name: name };
    myLeagues = cached; myLeaguesShown = user.uid;
    render();
  }
  function myLeaguesHtml() {
    if (!me) return "";
    if (myLeagues == null) return '<div class="dy-card dy-mycard"><p class="lg-muted">Loading your leagues\u2026</p></div>';
    if (!myLeagues.length) return '<div class="dy-card dy-mycard"><h2 class="dy-h2">My dynasty leagues</h2><p class="lg-muted">No leagues yet. Create one below or open an invite link from a friend.</p></div>';
    return '<div class="dy-card dy-mycard"><h2 class="dy-h2">My dynasty leagues</h2><ul class="dy-mylist">' + myLeagues.map(function (r) {
      var kind = r.meta.commish === me.uid ? (r.meta.aiGyms ? "ai" : "commish") : (r.meta.status === "lobby" ? "leave" : "");
      return '<li class="dy-myli">' + '<a class="dy-myrow" href="' + leagueUrl(r.code) + '"><span class="dy-myname">' + esc(r.meta.name) + '</span><span class="dy-mysub">' + esc(r.member.gym) + " \u00b7 " + esc(statusLabel(r.meta.status)) + '</span><span class="dy-go" aria-hidden="true">\u203A</span></a>' + (kind ? '<button type="button" class="lg-my-manage dy-manage" data-act="dy-manage" data-code="' + esc(r.code) + '" data-kind="' + kind + '" data-name="' + esc(r.meta.name) + '" aria-label="Manage ' + esc(r.meta.name) + '" aria-haspopup="dialog">\u22ef</button>' : "") + "</li>";
    }).join("") + '</ul><p class="dy-fine">' + myLeagues.length + " of " + MAX_SLOTS + " dynasty spots used.</p></div>";
  }
  function selectHtml(id, label, opts, val) {
    return '<label class="dy-field"><span>' + label + '</span><select id="' + id + '">' + opts.map(function (o) { return '<option value="' + o[0] + '"' + (String(o[0]) === String(val) ? " selected" : "") + ">" + esc(o[1]) + "</option>"; }).join("") + "</select></label>";
  }
  function createFormHtml() {
    var coachOpts = []; for (var i = 2; i <= D.MAX_COACHES; i++) coachOpts.push([i, i + " coaches"]);
    return '<div class="dy-card" id="dy-create"><h2 class="dy-h2">Start a dynasty league</h2>' +
      '<label class="dy-field"><span>League name</span><input id="dy-lname" type="text" maxlength="32" placeholder="e.g. Fresno Fight Club" /></label>' +
      '<label class="dy-field"><span>Your Gym name</span><input id="dy-gname" type="text" maxlength="24" placeholder="e.g. Body Shot Barn" /></label>' +
      '<div class="dy-grid2">' + selectHtml("dy-coaches", "Max coaches", coachOpts, 8) +
      selectHtml("dy-clock", "Pick clock", D.CLOCK_CHOICES.map(function (c) { return [c, c + " sec"]; }), 120) + "</div>" +
      '<p class="dy-fine">20-round draft, Gyms hold 20 fighters. The draft ends when every Gym has 20.</p>' +
      '<button type="button" class="lg-btn dy-btn-big" data-act="create-league">Create league</button><p class="lg-status" id="dy-create-status" role="status"></p></div>';
  }
  function codeBoxHtml() {
    return '<div class="dy-card" id="dy-code-card"><h2 class="dy-h2">Have a code?</h2><p class="dy-fine">Got a league code from a friend? Enter it to open the league.</p><div class="lg-row"><input id="dy-code" type="text" maxlength="10" autocapitalize="characters" placeholder="League code" /><button type="button" class="lg-btn" data-act="goto-code">Open</button></div><p class="lg-status" id="dy-code-status" role="status"></p></div>';
  }
  function aiFormHtml() {
    var aiOpts = []; for (var i = 1; i <= D.MAX_COACHES - 1; i++) aiOpts.push([i, plural(i, "A.I. Gym")]);
    return '<div class="dy-card dy-aicard" id="dy-ai"><h2 class="dy-h2">Play against A.I.</h2><p class="dy-fine">No friends needed: draft against A.I. Gyms right now. No pick clock when it\'s just you. A.I. Gyms score like everyone else and stay active in free agency after scored cards.</p>' +
      '<label class="dy-field"><span>Your Gym name</span><input id="dy-ai-gym" type="text" maxlength="24" placeholder="e.g. Iron Chin Academy" /></label>' +
      selectHtml("dy-ai-n", "Opponents", aiOpts, 7) + '<p class="dy-fine">20-round draft, Gyms hold 20 fighters. The draft ends when every Gym has 20.</p>' +
      '<button type="button" class="lg-btn dy-btn-big" data-act="create-ai">Play against A.I.</button><p class="lg-status" id="dy-ai-status" role="status"></p></div>';
  }
  function hubHtml() {
    return seasonBannerHtml(null) + accountHtml() + (me ? myLeaguesHtml() + aiFormHtml() + createFormHtml() : "") + codeBoxHtml() + rulesHtml();
  }
  function genCode() { var s = ""; var a = new Uint32Array(6); crypto.getRandomValues(a); for (var i = 0; i < 6; i++) s += CODE_CHARS[a[i] % CODE_CHARS.length]; return s; }
  function freeSlot() {
    return rdb.ref("userDynasty/" + me.uid).once("value").then(function (s) {
      var used = s.val() || {};
      for (var i = 1; i <= MAX_SLOTS; i++) if (!used["d" + i]) return "d" + i;
      return null;
    });
  }
  function createLeague() {
    var name = ($("dy-lname").value || "").trim(), gym = ($("dy-gname").value || "").trim();
    var e = nameError(name, 3, 32, "League name") || nameError(gym, 2, 24, "Gym name");
    if (e) return setStatus("dy-create-status", e, "err");
    var coaches = Number($("dy-coaches").value) || 8, rounds = D.DRAFT_ROUNDS, clock = Number($("dy-clock").value) || 120;
    writeNewLeague({ name: name, gym: gym, coaches: coaches, rounds: rounds, clock: clock, ai: 0 }, "dy-create-status", "#league");
  }
  function createAiLeague() {
    var gym = ($("dy-ai-gym").value || "").trim();
    var e = nameError(gym, 2, 24, "Gym name");
    if (e) return setStatus("dy-ai-status", e, "err");
    var n = Math.max(1, Math.min(D.MAX_COACHES - 1, Number($("dy-ai-n").value) || 7)), rounds = D.DRAFT_ROUNDS;
    writeNewLeague({ name: "Play against A.I.", gym: gym, coaches: n + 1, rounds: rounds, clock: 120, ai: n }, "dy-ai-status", "#draft");
  }
  function writeNewLeague(o, statusId, hash) {
    var name = o.name, gym = o.gym, coaches = o.coaches, rounds = o.rounds, clock = o.clock;
    setStatus(statusId, "Creating\u2026");
    freeSlot().then(function (slot) {
      if (!slot) throw new Error("slots");
      function attempt(n) {
        var code = genCode();
        return rdb.ref("dynasty/" + code + "/meta").once("value").then(function (m) {
          if (m.exists()) { if (n > 4) throw new Error("code"); return attempt(n + 1); }
          var p = {};
          p["dynasty/" + code + "/meta"] = { name: name, commish: me.uid, commishName: me.name, createdAt: sv(), status: "lobby", maxCoaches: coaches, maxSeat: D.seatId(coaches), rounds: rounds, clock: clock, season: Number(SEASON.season) || 2027, slot: slot };
          if (o.ai) p["dynasty/" + code + "/meta"].aiGyms = o.ai;
          p["dynasty/" + code + "/seats/t01"] = me.uid;
          p["dynasty/" + code + "/members/" + me.uid] = { name: me.name, gym: gym, seat: "t01", joinedAt: sv(), slot: slot };
          p["userDynasty/" + me.uid + "/" + slot] = code;
          p["dynastyIndex/" + code] = true;
          return rdb.ref().update(p).then(function () { return code; });
        });
      }
      return attempt(0);
    }).then(function (code) { location.href = leagueUrl(code) + hash; })
      .catch(function (err) {
        if (err && err.message === "slots") setStatus(statusId, "You're already in " + MAX_SLOTS + " dynasty leagues (the max).", "err");
        else setStatus(statusId, "Couldn't create the league. Check the names and try again.", "err");
      });
  }

  // ---------- league data
  function LD() { return L.data || {}; }
  function meta() { return LD().meta || {}; }
  function members() { return LD().members || {}; }
  function seats() { return LD().seats || {}; }
  function owners() { return LD().owners || {}; }
  function gymsData() { return LD().gyms || {}; }
  function draft() { return LD().draft || null; }
  function bots() { return LD().bots || {}; }
  function openSeats() { return LD().openSeats || {}; }
  function isBot(tid) { return !!(tid && bots()[tid]); }
  function humanCount() { return Object.keys(members()).filter(function (u) { return members()[u] && members()[u].seat; }).length; }
  function aiTarget() { var m = meta(); return Math.max(0, Math.min(Number(m.aiGyms) || 0, (Number(m.maxCoaches) || 2) - humanCount())); }
  function myMember() { return me && members()[me.uid] ? members()[me.uid] : null; }
  function myTid() { var m = myMember(); return m ? m.seat : null; }
  function isCommish() { return !!(me && meta().commish === me.uid); }
  function gymList() {
    var ms = members(), bySeat = {};
    Object.keys(ms).forEach(function (uid) { var m = ms[uid]; if (m && m.seat) bySeat[m.seat] = { tid: m.seat, uid: uid, name: m.name, gym: m.gym, joinedAt: m.joinedAt }; });
    var order = list(LD().draft && LD().draft.meta ? LD().draft.meta.order : LD().order), out = [];
    var bs = bots(); Object.keys(bs).forEach(function (t) { var b = bs[t]; if (b && !bySeat[t]) bySeat[t] = { tid: t, uid: null, ai: true, name: b.coach + " (A.I.)", gym: b.name, style: b.style }; });
    var os = openSeats(); Object.keys(os).forEach(function (t) { var o = os[t]; if (o && !bySeat[t]) bySeat[t] = { tid: t, uid: null, openSeat: true, name: "Open seat", gym: o.gym || t, prevCoach: o.prevCoach || "" }; });
    order.forEach(function (t) { if (bySeat[t]) { out.push(bySeat[t]); delete bySeat[t]; } });
    Object.keys(bySeat).sort().forEach(function (t) { out.push(bySeat[t]); });
    return out;
  }
  // ---------- Gym look (Dec 14, 2026)
  function looksData() { return LD().looks || {}; }
  /** the look to draw for a Gym: its saved look (only if saved by the coach who holds the seat now), else a default from its name */
  function lookOf(tid) {
    var v = looksData()[tid], st = seats()[tid];
    if (v && st && v.u === st && !isBot(tid)) { var n = D.normLook(v); if (n) return n; }
    var b = bots()[tid];
    if (b) return D.defaultLook(b.name, true);
    var g = gymByTid(tid); return D.defaultLook(g.gym || tid, false);
  }
  function hasCustomLook(tid) { var v = looksData()[tid], st = seats()[tid]; return !!(v && st && v.u === st && D.normLook(v)); }
  function crest(tid, size, mini, cls) { var g = gymByTid(tid); return D.crestSvg(lookOf(tid), { size: size || 32, mini: mini, title: (g.gym || "Gym") + " logo", cls: cls }); }
  /** Empty-state art (Dec 15, 2026): faint watermark of your Gym's crest (league default if you have no seat), a fighting icon, text and a CTA that runs an existing action. */
  function emptyArt(icon, title, text, cta, tag) {
    var tid = myTid(), L = tid ? lookOf(tid) : D.defaultLook(meta().name || "Gym", false), t = tag || "strong";
    return '<div class="dy-es"><span class="dy-es-wm" aria-hidden="true">' + D.crestSvg(L, { size: 168, title: "" }) + '</span><span class="dy-es-ic" aria-hidden="true">' + icon + "</span>" +
      (title ? "<" + t + ' class="dy-es-t">' + title + "</" + t + ">" : "") + (text ? '<p class="dy-es-p">' + text + "</p>" : "") + (cta || "") + "</div>";
  }
  /** a little stripe of the Gym's two colors (CSS vars on a row) */
  function lookVars(tid) { var L = lookOf(tid); return ' style="--gp:' + L.p + ";--gs:" + L.s + ";--gt:" + D.textOn(L.p) + '"'; }
  function gymByTid(tid) { var g = gymList().filter(function (x) { return x.tid === tid; })[0]; return g || { tid: tid, gym: tid, name: "" }; }
  function rosterOf(tid) {
    var g = gymsData()[tid] || {};
    return Object.keys(g).sort().map(function (s) { return { s: s, f: g[s] }; }).filter(function (x) { return !!x.f; });
  }
  function seasonScores() { var sc = (LD().scores || {})[SEASON.season] || {}; return sc; }
  function fighterSeasonPts(tid) {
    var led = (LD().ledger || {})[SEASON.season] || {}, out = {};
    Object.keys(led).forEach(function (card) { var g = led[card] && led[card][tid]; if (g) Object.keys(g).forEach(function (fid) { out[fid] = (out[fid] || 0) + (Number(g[fid].p) || 0); }); });
    return out;
  }
  function fighterH2H(tid) {
    var led = (LD().ledger || {})[SEASON.season] || {}, out = {};
    Object.keys(led).forEach(function (card) { var g = led[card] && led[card][tid]; if (g) Object.keys(g).forEach(function (fid) { if (g[fid] && g[fid].h2h) out[fid] = true; }); });
    return out;
  }
  function standings() {
    var sc = seasonScores();
    var rows = gymList().map(function (g) { var s = sc[g.tid] || {}; return { tid: g.tid, gym: g.gym, coach: g.name, joinedAt: g.joinedAt || 0, ai: !!g.ai, openSeat: !!g.openSeat, pts: Number(s.pts) || 0, w: s.w || 0, l: s.l || 0, d: s.d || 0, fin: s.fin || 0, n: D.rosterCount(gymsData()[g.tid]) }; });
    rows.sort(D.compareGyms);
    rows.forEach(function (r, i) { var p = rows[i - 1]; r.rank = p && p.pts === r.pts && p.w === r.w && p.fin === r.fin ? p.rank : i + 1; });
    return rows;
  }
  // ---------- Championship prize + belt (Dec 15, 2026)
  function prizeData() { var p = LD().prize; return p && p.on && p.n ? p : null; }
  function scoredCount() { return Object.keys((LD().scoredCards || {})[SEASON.season] || {}).length; }
  function seasonIsOver() { return D.seasonOver(SEASON, (LD().scoredCards || {})[SEASON.season]); }
  /** the season's champion: the admin crown record if there is one, else (once the season is over: seasonEnd set and a card on
   *  or after it scored) the standings leader, full ties going to the Gym that joined first (A.I. Gyms last), same as crown */
  function champion() {
    var c = (LD().champions || {})[SEASON.season]; if (c) return c;
    if (meta().status !== "season" || !seasonIsOver()) return null;
    var rows = standings(); if (!rows.length) return null;
    var w = rows[0];
    return { tid: w.tid, gym: w.gym, coach: w.coach, pts: w.pts, w: w.w, l: w.l, season: SEASON.season, auto: true };
  }
  function beltState() {
    var champ = champion(); if (champ && champ.tid) return { kind: "champ", tid: champ.tid, champ: champ };
    if (meta().status !== "season") return { kind: "vacant" };
    return D.beltHolder(standings(), scoredCount());
  }
  function beltTid() { if (!prizeData()) return null; var b = beltState(); return b.kind === "champ" || b.kind === "leader" ? b.tid : null; }
  function beltMark(tid, size) { var b = beltTid(); return b && tid === b ? '<span class="dy-belt-mark">' + D.beltIcon(size || 24, champion() ? "Champion" : "Holds the belt") + "</span>" : ""; }
  function prizeBannerHtml() {
    var p = prizeData(); if (!p) return "";
    var x = D.prizeParts(p), b = beltState(), m = meta(), yr = m.season || SEASON.season, hold = "", vars = "", ctid = null;
    var endLbl = SEASON.seasonEndLabel || "UFC's last card of the year";
    if (b.kind === "champ") {
      var c = b.champ, g = gymByTid(c.tid), nm = (c.prize && c.prize.n) || x.name; vars = lookVars(c.tid); ctid = c.tid;
      hold = '<div class="dy-prize-hold dy-prize-crown">' + crest(c.tid, 60, false, "dy-prize-crest") + '<div><span class="dy-prize-k2">' + esc(yr + " " + nm) + '</span><strong class="dy-prize-gym">' + esc(c.gym || g.gym) + '</strong><span class="dy-prize-sub">Coach ' + esc(c.coach || g.name) + " \u00b7 " + esc(signed(c.pts)) + " pts \u00b7 Champion</span></div></div>";
    } else if (b.kind === "leader") {
      var r = b.row, nx = b.next, gap = nx ? r.pts - nx.pts : 0; vars = lookVars(r.tid); ctid = r.tid;
      hold = '<div class="dy-prize-hold">' + crest(r.tid, 52, false, "dy-prize-crest") + '<div><span class="dy-prize-k2">Holding the belt</span><strong class="dy-prize-gym">' + esc(r.gym) + '</strong><span class="dy-prize-sub">' + esc(signed(r.pts)) + " pts" + (nx ? " \u00b7 " + (gap > 0 ? plural(gap, "pt") + " ahead of " : "ahead on tiebreaks of ") + esc(nx.gym) : "") + "</span></div></div>";
    } else if (b.kind === "tie") {
      hold = '<div class="dy-prize-hold"><span class="dy-prize-tie">' + b.tids.slice(0, 3).map(function (t) { return crest(t, 34, true); }).join("") + '</span><div><span class="dy-prize-k2">Tied for the belt</span><strong class="dy-prize-gym dy-prize-gym-s">' + esc(b.rows.map(function (rr) { return rr.gym; }).join(" & ")) + '</strong><span class="dy-prize-sub">' + esc(signed(b.rows[0].pts)) + " pts each</span></div></div>";
    } else {
      hold = '<div class="dy-prize-hold dy-prize-vac"><span class="dy-prize-vac-ico" aria-hidden="true">' + D.beltIcon(44, "") + '</span><div><strong class="dy-prize-gym">Belt is vacant</strong><span class="dy-prize-sub">' + (m.status === "season" ? "The first scored card puts it on a Gym." : "Points count from " + esc(fmtSeasonStart()) + ". The first scored card puts it on a Gym.") + "</span></div></div>";
    }
    var label = x.name + " belt" + (ctid ? ", " + (b.kind === "champ" ? "won by " : "held by ") + gymByTid(ctid).gym : ", vacant");
    return '<section class="dy-prize dy-prize-' + b.kind + (m.status === "season" ? " dy-prize-live" : "") + '"' + vars + ' id="dy-prize" aria-label="Championship prize">' +
      '<div class="dy-prize-top"><span class="dy-prize-name">' + esc(x.name) + "</span>" + (x.award ? '<span class="dy-prize-award">' + esc(x.award) + "</span>" : "") + (x.tag ? '<span class="dy-prize-tag">' + esc(x.tag) + "</span>" : "") + "</div>" +
      '<div class="dy-prize-beltwrap">' + D.beltSvg({ league: m.name, year: yr, top: x.name, title: p.t || "Championship", crest: ctid ? crest(ctid, 50) : "", label: label }) + "</div>" + hold +
      '<p class="dy-prize-desc">' + (x.desc ? esc(x.desc) + " " : "") + (b.kind === "champ" ? "Final standings after " + esc(endLbl) + "." : "Most points after " + esc(endLbl) + " takes it.") + "</p></section>";
  }
  function prizeStripHtml() {
    var p = prizeData(); if (!p) return "";
    var x = D.prizeParts(p), b = beltState(), who;
    if (b.kind === "champ") who = crest(b.tid, 20, true) + "<span>" + esc((meta().season || SEASON.season) + " champ: " + gymByTid(b.tid).gym) + "</span>";
    else if (b.kind === "leader") who = crest(b.tid, 20, true) + "<span>Holding the belt: " + esc(gymByTid(b.tid).gym) + "</span>";
    else if (b.kind === "tie") who = "<span>Tied for the belt</span>";
    else who = "<span>Belt is vacant</span>";
    return '<button type="button" class="dy-prize-strip" data-act="prize-go" id="dy-prize-strip"><span class="dy-ps-ico" aria-hidden="true">' + D.beltIcon(44, "") + '</span><span class="dy-ps-txt"><strong>' + esc(x.name.toUpperCase()) + "</strong><span>" + esc([x.award, x.tag].filter(Boolean).join(" \u00b7 ")) + '</span><span class="dy-ps-who">' + who + "</span></span></button>";
  }
  function prizeLocked() { return !!(LD().champions || {})[SEASON.season]; }
  function pzDraft() {
    if (!ui.pz) { var p = LD().prize || {}; ui.pz = { on: p.n ? !!p.on : true, n: p.n || "", c: p.c != null ? String(p.c) : "", t: p.t || "", d: p.d || "" }; }
    return ui.pz;
  }
  function pzField(id, label, val, max, ph, extra) {
    return '<label class="dy-field"><span>' + label + '</span><input id="' + id + '" type="text" maxlength="' + max + '" value="' + esc(val) + '" placeholder="' + esc(ph) + '" autocomplete="off"' + (extra || "") + " /></label>";
  }
  function pzPreviewHtml() {
    var k = pzDraft(), rec = D.prizeRecord(k), err = D.prizeError(rec);
    if (err) return '<p class="dy-pz-err">' + esc(err) + "</p>";
    if (!rec.on) return '<p class="dy-fine">Hidden: no prize banner or belt is shown.</p>';
    return '<p class="dy-pz-line">' + D.beltIcon(34, "") + "<span>" + esc(D.prizeLine(rec)) + "</span></p>";
  }
  function prizeSettingsHtml() {
    var p = LD().prize || null, on = !!(p && p.on && p.n), yr = meta().season || SEASON.season;
    if (!isCommish() || prizeLocked()) {
      if (!on) return "";
      var x = D.prizeParts(p);
      return '<div class="dy-card dy-pz-card"><h3>Championship prize</h3><p class="dy-pz-line">' + D.beltIcon(34, "") + "<span>" + esc(D.prizeLine(p)) + "</span></p>" + (x.desc ? '<p class="dy-fine">' + esc(x.desc) + "</p>" : "") +
        '<p class="dy-fine">' + (prizeLocked() ? "The " + esc(yr) + " champion has been crowned, so the prize is locked." : "Set by the commissioner. The Gym with the most points at the end of the season wins it.") + "</p></div>";
    }
    var k = pzDraft();
    return '<div class="dy-card dy-pz-card" id="dy-pz"><h3>Championship prize</h3><p class="dy-fine">A free-entry prize for the Gym with the most points at the end of the season. Only you can change it.</p>' +
      '<label class="dy-al-tog dy-pz-tog"><input type="checkbox" id="dy-pz-on"' + (k.on ? " checked" : "") + ' /><span><strong>Show the prize and belt</strong><span class="dy-fine">Banner on Standings and in the lobby, belt next to the leading Gym.</span></span></label>' +
      pzField("dy-pz-n", "Prize name", k.n, D.PRIZE_N[1], "King of the Ring") +
      '<div class="dy-grid2">' + pzField("dy-pz-c", "Cash in dollars (optional)", k.c, 9, "1000", ' inputmode="numeric"') + pzField("dy-pz-t", "Title or belt (optional)", k.t, D.PRIZE_T[1], "Gold Championship") + "</div>" +
      pzField("dy-pz-d", "Short description (optional)", k.d, D.PRIZE_D, "Winner takes all. Free entry.") +
      '<div class="dy-pz-prev" id="dy-pz-prev" aria-live="polite">' + pzPreviewHtml() + "</div>" +
      '<div class="dy-row2"><button type="button" class="lg-btn" data-act="pz-save">Save prize</button>' + (p ? '<button type="button" class="lg-btn lg-btn-ghost" data-act="pz-undo">Undo changes</button>' : "") + "</div>" +
      '<p class="lg-status" id="dy-pz-status" role="status"></p></div>';
  }
  function savePrize() {
    if (!isCommish()) return;
    var rec = D.prizeRecord(pzDraft()), err = D.prizeError(rec);
    if (err) return setStatus("dy-pz-status", err, "err");
    rec.at = sv(); rec.u = me.uid;
    setStatus("dy-pz-status", "Saving\u2026", "");
    LREF().child("prize").set(rec).then(function () { ui.pz = null; setStatus("dy-pz-status", "Prize saved.", "ok"); render(true); }).catch(function () { setStatus("dy-pz-status", "Couldn't save the prize. Try again.", "err"); });
  }
  function pzInput(e) {
    var map = { "dy-pz-n": "n", "dy-pz-c": "c", "dy-pz-t": "t", "dy-pz-d": "d" }, key = e.target && map[e.target.id];
    if (!key && !(e.target && e.target.id === "dy-pz-on")) return false;
    var k = pzDraft(); if (key) k[key] = e.target.value; else k.on = !!e.target.checked;
    setStatus("dy-pz-status", "", "");
    var pv = $("dy-pz-prev"); if (pv) pv.innerHTML = pzPreviewHtml();
    return true;
  }

  // ---------- Weekly recap + power rankings (Dec 14, 2026). Pure logic: dynasty-recap.js (TGRDynastyRecap).
  var RC = window.TGRDynastyRecap || null;
  var ST_VIEWS = [["table", "Standings"], ["recap", "Recap"], ["power", "Power"]];
  function upcomingFid(fid) {
    if (LOCKS[fid]) return true;
    var cs = SEED.cards || [], now = serverNow();
    for (var i = 0; i < cs.length; i++) { var c = cs[i]; if (c.lockAt && c.lockAt < now - 12 * 3600 * 1000) continue; var bs = c.bouts || []; for (var j = 0; j < bs.length; j++) { if ((bs[j].a && bs[j].a.id === fid) || (bs[j].b && bs[j].b.id === fid)) return true; } }
    return false;
  }
  function recapData() {
    if (!RC) return null;
    var led = (LD().ledger || {})[SEASON.season] || {}, cards = (LD().scoredCards || {})[SEASON.season] || {};
    var gl = gymList(), rosters = {};
    gl.forEach(function (g) { rosters[g.tid] = rosterOf(g.tid).map(function (x) { return x.f; }); });
    var key = JSON.stringify([led, cards, gl.map(function (g) { return [g.tid, g.gym, !!g.ai]; }), rosters, Object.keys(LOCKS).length, POOL.length, meta().name]);
    if (recapData._k === key) return recapData._v;
    var v = RC.build({ ledger: led, cards: cards, gyms: gl, rosters: rosters, leagueName: meta().name || "", season: SEASON.season,
      name: function (fid) { return fighter(fid).n; }, value: function (fid) { return fighter(fid).v || 0; }, upcoming: upcomingFid });
    recapData._k = key; recapData._v = v;
    return v;
  }
  function rcWeekIdx(d) { var n = d.weeks.length; var i = ui.rcWeek == null ? n - 1 : Math.max(0, Math.min(n - 1, ui.rcWeek)); return i; }
  function moveHtml(m, big) {
    if (m == null) return '<span class="dy-mv dy-mv-new" title="First week">\u2013</span>';
    if (m > 0) return '<span class="dy-mv dy-mv-up" title="Up ' + m + '"><span aria-hidden="true">\u25B2\uFE0E</span>' + m + '<span class="dy-sr"> up</span></span>';
    if (m < 0) return '<span class="dy-mv dy-mv-dn" title="Down ' + (-m) + '"><span aria-hidden="true">\u25BC\uFE0E</span>' + (-m) + '<span class="dy-sr"> down</span></span>';
    return '<span class="dy-mv dy-mv-eq" title="No change">\u2013</span>';
  }
  function ptsCls(n) { return n > 0 ? "dy-pos" : n < 0 ? "dy-neg" : ""; }
  function stViewBarHtml() {
    var v = ui.stView || "table";
    return '<div class="dy-seg dy-seg-wide dy-stseg" role="tablist" aria-label="Standings views">' + ST_VIEWS.map(function (o) {
      return '<button type="button" role="tab" class="dy-seg-btn' + (v === o[0] ? " on" : "") + '" data-act="st-view" data-v="' + o[0] + '" aria-selected="' + (v === o[0]) + '">' + o[1] + "</button>";
    }).join("") + "</div>";
  }
  function rcWeekNavHtml(d, idx, what) {
    var w = d.weeks[idx], n = d.weeks.length;
    var chips = n > 1 ? '<div class="dy-rc-chips" role="group" aria-label="Pick a week">' + d.weeks.map(function (x, i) { return '<button type="button" class="dy-rc-chip' + (i === idx ? " on" : "") + '" data-act="rc-week" data-v="' + i + '" aria-pressed="' + (i === idx) + '">Wk ' + x.index + "</button>"; }).join("") + "</div>" : "";
    return '<div class="dy-rc-nav"><button type="button" class="dy-rc-arrow" data-act="rc-week" data-v="' + (idx - 1) + '"' + (idx <= 0 ? " disabled" : "") + ' aria-label="Previous week">\u2039</button>' +
      '<div class="dy-rc-navmid"><strong>' + esc(w.label) + (what ? " " + what : "") + '</strong><span>' + esc(w.range) + (idx === n - 1 ? " \u00b7 Latest" : "") + "</span></div>" +
      '<button type="button" class="dy-rc-arrow" data-act="rc-week" data-v="' + (idx + 1) + '"' + (idx >= n - 1 ? " disabled" : "") + ' aria-label="Next week">\u203A</button></div>' + chips;
  }
  function rcEmptyHtml(kind) {
    var lobby = meta().status === "lobby";
    var t = kind === "power" ? (lobby ? "Power Rankings start after the draft" : "Power Rankings") : "First recap drops after the first card of " + SEASON.season;
    var p = kind === "power" ? "Once rosters are set, every Gym gets ranked on total points, recent form and roster strength, with movement arrows and a one-line take each week." :
      "After every scored card week, this page writes itself: the top Gym and fighter, the biggest loser, standings swings, Gym vs. Gym results with the 2x penalty, the standings and a quick write-up you can share in the group chat.";
    return '<div class="dy-card dy-rc-empty"><div class="dy-rc-emptyic" aria-hidden="true"><svg viewBox="0 0 24 24" width="34" height="34"><path fill="currentColor" d="M4 3h13l3 3v15H4zm2 2v14h12V7h-2V5zm2 4h8v2H8zm0 4h8v2H8z"/></svg></div><h2 class="dy-h2">' + esc(t) + '</h2><p class="dy-fine">' + p + "</p>" +
      (kind !== "power" ? '<p class="dy-fine">Season ' + esc(SEASON.season) + " runs from " + esc(fmtSeasonStart()) + " to " + esc(SEASON.seasonEndLabel || "UFC's last card of " + SEASON.season) + ".</p>" : "") + "</div>";
  }
  function fmtSeasonStart() { try { var p = String(SEASON.seasonStart || "").split("-"); return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2], 12)).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }); } catch (e) { return String(SEASON.seasonStart || ""); } }
  function rcTile(kind, label, tid, title, sub, pts) {
    return '<div class="dy-rc-tile dy-rc-' + kind + '"' + (tid ? lookVars(tid) : "") + '><span class="dy-rc-tlabel">' + label + '</span><div class="dy-rc-tbody">' + (tid ? crest(tid, 34, false, "dy-rc-tcrest") : "") +
      '<div class="dy-rc-tname"><strong>' + esc(title) + "</strong>" + (sub ? "<span>" + esc(sub) + "</span>" : "") + '</div><span class="dy-rc-tpts ' + ptsCls(pts) + '">' + signed(pts) + "</span></div></div>";
  }
  function recapHtml() {
    var d = recapData();
    if (!d || !d.weeks.length) return rcEmptyHtml("recap");
    var idx = rcWeekIdx(d), w = d.weeks[idx], mine = myTid();
    var h = '<div class="dy-card dy-rc-head">' + rcWeekNavHtml(d, idx, "Recap") +
      '<ul class="dy-rc-cards">' + w.cards.map(function (c) { return "<li>" + (c.sport === "boxing" ? '<span class="dy-chip dy-chip-box">Boxing</span>' : '<span class="dy-chip dy-chip-ufc">UFC</span>') + "<span>" + esc(c.name) + '</span><span class="lg-muted">' + esc(fmtCardDay(c.date)) + "</span></li>"; }).join("") + "</ul></div>";
    h += '<div class="dy-rc-tiles">' +
      (w.topGym ? rcTile("top", "Top Gym", w.topGym.tid, w.topGym.gym, plural(w.topGym.fights, "fight") + " \u00b7 " + w.topGym.w + "-" + w.topGym.l, w.topGym.pts) : "") +
      (w.topFighter ? rcTile("topf", "Top fighter", w.topFighter.tid, w.topFighter.name, RC.methodLabel(w.topFighter) + " \u00b7 " + w.topFighter.gym, w.topFighter.p) : "") +
      (w.worstGym ? rcTile("low", "Biggest loser", w.worstGym.tid, w.worstGym.gym, plural(w.worstGym.fights, "fight") + " \u00b7 " + w.worstGym.w + "-" + w.worstGym.l, w.worstGym.pts) : "") +
      (w.worstFighter ? rcTile("lowf", "Worst fighter", w.worstFighter.tid, w.worstFighter.name, RC.methodLabel(w.worstFighter) + " \u00b7 " + w.worstFighter.gym, w.worstFighter.p) : "") + "</div>";
    h += '<div class="dy-card dy-rc-story"><h3>The Story</h3><p class="dy-rc-sum">' + esc(w.summary) + '</p><div class="dy-rc-share"><button type="button" class="lg-btn lg-btn-primary" data-act="rc-share">Share recap</button><button type="button" class="lg-btn" data-act="rc-copy">Copy text</button></div><p class="lg-status" id="dy-rc-status" role="status"></p></div>';
    // swings
    if (w.first) h += '<div class="dy-card dy-rc-swings"><h3>Biggest swings</h3><p class="dy-fine">First recap of the season. Standings movement starts next week.</p></div>';
    else {
      var sw = w.risers.map(function (r) { return { r: r, up: true }; }).concat(w.fallers.map(function (r) { return { r: r, up: false }; }));
      h += '<div class="dy-card dy-rc-swings"><h3>Biggest swings</h3>' + (sw.length ? '<ul class="dy-rc-list">' + sw.map(function (x) {
        var r = x.r; return '<li class="dy-rc-row' + (r.tid === mine ? " mine" : "") + '"' + lookVars(r.tid) + ">" + moveHtml(r.move) + crest(r.tid, 28, true) + '<span class="dy-rc-rname"><strong>' + esc(r.gym) + "</strong><span>" + (x.up ? "Up to " : "Down to ") + RC.ordinal(r.rank) + " \u00b7 " + signed(r.week) + " this week</span></span></li>";
      }).join("") + "</ul>" : '<p class="dy-fine">Nobody moved. The standings held firm this week.</p>') + "</div>";
    }
    // Gym vs. Gym
    if (w.matchups.length) {
      h += '<div class="dy-card dy-rc-mu"><h3>Gym vs. Gym <span class="dy-sub">' + plural(w.matchups.length, "bout") + (w.doubledTotal ? " \u00b7 " + signed(w.doubledTotal) + " extra from the 2x penalty" : "") + "</span></h3><ul class=\"dy-rc-mulist\">" + w.matchups.map(function (m) {
        var side = function (r, win) { if (!r) return ""; var dbl = r.base != null && r.base < 0; return '<div class="dy-rc-muside' + (win ? " win" : "") + (r.tid === mine ? " mine" : "") + '"' + lookVars(r.tid) + ">" + crest(r.tid, 26, true) + '<span class="dy-rc-rname"><strong>' + esc(r.name) + "</strong><span>" + esc(r.gym) + " \u00b7 " + esc(RC.methodShort(r)) + '</span></span><span class="dy-rc-mupts ' + ptsCls(r.p) + '">' + (dbl ? '<s class="lg-muted">' + signed(r.base) + "</s> " : "") + signed(r.p) + (dbl ? '<span class="dy-2x">2x</span>' : "") + "</span></div>"; };
        return '<li class="dy-rc-mubout"><span class="dy-rc-mucard">' + esc(m.card) + "</span>" + side(m.a, m.decided) + side(m.b, false) + (m.doubled.length ? '<p class="dy-rc-munote">Doubled: ' + m.doubled.map(function (x) { return esc(x.row.gym) + " " + signed(x.base) + " became " + signed(x.p); }).join(", ") + "</p>" : "") + "</li>";
      }).join("") + "</ul></div>";
    }
    // standings after the week
    h += '<div class="dy-card dy-rc-stand"><h3>Standings after ' + esc(w.label) + '</h3><ol class="dy-rc-list">' + w.standings.map(function (r) {
      return '<li class="dy-rc-row' + (r.tid === mine ? " mine" : "") + (r.ai ? " ai" : "") + '"' + lookVars(r.tid) + '><span class="dy-rc-rank">' + r.rank + "</span>" + moveHtml(r.move) + crest(r.tid, 28, true) + '<span class="dy-rc-rname"><strong>' + esc(r.gym) + "</strong><span>" + r.w + "-" + r.l + ' \u00b7 week <b class="' + ptsCls(r.week) + '">' + signed(r.week) + '</b></span></span><span class="dy-rc-total">' + signed(r.pts) + "<small>pts</small></span></li>";
    }).join("") + "</ol></div>";
    // every result
    h += '<details class="dy-card dy-rc-all"' + (ui.rcAll ? " open" : "") + '><summary data-act="rc-all">Every result <span class="dy-sub">' + plural(w.rows.length, "fight") + "</span></summary>" + (w.rows.length ? '<ul class="dy-rc-list">' + w.rows.map(function (r) {
      return '<li class="dy-rc-row dy-rc-res' + (r.tid === mine ? " mine" : "") + '"' + lookVars(r.tid) + ">" + crest(r.tid, 24, true) + '<span class="dy-rc-rname"><strong>' + esc(r.name) + "</strong><span>" + esc(r.gym) + " \u00b7 " + esc(RC.methodShort(r)) + " \u00b7 " + esc(r.cardName) + '</span></span><span class="dy-rc-mupts ' + ptsCls(r.p) + '">' + signed(r.p) + (r.base != null && r.base < 0 ? '<span class="dy-2x">2x</span>' : "") + "</span></li>";
    }).join("") + "</ul>" : '<p class="dy-fine">No rostered fighters fought this week.</p>') + "</details>";
    h += '<p class="dy-fine dy-rc-foot">Recaps update on their own as soon as a card is scored. Points: KO/TKO or submission win +10, decision win +5, decision loss \u22125, KO/TKO or submission loss \u221210; negative points double in Gym vs. Gym bouts.</p>';
    return h;
  }
  function fmtCardDay(d) { try { var p = String(d || "").split("-"); return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2], 12)).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }); } catch (e) { return String(d || ""); } }
  function powerHtml() {
    var d = recapData();
    if (!d) return rcEmptyHtml("power");
    var lobby = meta().status === "lobby", hasRosters = gymList().some(function (g) { return rosterOf(g.tid).length > 0; });
    if (!d.weeks.length && (lobby || !hasRosters)) return rcEmptyHtml("power");
    var idx = d.weeks.length ? rcWeekIdx(d) : -1, rows = d.power[idx + 1] || d.power[0], mine = myTid();
    var wts = RC.WEIGHTS;
    var h = '<div class="dy-card dy-pr">' + (idx >= 0 ? rcWeekNavHtml(d, idx, "") : "") +
      '<h2 class="dy-h2">Power Rankings <span class="dy-sub">' + (idx >= 0 ? "after " + esc(d.weeks[idx].label) : "Preseason") + "</span></h2>" +
      '<p class="dy-fine">' + (idx >= 0 ? "Blend of total points (" + Math.round(wts.total * 100) + "%), form over the last " + wts.formWeeks + " weeks (" + Math.round(wts.form * 100) + "%) and roster strength (" + Math.round(wts.roster * 100) + "%: fighter value plus fighters booked on upcoming cards). Arrows compare with the week before." : "Before the first card, Gyms are ranked on roster strength: fighter value plus fighters booked on upcoming cards.") + "</p>" +
      '<ol class="dy-pr-list">' + rows.map(function (r) {
        return '<li class="dy-pr-row' + (r.tid === mine ? " mine" : "") + (r.ai ? " ai" : "") + (r.rank === 1 ? " first" : "") + '"' + lookVars(r.tid) + '><div class="dy-pr-top"><span class="dy-pr-rank">' + r.rank + "</span>" + (idx >= 0 ? moveHtml(r.move) : "") + crest(r.tid, 40, false, "dy-pr-crest") +
          '<span class="dy-rc-rname"><strong>' + esc(r.gym) + beltMark(r.tid, 24) + "</strong><span>" + (idx >= 0 ? 'Total <b class="' + ptsCls(r.total) + '">' + signed(r.total) + '</b> \u00b7 Form <b class="' + ptsCls(r.form) + '">' + signed(r.form) + "</b> \u00b7 " : "") + plural(r.roster.n, "fighter") + "</span></span>" +
          '<span class="dy-pr-score" title="Power score">' + Math.round(r.score) + "</span></div>" +
          '<p class="dy-pr-blurb">' + esc(r.blurb) + "</p></li>";
      }).join("") + "</ol></div>";
    return h;
  }
  function recapTeaserHtml() {
    var d = recapData();
    if (!d) return "";
    if (!d.latest) return '<button type="button" class="dy-card dy-rc-teaser" data-act="st-view" data-v="recap"><span class="dy-rc-tk">Weekly recap</span><strong>First recap drops after the first card of ' + esc(SEASON.season) + '</strong><span class="dy-rc-go" aria-hidden="true">\u203A</span></button>';
    var w = d.latest;
    return '<button type="button" class="dy-card dy-rc-teaser" data-act="st-view" data-v="recap"><span class="dy-rc-tk">' + esc(w.label) + " recap \u00b7 " + esc(w.range) + "</span><strong>" + (w.topGym ? esc(w.topGym.gym) + " won the week, " + signed(w.topGym.pts) : "Read the latest recap") + '</strong><span class="dy-rc-go" aria-hidden="true">\u203A</span></button>';
  }
  function rcShareUrl(w) { return absLeagueUrl(L.code) + "&tab=recap&week=" + w.index; }
  function rcText() { var d = recapData(); if (!d || !d.weeks.length) return ""; var w = d.weeks[rcWeekIdx(d)]; return RC.shareText(w, { leagueName: meta().name || "", url: rcShareUrl(w) }); }
  function rcCopy(text, msg) {
    var done = function () { setStatus("dy-rc-status", msg || "Recap copied. Paste it in the group chat.", "ok"); toast(msg || "Recap copied. Paste it in the group chat.", "ok"); };
    var fallback = function () { var ta = document.createElement("textarea"); ta.value = text; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0"; document.body.appendChild(ta); ta.select(); var ok = false; try { ok = document.execCommand("copy"); } catch (e) {} document.body.removeChild(ta); if (ok) done(); else setStatus("dy-rc-status", "Couldn't copy on this browser. Long-press the write-up to copy it.", "err"); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback); else fallback();
  }
  function rcShare() {
    var d = recapData(); if (!d || !d.weeks.length) return;
    var w = d.weeks[rcWeekIdx(d)], text = rcText();
    if (navigator.share && (window.matchMedia ? window.matchMedia("(pointer: coarse)").matches : true)) {
      navigator.share({ title: (meta().name || "Dynasty") + " \u00b7 " + w.label + " Recap", text: text }).catch(function (e) { if (!e || e.name !== "AbortError") rcCopy(text); });
    } else rcCopy(text);
  }

  // ---------- fighter rows
  function fighterNameHtml(f) {
    if (!f) return "";
    return f.p ? '<a class="dy-flink" href="/fighters/' + esc(f.p) + '/">' + esc(f.n) + "</a>" : esc(f.n);
  }
  // My Gym (Dec 23, 2026): fighter names open the fighter's profile. f.p is the verified /fighters/<slug>/ page added at build
  // time; fighters without a profile page stay plain text, exactly like the Draft and Free Agents lists, so no link can 404.
  function gymFighterNameHtml(f) {
    if (!f) return "";
    if (!f.p || !/^[a-z0-9-]+$/.test(f.p)) return '<span class="dy-gymname">' + esc(f.n) + "</span>";
    return '<a class="dy-flink dy-gymflink" href="/fighters/' + esc(f.p) + '/" aria-label="' + esc(f.n) + ' profile">' + esc(f.n) + '<span class="dy-gymflink-go" aria-hidden="true">›</span></a>';
  }
  function gymLinkHtml(tid, label, cls) {
    var g = gymByTid(tid);
    return '<button type="button" class="dy-gymlink' + (cls ? " " + cls : "") + '" data-act="view-gym" data-tid="' + esc(tid) + '">' + esc(label || g.gym) + "</button>";
  }
  function upcomingBoutFor(fid) {
    var cards = muCards().slice().sort(function (a, b) { return (Number(a.lockAt) || 0) - (Number(b.lockAt) || 0); });
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i], bs = c.bouts || [];
      for (var j = 0; j < bs.length; j++) {
        var b = bs[j];
        if (b.a && b.a.id === fid) return { opp: (b.b && b.b.name) || "TBA", card: c.shortName || c.name || "", lockAt: Number(c.lockAt) || 0 };
        if (b.b && b.b.id === fid) return { opp: (b.a && b.a.name) || "TBA", card: c.shortName || c.name || "", lockAt: Number(c.lockAt) || 0 };
      }
    }
    return null;
  }
  function fighterRowHtml(f, opts) {
    opts = opts || {};
    var li = lockInfo(f.id);
    var chips = (opts.plain ? '<span class="dy-chip ' + (f.s === "boxing" ? "dy-chip-box" : "dy-chip-ufc") + '">' + (f.s === "boxing" ? "Boxing" : "UFC") + "</span>" : sportChip(f.s)) + (f.d ? '<span class="dy-chip">' + esc(f.d) + "</span>" : "") + (f.rk ? '<span class="dy-chip dy-chip-rk">' + esc(f.rk) + "</span>" : "") +
      (li && li.locked ? '<span class="dy-chip dy-chip-lock">' + (opts.plain ? "" : "\uD83D\uDD12 ") + "Locked</span>" : li ? '<span class="dy-chip dy-chip-soon">Fights ' + esc(fmtDate(li.at)) + "</span>" : "");
    return '<li class="dy-frow' + (opts.cls ? " " + opts.cls : "") + '" data-fid="' + esc(f.id) + '"><div class="dy-fmain"><span class="dy-fname">' + (opts.gymLink ? gymFighterNameHtml(f) : fighterNameHtml(f)) + "</span>" +
      '<span class="dy-fmeta">' + (f.r ? '<span class="dy-rec">' + esc(f.r) + "</span>" : "") + chips + "</span>" + (opts.sub ? '<span class="dy-fsub">' + opts.sub + "</span>" : "") + "</div>" +
      (opts.right ? '<div class="dy-fright">' + opts.right + "</div>" : "") + "</li>";
  }
  function filterPool(q, sport, div, extra) {
    q = String(q || "").trim().toLowerCase();
    var own = owners();
    return POOL.filter(function (f) {
      if (own[f.id]) return false;
      if (sport !== "all" && f.s !== sport) return false;
      if (div && f.d !== div) return false;
      if (q && f.q.indexOf(q) === -1) return false;
      return extra ? extra(f) : true;
    });
  }
  function emptyFilterHtml(prefix, hasFilter, what) {
    return '<li class="dy-empty">No ' + what + ' match.' + (hasFilter ? '<div class="dy-empty-act"><button type="button" class="dy-btn dy-btn-ghost" data-act="' + prefix + '-clear">Clear filters</button></div>' : "") + "</li>";
  }
  function filterBarHtml(prefix, q, sport, div, opts) {
    opts = opts || {};
    var divs = divisionsFor(sport);
    var divEl = '<select id="' + prefix + '-div" class="dy-divsel" aria-label="Division"><option value="">All divisions</option>' + divs.map(function (d) { return '<option' + (d === div ? " selected" : "") + ">" + esc(d) + "</option>"; }).join("") + "</select>";
    var soonEl = opts.soon !== undefined ? '<button type="button" class="dy-soon-btn' + (opts.soon ? " on" : "") + '" data-act="' + prefix + '-soon" aria-pressed="' + (!!opts.soon) + '">Fighting soon</button>' : "";
    return '<div class="dy-filters' + (opts.staticBar ? " dy-filters-static" : "") + '" id="' + prefix + '-filters"><input id="' + prefix + '-q" class="dy-search" type="search" inputmode="search" autocomplete="off" placeholder="Search fighters" value="' + esc(q) + '" aria-label="Search fighters" />' +
      '<div class="dy-seg" role="group" aria-label="Sport">' + [["all", "All"], ["ufc", "UFC"], ["boxing", "Boxing"]].map(function (o) {
        return '<button type="button" class="dy-seg-btn' + (sport === o[0] ? " on" : "") + '" data-act="' + prefix + '-sport" data-v="' + o[0] + '" aria-pressed="' + (sport === o[0]) + '">' + o[1] + "</button>";
      }).join("") + "</div>" +
      (soonEl ? '<div class="dy-filter-row">' + divEl + soonEl + "</div>" : divEl) + "</div>";
  }

  // ---------- tabs
  var TABS = [["standings", "Standings", "\uD83C\uDFC6"], ["gym", "My Gym", "\uD83E\uDD4A"], ["fa", "Free Agents", "\uD83D\uDD0D"], ["trades", "Trades", "\u21C4"], ["chat", "Chat", "\uD83D\uDCAC"], ["draft", "Draft", "\uD83D\uDCCB"], ["league", "League", "\u2699\uFE0F"]];
  if (SEED.matchups === true) TABS.splice(1, 0, ["matchups", "Matchups", "⚔️"]);
  /** tabs this viewer gets: Chat only for the league's coaches (signed-out visitors and non-members never see it) */
  function tabs() { return TABS.filter(function (t) { return t[0] !== "chat" || !!myMember(); }); }
  function defaultTab() {
    var st = meta().status;
    if (st === "lobby") return "league";
    if (st === "drafting") return "draft";
    return myMember() ? "gym" : "standings";
  }
  // ---------- bottom bar (Dec 23, 2026): only the most important tabs stay on the bottom bar; everything else lives in the League tab
  function bottomIds() {
    var st = meta().status, ids = ["gym"];
    if (st === "season" || st === "complete" || st === "ended") { if (SEED.matchups === true) ids.push("matchups"); ids.push("fa"); }
    else { ids.push("draft"); ids.push("fa"); }
    if (myMember()) ids.push("chat");
    ids.push("league");
    return ids;
  }
  function bottomTabs() { var ids = bottomIds(); return ids.map(function (id) { return TABS.filter(function (t) { return t[0] === id; })[0]; }).filter(Boolean); }
  /** tabs that moved off the bottom bar, shown as hub cards at the top of the League tab */
  function leagueHubTabs() { var ids = bottomIds(); return tabs().filter(function (t) { return ids.indexOf(t[0]) === -1; }); }
  function inLeagueHub(tab) { return leagueHubTabs().some(function (t) { return t[0] === tab; }); }
  var HUB_DESC = { standings: "Rankings, points, recaps", matchups: "Gym vs. Gym bouts", trades: "Propose and review trades", draft: "Draft board and results", gym: "Your roster", fa: "Sign and drop fighters", chat: "League chat" };
  function leagueHubHtml() {
    var hub = leagueHubTabs(); if (!hub.length) return "";
    var trN = tradeBadge();
    return '<div class="dy-lhub" role="navigation" aria-label="League pages"><h2 class="dy-lhub-h">League pages</h2><div class="dy-lhub-grid">' + hub.map(function (t) {
      var badge = t[0] === "trades" && trN ? '<span class="dy-lhub-badge" aria-label="' + trN + ' waiting">' + trN + "</span>" : t[0] === "chat" ? chatBadgeHtml() : "";
      return '<button type="button" class="dy-lhub-card" data-tab="' + t[0] + '"><span class="dy-lhub-ic" aria-hidden="true">' + t[2] + '</span><span class="dy-lhub-t"><strong>' + t[1] + "</strong><small>" + esc(HUB_DESC[t[0]] || "") + '</small></span><span class="dy-lhub-go" aria-hidden="true">\u203A</span>' + badge + "</button>";
    }).join("") + "</div></div>";
  }
  /** small back link shown on pages that moved into the League tab */
  function leagueBackHtml() {
    if (!inLeagueHub(ui.tab)) return "";
    var t = TABS.filter(function (x) { return x[0] === ui.tab; })[0];
    return '<div class="dy-lback"><button type="button" class="dy-lback-btn" data-tab="league">\u2039 League</button>' + (t ? '<span class="dy-lback-t">' + t[2] + " " + t[1] + "</span>" : "") + "</div>";
  }
  function tabBarHtml() {
    var dr = draft(), live = meta().status === "drafting";
    var myTurn = live && dr && dr.meta && list(dr.meta.turns)[dr.meta.pickIndex] === myTid();
    var trN = tradeBadge();
    var TB = bottomTabs(), hub = inLeagueHub(ui.tab);
    return '<nav class="dy-tabs dy-tabs-slim' + (TB.length > 5 ? " dy-tabs-6" : "") + '" aria-label="Dynasty league">' + TB.map(function (t) {
      var on = ui.tab === t[0] || (t[0] === "league" && hub);
      var badge = t[0] === "draft" ? (myTurn ? '<span class="dy-badge">Pick</span>' : live ? '<span class="dy-dot" aria-hidden="true"></span>' : "") :
        t[0] === "trades" && trN ? '<span class="dy-badge dy-badge-n" aria-label="' + trN + ' waiting">' + trN + "</span>" : t[0] === "chat" ? chatBadgeHtml() :
        t[0] === "league" && trN && inLeagueHub("trades") ? '<span class="dy-badge dy-badge-n" aria-label="' + trN + ' trade' + (trN === 1 ? "" : "s") + ' waiting">' + trN + "</span>" : "";
      if (t[0] === "league" && live && myTurn && inLeagueHub("draft")) badge = '<span class="dy-badge">Pick</span>';
      return '<button type="button" class="dy-tab' + (on ? " on" : "") + '" data-tab="' + t[0] + '"' + (on ? ' aria-current="page"' : "") + '><span class="dy-tab-ic" aria-hidden="true">' + t[2] + '</span><span class="dy-tab-l">' + t[1] + "</span>" + (badge || "") + "</button>";
    }).join("") + "</nav>";
  }
  function headerHtml() {
    var m = meta();
    return '<header class="dy-head"><div class="dy-head-row"><h1 class="dy-title">' + esc(m.name) + '</h1><span class="dy-chip dy-chip-st dy-st-' + esc(m.status) + '">' + esc(statusLabel(m.status)) + "</span></div>" +
      '<p class="dy-head-sub">' + plural(gymList().length, "Gym") + " \u00b7 " + roundsOf(m) + "-round draft \u00b7 Season " + esc(m.season || SEASON.season) + (myMember() ? ' \u00b7 You: <span class="dy-head-gym">' + crest(myMember().seat, 18, true) + "<strong>" + esc(myMember().gym) + "</strong>" + beltMark(myMember().seat, 22) + "</span>" : "") + "</p></header>";
  }
  function schedBannerHtml() {
    var m = meta(); if (m.status !== "lobby") return "";
    var at = Number(m.draftAt) || 0;
    if (!at) return isCommish() ? '<div class="dy-sched dy-sched-none"><span class="dy-sched-k">Draft time not set</span><button type="button" class="lg-link dy-sched-set" data-act="sched-open">Set the draft date and time →</button></div>' : "";
    var left = at - serverNow(), due = left <= 0, enough = gymList().length + aiTarget() >= 2;
    var sub = due ? (enough ? "Starting as soon as a coach has this page open." : "Waiting for at least 2 Gyms to join.") : "Starts at this time once a coach has this page open. No one has to press Start.";
    return '<div class="dy-sched' + (due ? " dy-sched-due" : "") + '" id="dy-sched" role="timer" aria-live="off"><span class="dy-sched-k" id="dy-sched-k">' + (due ? "Draft time" : "Draft starts in") + '</span>' +
      '<strong class="dy-sched-cd" data-dcd="' + at + '">' + (due ? "Draft starting…" : cdText(left)) + "</strong>" +
      '<span class="dy-sched-when">' + esc(fmtPT(at)) + "</span>" +
      (viewerIsPT(at) ? "" : '<span class="dy-sched-local">Your time: ' + esc(fmtLocal(at)) + "</span>") +
      '<span class="dy-sched-s" id="dy-sched-s">' + sub + "</span>" +
      (due ? "" : calButtonsHtml("banner")) +
      (isCommish() ? '<button type="button" class="lg-link dy-sched-set" data-act="sched-open">Change draft time</button>' : "") + "</div>";
  }
  function schedBannerCompactHtml() {
    var m = meta(); if (m.status !== "lobby") return "";
    var at = Number(m.draftAt) || 0;
    if (!at) return "";
    var left = at - serverNow(), due = left <= 0;
    return '<div class="dy-sched-mini' + (due ? " dy-sched-due" : "") + '" role="timer" aria-live="off">' +
      '<span class="dy-sched-mini-k">' + (due ? "Draft starting" : "Draft in") + '</span>' +
      '<strong class="dy-sched-mini-cd" data-dcd="' + at + '">' + (due ? "Starting…" : cdText(left)) + "</strong>" +
      '<span class="dy-sched-mini-when">' + esc(fmtPT(at)) + "</span></div>";
  }
  function schedEditorHtml() {
    var m = meta(), at = Number(m.draftAt) || 0;
    return '<div class="dy-card dy-sched-edit" id="dy-sched-edit"><h3>Draft date and time</h3><p class="dy-fine">Pacific time (PT). Everyone sees it in their own time too. At that moment the draft starts once a coach has this page open, just like pressing Start.</p>' +
      '<div class="dy-grid2"><label class="dy-field"><span>Date (PT)</span><input id="dy-sched-date" type="date" value="' + (at ? ptDateVal(at) : "") + '" /></label>' +
      '<label class="dy-field"><span>Time (PT)</span><input id="dy-sched-time" type="time" step="60" value="' + (at ? ptTimeVal(at) : "21:00") + '" /></label></div>' +
      '<div class="dy-row2"><button type="button" class="lg-btn" data-act="sched-save">' + (at ? "Update draft time" : "Schedule draft") + "</button>" + (at ? '<button type="button" class="lg-btn lg-btn-ghost" data-act="sched-clear">Clear</button>' : "") + "</div>" +
      '<p class="lg-status" id="dy-sched-status" role="status"></p></div>';
  }
  function saveSchedule() {
    var dv = ($("dy-sched-date") || {}).value, tv = ($("dy-sched-time") || {}).value;
    if (!dv || !tv) return setStatus("dy-sched-status", "Pick a date and a time.", "err");
    var ms = ptToMs(dv, tv);
    if (!(ms > 0)) return setStatus("dy-sched-status", "That date or time doesn't look right.", "err");
    if (ms <= serverNow() + 60000) return setStatus("dy-sched-status", "Pick a time at least a minute from now.", "err");
    if (ms > serverNow() + 365 * 86400000) return setStatus("dy-sched-status", "Pick a time within the next year.", "err");
    setStatus("dy-sched-status", "Saving…");
    LREF().child("meta/draftAt").set(ms).then(function () { flash("Draft scheduled for " + fmtPT(ms) + ".", "ok"); }).catch(function () { setStatus("dy-sched-status", "Couldn't save the draft time. The draft may have started.", "err"); });
  }
  function clearSchedule() {
    LREF().child("meta/draftAt").remove().then(function () { flash("Draft time cleared. Start the draft by hand when you're ready.", "ok"); }).catch(function () { setStatus("dy-sched-status", "Couldn't clear the draft time.", "err"); });
  }
  function msgHtml() { return ui.msg ? '<p class="dy-msg dy-msg-' + (ui.msg.kind || "ok") + '" role="status">' + esc(ui.msg.text) + "</p>" : ""; }
  function flash(text, kind) { ui.msg = { text: text, kind: kind }; render(); clearTimeout(flash._t); flash._t = setTimeout(function () { ui.msg = null; render(); }, 4000); }

  function joinHtml() {
    var m = meta(), gl = gymList();
    if (!me) return '<div class="dy-card dy-join"><h2 class="dy-h2">Join ' + esc(m.name) + "</h2><p>Sign in with your Pick'em username and PIN to claim a Gym.</p></div>" + accountHtml();
    if (m.status !== "lobby") {
      var os = openSeats(), okeys = Object.keys(os).sort();
      if (okeys.length && !(LD().kicked || {})[me.uid]) {
        return '<div class="dy-card dy-join"><h2 class="dy-h2">Claim an open Gym</h2><p class="dy-fine">A Gym in ' + esc(m.name) + ' is open for a new coach. Claim it to take over its roster and points.</p><ul class="dy-coaches">' +
          okeys.map(function (tid) {
            var o = os[tid], n = rosterOf(tid).length;
            return '<li' + lookVars(tid) + '>' + crest(tid, 36, false, "dy-ccrest") + '<span><strong>' + esc(o.gym || tid) + '</strong><small>' + n + "/" + D.MAX_ROSTER + ' fighters</small></span><button type="button" class="dy-btn dy-btn-red" data-act="claim-seat" data-tid="' + esc(tid) + '">Claim Gym</button></li>';
          }).join("") + '</ul><p class="lg-status" id="dy-join-status" role="status"></p></div>';
      }
      return '<div class="dy-card dy-join"><p>This league has already drafted. You can follow along, but only its coaches can make moves.</p></div>';
    }
    if (gl.length >= m.maxCoaches) return '<div class="dy-card dy-join"><p>This league is full (' + m.maxCoaches + " coaches).</p></div>";
    if ((LD().kicked || {})[me.uid]) return '<div class="dy-card dy-join"><p>The commissioner removed you from this league.</p></div>';
    return '<div class="dy-card dy-join"><h2 class="dy-h2">Join ' + esc(m.name) + '</h2><p class="dy-fine">' + gl.length + " of " + m.maxCoaches + ' coaches so far. Name your Gym to claim a spot.</p><label class="dy-field"><span>Your Gym name</span><input id="dy-join-gym" type="text" maxlength="24" placeholder="e.g. Southpaw Society" /></label><button type="button" class="lg-btn dy-btn-big" data-act="join">Join league</button><p class="lg-status" id="dy-join-status" role="status"></p></div>';
  }

  // Standings
  function standingsHtml() {
    var v = ui.stView || "table";
    if (v === "recap") return stViewBarHtml() + recapHtml();
    if (v === "power") return stViewBarHtml() + powerHtml();
    return stViewBarHtml() + standingsTableHtml();
  }
  function standingsTableHtml() {
    var rows = standings(), champ = champion();
    var scored = (LD().scoredCards || {})[SEASON.season] || {};
    var nCards = Object.keys(scored).length;
    var pz = prizeBannerHtml();
    var h = pz + (pz && champ ? "" : seasonBannerHtml(champ)) + recapTeaserHtml();
    h += '<div class="dy-card dy-stand"><h2 class="dy-h2">Standings <span class="dy-sub">' + (nCards ? plural(nCards, "card") + " scored" : "No " + SEASON.season + " cards scored yet") + "</span></h2><ol class=\"dy-standlist\">" + rows.map(function (r) {
      var open = ui.openGym === r.tid;
      var mine = r.tid === myTid();
      var body = "";
      if (open) {
        var fp = fighterSeasonPts(r.tid), hh = fighterH2H(r.tid);
        var ro = rosterOf(r.tid).map(function (x) { var f = fighter(x.f); return fighterRowHtml(f, { right: '<span class="dy-pts ' + ((fp[f.id] || 0) > 0 ? "dy-pos" : (fp[f.id] || 0) < 0 ? "dy-neg" : "") + '">' + signed(fp[f.id] || 0) + "</span>" + (hh[f.id] ? '<span class="dy-2x" title="Head-to-head bout: negative points doubled">2x</span>' : "") }); }).join("");
        body = '<ul class="dy-flist dy-flist-in">' + (ro || '<li class="dy-empty">No fighters yet.</li>') + "</ul>" +
          (canTrade() && r.tid !== myTid() && !isBot(r.tid) ? '<button type="button" class="lg-btn lg-btn-ghost dy-tr-from-st" data-act="tr-with" data-tid="' + r.tid + '">Propose a trade with ' + esc(r.gym) + "</button>" : "");
      }
      return '<li class="dy-srow' + (mine ? " mine" : "") + (open ? " open" : "") + (isBot(r.tid) ? " ai" : "") + '"' + lookVars(r.tid) + '><button type="button" class="dy-sbtn" data-act="open-gym" data-tid="' + r.tid + '" aria-expanded="' + open + '"><span class="dy-rank">' + r.rank + '</span>' + crest(r.tid, 36, false, "dy-screst") + '<span class="dy-sgym"><strong>' + esc(r.gym) + beltMark(r.tid, 24) + "</strong><span>" + esc(r.coach) + " \u00b7 " + r.n + "/" + D.MAX_ROSTER + " \u00b7 " + r.w + "-" + r.l + (r.d ? "-" + r.d : "") + " W-L" + '</span></span><span class="dy-spts">' + signed(r.pts) + "<small>pts</small></span></button>" + body + "</li>";
    }).join("") + "</ol></div>";
    var cards = Object.keys(scored).map(function (k) { return scored[k]; }).sort(function (a, b) { return String(b.date).localeCompare(String(a.date)); });
    if (cards.length) h += '<div class="dy-card"><h3>Scored cards</h3><ul class="dy-mini">' + cards.map(function (c) { return "<li>" + esc(c.name) + ' <span class="lg-muted">' + esc(c.date) + "</span></li>"; }).join("") + "</ul></div>";
    return h;
  }

  // My Gym
  function canMove() { return meta().status === "season" && !!myMember(); }
  function myGymHtml() {
    var mm = myMember();
    if (!mm) return joinHtml();
    var tid = mm.seat, ro = rosterOf(tid), fp = fighterSeasonPts(tid);
    var sc = seasonScores()[tid] || {};
    var h = '<div class="dy-card dy-gymhead"' + lookVars(tid) + '>' + (ui.editGym ?
      '<label class="dy-field"><span>Gym name</span><input id="dy-gym-name" type="text" maxlength="24" value="' + esc(mm.gym) + '" /></label><div class="dy-row2"><button type="button" class="lg-btn" data-act="save-gym">Save</button><button type="button" class="lg-btn lg-btn-ghost" data-act="cancel-gym">Cancel</button></div><p class="lg-status" id="dy-gym-status"></p>' :
      '<div class="dy-gymtitle">' + crest(tid, 64, false, "dy-gymcrest") + '<h2>' + esc(mm.gym) + '</h2><button type="button" class="dy-iconbtn" data-act="lk-goto" aria-label="Edit Gym name, colors and logo">\u270E</button></div>') +
      '<div class="dy-meter" aria-label="' + ro.length + ' of ' + D.MAX_ROSTER + ' roster spots"><span style="width:' + Math.min(100, Math.round((ro.length / D.MAX_ROSTER) * 100)) + '%"></span></div>' +
      '<div class="dy-gymstats"><span><strong>' + ro.length + "</strong>/" + D.MAX_ROSTER + " fighters</span><span><strong>" + signed(sc.pts || 0) + "</strong> pts</span><span><strong>" + (sc.w || 0) + "-" + (sc.l || 0) + "</strong> W-L</span></div></div>";
    if (!canMove()) h += '<p class="dy-note">' + (meta().status === "lobby" ? "Your roster fills in the draft. Adds and drops open once the draft is done." : "Draft in progress. Adds and drops open once the draft is done.") + "</p>";
    var sport = ui.gymSport, gsort = ui.gymSort || "draft";
    h += '<div class="dy-seg dy-seg-wide" role="group" aria-label="Sport">' + [["all", "All " + ro.length], ["ufc", "UFC"], ["boxing", "Boxing"]].map(function (o) { return '<button type="button" class="dy-seg-btn' + (sport === o[0] ? " on" : "") + '" data-act="gym-sport" data-v="' + o[0] + '">' + o[1] + "</button>"; }).join("") + "</div>";
    if (ro.length > 1) {
      h += '<div class="dy-sort-bar" role="group" aria-label="Sort roster"><span class="dy-sort-lbl">Sort:</span>' +
        [["draft", "Draft"], ["pts", "Points"], ["sport", "Sport"], ["soon", "Fighting soon"]].map(function (o) {
          return '<button type="button" class="dy-sort-pill' + (gsort === o[0] ? " on" : "") + '" data-act="gym-sort" data-v="' + o[0] + '" aria-pressed="' + (gsort === o[0]) + '">' + o[1] + "</button>";
        }).join("") + "</div>";
    }
    var listItems = ro.map(function (x, idx) { var f = fighter(x.f); return { f: f, idx: idx, pts: fp[f.id] || 0, ub: upcomingBoutFor(f.id) }; })
      .filter(function (it) { return sport === "all" || it.f.s === sport; });
    if (gsort === "pts") listItems.sort(function (a, b) { return b.pts - a.pts || a.f.n.localeCompare(b.f.n); });
    else if (gsort === "sport") listItems.sort(function (a, b) { return a.f.s.localeCompare(b.f.s) || a.f.n.localeCompare(b.f.n); });
    else if (gsort === "soon") listItems.sort(function (a, b) {
      var ha = a.ub ? 0 : 1, hb = b.ub ? 0 : 1;
      if (ha !== hb) return ha - hb;
      if (a.ub && b.ub && a.ub.lockAt !== b.ub.lockAt) return a.ub.lockAt - b.ub.lockAt;
      return a.idx - b.idx;
    });
    var rows = listItems.map(function (it) {
      var f = it.f, li = lockInfo(f.id), right;
      if (!canMove()) right = "";
      else if (li && li.locked) right = '<span class="dy-lockmsg">Locked</span>';
      else if (ui.confirm === "drop:" + f.id) right = '<div class="dy-confirm"><button type="button" class="dy-btn dy-btn-red" data-act="drop-yes" data-fid="' + esc(f.id) + '">Drop</button><button type="button" class="dy-btn dy-btn-ghost" data-act="cancel" aria-label="Cancel">\u2715</button></div>';
      else right = '<button type="button" class="dy-btn dy-btn-ghost" data-act="drop" data-fid="' + esc(f.id) + '">Drop</button>';
      var p = it.pts, ub = it.ub;
      var subHtml = (ub ? '<span class="dy-next-fight">vs ' + esc(ub.opp) + (ub.card ? " \u00b7 " + esc(ub.card) : "") + "</span>" : "") +
        '<span class="dy-pts-line ' + (p > 0 ? "dy-pos" : p < 0 ? "dy-neg" : "") + '">' + signed(p) + " pts this season</span>";
      return fighterRowHtml(f, { right: right, sub: subHtml, gymLink: true });
    }).join("");
    h += '<ul class="dy-flist dy-gymlist">' + (rows || '<li class="dy-empty dy-empty-art">' + emptyArt("\uD83E\uDD4A", "No fighters here yet.", canMove() ? "Sign fighters from the free-agent pool to build out your Gym." : meta().status === "lobby" ? "Your Gym fills up in the snake draft." : "Your Gym fills up as the draft goes.", canMove() ? '<button type="button" class="dy-btn dy-btn-red dy-es-cta" data-tab="fa">Browse free agents</button>' : '<button type="button" class="dy-btn dy-btn-red dy-es-cta" data-tab="draft">Go to the Draft</button>') + "</li>") + "</ul>";
    return h;
  }

  // Free agents
  function faListHtml() {
    var rows = filterPool(ui.faQ, ui.faSport, ui.faDiv, ui.faSoon ? function (f) { return !!upcomingBoutFor(f.id); } : null);
    var mine = myTid(), full = mine && D.rosterCount(gymsData()[mine]) >= D.MAX_ROSTER;
    var hasFilter = !!(String(ui.faQ || "").trim() || ui.faSport !== "all" || ui.faDiv || ui.faSoon);
    var shown = rows.slice(0, ui.faLimit).map(function (f) {
      var li = lockInfo(f.id), right = "", ub = upcomingBoutFor(f.id);
      if (canMove()) {
        if (li && li.locked) right = '<span class="dy-lockmsg">Locked</span>';
        else if (ui.confirm === "add:" + f.id) right = '<div class="dy-confirm"><button type="button" class="dy-btn dy-btn-red" data-act="add-yes" data-fid="' + esc(f.id) + '">Add</button><button type="button" class="dy-btn dy-btn-ghost" data-act="cancel" aria-label="Cancel">\u2715</button></div>';
        else right = '<button type="button" class="dy-btn" data-act="' + (full ? "swap" : "add") + '" data-fid="' + esc(f.id) + '">' + (full ? "Swap" : "Add") + "</button>";
      }
      var subHtml = ub ? '<span class="dy-next-fight">vs ' + esc(ub.opp) + (ub.card ? " \u00b7 " + esc(ub.card) : "") + "</span>" : "";
      return fighterRowHtml(f, { right: right, sub: subHtml });
    }).join("");
    return '<p class="dy-count">' + plural(rows.length, "free agent") + (full ? ' \u00b7 <span class="dy-neg">Your Gym is full (' + D.MAX_ROSTER + '). Swap to add.</span>' : "") + "</p>" +
      '<ul class="dy-flist">' + (shown || emptyFilterHtml("fa", hasFilter, "free agents")) + "</ul>" +
      (rows.length > ui.faLimit ? '<button type="button" class="lg-btn lg-btn-ghost dy-more" data-act="fa-more">Show more (' + (rows.length - ui.faLimit) + ")</button>" : "");
  }
  function swapSheetHtml() {
    if (!ui.swapFor) return "";
    var f = fighter(ui.swapFor), tid = myTid();
    var rows = rosterOf(tid).map(function (x) { return fighter(x.f); }).map(function (g) {
      var li = lockInfo(g.id);
      return fighterRowHtml(g, { right: li && li.locked ? '<span class="dy-lockmsg">Locked</span>' : '<button type="button" class="dy-btn dy-btn-red" data-act="swap-yes" data-fid="' + esc(g.id) + '">Drop</button>' });
    }).join("");
    return '<div class="dy-sheet-bg" data-act="swap-close"></div><div class="dy-sheet" role="dialog" aria-modal="true" aria-label="Swap fighters"><div class="dy-sheet-head"><strong>Add ' + esc(f.n) + '</strong><span>Your Gym is full. Pick who to drop.</span><button type="button" class="dy-iconbtn" data-act="swap-close" aria-label="Close">\u2715</button></div><ul class="dy-flist">' + rows + "</ul></div>";
  }
  function faHtml() {
    var h = "";
    if (!myMember()) h += '<p class="dy-note">Free agents for this league. Only its coaches can add them.</p>';
    else if (!canMove()) h += '<p class="dy-note">Adds and drops open once the draft is done.</p>';
    return h + filterBarHtml("fa", ui.faQ, ui.faSport, ui.faDiv, { soon: ui.faSoon }) + '<div id="dy-fa-list">' + faListHtml() + "</div>";
  }


  // ---------- Trades between Gyms (Dec 14, 2026)
  // Proposals: dynastyTrades/{CODE}/{id}, readable only by the two coaches (rules); each coach's list of them is
  // dynastyTradeBox/{CODE}/{uid}. Accepted trades: dynasty/{CODE}/trades/{id} (public) -> commissioner review window ->
  // processed by any coach's open page in one update the rules allow exactly once (dynasty-admin.js process-trades = box backup).
  var TR = { uid: null, boxRef: null, refs: {}, items: {}, loaded: false, prev: {} };
  var tradeBusy = false, tradeBackoff = {}, TRADELOG = window.TGRDyTradeLog = [];
  function watchTrades() {
    var uid = me && me.uid ? me.uid : null;
    if (!rdb || TR.uid === uid) return;
    if (TR.boxRef) TR.boxRef.off();
    Object.keys(TR.refs).forEach(function (id) { TR.refs[id].off(); });
    TR = { uid: uid, boxRef: null, refs: {}, items: {}, loaded: false, prev: {} };
    if (!uid || !CODE_RE.test(L.code || "")) return;
    TR.boxRef = rdb.ref("dynastyTradeBox/" + L.code + "/" + uid);
    TR.boxRef.once("value").then(function () { setTimeout(function () { TR.loaded = true; }, 1500); }, function () { TR.loaded = true; });
    TR.boxRef.on("child_added", function (s) {
      var id = s.key; if (TR.refs[id]) return;
      var r = rdb.ref("dynastyTrades/" + L.code + "/" + id); TR.refs[id] = r;
      r.on("value", function (snap) { var v = snap.val(); if (v) { tradeNotice(id, v); TR.items[id] = v; } else delete TR.items[id]; render(); }, function () { delete TR.items[id]; });
    });
    TR.boxRef.on("child_removed", function (s) { var id = s.key; if (TR.refs[id]) { TR.refs[id].off(); delete TR.refs[id]; } delete TR.items[id]; render(); });
  }
  /** in-page heads-up (toast + the Trades tab badge) when an offer arrives or one of mine is answered */
  function tradeNotice(id, v) {
    var was = TR.prev[id]; TR.prev[id] = v.st;
    if (!TR.loaded || was === v.st || !me) return;
    if (!was && v.tu === me.uid && v.st === "pending") toast("New trade offer from " + gymByTid(v.f).gym + ". Open Trades to answer.", "next");
    else if (was === "pending" && v.fu === me.uid && v.st === "accepted") toast(gymByTid(v.t).gym + " accepted your trade. It's in commissioner review.", "next");
    else if (was === "pending" && v.fu === me.uid && v.st === "declined") toast(gymByTid(v.t).gym + " declined your trade.", "warn");
    else if (was === "pending" && v.fu === me.uid && v.st === "countered") toast(gymByTid(v.t).gym + " sent back a counter offer.", "next");
  }
  function pubTrades() { var t = LD().trades || {}; return Object.keys(t).map(function (id) { return Object.assign({ id: id, pub: true }, t[id]); }); }
  function privTrades() { return Object.keys(TR.items).map(function (id) { return Object.assign({ id: id }, TR.items[id]); }); }
  function tState(t) { return D.tradeState(t, serverNow(), meta()); }
  function incomingTrades() { return privTrades().filter(function (t) { return me && t.tu === me.uid && tState(t) === "pending"; }).sort(function (a, b) { return (b.pa || 0) - (a.pa || 0); }); }
  function outgoingTrades() { return privTrades().filter(function (t) { return me && t.fu === me.uid && tState(t) === "pending"; }).sort(function (a, b) { return (b.pa || 0) - (a.pa || 0); }); }
  function reviewTrades() { return pubTrades().filter(function (t) { return t.st === "review"; }).sort(function (a, b) { return (a.aa || 0) - (b.aa || 0); }); }
  function historyTrades() {
    var pub = pubTrades().filter(function (t) { return t.st !== "review"; });
    var seen = {}; pub.forEach(function (t) { seen[t.id] = true; });
    var mine = privTrades().filter(function (t) { var s = tState(t); return !seen[t.id] && s !== "pending" && s !== "accepted"; });
    return pub.concat(mine).sort(function (a, b) { return (b.xa || b.aa || b.pa || 0) - (a.xa || a.aa || a.pa || 0); }).slice(0, 40);
  }
  function tradeBadge() { if (!myMember() || meta().status !== "season") return 0; return incomingTrades().length + (isCommish() ? reviewTrades().length : 0); }
  function canTrade() { return canMove() && gymList().some(function (g) { return !g.ai && g.uid && g.tid !== myTid(); }); }
  var TR_STATE = { pending: ["Pending", ""], expired: ["Expired", "dy-tr-off"], declined: ["Declined", "dy-tr-off"], cancelled: ["Cancelled", "dy-tr-off"], countered: ["Countered", "dy-tr-off"], accepted: ["Accepted", "dy-tr-rev"], review: ["In review", "dy-tr-rev"], done: ["Processed", "dy-tr-done"], vetoed: ["Vetoed", "dy-tr-bad"], failed: ["Didn't go through", "dy-tr-bad"], preview: ["Preview", ""] };
  function tradeProblemText(pr, final) {
    if (!pr) return "";
    if (final) {
      if (pr.code === "gone") return "Didn't go through: " + fighter(pr.fid).n + " was no longer on " + gymByTid(pr.tid).gym + " when the review ended.";
      if (pr.code === "locked") return fighter(pr.fid).n + " was locked (his fight had started). This trade is held until his card is scored.";
      if (pr.code === "pool") return "Didn't go through: " + fighter(pr.fid).n + " left the fighter pool.";
      if (pr.code === "full") return "Didn't go through: " + gymByTid(pr.tid).gym + " had no room (" + D.MAX_ROSTER + " max) when the review ended.";
      return "Didn't go through: it no longer worked when the review ended.";
    }
    if (pr.code === "gone") return fighter(pr.fid).n + " is no longer on " + gymByTid(pr.tid).gym + ".";
    if (pr.code === "locked") return fighter(pr.fid).n + " is locked (his fight has started). If this trade is ready while he is locked, it is held and goes through once his card is scored.";
    if (pr.code === "pool") return fighter(pr.fid).n + " is no longer in the fighter pool.";
    if (pr.code === "full") return gymByTid(pr.tid).gym + " has no room (" + D.MAX_ROSTER + " max).";
    return "This trade no longer works.";
  }
  function trFighterLi(fid) { var f = fighter(fid), li = lockInfo(fid); return '<li><span class="dy-tr-fn">' + esc(f.n) + '</span><span class="dy-fmeta">' + (f.r ? '<span class="dy-rec">' + esc(f.r) + "</span>" : "") + '<span class="dy-chip ' + (f.s === "boxing" ? "dy-chip-box" : "dy-chip-ufc") + '">' + (f.s === "boxing" ? "Boxing" : "UFC") + "</span>" + (li && li.locked ? '<span class="dy-chip dy-chip-lock">Locked</span>' : "") + "</span></li>"; }
  function trSideHtml(tid, fids, drops) {
    return '<div class="dy-tr-side"' + lookVars(tid) + '><div class="dy-tr-gym">' + crest(tid, 34, false) + '<span><strong>' + esc(gymByTid(tid).gym) + '</strong><small>sends</small></span></div>' +
      '<ul class="dy-tr-fl">' + fids.map(trFighterLi).join("") + "</ul>" +
      (drops && drops.length ? '<p class="dy-tr-drop">Drops: ' + drops.map(function (f) { return esc(fighter(f).n); }).join(", ") + "</p>" : "") + "</div>";
  }
  function tradeCardHtml(t, kind) {
    var s = D.tradeSides(t), state = t.pub ? t.st : tState(t), lab = TR_STATE[state] || [state, ""], now = serverNow(), m = meta();
    var h = '<li class="dy-tr dy-tr-' + kind + '" data-trade="' + esc(t.id) + '"><div class="dy-tr-top"><span class="dy-tr-k">' +
      (kind === "in" ? "Offer from " + esc(gymByTid(t.f).gym) : kind === "out" ? "Your offer to " + esc(gymByTid(t.t).gym) : esc(gymByTid(t.f).gym) + " \u21c4 " + esc(gymByTid(t.t).gym)) +
      (t.cof ? ' <span class="dy-chip">Counter</span>' : "") + '</span><span class="dy-chip dy-tr-st ' + lab[1] + '">' + esc(lab[0]) + "</span></div>";
    h += '<div class="dy-tr-sides">' + trSideHtml(t.f, s.give, s.fdrop) + '<span class="dy-tr-swap" aria-hidden="true">\u21c4</span>' + trSideHtml(t.t, s.get, s.tdrop) + "</div>";
    if (t.m) h += '<p class="dy-tr-msg"><span>' + esc(gymByTid(t.f).name || gymByTid(t.f).gym) + ":</span> " + esc(t.m) + "</p>";
    var pr = state === "pending" || state === "review" ? D.tradeProblem(t, owners(), gymsData(), LOCKS, now) : null;
    if (pr && state === "pending" && pr.code === "full" && pr.tid === t.t) pr = null; // the other Gym picks its drops when it accepts
    if (state === "pending") h += '<p class="dy-tr-when">Expires in <span data-cd="' + D.tradeExpiresAt(t, m) + '">' + dur(D.tradeExpiresAt(t, m) - now) + "</span></p>";
    var heldLock = state === "review" && pr && pr.code === "locked" && D.tradeDue(t, now, m);
    if (state === "review") {
      if (heldLock) h += '<p class="dy-tr-when dy-tr-held">Held \u2014 waiting for ' + esc(fighter(pr.fid).n) + "'s card to be scored. Will process automatically once results are in.</p>";
      else h += t.ok ? '<p class="dy-tr-when">Approved early by the commissioner. Processing now.</p>' : '<p class="dy-tr-when">Commissioner review. Goes through in <span data-cd="' + D.tradeEndsAt(t, m) + '">' + dur(D.tradeEndsAt(t, m) - now) + "</span> unless vetoed.</p>";
    }
    if (state === "done") h += '<p class="dy-tr-when">Processed ' + esc(fmtWhen(t.xa)) + ".</p>";
    if (state === "vetoed") h += '<p class="dy-tr-when dy-neg">Vetoed by the commissioner' + (t.vr ? ": " + esc(t.vr) : ".") + "</p>";
    if (state === "failed") h += '<p class="dy-tr-when dy-neg">' + esc(t.fr || "It no longer worked when the review ended.") + "</p>";
    if (state === "expired") h += '<p class="dy-tr-when">Expired without an answer.</p>';
    if (pr && !heldLock) h += '<p class="dy-tr-warn">' + esc(tradeProblemText(pr)) + (state === "review" ? (pr.code === "locked" ? " If a fighter is still locked when the review ends, this trade will be held until his card is scored." : " If it still doesn't work when the review ends, it won't go through.") : "") + "</p>";
    var acts = "";
    if (kind === "in" && state === "pending") {
      if (ui.confirm === "tacc:" + t.id) acts = '<button type="button" class="dy-btn" data-act="tr-acc-yes" data-id="' + esc(t.id) + '">Yes, accept</button><button type="button" class="dy-btn dy-btn-ghost" data-act="cancel">Not yet</button>';
      else acts = '<button type="button" class="dy-btn" data-act="tr-acc" data-id="' + esc(t.id) + '">Accept</button><button type="button" class="dy-btn dy-btn-ghost" data-act="tr-counter" data-id="' + esc(t.id) + '">Counter</button><button type="button" class="dy-btn dy-btn-ghost" data-act="tr-dec" data-id="' + esc(t.id) + '">Decline</button>';
    }
    if (kind === "out" && state === "pending") acts = ui.confirm === "tcan:" + t.id ? '<button type="button" class="dy-btn dy-btn-red" data-act="tr-can-yes" data-id="' + esc(t.id) + '">Cancel offer</button><button type="button" class="dy-btn dy-btn-ghost" data-act="cancel">Keep it</button>' : '<button type="button" class="dy-btn dy-btn-ghost" data-act="tr-can" data-id="' + esc(t.id) + '">Cancel offer</button>';
    if (kind === "review" && state === "review" && isCommish() && !t.ok) {
      if (ui.trVeto === t.id) acts = '<label class="dy-field dy-tr-vr"><span>Reason for the veto (coaches see it)</span><input id="dy-tr-vr" type="text" maxlength="140" placeholder="e.g. Too lopsided" /></label><button type="button" class="dy-btn dy-btn-red" data-act="tr-veto-yes" data-id="' + esc(t.id) + '">Veto trade</button><button type="button" class="dy-btn dy-btn-ghost" data-act="tr-veto-x">Back</button>';
      else acts = '<button type="button" class="dy-btn" data-act="tr-ok" data-id="' + esc(t.id) + '">Approve now</button><button type="button" class="dy-btn dy-btn-ghost" data-act="tr-veto" data-id="' + esc(t.id) + '">Veto</button>';
    }
    if (acts) h += '<div class="dy-tr-acts">' + acts + "</div>";
    return h + "</li>";
  }
  function tradeClick(act, b) {
    var id = b.getAttribute("data-id"), fid = b.getAttribute("data-fid"), k = ui.tr;
    var scrollTop = function () { window.scrollTo(0, 0); };
    if (act === "tr-new") { trStart(null); return true; }
    if (act === "tr-with") { trStart(b.getAttribute("data-tid")); return true; }
    if (act === "tr-to" && k) { k.to = b.getAttribute("data-tid"); k.get = []; k.step = "pick"; k.side = "get"; render(true); scrollTop(); return true; }
    if (act === "tr-change" && k) { k.step = "gym"; k.get = []; render(true); scrollTop(); return true; }
    if (act === "tr-back") { if (!k) return true; if (k.step === "review") k.step = "pick"; else if (k.step === "pick" && !k.cof) k.step = "gym"; else ui.tr = null; render(true); scrollTop(); return true; }
    if (act === "tr-side" && k) { k.side = b.getAttribute("data-v"); render(true); return true; }
    if (act === "tr-tog" && k) { var w = b.getAttribute("data-w"), arr = k[w], i = arr.indexOf(fid); if (i !== -1) arr.splice(i, 1); else if (arr.length < D.TRADE_MAX) arr.push(fid); k.fdrop = []; render(true); return true; }
    if (act === "tr-review" && k) { if (!k.give.length || !k.get.length) return true; k.step = "review"; k.fdrop = k.fdrop.filter(function (f) { return k.give.indexOf(f) === -1; }).slice(0, trNeedDrops()); render(true); scrollTop(); return true; }
    if (act === "tr-edit" && k) { k.step = "pick"; render(true); scrollTop(); return true; }
    if (act === "tr-fdrop" && k) { var j = k.fdrop.indexOf(fid); if (j !== -1) k.fdrop.splice(j, 1); else if (k.fdrop.length < trNeedDrops()) k.fdrop.push(fid); render(true); return true; }
    if (act === "tr-send") { var ta = $("dy-tr-msg"); if (ta && k) k.msg = ta.value.slice(0, 140); sendTrade(); return true; }
    if (act === "tr-acc") {
      var t = TR.items[id]; if (!t) return true;
      var s = D.tradeSides(t), need = D.tradeDropsNeeded(D.rosterCount(gymsData()[myTid()]), s.get.length, s.give.length);
      if (need) { ui.trAcc = { id: id, need: need, drops: [] }; render(true); } else { ui.confirm = "tacc:" + id; render(); }
      return true;
    }
    if (act === "tr-tdrop" && ui.trAcc) { var a = ui.trAcc, q = a.drops.indexOf(fid); if (q !== -1) a.drops.splice(q, 1); else if (a.drops.length < a.need) a.drops.push(fid); render(true); return true; }
    if (act === "tr-acc-x") { ui.trAcc = null; render(); return true; }
    if (act === "tr-acc-yes" || act === "tr-acc-go") {
      var aid = act === "tr-acc-go" ? ui.trAcc && ui.trAcc.id : id, drops = act === "tr-acc-go" ? ui.trAcc.drops.slice() : [];
      if (!aid) return true; b.disabled = true; ui.confirm = null;
      acceptTrade(aid, drops).then(function () { ui.trAcc = null; flash("Trade accepted. It's in commissioner review now.", "ok"); })
        .catch(function () { ui.trAcc = null; flash("Couldn't accept. A fighter may have moved or locked, or the offer expired.", "err"); });
      return true;
    }
    if (act === "tr-dec") { setPrivState(id, "declined").then(function () { flash("Offer declined.", "ok"); }).catch(function () { flash("Couldn't decline right now.", "err"); }); return true; }
    if (act === "tr-counter") { var tc = TR.items[id]; if (tc) trStart(null, Object.assign({ id: id }, tc)); return true; }
    if (act === "tr-can") { ui.confirm = "tcan:" + id; render(); return true; }
    if (act === "tr-can-yes") { ui.confirm = null; setPrivState(id, "cancelled").then(function () { flash("Offer cancelled.", "ok"); }).catch(function () { flash("Couldn't cancel. It may have been answered already.", "err"); }); return true; }
    if (act === "tr-veto") { ui.trVeto = id; render(true); setTimeout(function () { var v = $("dy-tr-vr"); if (v) v.focus(); }, 30); return true; }
    if (act === "tr-veto-x") { ui.trVeto = null; render(true); return true; }
    if (act === "tr-veto-yes") {
      var why = (($("dy-tr-vr") || {}).value || "").trim().slice(0, 140);
      if (!why) { flash("Add a short reason so the coaches know why.", "err"); return true; }
      ui.trVeto = null; vetoTrade(id, why).then(function () { flash("Trade vetoed.", "ok"); }).catch(function () { flash("Couldn't veto. It may have gone through already.", "err"); });
      return true;
    }
    if (act === "tr-ok") {
      b.disabled = true;
      LREF().child("trades/" + id + "/ok").set(true).then(function () { return processTrade(id); }).then(function (res) { flash(res === "held" ? "Approved. Held until the locked fighter's card is scored." : "Approved. The trade went through.", "ok"); })
        .catch(function () { flash("Approved. It goes through in a moment.", "ok"); });
      return true;
    }
    return false;
  }
  function tradeSettingsHtml() {
    var m = meta(), cur = Number(m.trw) || D.TRADE_REVIEW_MIN, label = function (v) { return v % 60 === 0 ? plural(v / 60, "hour") : plural(v, "minute"); };
    if (isCommish()) {
      var opts = [[720, "12 hours"], [1440, "24 hours"], [2880, "48 hours"]];
      if (!opts.some(function (o) { return o[0] === cur; })) opts.push([cur, label(cur)]);
      return '<div class="dy-grid2">' + selectHtml("dy-set-trw", "Trade review window", opts, cur) + '</div><p class="dy-fine">How long accepted trades wait for your review before they go through. Trade offers expire after ' + label(Number(m.tex) || D.TRADE_EXPIRE_MIN) + ".</p>";
    }
    return '<p class="dy-fine">Trades: offers expire after ' + label(Number(m.tex) || D.TRADE_EXPIRE_MIN) + "; accepted trades get a " + label(cur) + " commissioner review.</p>";
  }
  function tradeListHtml(title, rows, kind, empty, cls) {
    return '<div class="dy-card dy-tr-sec' + (cls ? " " + cls : "") + '"><h3>' + title + (rows.length ? ' <span class="dy-tr-n">' + rows.length + "</span>" : "") + "</h3>" +
      (rows.length ? '<ul class="dy-tr-list">' + rows.map(function (t) { return tradeCardHtml(t, kind); }).join("") + "</ul>" : '<p class="lg-muted dy-tr-empty">' + empty + "</p>") + "</div>";
  }
  function tradesHtml() {
    if (ui.tr) return tradeBuilderHtml();
    var st = meta().status, h = "";
    if (st !== "season") h += '<p class="dy-note">Trades open once the draft is done. Then any coach can offer fighters to another Gym.</p>';
    else if (!myMember()) h += '<p class="dy-note">Trades in this league. Only its coaches can make offers.</p>';
    var revH = D.tradeReviewMs(meta()) / 3600000;
    h += '<div class="dy-card dy-tr-hero"><h2 class="dy-h2">Trades</h2><p class="dy-fine">Offer up to ' + D.TRADE_MAX + " fighters for up to " + D.TRADE_MAX + ". The other coach can accept, counter or decline within " + Math.round(D.tradeExpireMs(meta()) / 3600000) + " hours. Accepted trades sit in commissioner review for " + (revH >= 1 ? plural(Math.round(revH), "hour") : plural(Math.round(revH * 60), "minute")) + ", then go through on their own.</p>" +
      (canTrade() ? '<button type="button" class="lg-btn dy-btn-big dy-tr-new" data-act="tr-new">Propose a trade</button>' : "") + "</div>";
    if (myMember()) { h += tradeListHtml("Offers to you", incomingTrades(), "in", "No offers waiting on you."); h += tradeListHtml("Your offers", outgoingTrades(), "out", "You haven't sent any offers."); }
    h += tradeListHtml("In commissioner review", reviewTrades(), "review", "No trades in review.", "dy-tr-revsec");
    h += tradeListHtml("Trade history", historyTrades(), "hist", "No trades yet.");
    h += '<p class="dy-fine dy-tr-privacy">Offers are private to the two coaches until accepted. Then the whole league sees the trade during review and in Transactions.</p>';
    return h;
  }
  // ---- builder: ui.tr = {to, give, get, fdrop, side, step: "gym" | "pick" | "review", msg, cof}
  function trStart(to, base) {
    ui.tr = { to: to || null, give: [], get: [], fdrop: [], side: "get", step: to ? "pick" : "gym", msg: "", cof: null };
    if (base) { var s = D.tradeSides(base); ui.tr = { to: base.f, give: s.get.slice(), get: s.give.slice(), fdrop: [], side: "get", step: "pick", msg: "", cof: base.id }; }
    if (ui.tab !== "trades") setTab("trades"); else { render(true); window.scrollTo(0, 0); }
  }
  function trDraft() { var k = ui.tr; return Object.assign({ f: myTid(), t: k.to }, D.tradeFields(k.give, k.get, k.fdrop, [])); }
  function trNeedDrops() { var k = ui.tr; return D.tradeDropsNeeded(D.rosterCount(gymsData()[myTid()]), k.give.length, k.get.length); }
  function trPickRow(fid, which) {
    var k = ui.tr, f = fighter(fid), li = lockInfo(fid), on = k[which].indexOf(fid) !== -1, full = !on && k[which].length >= D.TRADE_MAX;
    var right = li && li.locked ? '<span class="dy-lockmsg">Locked</span>' : '<button type="button" class="dy-btn ' + (on ? "" : "dy-btn-ghost") + ' dy-tr-tog" data-act="tr-tog" data-w="' + which + '" data-fid="' + esc(fid) + '" aria-pressed="' + on + '"' + (full ? " disabled" : "") + ">" + (on ? "Added" : which === "give" ? "Send" : "Ask") + "</button>";
    return fighterRowHtml(f, { right: right, cls: on ? "dy-tr-on" : "", plain: true });
  }
  function trSummaryHtml() {
    var k = ui.tr, need = trNeedDrops(), mine = D.rosterCount(gymsData()[myTid()]), theirs = D.rosterCount(gymsData()[k.to]);
    var after = mine - k.give.length + k.get.length, theirAfter = theirs - k.get.length + k.give.length;
    return '<div class="dy-tr-bar" id="dy-tr-bar"><div class="dy-tr-bar-t"><span>You send <strong>' + k.give.length + "</strong></span><span>You get <strong>" + k.get.length + "</strong></span><span>Your Gym <strong" + (after > D.MAX_ROSTER ? ' class="dy-neg"' : "") + ">" + after + "/" + D.MAX_ROSTER + "</strong></span></div>" +
      (need ? '<p class="dy-tr-bar-n">You\'ll pick ' + plural(need, "fighter") + " to drop next.</p>" : theirAfter > D.MAX_ROSTER ? '<p class="dy-tr-bar-n">' + esc(gymByTid(k.to).gym) + " would be over " + D.MAX_ROSTER + " and picks a drop when accepting.</p>" : "") +
      '<button type="button" class="dy-btn dy-tr-next" data-act="tr-review"' + (k.give.length && k.get.length ? "" : " disabled") + ">Review trade</button></div>";
  }
  function tradeBuilderHtml() {
    var k = ui.tr, h = '<div class="dy-tr-build"><div class="dy-tr-bhead"><button type="button" class="dy-iconbtn" data-act="tr-back" aria-label="Back">\u2190</button><h2 class="dy-h2">' + (k.cof ? "Counter offer" : "Propose a trade") + "</h2></div>";
    if (k.step === "gym") {
      var others = gymList().filter(function (g) { return !g.ai && g.uid && g.tid !== myTid(); });
      h += '<p class="dy-fine">Pick a Gym to trade with. A.I. Gyms don\'t trade.</p><ul class="dy-tr-gyms">' + others.map(function (g) {
        return '<li' + lookVars(g.tid) + '><button type="button" class="dy-tr-gymbtn" data-act="tr-to" data-tid="' + g.tid + '">' + crest(g.tid, 44, false) + '<span><strong>' + esc(g.gym) + "</strong><small>" + esc(g.name) + " \u00b7 " + D.rosterCount(gymsData()[g.tid]) + "/" + D.MAX_ROSTER + " fighters</small></span></button></li>";
      }).join("") + "</ul>";
      return h + "</div>";
    }
    var to = gymByTid(k.to);
    h += '<div class="dy-tr-with"' + lookVars(k.to) + ">" + crest(k.to, 40, false) + '<span><small>Trading with</small><strong>' + esc(to.gym) + "</strong></span>" + (k.cof ? "" : '<button type="button" class="lg-link" data-act="tr-change">Change</button>') + "</div>";
    if (k.step === "pick") {
      h += '<div class="dy-seg dy-seg-wide dy-tr-seg" role="group" aria-label="Whose fighters">' + [["get", "Their Gym (" + k.get.length + ")"], ["give", "Your Gym (" + k.give.length + ")"]].map(function (o) { return '<button type="button" class="dy-seg-btn' + (k.side === o[0] ? " on" : "") + '" data-act="tr-side" data-v="' + o[0] + '" aria-pressed="' + (k.side === o[0]) + '">' + esc(o[1]) + "</button>"; }).join("") + "</div>";
      h += '<p class="dy-fine dy-tr-hint">' + (k.side === "get" ? "Tap Ask on up to " + D.TRADE_MAX + " fighters you want from " + esc(to.gym) + "." : "Tap Send on up to " + D.TRADE_MAX + " of your fighters to offer.") + " Fighters lock when their own fight starts and unlock once their card is scored.</p>";
      var ro = rosterOf(k.side === "get" ? k.to : myTid()).map(function (x) { return x.f; });
      h += '<ul class="dy-flist dy-tr-pick">' + (ro.map(function (fid) { return trPickRow(fid, k.side); }).join("") || '<li class="dy-empty">No fighters on this Gym.</li>') + "</ul>";
      return h + trSummaryHtml() + "</div>";
    }
    // review
    var need = trNeedDrops(), draft = Object.assign({ id: "draft", pub: false, st: "pending", pa: serverNow() }, trDraft());
    h += '<ul class="dy-tr-list">' + tradeCardHtml(Object.assign({}, draft, { st: "preview" }), "preview") + "</ul>";
    if (need) {
      var pool = rosterOf(myTid()).map(function (x) { return x.f; }).filter(function (f) { return k.give.indexOf(f) === -1; });
      h += '<div class="dy-card dy-tr-drops"><h3>Pick ' + plural(need, "drop") + " <span class=\"dy-sub\">" + k.fdrop.length + " of " + need + "</span></h3><p class=\"dy-fine\">Your Gym would have " + (D.rosterCount(gymsData()[myTid()]) - k.give.length + k.get.length) + ". Drops become free agents when the trade goes through.</p><ul class=\"dy-flist\">" + pool.map(function (fid) {
        var on = k.fdrop.indexOf(fid) !== -1, li = lockInfo(fid);
        return fighterRowHtml(fighter(fid), { plain: true, cls: on ? "dy-tr-on" : "", right: li && li.locked ? '<span class="dy-lockmsg">Locked</span>' : '<button type="button" class="dy-btn ' + (on ? "dy-btn-red" : "dy-btn-ghost") + '" data-act="tr-fdrop" data-fid="' + esc(fid) + '" aria-pressed="' + on + '"' + (!on && k.fdrop.length >= need ? " disabled" : "") + ">" + (on ? "Dropping" : "Drop") + "</button>" });
      }).join("") + "</ul></div>";
    }
    var pr = D.tradeProblem(Object.assign({}, draft, { fd1: k.fdrop[0], fd2: k.fdrop[1], fd3: k.fdrop[2] }), owners(), gymsData(), LOCKS, serverNow());
    if (pr && pr.code === "full" && pr.tid === k.to) pr = null;
    h += '<label class="dy-field dy-tr-msgf"><span>Message (optional)</span><textarea id="dy-tr-msg" maxlength="140" rows="2" placeholder="Make your pitch">' + esc(k.msg || "") + "</textarea></label>";
    if (pr) h += '<p class="dy-tr-warn">' + esc(tradeProblemText(pr)) + "</p>";
    h += '<div class="dy-row2"><button type="button" class="lg-btn dy-tr-send" data-act="tr-send"' + (pr || k.fdrop.length !== need ? " disabled" : "") + ">" + (k.cof ? "Send counter offer" : "Send offer") + '</button><button type="button" class="lg-btn lg-btn-ghost" data-act="tr-edit">Edit fighters</button></div><p class="lg-status" id="dy-tr-status" role="status"></p>';
    return h + "</div>";
  }
  function accSheetHtml() {
    var a = ui.trAcc; if (!a) return "";
    var t = TR.items[a.id]; if (!t) return "";
    var s = D.tradeSides(t), need = a.need, pool = rosterOf(myTid()).map(function (x) { return x.f; }).filter(function (f) { return s.get.indexOf(f) === -1; });
    return '<div class="dy-sheet-bg" data-act="tr-acc-x"></div><div class="dy-sheet dy-tr-sheet" role="dialog" aria-modal="true" aria-label="Pick drops to accept"><div class="dy-sheet-head"><strong>Accept: pick ' + plural(need, "drop") + "</strong><span>Your Gym would have " + (D.rosterCount(gymsData()[myTid()]) - s.get.length + s.give.length) + " (" + D.MAX_ROSTER + ' max). Drops become free agents when the trade goes through.</span><button type="button" class="dy-iconbtn" data-act="tr-acc-x" aria-label="Close">\u2715</button></div><ul class="dy-flist">' +
      pool.map(function (fid) { var on = a.drops.indexOf(fid) !== -1, li = lockInfo(fid); return fighterRowHtml(fighter(fid), { plain: true, cls: on ? "dy-tr-on" : "", right: li && li.locked ? '<span class="dy-lockmsg">Locked</span>' : '<button type="button" class="dy-btn ' + (on ? "dy-btn-red" : "dy-btn-ghost") + '" data-act="tr-tdrop" data-fid="' + esc(fid) + '" aria-pressed="' + on + '"' + (!on && a.drops.length >= need ? " disabled" : "") + ">" + (on ? "Dropping" : "Drop") + "</button>" }); }).join("") +
      '</ul><div class="dy-tr-sheetfoot"><button type="button" class="dy-btn dy-tr-accgo" data-act="tr-acc-go"' + (a.drops.length === need ? "" : " disabled") + ">Accept trade (" + a.drops.length + "/" + need + " drops)</button></div></div>";
  }
  // ---- writes
  function tradePriv(id) { return "dynastyTrades/" + L.code + "/" + id; }
  function sendTrade() {
    var k = ui.tr, need = trNeedDrops(); if (!k || k.fdrop.length !== need) return;
    var id = rdb.ref("dynastyTrades/" + L.code).push().key, to = gymByTid(k.to);
    var t = Object.assign({ f: myTid(), t: k.to, fu: me.uid, tu: to.uid, st: "pending", pa: sv() }, D.tradeFields(k.give, k.get, k.fdrop, []));
    var msg = String(k.msg || "").trim().slice(0, 140); if (msg) t.m = msg;
    if (k.cof) t.cof = k.cof;
    var p = {}; p[tradePriv(id)] = t; p["dynastyTradeBox/" + L.code + "/" + me.uid + "/" + id] = sv(); p["dynastyTradeBox/" + L.code + "/" + to.uid + "/" + id] = sv();
    if (k.cof) { p[tradePriv(k.cof) + "/st"] = "countered"; p[tradePriv(k.cof) + "/co"] = id; p[tradePriv(k.cof) + "/xa"] = sv(); }
    setStatus("dy-tr-status", "Sending\u2026");
    return rdb.ref().update(p).then(function () { TRADELOG.push({ act: k.cof ? "counter" : "propose", id: id, at: Date.now() }); ui.tr = null; flash((k.cof ? "Counter offer" : "Offer") + " sent to " + to.gym + ".", "ok"); })
      .catch(function () { setStatus("dy-tr-status", "Couldn't send it. A fighter may have moved or locked. Check the trade and try again.", "err"); });
  }
  function acceptTrade(id, drops) {
    var t = TR.items[id]; if (!t) return Promise.reject(new Error("gone"));
    var pub = { f: t.f, t: t.t, fu: t.fu, tu: t.tu, pa: t.pa, st: "review", aa: sv() };
    ["m", "cof"].concat(D.TRADE_KEYS.g, D.TRADE_KEYS.r, D.TRADE_KEYS.fd).forEach(function (k) { if (t[k] != null) pub[k] = t[k]; });
    (drops || []).forEach(function (f, i) { pub[D.TRADE_KEYS.td[i]] = f; });
    var p = {}; p[tradePriv(id) + "/st"] = "accepted"; p[tradePriv(id) + "/xa"] = sv();
    p["dynasty/" + L.code + "/trades/" + id] = pub;
    p["dynasty/" + L.code + "/tx/" + id + "_acc"] = { k: "acc", tr: id, t: t.f, by: me.uid, ts: sv() };
    return rdb.ref().update(p).then(function () { TRADELOG.push({ act: "accept", id: id, at: Date.now() }); });
  }
  function setPrivState(id, st) { var p = {}; p["st"] = st; p["xa"] = sv(); return rdb.ref(tradePriv(id)).update(p); }
  function vetoTrade(id, why) { var t = (LD().trades || {})[id]; var p = {}; p["trades/" + id + "/st"] = "vetoed"; p["trades/" + id + "/vr"] = why; p["trades/" + id + "/xa"] = sv(); p["tx/" + id + "_veto"] = { k: "veto", tr: id, t: t.f, by: me.uid, ts: sv() }; return LREF().update(p).then(function (v) { setTimeout(function () { chatSysTick(true); }, 50); return v; }); }
  /** carry out (or fail) a reviewed trade. Exactly once: the rules accept this update only while trades/{id}/st is still "review". */
  function processTrade(id) {
    var t = (LD().trades || {})[id]; if (!t || t.st !== "review") return Promise.resolve(false);
    var now = serverNow(), pr = D.tradeProblem(t, owners(), gymsData(), LOCKS, now), p = {};
    if (pr && pr.code === "locked") return Promise.resolve("held");
    if (pr) {
      p["trades/" + id + "/st"] = "failed"; p["trades/" + id + "/fr"] = tradeProblemText(pr, true).slice(0, 200); p["trades/" + id + "/xa"] = sv();
      p["tx/" + id + "_fail"] = { k: "fail", tr: id, t: t.f, by: me.uid, ts: sv() };
    } else {
      p = D.tradeRosterPatch(t, owners(), gymsData(), sv());
      p["trades/" + id + "/st"] = "done"; p["trades/" + id + "/xa"] = sv(); p.tradeExec = id;
      p["tx/" + id + "_done"] = { k: "done", tr: id, t: t.f, by: me.uid, ts: sv() };
    }
    return LREF().update(p).then(function () { TRADELOG.push({ act: pr ? "fail" : "process", id: id, at: Date.now(), why: pr ? pr.code : null }); setTimeout(function () { chatSysTick(true); }, 50); return true; });
  }
  /** review window over (or approved early): the commissioner's and the two coaches' pages go first, other coaches back them up */
  var tradeOkSeen = {};
  function tradeTick() {
    if (tradeBusy || meta().status !== "season" || !myMember() || !poolReady) return;
    var now = serverNow(), m = meta(), list = reviewTrades();
    for (var i = 0; i < list.length; i++) {
      var t = list[i]; if (!D.tradeDue(t, now, m)) continue;
      var prHold = D.tradeProblem(t, owners(), gymsData(), LOCKS, now);
      if (prHold && prHold.code === "locked") continue;
      var first = isCommish() || t.fu === me.uid || t.tu === me.uid;
      // approved early: count from when this page first saw the approval (now - 1 every tick never came due, Dec 15 fix)
      if (t.ok && !tradeOkSeen[t.id]) tradeOkSeen[t.id] = now;
      var at = (t.ok ? tradeOkSeen[t.id] : D.tradeEndsAt(t, m)) + (first ? 300 : 2000 + JITTER);
      if (now < at || now < (tradeBackoff[t.id] || 0)) continue;
      tradeBusy = true;
      (function (id) { processTrade(id).then(function () { delete tradeBackoff["n" + id]; }, function () { var n = tradeBackoff["n" + id] = (tradeBackoff["n" + id] || 0) + 1; tradeBackoff[id] = serverNow() + Math.min(120000, 4000 * Math.pow(2, n - 1)) + JITTER; }).then(function () { tradeBusy = false; }); })(t.id);
      return;
    }
  }
  function tradeTxHtml(x) {
    var t = (LD().trades || {})[x.tr] || {}, s = D.tradeSides(t), F = gymByTid(t.f || x.t), T = gymByTid(t.t);
    var names = function (a) { return a.map(function (f) { return esc(fighter(f).n); }).join(", "); };
    var lead = x.k === "acc" ? "Trade accepted, in review" : x.k === "done" ? "Trade processed" : x.k === "veto" ? "Trade vetoed" : "Trade didn't go through";
    var body = gymLinkHtml(t.f || x.t, F.gym) + " gets " + (names(s.get) || "?") + " \u00b7 " + gymLinkHtml(t.t, T.gym) + " gets " + (names(s.give) || "?");
    var drops = s.fdrop.concat(s.tdrop);
    return '<li class="dy-tx-trade dy-tx-' + esc(x.k) + '"><span class="dy-tx-when">' + esc(fmtWhen(x.ts)) + '</span><span class="dy-tx-tk">' + crest(t.f || x.t, 18, true) + (t.t ? crest(t.t, 18, true) : "") + lead + "</span><span>" + body + (x.k === "done" && drops.length ? ' <span class="dy-neg">\u2212 ' + names(drops) + "</span>" : "") + (x.k === "veto" && t.vr ? ' <span class="lg-muted">(' + esc(t.vr) + ")</span>" : "") + (x.k === "fail" && t.fr ? ' <span class="lg-muted">(' + esc(t.fr) + ")</span>" : "") + "</span></li>";
  }

  // Draft
  function draftState() {
    var dr = draft(); if (!dr || !dr.meta) return null;
    var dm = dr.meta, turns = list(dm.turns), order = list(dm.order), n = order.length || 1;
    var idx = dm.pickIndex || 0;
    return { dm: dm, turns: turns, order: order, idx: idx, total: dm.total || turns.length, round: Math.floor(idx / n) + 1, inRound: (idx % n) + 1, onClock: turns[idx], log: list(dr.log), complete: dm.status === "complete" || idx >= (dm.total || turns.length) };
  }
  function clockHtml() {
    var ds = draftState(); if (!ds || ds.complete) return "";
    var now = serverNow(), left = ds.dm.deadline - now, warm = !ds.dm.noClock && ds.idx === 0 && ds.dm.startedAt && now < ds.dm.startedAt + WARMUP_MS;
    var mine = ds.onClock === myTid();
    var g = gymByTid(ds.onClock), botTurn = isBot(ds.onClock);
    var next = -1; var mt = myTid();
    if (mt) for (var i = ds.idx; i < ds.turns.length; i++) if (ds.turns[i] === mt) { next = i - ds.idx; break; }
    return '<div class="dy-clock' + (mine ? " mine" : "") + '" id="dy-clock"><div class="dy-clock-top"><span>Round ' + ds.round + " \u00b7 Pick " + (ds.idx + 1) + " of " + ds.total + '</span>' + (ds.dm.noClock || botTurn ? '<span class="dy-timer dy-timer-off">' + (botTurn ? "A.I." : "No clock") + "</span>" : '<span class="dy-timer' + (left < 10000 ? " low" : "") + '" id="dy-timer">' + (left > 0 ? dur(left) : "0:00") + "</span>") + "</div>" +
      '<div class="dy-clock-who">' + crest(ds.onClock, 28, true) + '<span>' + (mine ? "<strong>You're on the clock!</strong>" + (ds.dm.noClock ? " Take your time." : "") : botTurn ? "<strong>" + esc(g.gym) + "</strong> (A.I.) is picking\u2026" : "On the clock: <strong>" + esc(g.gym) + "</strong>") + "</span>" + "</div>" +
      (warm ? '<div class="dy-fine">Draft warm-up: the first clock includes a 1-minute head start.</div>' : "") +
      (mt && !mine && next > 0 ? '<div class="dy-fine">You pick in ' + plural(next, "pick") + ".</div>" : "") +
      (mt && !alertPrefs().on ? '<button type="button" class="lg-link dy-al-quick" data-act="al-enable">Enable draft alerts (sound, buzz, notification)</button>' : "") +
      (mt && !ds.dm.noClock ? '<label class="dy-auto"><input type="checkbox" id="dy-automine"' + (autoMine() ? " checked" : "") + " /> Auto-draft my picks (my queue first, then best available)</label>" : "") + "</div>";
  }
  function draftListHtml() {
    var ds = draftState(); if (!ds) return "";
    var mine = ds.onClock === myTid() && !ds.complete, now = serverNow();
    var hasFilter = !!(String(ui.dfQ || "").trim() || ui.dfSport !== "all" || ui.dfDiv || ui.dfSoon);
    var rows = filterPool(ui.dfQ, ui.dfSport, ui.dfDiv, ui.dfSoon ? function (f) { return !!upcomingBoutFor(f.id); } : null);
    var availCount = rows.filter(function (f) { var li = lockInfo(f.id); return !(li && li.locked); }).length;
    var shown = rows.slice(0, ui.dfLimit).map(function (f) {
      var li = lockInfo(f.id), locked = !!(li && li.locked), stale = locked && D.isStaleLock(LOCKS, f.id, now);
      var ub = upcomingBoutFor(f.id), right = "";
      if (locked) {
        right = '<span class="dy-lockmsg">' + (stale ? "Locked \u00b7 awaiting results" : "Locked \u00b7 fight live") + "</span>";
      } else {
        var qb = myMember() ? qToggleHtml(f.id, mine) : "";
        if (!mine) right = qb;
        if (mine) right = ui.confirm === "pick:" + f.id ? '<div class="dy-confirm"><button type="button" class="dy-btn dy-btn-red" id="dy-confirm-yes" data-act="pick-yes" data-fid="' + esc(f.id) + '">Confirm</button><button type="button" class="dy-btn dy-btn-ghost" data-act="cancel" aria-label="Cancel">\u2715</button></div>' : '<div class="dy-fbtns">' + qb + '<button type="button" class="dy-btn dy-draft-btn" data-act="pick" data-fid="' + esc(f.id) + '">Draft</button></div>';
      }
      var subHtml = ub ? '<span class="dy-next-fight">vs ' + esc(ub.opp) + (ub.card ? " \u00b7 " + esc(ub.card) : "") + "</span>" : "";
      return fighterRowHtml(f, { cls: locked ? "dy-frow-locked" : "", right: right, sub: subHtml });
    }).join("");
    return '<p class="dy-count">Best available \u00b7 ' + plural(availCount, "fighter") + (rows.length > availCount ? " (" + (rows.length - availCount) + " locked)" : "") + "</p><ul class=\"dy-flist\">" + (shown || emptyFilterHtml("df", hasFilter, "fighters")) + "</ul>" +
      (rows.length > ui.dfLimit ? '<button type="button" class="lg-btn lg-btn-ghost dy-more" data-act="df-more">Show more (' + (rows.length - ui.dfLimit) + ")</button>" : "");
  }
  function pickFeedHtml(ds, max) {
    var log = ds.log.slice().reverse().slice(0, max);
    if (!log.length) return '<p class="lg-muted">No picks yet.</p>';
    return '<ol class="dy-feed">' + log.map(function (e) {
      var f = fighter(e.f), g = gymByTid(e.t), n = ds.order.length || 1, i = ds.log.indexOf(e);
      return '<li' + lookVars(e.t) + '><span class="dy-feed-n">' + (Math.floor(i / n) + 1) + "." + ((i % n) + 1) + '</span><span class="dy-feed-f"><strong>' + fighterNameHtml(f) + "</strong> " + sportChip(f.s) + '</span><span class="dy-feed-g">' + crest(e.t, 18, true) + gymLinkHtml(e.t, g.gym) + (isBot(e.t) ? " \u00b7 A.I." : e.auto ? " \u00b7 auto" : "") + "</span></li>";
    }).join("") + "</ol>";
  }
  function boardHtml(ds) {
    var n = ds.order.length || 1, rounds = Math.ceil(ds.log.length / n), h = "";
    if (!rounds) return '<p class="lg-muted">No picks yet.</p>';
    for (var r = 1; r <= rounds; r++) {
      var open = ui.openRound === r;
      var picks = ds.log.slice((r - 1) * n, r * n);
      h += '<div class="dy-round' + (open ? " open" : "") + '"><button type="button" class="dy-round-btn" data-act="open-round" data-r="' + r + '" aria-expanded="' + open + '">Round ' + r + '<span aria-hidden="true">' + (open ? "\u2212" : "+") + "</span></button>" +
        (open ? '<ol class="dy-feed">' + picks.map(function (e, j) { var f = fighter(e.f); return '<li' + lookVars(e.t) + '><span class="dy-feed-n">' + r + "." + (j + 1) + '</span><span class="dy-feed-f"><strong>' + fighterNameHtml(f) + "</strong> " + sportChip(f.s) + '</span><span class="dy-feed-g">' + crest(e.t, 18, true) + gymLinkHtml(e.t, gymByTid(e.t).gym) + (e.auto ? " \u00b7 auto" : "") + "</span></li>"; }).join("") + "</ol>" : "") + "</div>";
    }
    return h;
  }
  function draftHtml() {
    var m = meta(), gl = gymList();
    if (m.status === "lobby") {
      var ai = aiTarget(), humans = gl.length, total = humans + ai, maxAi = Math.max(0, (Number(m.maxCoaches) || 2) - humans), solo = humans === 1 && ai > 0;
      var h = '<div class="dy-card"><h2 class="dy-h2">Live snake draft</h2><p>' + roundsOf(m) + " rounds, every Gym ends with " + D.MAX_ROSTER + " fighters \u00b7 " + (solo ? "no pick clock (just you vs A.I.)" : esc(m.clock) + "-second pick clock") + " \u00b7 order snakes each round." + (solo ? "" : " When the clock runs out, the top fighter in your queue is picked for you (best available if your queue is empty).") + "</p>" +
        '<h3>Draft order</h3>' + (!list(LD().order).length && gl.length > 1 ? '<p class="dy-fine">Order shuffles automatically when the draft starts' + (isCommish() ? " (or tap Shuffle order to set one now)." : ".") + "</p>" : "") + '<ol class="dy-order">' + gl.map(function (g) { return '<li><span class="dy-ord-g">' + crest(g.tid, 26, true) + "<strong>" + esc(g.gym) + "</strong> <span class=\"lg-muted\">" + esc(g.name) + "</span></span></li>"; }).join("") +
        (ai ? '<li class="dy-order-ai"><strong>+ ' + plural(ai, "A.I. Gym") + '</strong> <span class="lg-muted">named and placed at random when the draft starts</span></li>' : "") + "</ol>";
      if (isCommish()) {
        h += '<div class="dy-aistep"><div><strong>A.I. Gyms</strong><span class="dy-fine">Fill open seats (' + maxAi + " open). A.I. Gyms draft best available and stay active in free agency after scored cards.</span></div>" +
          '<div class="dy-stepper" role="group" aria-label="A.I. Gyms"><button type="button" class="dy-step" data-act="ai-dec" aria-label="Fewer A.I. Gyms"' + (ai <= 0 ? " disabled" : "") + '>\u2212</button><span class="dy-step-n" id="dy-ai-count">' + ai + '</span><button type="button" class="dy-step" data-act="ai-inc" aria-label="More A.I. Gyms"' + (ai >= maxAi ? " disabled" : "") + ">+</button></div></div>";
        var sched = Number(m.draftAt) > 0;
        h += '<div class="dy-row2"><button type="button" class="lg-btn lg-btn-ghost" data-act="shuffle">Shuffle order</button><button type="button" class="lg-btn dy-btn-big" data-act="start"' + (total < 2 ? " disabled" : "") + ">" + (sched ? "Start draft now" : "Start draft") + (ai ? " vs " + ai + " A.I." : "") + "</button></div>" +
          (total < 2 ? '<p class="dy-fine">You need at least 2 Gyms. Add A.I. Gyms above or share the invite link from the League tab.</p>' : sched ? '<p class="dy-fine">Scheduled for ' + esc(fmtPT(Number(m.draftAt))) + '. It starts at that time once a coach has this page open; "Start draft now" is a backup. Everyone gets a 1-minute head start.</p>' : solo ? '<p class="dy-fine">Nothing starts until you press Start. There\'s no pick clock when it\'s just you.</p>' : '<p class="dy-fine">Everyone gets a 1-minute head start after you press Start.</p>');
      } else h += (ai ? '<p class="dy-fine">The commissioner is adding ' + plural(ai, "A.I. Gym") + ".</p>" : "") + (Number(m.draftAt) > 0 ? '<p class="dy-note">The draft is scheduled for ' + esc(fmtPT(Number(m.draftAt))) + (viewerIsPT(Number(m.draftAt)) ? "" : " (" + esc(fmtLocal(Number(m.draftAt))) + " your time)") + ' and starts once a coach has this page open. Have this page open a few minutes early.</p>' : '<p class="dy-note">Waiting for the commissioner to start the draft.</p>');
      h += '<p class="lg-status" id="dy-start-status" role="status"></p></div>';
      h += queueCardHtml(false);
      h += remindersCardHtml() + alertsCardHtml(false);
      if (isCommish()) h += schedEditorHtml();
      return h;
    }
    var ds = draftState(); if (!ds) return '<p class="lg-muted">Loading draft\u2026</p>';
    if (ds.complete) return '<div class="dy-card dy-es-card">' + emptyArt("\uD83D\uDCCB", "Draft complete", ds.log.length + " picks. Free agency is open: drop and add from the Free Agents tab.", myMember() ? '<button type="button" class="dy-btn dy-btn-red dy-es-cta" data-tab="fa">Browse free agents</button>' : '<button type="button" class="dy-btn dy-btn-red dy-es-cta" data-tab="standings">See the standings</button>', "h2") + "</div>" + boardHtml(ds);
    var feedMode = ui.dfFeed === "board" ? "board" : "latest";
    var picksCard = '<div class="dy-card dy-picks-card"><div class="dy-picks-head"><h3>Draft picks</h3><div class="dy-seg dy-seg-sm" role="group" aria-label="Picks view">' +
      '<button type="button" class="dy-seg-btn' + (feedMode === "latest" ? " on" : "") + '" data-act="df-feed" data-v="latest" aria-pressed="' + (feedMode === "latest") + '">Latest</button>' +
      '<button type="button" class="dy-seg-btn' + (feedMode === "board" ? " on" : "") + '" data-act="df-feed" data-v="board" aria-pressed="' + (feedMode === "board") + '">Round-by-round</button>' +
      '</div></div>' + (feedMode === "board" ? boardHtml(ds) : pickFeedHtml(ds, 8)) + "</div>";
    return clockHtml() + queueCardHtml(true) + filterBarHtml("df", ui.dfQ, ui.dfSport, ui.dfDiv, { soon: ui.dfSoon, staticBar: true }) + '<div id="dy-draft-list">' + draftListHtml() + "</div>" + picksCard + alertsCardHtml(true);
  }
  function autoMine() { try { return localStorage.getItem("tgrDynAuto:" + L.code) === "1"; } catch (e) { return false; } }

  // ---------- pre-draft rankings queue (Dec 14, 2026)
  // Private per coach: dynastyQueue/{CODE}/{uid} = {q: [fid, ...], at}. Only that coach can read or write it; the rules
  // let the league's other coaches read it only while that coach is on the clock and the clock has run out, so a backup
  // page can make the queue auto-pick when the coach's own page is closed.
  function watchQueue() {
    var uid = me && me.uid ? me.uid : null;
    if (!rdb || Q.uid === uid) return;
    if (Q.ref) Q.ref.off();
    Q.ref = null; Q.list = []; Q.loaded = false; Q.uid = uid;
    if (!uid || !CODE_RE.test(L.code || "")) return;
    Q.ref = rdb.ref("dynastyQueue/" + L.code + "/" + uid);
    Q.ref.on("value", function (snap) { var v = snap.val(); Q.list = D.queueList(v && v.q); Q.loaded = true; render(); refreshAlertQueue(); }, function () { Q.loaded = true; });
  }
  function saveQueue(list) {
    if (!Q.ref || !myMember()) { flash("Join this league to build a draft queue.", "err"); return Promise.resolve(); }
    list = D.queueList(list).slice(0, D.QUEUE_MAX);
    Q.list = list; render(true); refreshAlertQueue();
    return Q.ref.set(list.length ? { q: list, at: sv() } : null).catch(function () { flash("Couldn't save your queue. Check your connection.", "err"); });
  }
  function qHas(fid) { return Q.list.indexOf(fid) !== -1; }
  function qAdd(fid) {
    if (!fid || qHas(fid)) return;
    if (Q.list.length >= D.QUEUE_MAX) return flash("Your queue holds up to " + D.QUEUE_MAX + " fighters. Remove one first.", "err");
    saveQueue(Q.list.concat([fid]));
    toast(fighter(fid).n + " added to your queue (#" + (Q.list.length) + ").");
  }
  function qRemove(fid) { saveQueue(Q.list.filter(function (x) { return x !== fid; })); }
  function qMoveTo(from, to) {
    if (from < 0 || to < 0 || from >= Q.list.length || to >= Q.list.length || from === to) return;
    var l = Q.list.slice(), x = l.splice(from, 1)[0]; l.splice(to, 0, x); saveQueue(l);
  }
  function qMove(fid, d) { var i = Q.list.indexOf(fid); qMoveTo(i, i + d); }
  function myGymNow() { var t = myTid(); return t ? gymsData()[t] || {} : {}; }
  /** my queue with each fighter's state: skip = "taken" | "locked" | "gone" | "blocked" | null */
  function qList() {
    var now = serverNow(), own = owners();
    return Q.list.map(function (fid) { return { f: fighter(fid), skip: D.queueSkip(fid, POOL_BY, own, LOCKS, now), owner: own[fid] ? own[fid].t : null }; });
  }
  /** the fighter an auto-pick would take for me right now (null = empty queue -> best available) */
  function qTop() { return D.queuePick(Q.list, POOL_BY, owners(), LOCKS, serverNow(), myGymNow()); }
  function qToggleHtml(fid, small) {
    var on = qHas(fid);
    if (small) return '<button type="button" class="dy-qtog' + (on ? " on" : "") + '" data-act="' + (on ? "q-del" : "q-add") + '" data-fid="' + esc(fid) + '" aria-pressed="' + on + '" aria-label="' + (on ? "Remove from my queue" : "Add to my queue") + '">' + (on ? "\u2605" : "\u2606") + "</button>";
    return '<button type="button" class="dy-btn dy-qadd' + (on ? " on dy-btn-ghost" : "") + '" data-act="' + (on ? "q-del" : "q-add") + '" data-fid="' + esc(fid) + '" aria-pressed="' + on + '">' + (on ? "\u2713 Queued" : "+ Queue") + "</button>";
  }
  function qRowHtml(x, i, n, rank, isTop) {
    var f = x.f, li = lockInfo(f.id), dead = x.skip === "taken" || x.skip === "gone" || x.skip === "blocked";
    var why = x.skip === "taken" ? "Drafted by " + esc(gymByTid(x.owner).gym) : x.skip === "locked" ? (D.isStaleLock(LOCKS, f.id, serverNow()) ? "\uD83D\uDD12 Locked \u2014 awaiting card results: skipped" : "\uD83D\uDD12 Locked for a fight: skipped") : x.skip === "gone" ? "Not in the fighter pool anymore" : x.skip === "blocked" ? "Can't be drafted" : "";
    var chips = sportChip(f.s) + (f.d ? '<span class="dy-chip">' + esc(f.d) + "</span>" : "") + (f.rk ? '<span class="dy-chip dy-chip-rk">' + esc(f.rk) + "</span>" : "") + (!x.skip && li && !li.locked ? '<span class="dy-chip dy-chip-soon">Fights ' + esc(fmtDate(li.at)) + "</span>" : "");
    return '<li class="dy-qrow' + (x.skip ? " skip" : "") + (dead ? " dead" : "") + (isTop ? " top" : "") + '" data-fid="' + esc(f.id) + '" data-i="' + i + '">' +
      '<span class="dy-qgrip" data-qgrip aria-hidden="true" title="Drag to reorder"><i></i><i></i><i></i></span>' +
      '<span class="dy-qn">' + (x.skip ? "\u2013" : rank) + "</span>" +
      '<div class="dy-fmain"><span class="dy-fname">' + fighterNameHtml(f) + (isTop ? ' <span class="dy-qnext">Next up</span>' : "") + "</span>" +
      '<span class="dy-fmeta">' + (f.r ? '<span class="dy-rec">' + esc(f.r) + "</span>" : "") + chips + "</span>" + (why ? '<span class="dy-fsub">' + why + "</span>" : "") + "</div>" +
      '<div class="dy-qbtns">' + (dead ? "" : '<button type="button" class="dy-qb" data-act="q-up" data-fid="' + esc(f.id) + '" aria-label="Move ' + esc(f.n) + ' up"' + (i === 0 ? " disabled" : "") + '>\u25B2</button><button type="button" class="dy-qb" data-act="q-down" data-fid="' + esc(f.id) + '" aria-label="Move ' + esc(f.n) + ' down"' + (i === n - 1 ? " disabled" : "") + ">\u25BC</button>") +
      '<button type="button" class="dy-qb dy-qx" data-act="q-del" data-fid="' + esc(f.id) + '" aria-label="Remove ' + esc(f.n) + ' from my queue">\u2715</button></div></li>';
  }
  function dqListHtml() {
    var hasFilter = !!(String(ui.dqQ || "").trim() || ui.dqSport !== "all" || ui.dqDiv);
    var rows = filterPool(ui.dqQ, ui.dqSport, ui.dqDiv, function (f) { return !/jake[\s_-]*paul/i.test(f.n || ""); });
    var shown = rows.slice(0, ui.dqLimit).map(function (f) { return fighterRowHtml(f, { cls: qHas(f.id) ? "inq" : "", right: qToggleHtml(f.id, false) }); }).join("");
    return '<p class="dy-count">' + plural(rows.length, "fighter") + ' on the board</p><ul class="dy-flist">' + (shown || emptyFilterHtml("dq", hasFilter, "fighters")) + "</ul>" +
      (rows.length > ui.dqLimit ? '<button type="button" class="lg-btn lg-btn-ghost dy-more" data-act="dq-more">Show more (' + (rows.length - ui.dqLimit) + ")</button>" : "");
  }
  function queueCardHtml(compact) {
    if (!myMember()) return "";
    var all = qList(), top = qTop(), live = all.filter(function (x) { return !x.skip; }).length, gone = all.filter(function (x) { return x.skip === "taken" || x.skip === "gone"; }).length;
    // during the draft (compact) drafted fighters drop out of the short list; "Show all" brings them back greyed out
    var hideDead = compact && !ui.qAll, limit = compact && !ui.qAll ? 5 : all.length, rank = 0, shown = 0, rows = "";
    all.forEach(function (x, i) { if (!x.skip) rank++; var dead = x.skip === "taken" || x.skip === "gone" || x.skip === "blocked"; if (hideDead && dead) return; if (shown < limit) { shown++; rows += qRowHtml(x, i, all.length, rank, !!(top && top.id === x.f.id)); } });
    var hiddenN = all.length - shown;
    var collapsed = compact && !ui.qOpen;
    if (collapsed) {
      var sum = live ? plural(live, "ready") + (top ? " \u00b7 Next: " + esc(top.n) : "") : "Empty \u00b7 tap to build";
      return '<div class="dy-card dy-q dy-q-collapsed" id="dy-queue" data-compact="1">' +
        '<button type="button" class="dy-q-toggle" data-act="q-collapse" aria-expanded="false">' +
        '<span class="dy-q-toggle-main"><strong>My draft queue</strong><span class="dy-q-toggle-sub">' + sum + '</span></span>' +
        '<span class="dy-q-toggle-ic">Show \u25BE</span></button></div>';
    }
    var h = '<div class="dy-card dy-q" id="dy-queue" data-compact="' + (compact ? 1 : 0) + '">' +
      '<div class="dy-q-head"><h2 class="dy-h2">My draft queue</h2><span class="dy-chip dy-chip-priv" title="Only you can see your queue">\uD83D\uDD12 Private</span>' + (compact ? '<button type="button" class="lg-link dy-q-min" data-act="q-collapse" aria-expanded="true">Hide \u25B4</button>' : "") + "</div>" +
      '<p class="dy-fine">' + (all.length ? plural(live, "fighter") + " ready" + (gone ? " \u00b7 " + gone + " already drafted" : "") + ". " : "") +
      "Rank who you want. If your clock runs out (or Auto-draft is on), we draft your highest fighter still on the board. Empty queue = best available.</p>";
    if (all.length) {
      h += '<ol class="dy-qlist" id="dy-qlist">' + (rows || '<li class="dy-q-empty">Everyone in your queue is gone. Add more fighters below.</li>') + "</ol>";
      if (hiddenN > 0) h += '<button type="button" class="lg-link dy-qall" data-act="q-all">Show all ' + all.length + (gone ? " (incl. drafted)" : "") + "</button>";
      else if (compact && ui.qAll && (all.length > 5 || gone)) h += '<button type="button" class="lg-link dy-qall" data-act="q-all">Show less</button>';
      h += '<div class="dy-q-tools">' + (gone ? '<button type="button" class="lg-link" data-act="q-clean">Remove drafted (' + gone + ")</button>" : "") + '<button type="button" class="lg-link dy-q-clear" data-act="q-clear">Clear queue</button></div>';
    } else h += '<p class="dy-q-empty">Your queue is empty. Add fighters below' + (compact ? " or tap \u2606 next to anyone on the board." : ".") + "</p>";
    h += '<button type="button" class="lg-btn' + (ui.dqOpen ? " lg-btn-ghost" : "") + ' dy-q-addbtn" data-act="dq-toggle" aria-expanded="' + ui.dqOpen + '">' + (ui.dqOpen ? "Done adding" : "+ Add fighters to my queue") + "</button>";
    if (ui.dqOpen) h += '<div class="dy-q-add" id="dy-queue-add">' + filterBarHtml("dq", ui.dqQ, ui.dqSport, ui.dqDiv) + '<div id="dy-dq-list">' + dqListHtml() + "</div></div>";
    return h + "</div>";
  }
  function queueTeaserHtml() {
    var n = Q.list.length, top = qTop();
    return '<div class="dy-card dy-q-teaser"><div class="dy-q-head"><h2 class="dy-h2">My draft queue</h2><span class="dy-chip dy-chip-priv">\uD83D\uDD12 Private</span></div>' +
      '<p class="dy-fine">' + (n ? plural(n, "fighter") + " ranked" + (top ? ". #1: <strong>" + esc(top.n) + "</strong>" : "") + "." : "Line up the fighters you want before the draft. If your clock runs out, we pick from your queue instead of the best available.") + "</p>" +
      '<button type="button" class="lg-btn dy-btn-big" data-act="q-open">' + (n ? "Edit my queue" : "Build my queue") + "</button></div>";
  }
  // drag to reorder (touch, pen and mouse) on the grip; the up/down buttons do the same thing
  var QDRAG = null;
  app.addEventListener("pointerdown", function (e) {
    var g = e.target.closest && e.target.closest("[data-qgrip]"); if (!g) return;
    var row = g.closest(".dy-qrow"), list = row && row.parentNode; if (!row || row.classList.contains("dead")) return;
    e.preventDefault();
    var r = row.getBoundingClientRect();
    var visRows = Array.prototype.slice.call(list.children), fromVis = visRows.indexOf(row);
    var fromIdx = Number(row.getAttribute("data-i"));
    QDRAG = { row: row, list: list, from: fromIdx, fromVis: fromVis, y0: e.clientY, h: r.height + 6, id: e.pointerId, to: fromIdx };
    try { g.setPointerCapture(e.pointerId); } catch (x) {}
    row.classList.add("drag"); list.classList.add("dragging");
  });
  app.addEventListener("pointermove", function (e) {
    if (!QDRAG || e.pointerId !== QDRAG.id) return;
    e.preventDefault();
    var dy = e.clientY - QDRAG.y0, rows = Array.prototype.slice.call(QDRAG.list.children), n = rows.length;
    var toVis = Math.max(0, Math.min(n - 1, QDRAG.fromVis + Math.round(dy / QDRAG.h)));
    var targetRow = rows[toVis];
    QDRAG.to = targetRow ? Number(targetRow.getAttribute("data-i")) : QDRAG.from;
    QDRAG.row.style.transform = "translateY(" + dy + "px)";
    rows.forEach(function (el, i) {
      if (el === QDRAG.row) return;
      var shift = QDRAG.fromVis < toVis && i > QDRAG.fromVis && i <= toVis ? -QDRAG.h : QDRAG.fromVis > toVis && i < QDRAG.fromVis && i >= toVis ? QDRAG.h : 0;
      el.style.transform = shift ? "translateY(" + shift + "px)" : "";
    });
    var vh = window.innerHeight; if (e.clientY > vh - 60) window.scrollBy(0, 8); else if (e.clientY < 120) window.scrollBy(0, -8);
  }, { passive: false });
  function endQDrag(e) {
    if (!QDRAG || (e && e.pointerId !== QDRAG.id)) return;
    var d = QDRAG; QDRAG = null;
    Array.prototype.forEach.call(d.list.children, function (el) { el.style.transform = ""; });
    d.row.classList.remove("drag"); d.list.classList.remove("dragging");
    if (d.to !== d.from) qMoveTo(d.from, d.to);
  }
  app.addEventListener("pointerup", endQDrag);
  app.addEventListener("pointercancel", endQDrag);

  // Empty seats reminder for the commissioner in the lobby (Dec 21, 2026)
  function emptySeatsReminderHtml() {
    var m = meta();
    if (m.status !== "lobby" || !isCommish()) return "";
    var max = Number(m.maxCoaches) || 2, humans = humanCount(), ai = aiTarget(), filled = humans + ai, open = Math.max(0, max - filled);
    if (!open) return "";
    return '<div class="dy-card dy-seats-rem" role="status"><h3>' + plural(open, "open seat") + ' left</h3>' +
      '<p class="dy-fine">This league has <strong>' + filled + " of " + max + "</strong> Gyms filled (" + (ai ? plural(ai, "A.I. Gym") : "no A.I. Gyms") + "). If the draft starts as-is, it will draft with " + plural(filled, "Gym") + ". Share the invite link below to bring in coaches, or add A.I. Gyms on the Draft tab.</p>" +
      '<div class="dy-row2"><button type="button" class="lg-btn lg-btn-ghost" data-tab="draft">Add A.I. Gyms on Draft tab</button></div></div>';
  }
  // League tab
  function leagueTabHtml() {
    var m = meta(), gl = gymList(), lobby = m.status === "lobby";
    var h = leagueHubHtml();
    if (!myMember()) h += joinHtml();
    else h += lookCardHtml();
    h += emptySeatsReminderHtml();
    h += '<div class="dy-card dy-invite"><h2 class="dy-h2">Invite friends</h2><p class="dy-fine">Send this link. Friends sign in with their Pick\'em username and claim a Gym' + (lobby ? "" : " (joining is closed once the draft starts)") + '.</p><div class="dy-code">' + esc(L.code) + '</div><input class="dy-link" id="dy-link" readonly value="' + esc(absLeagueUrl(L.code)) + '" aria-label="Invite link" /><div class="dy-row2"><button type="button" class="lg-btn" data-act="copy">Copy link</button>' + (navigator.share ? '<button type="button" class="lg-btn lg-btn-ghost" data-act="share">Share</button>' : "") + '</div><p class="lg-status" id="dy-copy-status" role="status"></p></div>';
    if (lobby && myMember()) h += queueTeaserHtml();
    h += '<div class="dy-card"><h3>Settings</h3>';
    if (lobby && isCommish()) h += '<div class="dy-grid2">' + selectHtml("dy-set-clock", "Pick clock", D.CLOCK_CHOICES.map(function (c) { return [c, c + " sec"]; }), m.clock) + '</div><p class="dy-fine">20-round draft, Gyms hold 20 fighters. Max ' + m.maxCoaches + " coaches. Settings lock when the draft starts.</p>";
    else h += '<ul class="dy-mini"><li>Coaches: ' + gl.length + " of " + esc(m.maxCoaches) + "</li><li>Draft: " + roundsOf(m) + " rounds, " + esc(m.clock) + "-second clock</li><li>Roster max: " + D.MAX_ROSTER + " fighters</li><li>Commissioner: " + esc(m.commishName) + "</li></ul>";
    h += tradeSettingsHtml();
    h += "</div>";
    h += prizeSettingsHtml();
    h += '<div class="dy-card"><h3>Coaches</h3><ul class="dy-coaches">' + gl.map(function (g) {
      var kick = lobby && isCommish() && g.uid && g.uid !== me.uid ? '<button type="button" class="dy-btn dy-btn-ghost" data-act="kick" data-uid="' + esc(g.uid) + '" data-tid="' + g.tid + '">Remove</button>' : "";
      var edit = !g.ai && !g.openSeat && g.uid && isCommish() && g.uid !== me.uid ? '<button type="button" class="dy-btn dy-btn-ghost" data-act="lk-edit" data-tid="' + g.tid + '">Edit look</button>' : "";
      var mkCom = !g.ai && !g.openSeat && g.uid && isCommish() && g.uid !== me.uid ? '<button type="button" class="dy-btn dy-btn-ghost" data-act="pass-commish" data-uid="' + esc(g.uid) + '" data-name="' + esc(g.name) + '">Make commish</button>' : "";
      var hand = !lobby && isCommish() && (g.openSeat || g.ai || (g.uid && g.uid !== me.uid)) ? '<button type="button" class="dy-btn dy-btn-ghost" data-act="handoff-open" data-tid="' + g.tid + '">' + (g.openSeat ? "Manage seat" : "Hand off") + "</button>" : "";
      var subPanel = "";
      if (ui.confirm === "commish:" + g.uid && isCommish()) {
        subPanel = '<div class="dy-cpanel"><p class="dy-fine">Pass the commissioner role to <strong>' + esc(g.name) + '</strong>? You will become a regular coach.</p><div class="dy-row2"><button type="button" class="dy-btn dy-btn-red" data-act="pass-commish-yes" data-uid="' + esc(g.uid) + '" data-name="' + esc(g.name) + '">Confirm</button><button type="button" class="dy-btn dy-btn-ghost" data-act="cancel">Cancel</button></div></div>';
      } else if (ui.handoff === g.tid && !lobby && isCommish()) {
        subPanel = '<div class="dy-cpanel"><p class="dy-fine">' + (g.openSeat ? "This Gym is open for a new coach. Share the invite link above, or convert it to an A.I. Gym." : g.ai ? "Open this A.I. Gym so a new coach can sign in and claim its roster." : "Hand off <strong>" + esc(g.gym) + "</strong> if its coach is inactive. Its roster and points stay intact.") + '</p><div class="dy-row2">' +
          (!g.openSeat ? '<button type="button" class="dy-btn" data-act="handoff-new" data-tid="' + g.tid + '">Open for new coach</button>' : "") +
          (!g.ai ? '<button type="button" class="dy-btn dy-btn-ghost" data-act="handoff-ai" data-tid="' + g.tid + '">Turn into A.I. Gym</button>' : "") +
          '<button type="button" class="dy-btn dy-btn-ghost" data-act="handoff-close">Cancel</button></div></div>';
      }
      var btns = edit + mkCom + hand + kick;
      return '<li class="' + (subPanel ? "dy-c-open" : "") + '"' + lookVars(g.tid) + '><div class="dy-c-row">' + crest(g.tid, 40, false, "dy-ccrest") + '<span><strong>' + esc(g.gym) + (g.ai ? ' <span class="dy-chip dy-chip-ai">A.I.</span>' : g.openSeat ? ' <span class="dy-chip dy-chip-open">Open</span>' : "") + "</strong><small>" + esc(g.name) + (g.uid && g.uid === m.commish ? " \u00b7 commissioner" : "") + (g.ai && D.AI_STYLE_BLURB[g.style] ? " \u00b7 " + esc(D.AI_STYLE_BLURB[g.style]) : "") + "</small></span>" + (btns ? '<span class="dy-cbtns">' + btns + "</span>" : "") + "</div>" + subPanel + "</li>";
    }).join("") + "</ul>" + (lobby && myMember() && !isCommish() ? '<button type="button" class="lg-link" data-act="leave">Leave this league</button>' : "") + "</div>";
    var tx = LD().tx || {};
    var txs = Object.keys(tx).map(function (k) { return tx[k]; }).sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); }).slice(0, 60);
    h += '<div class="dy-card"><h3>Transactions</h3>' + (txs.length ? '<ul class="dy-tx">' + txs.map(function (t) {
      if (t.k && t.tr) return tradeTxHtml(t);
      var g = gymByTid(t.t);
      return "<li><span class=\"dy-tx-when\">" + esc(fmtWhen(t.ts)) + "</span><span>" + crest(t.t, 18, true) + gymLinkHtml(t.t, g.gym) + (t.add ? ' <span class="dy-pos">+ ' + esc(fighter(t.add).n) + "</span>" : "") + (t.drop ? ' <span class="dy-neg">\u2212 ' + esc(fighter(t.drop).n) + "</span>" : "") + "</span></li>";
    }).join("") + "</ul>" : '<p class="lg-muted">No adds, drops or trades yet.</p>') + "</div>";
    if (SEED.matchups === true) {
      var ledS = (LD().ledger || {})[SEASON.season] || {}, sc2 = (LD().scoredCards || {})[SEASON.season] || {}, sl = [];
      Object.keys(ledS).forEach(function (cid) { var cg = ledS[cid] || {}; Object.keys(cg).forEach(function (tid) { var fg = cg[tid] || {}; Object.keys(fg).forEach(function (fid) { var e = fg[fid]; if (e && e.h2h) sl.push({ cid: cid, tid: tid, fid: fid, e: e }); }); }); });
      sl.sort(function (a, b) { return String((sc2[b.cid] || {}).date || "").localeCompare(String((sc2[a.cid] || {}).date || "")); });
      h += '<div class="dy-card dy-mu-scored"><h3>Scored head-to-head bouts</h3>' + (sl.length ? '<ul class="dy-tx">' + sl.map(function (x) {
        var g = gymByTid(x.tid), nm = (sc2[x.cid] || {}).name || x.cid, dt = (sc2[x.cid] || {}).date || "", pv = Number(x.e.p) || 0;
        return '<li><span class="dy-tx-when">' + esc(dt) + '</span><span>' + gymLinkHtml(x.tid, g.gym) + ' · ' + esc(fighter(x.fid).n) + ' <span class="lg-muted">' + esc(nm) + '</span> <span class="' + (pv > 0 ? "dy-pos" : pv < 0 ? "dy-neg" : "") + '">' + signed(pv) + '</span> <span class="dy-2x" title="Head-to-head bout">2x</span>' + (x.e.base !== undefined && x.e.base !== pv ? ' <span class="lg-muted">(was ' + signed(x.e.base) + ')</span>' : '') + '</span></li>';
      }).join('') + '</ul>' : '<p class="lg-muted">No Gym vs. Gym bouts scored yet this season.</p>') + '</div>';
    }
    h += rulesHtml();
    if (me) h += '<div class="dy-card dy-acctbox">' + accountHtml() + "</div>";
    return h;
  }


  // ---------- Gym look editor (League tab). ui.lk = the draft being edited {tid, uid, name, p, s, sh, m, i, mAuto}
  function lookStart(tid) {
    var g = gymByTid(tid), L = lookOf(tid), mem = members()[g.uid] || {};
    ui.lk = { tid: tid, uid: g.uid, name: mem.gym || g.gym || "", p: L.p, s: L.s, sh: L.sh, m: L.m, i: L.i || "", mAuto: !hasCustomLook(tid), custom: hasCustomLook(tid) };
  }
  function lkLook() { var k = ui.lk; return { p: k.p, s: k.s, sh: k.sh, m: k.m || D.autoMonogram(k.name), i: D.isCrestDesign(k.sh) ? "" : k.i }; }
  function lookPreviewHtml() {
    var k = ui.lk, L = lkLook(), tx = D.textOn(L.p);
    var nm = (k.name || "").trim() || "Your Gym";
    return '<div class="dy-lk-prev" id="dy-lk-prev" style="--gp:' + L.p + ";--gs:" + L.s + ";--gt:" + tx + '">' +
      '<div class="dy-lk-banner">' + D.crestSvg(L, { size: 76, title: nm + " logo (preview)" }) + '<div class="dy-lk-bn"><span class="dy-lk-bk">Gym \u00b7 live preview</span><strong>' + esc(nm) + "</strong></div></div></div>";
  }
  function lookSamplesHtml() {
    var k = ui.lk, L = lkLook(), tx = D.textOn(L.p), cr = D.contrast(L.p, L.s);
    var nm = (k.name || "").trim() || "Your Gym";
    return '<div class="dy-lk-samp" id="dy-lk-samp" style="--gp:' + L.p + '"><div class="dy-lk-samples" aria-label="How it looks around the league"><span class="dy-lk-sample">' + D.crestSvg(L, { size: 34, title: "Standings" }) + '<span><strong>' + esc(nm) + "</strong><small>Standings</small></span></span>" +
      '<span class="dy-lk-sample">' + D.crestSvg(L, { size: 20, mini: true, title: "Draft board" }) + "<small>Draft board</small></span></div>" +
      (cr < 1.6 ? '<p class="dy-fine dy-lk-warn">Your two colors are very close, so the letters switch to ' + (tx === "#ffffff" ? "white" : "black") + " to stay readable. Pick a lighter or darker second color to make it pop.</p>" : "") + "</div>";
  }
  function swatchesHtml(which) {
    var cur = ui.lk[which], inPal = D.LOOK_PALETTE.some(function (c) { return c[0] === cur; });
    return '<div class="dy-lk-sw" role="radiogroup" aria-label="' + (which === "p" ? "Main color" : "Second color") + '">' + D.LOOK_PALETTE.map(function (c) {
      return '<button type="button" class="dy-sw' + (cur === c[0] ? " on" : "") + '" role="radio" aria-checked="' + (cur === c[0]) + '" data-act="lk-color" data-w="' + which + '" data-v="' + c[0] + '" style="--c:' + c[0] + ";--ck:" + D.textOn(c[0]) + '" aria-label="' + esc(c[1]) + '" title="' + esc(c[1]) + '"></button>';
    }).join("") + '<label class="dy-sw dy-sw-custom' + (!inPal ? " on" : "") + '" style="--c:' + cur + ";--ck:" + D.textOn(cur) + '" title="Custom color"><input type="color" id="dy-lk-' + which + 'c" value="' + cur + '" aria-label="Custom ' + (which === "p" ? "main" : "second") + ' color" /><span aria-hidden="true">+</span></label></div>';
  }
  function lookCardHtml() {
    var mm = myMember(); if (!mm) return "";
    var k = ui.lk;
    if (!k) {
      var t = mm.seat;
      return '<div class="dy-card dy-lk dy-lk-closed" id="dy-look"' + lookVars(t) + '><div class="dy-lk-row">' + crest(t, 56) + '<div class="dy-lk-who"><span class="dy-lk-bk">My Gym</span><strong>' + esc(mm.gym) + "</strong><small>" + (hasCustomLook(t) ? "Custom colors and logo" : "Default look. Make it yours: name, colors and logo.") + '</small></div></div><button type="button" class="lg-btn dy-btn-big" data-act="lk-edit" data-tid="' + t + '">Customize my Gym</button></div>';
    }
    var other = k.tid !== mm.seat, L = lkLook(), classicOn = !D.isCrestDesign(k.sh);
    var h = '<div class="dy-card dy-lk dy-lk-open" id="dy-look"><h2 class="dy-h2">' + (other ? "Edit " + esc(gymByTid(k.tid).name || "coach") + "'s Gym" : "Customize my Gym") + "</h2>" +
      (other ? '<p class="dy-fine">You\'re the commissioner, so you can fix another coach\'s Gym name or look.</p>' : "") + lookPreviewHtml() + lookSamplesHtml() +
      '<label class="dy-field"><span>Gym name <em class="dy-lk-count" id="dy-lk-count">' + (k.name || "").length + "/24</em></span><input id=\"dy-lk-name\" type=\"text\" maxlength=\"24\" autocomplete=\"off\" value=\"" + esc(k.name) + '" /></label>' +
      '<div class="dy-lk-sec"><span class="dy-lk-lbl">Choose your crest</span><div class="dy-lk-opts dy-lk-gallery" id="dy-lk-gallery" role="radiogroup" aria-label="Crest">' + D.CREST_DESIGNS.map(function (x) {
        return '<button type="button" class="dy-lk-opt dy-lk-crest' + (k.sh === x[0] ? " on" : "") + '" role="radio" aria-checked="' + (k.sh === x[0]) + '" data-act="lk-shape" data-v="' + x[0] + '">' + D.crestSvg({ p: L.p, s: L.s, sh: x[0], m: L.m || "G", i: "" }, { size: 52, title: x[1] }) + "<small>" + esc(x[1]) + "</small></button>";
      }).join("") + "</div></div>" +
      '<details class="dy-lk-sec dy-lk-classic"' + (classicOn ? " open" : "") + '><summary class="dy-lk-lbl">Classic crests <small>(shapes from before)</small></summary><div class="dy-lk-opts dy-lk-shapes" role="radiogroup" aria-label="Classic crests">' + D.LOOK_SHAPES.map(function (x) {
        return '<button type="button" class="dy-lk-opt dy-lk-crest' + (k.sh === x[0] ? " on" : "") + '" role="radio" aria-checked="' + (k.sh === x[0]) + '" data-act="lk-shape" data-v="' + x[0] + '">' + D.crestSvg({ p: L.p, s: L.s, sh: x[0], m: L.m || "G", i: k.sh === x[0] ? k.i : "" }, { size: 44, title: x[1] }) + "<small>" + esc(x[1]) + "</small></button>";
      }).join("") + "</div></details>" +
      '<div class="dy-lk-sec"><span class="dy-lk-lbl">Main color</span>' + swatchesHtml("p") + "</div>" +
      '<div class="dy-lk-sec"><span class="dy-lk-lbl">Second color <small>(trim and letters)</small></span>' + swatchesHtml("s") + '<button type="button" class="lg-link dy-lk-swap" data-act="lk-swap">\u21C4 Swap the two colors</button></div>' +
      '<div class="dy-lk-sec"><label class="dy-field dy-lk-mono"><span>Letters on the logo <span class="dy-nowrap">(1\u20133)</span></span><input id="dy-lk-mono" type="text" maxlength="3" autocomplete="off" autocapitalize="characters" spellcheck="false" value="' + esc(k.m) + '" /></label><button type="button" class="dy-btn dy-btn-ghost" data-act="lk-mono-auto"' + (k.mAuto ? " disabled" : "") + ">Use my initials</button></div>" +
      '<p class="lg-status" id="dy-lk-status" role="status"></p>' +
      '<div class="dy-lk-actions"><button type="button" class="lg-btn dy-btn-big" data-act="lk-save">Save Gym</button><button type="button" class="lg-btn lg-btn-ghost" data-act="lk-cancel">Cancel</button></div>' +
      (k.custom ? '<button type="button" class="lg-link dy-lk-reset" data-act="lk-reset">Go back to the default look</button>' : "") + "</div>";
    return h;
  }
  function refreshLook(full) {
    var el = $("dy-look"); if (!el || !ui.lk) return;
    if (full) { var t = document.createElement("div"); t.innerHTML = lookCardHtml(); el.replaceWith(t.firstChild); return; }
    var pv = $("dy-lk-prev"); if (pv) { var t2 = document.createElement("div"); t2.innerHTML = lookPreviewHtml(); pv.replaceWith(t2.firstChild); }
    var sp = $("dy-lk-samp"); if (sp) { var t3 = document.createElement("div"); t3.innerHTML = lookSamplesHtml(); sp.replaceWith(t3.firstChild); }
    var c = $("dy-lk-count"); if (c) c.textContent = (ui.lk.name || "").length + "/24";
    // keep the crest gallery in the current colors and letters (without rebuilding the editor, so typing keeps focus)
    var gal = $("dy-lk-gallery");
    if (gal) { var t4 = document.createElement("div"); t4.innerHTML = lookCardHtml(); var ng = t4.querySelector("#dy-lk-gallery"); if (ng) gal.innerHTML = ng.innerHTML; var oc = el.querySelector(".dy-lk-shapes"), nc = t4.querySelector(".dy-lk-shapes"); if (oc && nc) oc.innerHTML = nc.innerHTML; }
  }
  function lookError() {
    var k = ui.lk, nm = (k.name || "").trim(), e = gymNameError(nm); if (e) return e;
    var m = (k.m || "").toUpperCase();
    if (!/^[A-Z0-9]{1,3}$/.test(m)) return "Logo letters: 1\u20133 letters or numbers.";
    if (!D.monoOk(m) && !(m === "TGR" && siteOwner())) return "Those logo letters aren't allowed. Try others.";
    if (!/^#[0-9a-f]{6}$/.test(k.p) || !/^#[0-9a-f]{6}$/.test(k.s)) return "Pick two colors.";
    return null;
  }
  function saveLook() {
    var k = ui.lk; if (!k) return;
    k.name = ($("dy-lk-name") ? $("dy-lk-name").value : k.name).trim();
    if ($("dy-lk-mono")) k.m = $("dy-lk-mono").value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 3);
    if (!k.m) k.m = D.autoMonogram(k.name);
    var er = lookError(); if (er) return setStatus("dy-lk-status", er, "err");
    var seatUid = seats()[k.tid]; if (!seatUid) return setStatus("dy-lk-status", "That coach isn't in this league anymore.", "err");
    var p = {}, look = { u: seatUid, p: k.p, s: k.s, sh: k.sh, m: k.m, at: sv() }; if (k.i && !D.isCrestDesign(k.sh)) look.i = k.i;
    p["looks/" + k.tid] = look;
    var mem = members()[seatUid]; if (mem && mem.gym !== k.name) p["members/" + seatUid + "/gym"] = k.name;
    setStatus("dy-lk-status", "Saving\u2026");
    LREF().update(p).then(function () { var mine = k.tid === myTid(); ui.lk = null; flash(mine ? "Your Gym is saved. Everyone in the league sees it now." : "Gym saved.", "ok"); })
      .catch(function () { setStatus("dy-lk-status", "Couldn't save. Check the name and letters, then try again.", "err"); });
  }
  function resetLook() {
    var k = ui.lk; if (!k) return;
    LREF().child("looks/" + k.tid).remove().then(function () { ui.lk = null; flash("Back to the default look.", "ok"); }).catch(function () { setStatus("dy-lk-status", "Couldn't reset right now.", "err"); });
  }
  function lookClick(act, b) {
    if (act === "lk-goto") { ui.lk = null; lookStart(myTid()); setTab("league"); setTimeout(function () { var el = $("dy-look"); if (el) el.scrollIntoView({ block: "start" }); }, 30); return true; }
    if (act === "lk-edit") { lookStart(b.getAttribute("data-tid")); render(true); setTimeout(function () { var el = $("dy-look"); if (el) { el.scrollIntoView({ block: "start" }); window.scrollBy(0, -70); } }, 30); return true; }
    if (!ui.lk) return false;
    if (act === "lk-cancel") { ui.lk = null; render(true); return true; }
    if (act === "lk-save") { saveLook(); return true; }
    if (act === "lk-reset") { if (confirm("Go back to the default look for this Gym?")) resetLook(); return true; }
    if (act === "lk-color") { ui.lk[b.getAttribute("data-w")] = b.getAttribute("data-v"); refreshLook(true); return true; }
    if (act === "lk-swap") { var t = ui.lk.p; ui.lk.p = ui.lk.s; ui.lk.s = t; refreshLook(true); return true; }
    if (act === "lk-shape") { ui.lk.sh = b.getAttribute("data-v"); refreshLook(true); return true; }
    if (act === "lk-mono-auto") { ui.lk.mAuto = true; ui.lk.m = D.autoMonogram(ui.lk.name); refreshLook(true); return true; }
    return false;
  }
  function lookInput(e) {
    if (!ui.lk) return false;
    var id = e.target.id;
    if (id === "dy-lk-name") { ui.lk.name = e.target.value; if (ui.lk.mAuto) { ui.lk.m = D.autoMonogram(ui.lk.name); var mi = $("dy-lk-mono"); if (mi) mi.value = ui.lk.m; } refreshLook(false); return true; }
    if (id === "dy-lk-mono") { var v = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 3); if (v !== e.target.value) e.target.value = v; ui.lk.m = v; ui.lk.mAuto = false; var ab = app.querySelector('[data-act="lk-mono-auto"]'); if (ab) ab.disabled = false; refreshLook(false); return true; }
    if (id === "dy-lk-pc" || id === "dy-lk-sc") { ui.lk[id === "dy-lk-pc" ? "p" : "s"] = String(e.target.value).toLowerCase(); refreshLook(false); var sw = e.target.parentNode; if (sw) { sw.style.setProperty("--c", e.target.value); } return true; }
    return false;
  }

  // ---------- render

  // ---------- Matchups tab (Dec 14, 2026): rostered fighters on the announced upcoming cards
  var MU_ON = SEED.matchups === true;
  function muCards() {
    var now = Date.now();
    return (SEED.cards || []).filter(function (c) { return !c.lockAt || c.lockAt + 12 * 3600 * 1000 > now; });
  }
  function muInitials(n) { return String(n || "?").split(/\s+/).map(function (w) { return w[0] || ""; }).join("").slice(0, 2).toUpperCase(); }
  function muOwner(fid) { var o = fid && owners()[fid]; return o && o.t ? o.t : null; }
  function muGym(tid) { return gymList().filter(function (g) { return g.tid === tid; })[0] || { tid: tid, gym: tid, name: "" }; }
  // Gym league rank + season record, exactly as the Standings tab computes them (ties share a rank).
  function muStandMap() { var m = {}; standings().forEach(function (r) { m[r.tid] = r; }); return m; }
  function muRR(tid) {
    var r = muStandMap()[tid]; if (!r) return "";
    return "#" + r.rank + " \u00b7 " + r.w + "-" + r.l + (r.d ? "-" + r.d : "");
  }
  // Human gyms link to the coach's public profile; A.I. gyms have no profile.
  function muProfileUrl(g) { return g && !g.ai && g.uid && g.name ? "/fantasy/profile/?u=" + encodeURIComponent(String(g.name).replace(/ \(A\.I\.\)$/, "")) : ""; }
  function muSideHtml(f, sport, mineTid) {
    // Matchup card v4 (Dec 16, 2026): Gym identity on a compact strip ABOVE the fighter; the fighter is the hero.
    if (!f) return '<div class="dy-mu-side"><span class="dy-mu-gym dy-mu-gym-none" aria-hidden="true"></span><span class="dy-mu-fp" aria-hidden="true"></span><span class="dy-mu-fighter"><span class="dy-mu-name">TBA</span></span></div>';
    var tid = muOwner(f.id), g = tid ? muGym(tid) : null;
    var mine = !!(tid && mineTid && tid === mineTid);
    var gym;
    if (g) {
      var url = muProfileUrl(g), rr = muRR(tid);
      var inner = crest(tid, 20, true) + '<span class="dy-mu-gymname">' + esc(g.gym) + "</span>" + (rr ? '<span class="dy-mu-gymrr">' + rr + "</span>" : "");
      gym = '<span class="dy-mu-gym"' + lookVars(tid) + ">" +
        (url ? '<a class="dy-mu-gymbar dy-mu-gymlink" href="' + esc(url) + '" aria-label="' + esc(g.gym) + ' \u2014 view ' + esc(g.name || "") + '\'s profile">' + inner + "</a>" : '<span class="dy-mu-gymbar">' + inner + "</span>") +
        '<span class="dy-mu-coach">' + (g.ai ? '<span class="dy-chip dy-chip-ai">A.I.</span> ' : "") + esc(g.ai ? String(g.name || "").replace(/\s*\(A\.I\.\)\s*$/, "") : (g.name || "")) + "</span></span>";
    } else {
      gym = '<span class="dy-mu-gym dy-mu-fa">Free agent</span>';
    }
    return '<div class="dy-mu-side' + (tid ? " rostered" : "") + (mine ? " mine" : "") + '"' + (tid ? lookVars(tid) : "") + ">" +
      gym +
      '<span class="dy-mu-fp" aria-hidden="true"></span>' +
      '<span class="dy-mu-av" aria-hidden="true">' + esc(muInitials(f.name)) + "</span>" +
      '<span class="dy-mu-fighter">' +
      '<span class="dy-mu-name">' + esc(f.name) + "</span>" +
      (f.record ? '<span class="dy-mu-rec">' + esc(f.record) + "</span>" : "") +
      (mine ? '<span class="dy-mu-you">Your fighter</span>' : "") +
      "</span></div>";
  }
  function matchupsHtml() {
    if (meta().status === "lobby") return '<div class="dy-card dy-mu-empty"><h2 class="dy-h2">Matchups</h2><p>Matchups appear after the draft.</p></div>';
    var mineTid = myTid(), cards = muCards();
    var h = '<div class="dy-card dy-mu-intro"><h2 class="dy-h2">Matchups</h2><p class="dy-fine">Every bout on an announced card where a Gym in this league has a fighter. When two Gyms\' fighters face each other, it\'s a <strong>Gym vs. Gym</strong> bout.</p></div>';
    var shown = 0;
    cards.forEach(function (c) {
      var rows = [];
      (c.bouts || []).forEach(function (b) {
        var ta = b.a && muOwner(b.a.id), tb = b.b && muOwner(b.b.id);
        if (!ta && !tb) return;
        var h2h = !!(ta && tb && ta !== tb);
        var kind = h2h ? "h2h" : "single";
        var mine = (ta && ta === mineTid) || (tb && tb === mineTid);
        var head = h2h
          ? '<div class="dy-mu-top"><span class="dy-mu-lbl dy-mu-lbl-h2h">Gym vs. Gym</span><span class="dy-mu-lbl dy-mu-lbl-2x">2x penalty</span></div>'
          : '<div class="dy-mu-top">' + (muProfileUrl(muGym(ta || tb)) ? '<a class="dy-mu-lbl dy-mu-lbl-gym dy-mu-lbllink" href="' + esc(muProfileUrl(muGym(ta || tb))) + '">' : '<span class="dy-mu-lbl dy-mu-lbl-gym">') + crest(ta || tb, 18, true) + esc(muGym(ta || tb).gym) + " fights" + (muRR(ta || tb) ? ' <span class="dy-mu-lbl-rr">' + muRR(ta || tb) + "</span>" : "") + (muProfileUrl(muGym(ta || tb)) ? ' <span aria-hidden="true">\u203a</span></a>' : "</span>") + (ta && tb ? '<span class="dy-mu-lbl">Both from the same Gym</span>' : "") + "</div>";
        rows.push('<li class="dy-mu-bout dy-mu-' + kind + (mine ? " has-mine" : "") + '">' + head +
          '<div class="dy-mu-meta">' + esc(b.weightClass || "") + (b.label ? ' <span class="dy-mu-tag">' + esc(b.label) + "</span>" : "") + "</div>" +
          '<div class="dy-mu-pair">' + muSideHtml(b.a, c.kind, mineTid) + '<span class="dy-mu-vs" aria-hidden="true">VS</span>' + muSideHtml(b.b, c.kind, mineTid) + '<span class="dy-mu-vs dy-mu-vsg" aria-hidden="true">VS</span>' + "</div>" +
          (h2h ? '<p class="dy-mu-note">Head-to-head: negative points either fighter earns in this bout are doubled. Wins score as usual.</p>' : "") +
          "</li>");
      });
      if (!rows.length) return;
      shown += rows.length;
      var nH = rows.filter(function (r) { return r.indexOf("dy-mu-h2h") !== -1; }).length;
      h += '<section class="dy-card dy-mu-card"><div class="dy-mu-cardhead"><span class="dy-chip ' + (c.kind === "boxing" ? "dy-mu-box" : "") + '">' + (c.kind === "boxing" ? "Boxing" : "UFC") + '</span><h3>' + esc(c.name) + '</h3><span class="dy-mu-date">' + esc(c.dateLabel || c.date) + "</span></div>" +
        '<p class="dy-fine">' + plural(rows.length, "bout") + " with rostered fighters" + (nH ? " \u00b7 " + nH + " Gym vs. Gym" : "") + "</p>" +
        '<ul class="dy-mu-list">' + rows.join("") + "</ul></section>";
    });
    if (!shown) h += '<div class="dy-card dy-mu-empty"><p>' + (cards.length ? "None of this league's fighters are on the announced cards yet. Check back when the next card is announced." : "No upcoming card has been announced yet. Matchups show up here as soon as one is.") + "</p></div>";
    h += '<div class="dy-card dy-rules dy-mu-rules"><h3>How Matchups work</h3><ul class="dy-rule-list dy-mu-how">' +
      "<li><span><strong>Gym vs. Gym:</strong> when fighters from two different Gyms (coaches or A.I.) in this league fight each other, any negative points they earn in that bout are doubled. A -10 loss becomes -20, a -5 decision loss becomes -10.</span></li>" +
      "<li><span>Wins, draws, no contests and cancelled bouts score the same as always.</span></li>" +
      "<li><span>Bouts where only one fighter belongs to a Gym are listed too, so everyone can see which opponents' fighters are on the card. They score normally.</span></li>" +
      "<li><span>Gyms are checked when each fight starts, using each Gym's roster at that moment.</span></li></ul></div>";
    return h;
  }
  function matchupsRulesNote() {
    return MU_ON ? '<p class="dy-fine"><strong>Matchups:</strong> when fighters from two different Gyms in your league fight each other (Gym vs. Gym), any negative points from that bout are doubled (2x penalty). Wins score as usual. See the Matchups tab in your league.</p>' : "";
  }

  function leagueHtml() {
    if (!L.loaded) return '<p class="lg-muted">Loading league\u2026</p>';
    if (!L.data || !L.data.meta) return '<div class="dy-card"><h2 class="dy-h2">League not found</h2><p>Check the code or ask your commissioner for a new link.</p><p><a class="lg-btn" href="/dynasty/">Dynasty home</a></p></div>';
    if (!ui.tab) ui.tab = (location.hash || "").replace("#", "") || (function () { try { return new URLSearchParams(location.search).get("tab") || ""; } catch (e) { return ""; } })() || defaultTab();
    if (ui.tab === "recap" || ui.tab === "power") { ui.stView = ui.tab; ui.tab = "standings"; if (ui.rcWeek == null) { try { var wq = parseInt(new URLSearchParams(location.search).get("week"), 10); if (wq > 0) ui.rcWeek = wq - 1; } catch (e) {} } }
    // (#chat before sign-in has finished stays put; it's dropped only once we know the viewer isn't one of the coaches)
    if (!tabs().some(function (t) { return t[0] === ui.tab; }) && !(ui.tab === "chat" && !authReady)) ui.tab = defaultTab();
    var body = ui.tab === "standings" ? standingsHtml() : ui.tab === "gym" ? myGymHtml() : ui.tab === "fa" ? faHtml() : ui.tab === "trades" ? tradesHtml() : ui.tab === "chat" ? '<div id="dy-chat-slot" class="dy-chat-slot"></div>' : ui.tab === "draft" ? draftHtml() : ui.tab === "matchups" && SEED.matchups === true ? matchupsHtml() : leagueTabHtml();
    var pre = !me && ui.tab !== "league" && ui.tab !== "gym" ? '<div class="dy-signin-strip">' + accountHtml() + "</div>" : "";
    var fullLobby = ui.tab === "league" || ui.tab === "draft";
    var sched = fullLobby ? schedBannerHtml() : schedBannerCompactHtml();
    var strip = meta().status !== "season" && fullLobby ? prizeStripHtml() : "";
    return headerHtml() + msgHtml() + sched + strip + pre + leagueBackHtml() + '<div class="dy-panel" id="dy-panel">' + body + "</div>" + tabBarHtml() + swapSheetHtml() + accSheetHtml();
  }
  function focusedInput() { var a = document.activeElement; return a && app.contains(a) && (a.tagName === "INPUT" || a.tagName === "SELECT" || a.id === "dy-ch-input") && a.type !== "checkbox" ? a : null; }
  // Re-renders replace innerHTML; keep anything a coach has typed (or picked) and the caret.
  function keepInputs(fn) {
    var vals = {}, act = document.activeElement, fid = act && app.contains(act) ? act.id : null, sel = null;
    Array.prototype.forEach.call(app.querySelectorAll("input[id], select[id], textarea[id]"), function (el) {
      if (el.type === "checkbox" || el.type === "radio") return;
      if (el.tagName === "SELECT") { var d = el.querySelector("option[selected]"); if (!d || d.value !== el.value) vals[el.id] = el.value; }
      else if (el.value !== el.defaultValue) vals[el.id] = el.value;
    });
    if (fid && act.setSelectionRange) { try { sel = [act.selectionStart, act.selectionEnd]; } catch (e) { sel = null; } }
    // hub forms: remember what was typed even if a sign-in state change briefly removes the form
    if (MODE === "hub") { Object.keys(vals).forEach(function (k) { if (!/^dy-pin/.test(k)) FORM_KEEP[k] = vals[k]; }); vals = Object.assign({}, FORM_KEEP, vals); }
    fn();
    Object.keys(vals).forEach(function (id) { var el = $(id); if (el && el.tagName !== "SELECT" ? el.value === el.defaultValue : el && el.querySelector('option[value="' + String(vals[id]).replace(/"/g, "") + '"]')) el.value = vals[id]; });
    if (fid) { var f = $(fid); if (f) { try { f.focus({ preventScroll: true }); if (sel && f.setSelectionRange) f.setSelectionRange(sel[0], sel[1]); } catch (e) { try { f.focus(); } catch (e2) {} } } }
    restoreStatus();
  }
  // Dec 23, 2026: instant (not smooth) scroll that also survives the page's smooth scroll-behavior
  function jumpTo(y) { try { window.scrollTo({ top: y, left: 0, behavior: "instant" }); } catch (e) { window.scrollTo(0, y); } }
  function keepScrollSoon(y) {
    if (y == null) return;
    var fix = function () { if (Math.abs(window.scrollY - y) > 1) jumpTo(y); };
    fix(); requestAnimationFrame(fix); setTimeout(fix, 60); setTimeout(fix, 250);
  }
  function render(force) {
    if (MODE === "hub") { keepInputs(function () { app.innerHTML = hubHtml(); }); return; }
    var f = focusedInput();
    if (f && (f.id === "fa-q" || f.id === "df-q" || f.id === "dq-q")) { refreshLists(); return; }
    if (f && L.loaded && !force) { render._dirty = true; return; }
    // chat keeps its place; so does the Draft tab, where picks by other Gyms re-render the page (Dec 23, 2026)
    var keepY = ui.tab === "chat" || ui.tab === "draft" ? window.scrollY : null;
    keepInputs(function () { app.innerHTML = leagueHtml(); var cs = $("dy-chat-slot"); if (cs) chatMount(cs); });
    if (keepY != null && Math.abs(window.scrollY - keepY) > 1) chScrollTo(keepY);
    document.body.classList.toggle("dy-has-tabs", !!(L.data && L.data.meta));
    document.body.classList.toggle("dy-chat-tab", ui.tab === "chat" && !!$("dy-chat"));
    setStickyVars();
  }
  function setStickyVars() {
    var hdr = document.querySelector("header.site-header"), top = 0;
    if (hdr) { var ps = getComputedStyle(hdr).position; if (ps === "sticky" || ps === "fixed") top = Math.round(hdr.getBoundingClientRect().height); }
    var root = document.documentElement.style;
    root.setProperty("--dy-top", top + "px");
    var dh = document.querySelector(".dy-head"); if (dh) root.setProperty("--dy-head-h", Math.round(dh.getBoundingClientRect().height) + "px");
  }
  window.addEventListener("resize", function () { if (MODE === "league") setStickyVars(); });
  function refreshLists() {
    var a = $("dy-fa-list"); if (a) a.innerHTML = faListHtml();
    var b = $("dy-draft-list"); if (b) b.innerHTML = draftListHtml();
    var dq = $("dy-dq-list"); if (dq) dq.innerHTML = dqListHtml();
    var ql = $("dy-queue"); if (ql) { var tq = document.createElement("div"); tq.innerHTML = queueCardHtml(ql.getAttribute("data-compact") === "1"); var nq = tq.firstChild; var keepF = $("dy-queue-add"); if (nq && keepF) { var slot = nq.querySelector("#dy-queue-add"); if (slot) slot.replaceWith(keepF); } if (nq) ql.replaceWith(nq); }
    var c = $("dy-clock"); if (c) { var tmp = document.createElement("div"); tmp.innerHTML = clockHtml(); if (tmp.firstChild) c.replaceWith(tmp.firstChild); }
  }

  // ---------- writes
  function LREF() { return rdb.ref("dynasty/" + L.code); }
  function pickFighter(fid, auto) {
    var ds = draftState();
    if (!ds || ds.complete) return Promise.reject(new Error("done"));
    var t = ds.onClock, s = D.firstOpenSlot(gymsData()[t]), idx = ds.idx, p = {};
    if (!s) return Promise.reject(new Error("full"));
    var entry = { t: t, f: fid, s: s, ts: sv() }; if (auto) entry.auto = true;
    p["draft/log/" + idx] = entry;
    p["draft/meta/pickIndex"] = idx + 1;
    p["draft/meta/deadline"] = serverNow() + (Number(meta().clock) || 120) * 1000 - 1500;
    p["owners/" + fid] = { t: t, s: s, at: sv() };
    p["gyms/" + t + "/" + s] = fid;
    if (idx + 1 >= ds.total) { p["draft/meta/status"] = "complete"; p["meta/status"] = "season"; }
    return LREF().update(p).then(function (v) { if (D.chatRoundDone(idx + 1, ds.total, Number((ds.dm || {}).rounds) || D.DRAFT_ROUNDS)) setTimeout(function () { chatSysTick(true); }, 50); return v; });
  }
  function addFighter(fid, dropFid) {
    var t = myTid(), own = owners();
    var s = dropFid ? own[dropFid] && own[dropFid].s : D.firstOpenSlot(gymsData()[t]);
    if (!s) return Promise.reject(new Error("full"));
    var p = {};
    p["owners/" + fid] = { t: t, s: s, at: sv() };
    p["gyms/" + t + "/" + s] = fid;
    var tx = { t: t, by: me.uid, ts: sv(), add: fid };
    if (dropFid) { p["owners/" + dropFid] = null; tx.drop = dropFid; }
    p["tx/" + LREF().push().key] = tx;
    return LREF().update(p);
  }
  function dropFighter(fid) {
    var t = myTid(), o = owners()[fid];
    if (!o || o.t !== t) return Promise.reject(new Error("notmine"));
    var p = {};
    p["owners/" + fid] = null;
    p["gyms/" + t + "/" + o.s] = null;
    p["tx/" + LREF().push().key] = { t: t, by: me.uid, ts: sv(), drop: fid };
    return LREF().update(p);
  }
  function joinLeague() {
    var gym = ($("dy-join-gym").value || "").trim();
    var e = gymNameError(gym); if (e) return setStatus("dy-join-status", e, "err");
    var m = meta(), taken = seats(), seat = null;
    for (var i = 1; i <= m.maxCoaches; i++) if (!taken[D.seatId(i)]) { seat = D.seatId(i); break; }
    if (!seat) return setStatus("dy-join-status", "This league is full.", "err");
    setStatus("dy-join-status", "Joining\u2026");
    freeSlot().then(function (slot) {
      if (!slot) throw new Error("slots");
      var p = {};
      p["dynasty/" + L.code + "/seats/" + seat] = me.uid;
      p["dynasty/" + L.code + "/members/" + me.uid] = { name: me.name, gym: gym, seat: seat, joinedAt: sv(), slot: slot };
      p["userDynasty/" + me.uid + "/" + slot] = L.code;
      return rdb.ref().update(p);
    }).then(function () { ui.tab = "league"; flash("You're in! Welcome to " + m.name + ".", "ok"); })
      .catch(function (err) { setStatus("dy-join-status", err && err.message === "slots" ? "You're already in " + MAX_SLOTS + " dynasty leagues (the max)." : "Couldn't join. The spot may have just been taken. Try again.", "err"); });
  }
  function leaveLeague() {
    var mm = myMember(); if (!mm) return;
    var p = {};
    p["dynasty/" + L.code + "/members/" + me.uid] = null;
    p["dynasty/" + L.code + "/seats/" + mm.seat] = null;
    p["userDynasty/" + me.uid + "/" + mm.slot] = null;
    p["dynastyQueue/" + L.code + "/" + me.uid] = null;
    p["dynasty/" + L.code + "/looks/" + mm.seat] = null;
    rdb.ref().update(p).then(function () { location.href = "/dynasty/"; }).catch(function () { flash("Couldn't leave right now.", "err"); });
  }
  /** rounds to show: lobby leagues always start a 20-round draft; a draft already underway keeps what it was started with */
  function roundsOf(m) { return m.status === "lobby" ? D.DRAFT_ROUNDS : esc(Number(m.rounds) || D.DRAFT_ROUNDS); }
  function rnd() { var a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] / 4294967296; }
  var startBusy = false, autoStartBackoff = 0;
  /** manual (Start button) or auto (scheduled time reached; any coach's page, rules allow it only once meta/draftAt has passed) */
  function startDraft(auto) {
    var gl = gymList(), m = meta(), ai = aiTarget();
    if (gl.length + ai < 2 || startBusy || m.status !== "lobby" || draft()) return Promise.resolve(false);
    var savedOrder = list(LD().order);
    var plan = D.draftStartPlan({ order: gl.map(function (g) { return g.tid; }), maxCoaches: m.maxCoaches, taken: seats(), ai: ai, clock: m.clock, rand: rnd, shuffle: !savedOrder.length }); // always 20 rounds, auto-shuffles unless commish set an order
    var dm = { status: "drafting", order: plan.order, turns: plan.turns, pickIndex: 0, total: plan.total, rounds: plan.rounds, clock: plan.clock, deadline: serverNow() + WARMUP_MS + plan.clock * 1000, startedAt: sv() };
    if (plan.solo) dm.noClock = true;
    var p = { draft: { meta: dm }, "meta/status": "drafting" };
    if (Number(m.rounds) !== plan.rounds || isCommish()) p["meta/rounds"] = plan.rounds;
    if (plan.bots) p.bots = plan.bots;
    startBusy = true;
    if (!auto) setStatus("dy-start-status", "Starting\u2026");
    return LREF().update(p).then(function () { startBusy = false; ui.tab = "draft"; render(); setTimeout(function () { chatSysTick(true); }, 50); return true; }).catch(function () {
      startBusy = false;
      if (auto) autoStartBackoff = serverNow() + 4000 + JITTER; else setStatus("dy-start-status", "Couldn't start the draft. Try again.", "err");
      return false;
    });
  }
  /** scheduled draft: the commissioner's page fires right at the time, other coaches' pages back it up a few seconds later.
   *  The database rules make the start happen exactly once (the draft node can only be created while it doesn't exist). */
  function autoStartTick() {
    var m = meta();
    if (!myMember() || startBusy || !D.draftDue(m, serverNow() - 300)) return;
    if (gymList().length + aiTarget() < 2) return;
    var now = serverNow(), at = Number(m.draftAt), wait = isCommish() ? 300 : 1800 + JITTER;
    if (now < at + wait || now < autoStartBackoff) return;
    startDraft(true);
  }
  function shuffleOrder() {
    var o = gymList().map(function (g) { return g.tid; });
    for (var i = o.length - 1; i > 0; i--) { var a = new Uint32Array(1); crypto.getRandomValues(a); var j = a[0] % (i + 1); var t = o[i]; o[i] = o[j]; o[j] = t; }
    LREF().child("order").set(o).catch(function () { flash("Couldn't shuffle.", "err"); });
  }
  function setAiGyms(n) {
    var maxAi = Math.max(0, (Number(meta().maxCoaches) || 2) - humanCount());
    n = Math.max(0, Math.min(maxAi, n));
    LREF().child("meta/aiGyms").set(n).catch(function () { flash("Couldn't change the A.I. Gyms. The draft may have started.", "err"); });
  }

  // ---------- auto-pick (clock ran out, or "auto-draft my picks")
  var JITTER = 600 + Math.floor(Math.random() * 2400), lastMineIdx = -1, mineAt = 0, lastTurnBuzz = -1, lastBotIdx = -1, botAt = 0;
  function tick() {
    var t = $("dy-timer"), ds = MODE === "league" && L.data ? draftState() : null;
    if (t && ds) { var left = ds.dm.deadline - serverNow(); t.textContent = left > 0 ? dur(left) : "0:00"; t.classList.toggle("low", left < 10000); }
    Array.prototype.forEach.call(document.querySelectorAll("[data-cd]"), function (el) { el.textContent = dur(Number(el.getAttribute("data-cd")) - serverNow()); });
    Array.prototype.forEach.call(document.querySelectorAll("[data-dcd]"), function (el) {
      var left = Number(el.getAttribute("data-dcd")) - serverNow();
      if (left > 0) { el.textContent = cdText(left); return; }
      if (!el.parentNode.classList.contains("dy-sched-due")) { if (focusedInput()) { el.textContent = "Draft starting\u2026"; el.parentNode.classList.add("dy-sched-due"); } else render(); }
    });
    if (MODE === "league" && L.data && meta().status === "lobby") autoStartTick();
    if (MODE === "league" && L.data) alertCheck();
    if (MODE === "league" && L.data && meta().status === "season") tradeTick();
    if (!ds || ds.complete || meta().status !== "drafting" || !myMember() || pending || !poolReady) return;
    var now = serverNow(), mine = ds.onClock === myTid();
    var go = false, bot = bots()[ds.onClock];
    if (bot) {
      // A.I. gym on the clock: the commissioner's page picks after a short beat; other coaches' pages back it up
      if (lastBotIdx !== ds.idx) { lastBotIdx = ds.idx; botAt = now + 900 + (isCommish() ? 0 : 2500 + JITTER); }
      go = now >= botAt && now > autoBackoff;
      if (!go) return;
      var fb = D.aiPick(POOL, owners(), LOCKS, now, bot.style, rnd);
      if (!fb) return;
      pending = true;
      pickFighter(fb.id, false).catch(function () { autoBackoff = serverNow() + 1500; }).then(function () { pending = false; });
      return;
    }
    // Queue (Dec 14, 2026): the coach's own page auto-picks first (right at 0:00) from the private queue it already has.
    // Other coaches' pages back it up a little later; the rules let them read the queue only now (on the clock + clock ran out).
    if (mine && autoMine() && !ds.dm.noClock) { if (lastMineIdx !== ds.idx) { lastMineIdx = ds.idx; mineAt = now + 1500; } go = now >= mineAt && (Q.loaded || now > mineAt + 3000); }
    else if (mine && !ds.dm.noClock && now > ds.dm.deadline + 250 && now > autoBackoff) go = true;
    else if (!mine && !ds.dm.noClock && now > ds.dm.deadline + 1800 + JITTER && now > autoBackoff) go = true;
    if (!go) return;
    var idx0 = ds.idx, onT = ds.onClock;
    var doPick = function (queue, who) {
      var d2 = draftState(); if (!d2 || d2.complete || d2.idx !== idx0) return null;
      var pk = D.autoPickFor(queue, POOL, POOL_BY, owners(), LOCKS, serverNow(), gymsData()[onT] || {});
      if (!pk) return null;
      return pickFighter(pk.f.id, true).then(function () { AUTOLOG.push({ idx: idx0, t: onT, f: pk.f.id, from: pk.from, by: who, queued: D.queueList(queue).length }); });
    };
    pending = true;
    var job = mine ? Promise.resolve(doPick(Q.list, "self")) : readQueueOf(seats()[onT]).then(function (q) { return doPick(q, "backup"); });
    job.catch(function () { autoBackoff = serverNow() + 3000; }).then(function () { pending = false; });
  }


  /** another coach's queue; readable only while he's on the clock and his clock has run out (rules). Any error -> empty (best available). */
  function readQueueOf(uid) {
    if (!uid) return Promise.resolve(null);
    var read = rdb.ref("dynastyQueue/" + L.code + "/" + uid).once("value").then(function (snap) { var v = snap.val(); return v && v.q ? v.q : null; }, function () { return null; });
    return Promise.race([read, new Promise(function (res) { setTimeout(function () { res(null); }, 4000); })]);
  }

  // ---------- draft reminders + on-the-clock alerts (Dec 14, 2026)
  // No server: reminders come from the coach's own calendar (.ics with 24h + 1h alarms, or a Google Calendar link);
  // turn alerts come from this page while it's open (banner, flashing tab title, sound, vibration, notification).
  var ALERT_KEY = "tgrDynAlerts";
  var UA = navigator.userAgent || "";
  var IS_IOS = /iPad|iPhone|iPod/.test(UA) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  var IS_ANDROID = /Android/i.test(UA);
  var IS_STANDALONE = window.navigator.standalone === true || !!(window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
  var HAS_NOTIF = "Notification" in window;
  var HAS_VIBE = typeof navigator.vibrate === "function";
  var HAS_WAKE = !!(navigator.wakeLock && navigator.wakeLock.request);
  var ALOG = window.TGRDyAlertLog = []; // what fired (for tests and support)
  function alertPrefs() {
    var d = { on: false, sound: true, vibe: true, notify: true, warn: true, wake: true, chat: true };
    try { var s = JSON.parse(localStorage.getItem(ALERT_KEY) || "null"); if (s && typeof s === "object") Object.keys(d).forEach(function (k) { if (typeof s[k] === "boolean") d[k] = s[k]; }); } catch (e) {}
    return d;
  }
  function saveAlertPrefs(p) { try { localStorage.setItem(ALERT_KEY, JSON.stringify(p)); } catch (e) {} }
  function notifState() {
    if (!HAS_NOTIF) return IS_IOS && !IS_STANDALONE ? "ios-browser" : "unsupported";
    return Notification.permission; // "granted" | "denied" | "default"
  }
  var audioCtx = null;
  function unlockAudio() {
    try {
      if (!audioCtx) { var AC = window.AudioContext || window.webkitAudioContext; if (!AC) return; audioCtx = new AC(); }
      if (audioCtx.state === "suspended") audioCtx.resume();
      // a silent blip from inside the tap unlocks iOS
      var o = audioCtx.createOscillator(), g = audioCtx.createGain(); g.gain.value = 0.0001; o.connect(g); g.connect(audioCtx.destination); o.start(); o.stop(audioCtx.currentTime + 0.02);
    } catch (e) {}
  }
  var TONES = { turn: [[880, 0.16], [0, 0.06], [1175, 0.16], [0, 0.06], [1568, 0.32]], next: [[784, 0.18], [0, 0.08], [988, 0.22]], warn: [[1320, 0.12], [0, 0.1], [1320, 0.12], [0, 0.1], [1320, 0.12]], test: [[880, 0.14], [0, 0.05], [1175, 0.14], [0, 0.05], [1568, 0.24]], chat: [[660, 0.07], [0, 0.04], [990, 0.11]] };
  function playTone(kind) {
    if (!audioCtx) return false;
    try {
      if (audioCtx.state === "suspended") audioCtx.resume();
      var t = audioCtx.currentTime + 0.02;
      (TONES[kind] || TONES.turn).forEach(function (x) {
        if (x[0]) { var o = audioCtx.createOscillator(), g = audioCtx.createGain(); o.type = "triangle"; o.frequency.value = x[0]; g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.35, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + x[1]); o.connect(g); g.connect(audioCtx.destination); o.start(t); o.stop(t + x[1] + 0.02); }
        t += x[1];
      });
      return audioCtx.state === "running";
    } catch (e) { return false; }
  }
  var VIBES = { turn: [250, 120, 250, 120, 500], next: [160], warn: [120, 80, 120, 80, 120], test: [200, 100, 200] };
  function buzz(kind) { try { return HAS_VIBE ? navigator.vibrate(VIBES[kind] || VIBES.turn) : false; } catch (e) { return false; } }
  function showNotif(kind, title, body) {
    if (notifState() !== "granted") return;
    var url = absLeagueUrl(L.code) + "#draft";
    var opt = { body: body, tag: "tgr-dy-" + L.code + "-" + kind, renotify: true, requireInteraction: kind === "turn", icon: "/assets/icon-192.png", badge: "/assets/favicon.png", data: { url: url }, vibrate: VIBES[kind] || VIBES.turn };
    var viaPage = function () { try { var n = new Notification(title, opt); n.onclick = function () { window.focus(); setTab("draft"); n.close(); }; } catch (e) {} };
    if ("serviceWorker" in navigator) navigator.serviceWorker.getRegistration().then(function (reg) { if (reg && reg.showNotification) return reg.showNotification(title, opt); viaPage(); }).catch(viaPage);
    else viaPage();
  }
  // tab title flashing
  var baseTitle = document.title, titleTimer = null, titleOn = false;
  function flashTitle(text) {
    stopTitle();
    titleTimer = setInterval(function () { titleOn = !titleOn; document.title = titleOn ? text : baseTitle; }, 1000);
    titleOn = true; document.title = text;
  }
  function stopTitle() { if (titleTimer) clearInterval(titleTimer); titleTimer = null; if (document.title !== baseTitle) document.title = baseTitle; }
  // overlay (outside #dy-app so re-renders don't wipe it)
  function alertEl() {
    var el = $("dy-alert");
    if (!el) {
      el = document.createElement("div"); el.id = "dy-alert"; el.className = "dy-alert"; el.setAttribute("role", "alertdialog"); el.setAttribute("aria-modal", "false"); el.setAttribute("aria-labelledby", "dy-alert-h"); el.hidden = true;
      document.body.appendChild(el);
      el.addEventListener("click", function (e) {
        var b = e.target.closest("[data-alert]"); if (!b) return;
        var a = b.getAttribute("data-alert");
        // Dec 23, 2026: accepting "Your pick!" keeps the coach exactly where they were scrolled (no jump to the top of the roster).
        if (a === "go") { var gy = window.scrollY; hideAlert(); dismissedIdx = shownIdx; if (ui.tab !== "draft") { setTab("draft", true); jumpTo(gy); } else keepScrollSoon(gy); }
        if (a === "close") { var cy = window.scrollY; hideAlert(); dismissedIdx = shownIdx; keepScrollSoon(cy); }
        if (a === "qpick") {
          var qf = b.getAttribute("data-fid"), d3 = draftState();
          if (!qf || !d3 || d3.onClock !== myTid() || pending) return;
          b.disabled = true; pending = true;
          pickFighter(qf, false).then(function () { pending = false; var qy = window.scrollY; hideAlert(); dismissedIdx = shownIdx; flash(fighter(qf).n + " is in your Gym.", "ok"); keepScrollSoon(qy); })
            .catch(function () { pending = false; b.disabled = false; flash("That pick didn't go through. Try again.", "err"); });
        }
      });
    }
    return el;
  }
  var shownIdx = -1, dismissedIdx = -1;
  function showTurnAlert(ds) {
    var el = alertEl(); shownIdx = ds.idx;
    el.innerHTML = '<div class="dy-alert-card"' + (myTid() ? lookVars(myTid()) : "") + '>' + (myTid() ? '<div class="dy-alert-crest">' + crest(myTid(), 56, false) + '<span>' + esc(gymByTid(myTid()).gym) + "</span></div>" : "") + '<span class="dy-alert-k">' + esc(meta().name || "Dynasty") + ' draft</span><h2 class="dy-alert-h" id="dy-alert-h">Your pick!</h2>' +
      '<p class="dy-alert-sub">Round ' + ds.round + " \u00b7 Pick " + (ds.idx + 1) + " of " + ds.total + "</p>" +
      (ds.dm.noClock ? "" : '<p class="dy-alert-timer" id="dy-alert-timer">' + dur(Math.max(0, ds.dm.deadline - serverNow())) + "</p>") +
      alertQueueHtml(ds) + "</div>";
    el.hidden = false; document.body.classList.add("dy-alert-open");
  }
  function alertQueueHtml(ds) {
    var top = qTop(), fine = ds.dm.noClock ? "" : '<p class="dy-alert-fine">When the clock hits 0:00, ' + (top ? "the top fighter in your queue is drafted" : "the best available fighter is picked") + " for your Gym.</p>";
    if (!top) return fine + '<div class="dy-alert-row"><button type="button" class="dy-btn dy-btn-red dy-alert-go" data-alert="go">Make my pick</button><button type="button" class="dy-btn dy-btn-ghost dy-alert-x" data-alert="close">Dismiss</button></div>';
    return '<div class="dy-alert-q" data-top="' + esc(top.id) + '"><span class="dy-alert-qk">Top of your queue</span><strong class="dy-alert-qn">' + esc(top.n) + '</strong><span class="dy-fmeta">' + (top.r ? '<span class="dy-rec">' + esc(top.r) + "</span>" : "") + sportChip(top.s) + (top.d ? '<span class="dy-chip">' + esc(top.d) + "</span>" : "") + "</span></div>" +
      '<button type="button" class="dy-btn dy-alert-qgo" data-alert="qpick" data-fid="' + esc(top.id) + '">Draft ' + esc(top.n) + "</button>" + fine +
      '<div class="dy-alert-row"><button type="button" class="dy-btn dy-btn-ghost dy-alert-go2" data-alert="go">Pick someone else</button><button type="button" class="dy-btn dy-btn-ghost dy-alert-x" data-alert="close">Dismiss</button></div>';
  }
  /** keep the YOUR PICK sheet's queue button in sync if the queue (or the board) changes while it's open */
  function refreshAlertQueue() {
    var el = $("dy-alert"); if (!el || el.hidden) return;
    var ds = draftState(); if (!ds || ds.complete || ds.onClock !== myTid() || shownIdx !== ds.idx) return;
    var q = el.querySelector(".dy-alert-q"), top = qTop(), cur = q ? q.getAttribute("data-top") : "";
    if ((top ? top.id : "") === cur) return;
    var card = el.querySelector(".dy-alert-card"); if (!card) return;
    Array.prototype.forEach.call(card.querySelectorAll(".dy-alert-q, .dy-alert-qgo, .dy-alert-fine, .dy-alert-row"), function (n) { n.remove(); });
    card.insertAdjacentHTML("beforeend", alertQueueHtml(ds));
  }
  function hideAlert() { var el = $("dy-alert"); if (el && !el.hidden) { el.hidden = true; document.body.classList.remove("dy-alert-open"); } }
  function toast(text, kind) {
    var el = $("dy-toast");
    if (!el) { el = document.createElement("div"); el.id = "dy-toast"; el.className = "dy-toast"; el.setAttribute("role", "status"); el.setAttribute("aria-live", "assertive"); document.body.appendChild(el); el.addEventListener("click", function () { el.classList.remove("show"); }); }
    el.textContent = text; el.className = "dy-toast show" + (kind ? " dy-toast-" + kind : "");
    clearTimeout(toast._t); toast._t = setTimeout(function () { el.classList.remove("show"); }, 7000);
  }
  function fireAlert(kind, ds) {
    var p = alertPrefs(), hidden = document.hidden || (document.hasFocus && !document.hasFocus());
    var name = meta().name || "Dynasty", rec = { kind: kind, idx: ds.idx, at: Date.now(), hidden: hidden, sound: false, vibe: false, notify: false };
    if (kind === "turn") {
      showTurnAlert(ds); flashTitle("YOUR PICK! \u00b7 " + name);
      showNotifIf(p, kind, "Your pick! \u00b7 " + name, "Round " + ds.round + ", pick " + (ds.idx + 1) + ". You're on the clock" + (ds.dm.noClock ? "." : ": " + dur(Math.max(0, ds.dm.deadline - serverNow())) + " left."), hidden, rec);
    } else if (kind === "next") {
      toast("You're up next. Get your pick ready.", "next"); if (!titleTimer) document.title = "Up next \u00b7 " + name;
      showNotifIf(p, kind, "You're up next \u00b7 " + name, "One pick until you're on the clock.", hidden, rec);
    } else if (kind === "warn") {
      toast("15 seconds left. Pick now or we pick for your Gym.", "warn");
      showNotifIf(p, kind, "15 seconds left \u00b7 " + name, "Pick now or " + (qTop() ? "the top fighter in your queue" : "the best available fighter") + " is picked for your Gym.", hidden, rec);
    }
    if (p.on && p.sound) rec.sound = playTone(kind);
    if ((p.on && p.vibe) || (!p.on && kind === "turn")) rec.vibe = !!buzz(kind);
    ALOG.push(rec);
  }
  function showNotifIf(p, kind, title, body, hidden, rec) { if (p.on && p.notify && hidden && notifState() === "granted") { showNotif(kind, title, body); rec.notify = true; } }
  var alertTurnIdx = -1, alertNextIdx = -1, alertWarnIdx = -1, alertDraftKey = null;
  /** runs on every tick and every database update (database pushes aren't throttled in background tabs like timers are) */
  function alertCheck() {
    var m = meta(), ds = MODE === "league" && L.data && m.status === "drafting" ? draftState() : null, mt = myTid();
    var key = ds ? L.code + ":" + (ds.dm.startedAt || 0) : null;
    if (key !== alertDraftKey) { alertDraftKey = key; alertTurnIdx = alertNextIdx = alertWarnIdx = -1; }
    if (!ds || ds.complete || !mt || autoMine()) { hideAlert(); stopTitle(); syncWake(); return; }
    var kind = D.turnAlertKind(ds.turns, ds.idx, mt);
    if (kind !== "turn") { hideAlert(); if (titleTimer) stopTitle(); }
    if (kind === "turn" && alertTurnIdx !== ds.idx) { alertTurnIdx = ds.idx; fireAlert("turn", ds); }
    else if (kind === "next" && alertNextIdx !== ds.idx) { alertNextIdx = ds.idx; fireAlert("next", ds); }
    else if (kind !== "next" && !titleTimer && /^Up next/.test(document.title)) document.title = baseTitle;
    if (kind === "turn") {
      var left = ds.dm.deadline - serverNow();
      var at = $("dy-alert-timer"); if (at) { at.textContent = dur(Math.max(0, left)); at.classList.toggle("low", left < 15000); }
      if (!ds.dm.noClock && alertPrefs().warn && left <= 15000 && left > 1000 && alertWarnIdx !== ds.idx && alertTurnIdx === ds.idx) { alertWarnIdx = ds.idx; fireAlert("warn", ds); }
    }
    syncWake();
  }
  // keep the screen on during the draft (and the last 15 minutes before it) when the coach turned it on
  var wakeLock = null, wakeBusy = false;
  function wantWake() {
    var p = alertPrefs(), m = meta(); if (!HAS_WAKE || !p.on || !p.wake || !myMember() || document.hidden) return false;
    if (m.status === "drafting") { var ds = draftState(); return !!(ds && !ds.complete); }
    return m.status === "lobby" && Number(m.draftAt) > 0 && Number(m.draftAt) - serverNow() < 15 * 60000;
  }
  function syncWake() {
    var want = wantWake();
    if (want && !wakeLock && !wakeBusy) { wakeBusy = true; navigator.wakeLock.request("screen").then(function (l) { wakeLock = l; wakeBusy = false; l.addEventListener("release", function () { if (wakeLock === l) wakeLock = null; }); }).catch(function () { wakeBusy = false; }); }
    else if (!want && wakeLock) { var l = wakeLock; wakeLock = null; l.release().catch(function () {}); }
  }
  document.addEventListener("visibilitychange", function () { if (MODE === "league" && L.data) { if (!document.hidden && titleTimer && D.turnAlertKind((draftState() || {}).turns, (draftState() || {}).idx, myTid()) !== "turn") stopTitle(); syncWake(); } });
  // the first tap anywhere re-arms sound after a reload (browsers need a tap before a page can play sound)
  document.addEventListener("pointerdown", function () { var p = alertPrefs(); if (p.on && p.sound && (!audioCtx || audioCtx.state !== "running")) unlockAudio(); }, { capture: true, passive: true });
  function enableAlerts() {
    var p = alertPrefs(); p.on = true; saveAlertPrefs(p);
    unlockAudio(); playTone("test"); buzz("test");
    var after = function () { render(true); flash("Draft alerts are on for this device.", "ok"); syncWake(); };
    if (HAS_NOTIF && Notification.permission === "default" && p.notify) { try { var r = Notification.requestPermission(after); if (r && r.then) r.then(function () {}, function () {}); } catch (e) { after(); } }
    else after();
  }
  function testAlert() {
    var p = alertPrefs(); unlockAudio();
    var s = p.sound ? playTone("test") : false, v = p.vibe ? buzz("test") : false;
    toast("Test alert: " + [p.sound ? (s ? "sound played" : "sound blocked (tap again)") : "sound off", HAS_VIBE ? (p.vibe ? "buzzed" : "vibration off") : "", notifState() === "granted" && p.notify ? "notification sent" : ""].filter(Boolean).join(" \u00b7 ") + ".", "next");
    if (notifState() === "granted" && p.notify) showNotif("test", "Draft alerts work \u00b7 " + (meta().name || "Dynasty"), "This is what you'll see when you're on the clock.");
    ALOG.push({ kind: "test", at: Date.now(), sound: s, vibe: !!v });
  }
  function notifLine() {
    var st = notifState();
    if (st === "granted") return '<span class="dy-al-ok">Allowed.</span> Shows when this page is in a background tab, another app is up front, or your screen is on another window.';
    if (st === "denied") return '<span class="dy-al-bad">Blocked in your browser settings.</span> Allow notifications for thegarciareport.com in your browser\'s site settings to get them.';
    if (st === "ios-browser") return "On iPhone, notifications only work after you add our site to your Home Screen (Share, then Add to Home Screen) and open the league from that icon.";
    if (st === "unsupported") return "This browser can't show notifications. The banner, tab title and sound still work.";
    return '<button type="button" class="lg-link dy-al-ask" data-act="al-ask">Allow notifications</button>';
  }
  function alertToggle(key, label, sub, disabled) {
    var p = alertPrefs();
    return '<label class="dy-al-tog' + (disabled ? " off" : "") + '"><input type="checkbox" data-al="' + key + '"' + (p[key] && !disabled ? " checked" : "") + (disabled ? " disabled" : "") + ' /><span><strong>' + label + "</strong>" + (sub ? '<span class="dy-fine">' + sub + "</span>" : "") + "</span></label>";
  }
  /** Draft tab card: turn alerts on/off and per-device settings. compact = live draft (shorter) */
  function alertsCardHtml(compact) {
    if (!myMember()) return "";
    var p = alertPrefs();
    if (!p.on) return '<div class="dy-card dy-al' + (compact ? " dy-al-compact" : "") + '" id="dy-al"><h3>Draft alerts</h3>' +
      '<p class="dy-fine">When you\'re on the clock, this page shows a big "Your pick!" banner and flashes the tab title. Turn on alerts to also get a sound, a buzz' + (HAS_NOTIF || IS_IOS ? " and a notification" : "") + ", plus a heads-up when you're next and when 15 seconds are left.</p>" +
      '<button type="button" class="lg-btn dy-btn-big dy-al-on" data-act="al-enable">Enable draft alerts</button>' +
      '<p class="dy-fine dy-al-keep">Keep this page open during the draft. Saved on this device only.</p></div>';
    return '<div class="dy-card dy-al dy-al-live' + (compact ? " dy-al-compact" : "") + '" id="dy-al"><div class="dy-al-head"><h3>Draft alerts are on</h3><button type="button" class="lg-link dy-al-offbtn" data-act="al-off">Turn off</button></div>' +
      (compact ? "" : '<p class="dy-fine">On this device: a "Your pick!" banner, a flashing tab title, and the extras below. You also get a heads-up one pick before your turn.</p>') +
      '<div class="dy-al-list">' +
      alertToggle("sound", "Sound", IS_IOS ? "Turn off silent mode to hear it." : "") +
      (HAS_VIBE ? alertToggle("vibe", "Vibration", "") : "") +
      alertToggle("notify", "Notifications", notifLine(), notifState() === "unsupported" || notifState() === "ios-browser" || notifState() === "denied") +
      alertToggle("warn", "15-second warning", "Before the clock runs out and a fighter is picked for you.") +
      alertToggle("chat", "Chat messages", "A soft ping (and a notification if this page is in the background) when someone posts in the league chat while you're on another tab.") +
      (HAS_WAKE ? alertToggle("wake", "Keep my screen on", "During the draft and the 15 minutes before it, so your phone doesn't lock.") : "") +
      '</div><button type="button" class="lg-btn lg-btn-ghost dy-al-test" data-act="al-test">Test alert</button>' +
      (compact ? "" : '<p class="dy-fine dy-al-keep">Alerts need this page open. If your phone locks or you close the tab, they can\'t reach you, so keep the screen on during the draft.</p>') + "</div>";
  }
  // ---------- calendar reminders (24 hours and 1 hour before)
  function calOpts() { var m = meta(), at = Number(m.draftAt) || 0; return { code: L.code, name: m.name || "Dynasty", at: at, url: absLeagueUrl(L.code), whenLabel: fmtPT(at), gyms: gymList().length + aiTarget() > 1 ? Math.max(gymList().length + aiTarget(), Number(m.maxCoaches) || 2) : Number(m.maxCoaches) || 8, clock: Number(m.clock) || 120, now: Date.now() }; }
  function calButtonsHtml(where) {
    return '<div class="dy-cal-row dy-cal-' + where + '"><button type="button" class="dy-btn dy-cal-btn dy-cal-ics" data-act="cal-ics">Add to calendar</button>' +
      '<a class="dy-btn dy-cal-btn dy-cal-g" data-act="cal-g" href="' + esc(D.googleCalUrl(calOpts())) + '" target="_blank" rel="noopener">Google Calendar</a></div>';
  }
  function remindersCardHtml() {
    var m = meta(), at = Number(m.draftAt) || 0; if (m.status !== "lobby" || !at) return "";
    return '<div class="dy-card dy-remind" id="dy-remind"><h3>Draft reminders</h3><p class="dy-fine">Add the draft to your phone\'s calendar and it reminds you <strong>24 hours</strong> and <strong>1 hour</strong> before ' + esc(fmtPT(at)) + ', with the league link inside.</p>' +
      calButtonsHtml("card") +
      '<p class="dy-fine">' + (IS_IOS ? "iPhone: tap Add to calendar, then Add to Calendar on the next screen. Opened from Instagram, TikTok or another app? Open this page in Safari first." : IS_ANDROID ? "Android: Google Calendar is quickest. Add to calendar downloads a file that Google or Samsung Calendar opens." : "Add to calendar downloads an .ics file for Apple Calendar or Outlook, with both reminders. Google Calendar uses your usual reminders.") + "</p></div>";
  }
  function downloadIcs() {
    var o = calOpts(); if (!o.at) return;
    var ics = D.draftIcs(o), file = "garcia-report-" + String(o.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") + "-dynasty-draft.ics";
    ALOG.push({ kind: "ics", at: Date.now(), bytes: ics.length });
    if (IS_IOS) { location.href = "data:text/calendar;charset=utf-8," + encodeURIComponent(ics); return; } // Safari shows its "Add to Calendar" sheet
    try {
      var blob = new Blob([ics], { type: "text/calendar;charset=utf-8" }), url = URL.createObjectURL(blob), a = document.createElement("a");
      a.href = url; a.download = file; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
      toast("Calendar file downloaded. Open it to add the draft with 24-hour and 1-hour reminders.", "next");
    } catch (e) { location.href = "data:text/calendar;charset=utf-8," + encodeURIComponent(ics); }
  }

  // ---------- Commissioner tools (Dec 21, 2026): pass commissioner role, hand off abandoned Gym to A.I. or new coach
  function passCommish(uid, name) {
    if (!isCommish() || !uid || uid === me.uid || !members()[uid]) return;
    LREF().child("meta").update({ commish: uid, commishName: name }).then(function () {
      ui.confirm = null; ui.handoff = null;
      flash(name + " is now the commissioner.", "ok");
    }).catch(function () { flash("Couldn't pass the commissioner role. Check that rules are up to date.", "err"); });
  }
  function handoffToAi(tid) {
    if (!isCommish() || meta().status === "lobby") return;
    var g = gymByTid(tid), p = {};
    if (g.uid && g.uid !== me.uid) { p["members/" + g.uid] = null; p["seats/" + tid] = null; }
    if (openSeats()[tid]) p["openSeats/" + tid] = null;
    p["bots/" + tid] = { name: g.gym || ("Gym " + tid), coach: "A.I. Coach", style: "balanced", ai: true };
    LREF().update(p).then(function () {
      ui.handoff = null;
      flash((g.gym || tid) + " is now an A.I. Gym.", "ok");
    }).catch(function () { flash("Couldn't hand off to an A.I. Gym. Check that rules are up to date.", "err"); });
  }
  function handoffToNewCoach(tid) {
    if (!isCommish() || meta().status === "lobby") return;
    var g = gymByTid(tid), p = {};
    if (g.uid && g.uid !== me.uid) { p["members/" + g.uid] = null; p["seats/" + tid] = null; }
    if (bots()[tid]) p["bots/" + tid] = null;
    p["openSeats/" + tid] = { gym: g.gym || ("Gym " + tid), prevCoach: g.name || "", openedAt: sv() };
    LREF().update(p).then(function () {
      ui.handoff = null;
      flash((g.gym || tid) + " is open for a new coach. Share the league link so they can claim it.", "ok");
    }).catch(function () { flash("Couldn't open that Gym for a new coach. Check that rules are up to date.", "err"); });
  }
  function claimOpenSeat(tid) {
    if (!me || myMember() || !openSeats()[tid]) return;
    var o = openSeats()[tid];
    setStatus("dy-join-status", "Claiming Gym\u2026");
    findFreeSlot(me.uid).then(function (slot) {
      if (!slot) throw new Error("slots");
      var p = {};
      p["dynasty/" + L.code + "/seats/" + tid] = me.uid;
      p["dynasty/" + L.code + "/members/" + me.uid] = { name: me.name, gym: o.gym || ("Gym " + tid), seat: tid, joinedAt: sv(), slot: slot };
      p["dynasty/" + L.code + "/openSeats/" + tid] = null;
      p["userDynasty/" + me.uid + "/" + slot] = L.code;
      return rdb.ref().update(p);
    }).then(function () {
      flash("You claimed " + (o.gym || tid) + "!", "ok");
      ui.tab = "gym"; render();
    }).catch(function (err) {
      setStatus("dy-join-status", err && err.message === "slots" ? "You're already in " + MAX_SLOTS + " dynasty leagues (the max)." : "Couldn't claim that Gym. Someone else may have claimed it.", "err");
    });
  }

  // ---------- events
  function setTab(tab, keepScroll) { var fa = document.activeElement; if (fa && fa.id === "dy-ch-input") fa.blur(); ui.tab = tab; ui.confirm = null; ui.swapFor = null; ui.trAcc = null; ui.trVeto = null; try { var u = new URL(location.href); u.searchParams.delete("tab"); history.replaceState(null, "", u.pathname + u.search + "#" + tab); } catch (e) {} CH.open = null; CH.confirm = null; render(); if (tab === "chat") { chatToBottom(); chatMarkRead(); chatBadge(); } else if (!keepScroll) window.scrollTo(0, 0); }
  app.addEventListener("click", function (e) {
    var tb = e.target.closest("[data-tab]");
    if (tb) { setTab(tb.getAttribute("data-tab")); return; }
    var b = e.target.closest("[data-act]");
    if (!b) return;
    if (e.target.closest("a[href]") && e.target.closest(".dy-cm-text")) return; // a link inside a chat message just opens
    if (/^ch-/.test(b.getAttribute("data-act")) && chatClick(b.getAttribute("data-act"), b)) return;
    // A tapped button should behave like it took focus (Enter-key and scripted clicks leave the input focused,
    // which would otherwise hold back re-renders).
    var fi = focusedInput(); if (fi && fi.id !== "fa-q" && fi.id !== "df-q" && fi.id !== "dq-q") fi.blur();
    var act = b.getAttribute("data-act"), fid = b.getAttribute("data-fid");
    if (accountAction(act)) return;
    if (/^lk-/.test(act) && lookClick(act, b)) return;
    if (act === "pz-save") return savePrize();
    if (act === "pz-undo") { ui.pz = null; render(true); return; }
    if (act === "prize-go") { ui.stView = "table"; setTab("standings"); return; }
    if (act === "dy-manage") return openDynastyManage(b);
    if (act === "create-league") return createLeague();
    if (act === "create-ai") return createAiLeague();
    if (act === "ai-inc") return setAiGyms(aiTarget() + 1);
    if (act === "ai-dec") return setAiGyms(aiTarget() - 1);
    if (act === "goto-code") { var c = ($("dy-code").value || "").trim().toUpperCase(); if (!CODE_RE.test(c)) return setStatus("dy-code-status", "Codes are 6 letters/numbers.", "err"); location.href = leagueUrl(c); return; }
    if (act === "join") return joinLeague();
    if (act === "leave") { if (confirm("Leave this league?")) leaveLeague(); return; }
    if (act === "kick") { if (!confirm("Remove this coach?")) return; var p = {}; p["members/" + b.getAttribute("data-uid")] = null; p["seats/" + b.getAttribute("data-tid")] = null; p["kicked/" + b.getAttribute("data-uid")] = true; p["looks/" + b.getAttribute("data-tid")] = null; LREF().update(p).catch(function () { flash("Couldn't remove that coach.", "err"); }); return; }
    if (act === "pass-commish") { ui.confirm = "commish:" + b.getAttribute("data-uid"); ui.handoff = null; render(); return; }
    if (act === "pass-commish-yes") { passCommish(b.getAttribute("data-uid"), b.getAttribute("data-name")); return; }
    if (act === "handoff-open") { var ht = b.getAttribute("data-tid"); ui.handoff = ui.handoff === ht ? null : ht; ui.confirm = null; render(); return; }
    if (act === "handoff-close") { ui.handoff = null; render(); return; }
    if (act === "handoff-ai") { handoffToAi(b.getAttribute("data-tid")); return; }
    if (act === "handoff-new") { handoffToNewCoach(b.getAttribute("data-tid")); return; }
    if (act === "claim-seat") { claimOpenSeat(b.getAttribute("data-tid")); return; }
    if (act === "start") return startDraft(false);
    if (act === "al-enable") return enableAlerts();
    if (act === "al-off") { var ao = alertPrefs(); ao.on = false; saveAlertPrefs(ao); syncWake(); render(true); return; }
    if (act === "al-test") return testAlert();
    if (act === "al-ask") { if (HAS_NOTIF) { try { var rq2 = Notification.requestPermission(function () { render(true); }); if (rq2 && rq2.then) rq2.then(function () {}, function () {}); } catch (x) {} } return; }
    if (act === "cal-ics") { e.preventDefault(); return downloadIcs(); }
    if (act === "cal-g") { ALOG.push({ kind: "gcal", at: Date.now() }); return; }
    if (act === "sched-open") { if (ui.tab !== "draft") setTab("draft"); setTimeout(function () { var ed = $("dy-sched-edit"); if (ed) ed.scrollIntoView({ behavior: "smooth", block: "center" }); }, 30); return; }
    if (act === "sched-save") return saveSchedule();
    if (act === "sched-clear") { if (confirm("Clear the scheduled draft time?")) clearSchedule(); return; }
    if (act === "shuffle") return shuffleOrder();
    if (act === "copy") { var inp = $("dy-link"); var done = function () { setStatus("dy-copy-status", "Link copied.", "ok"); }; if (navigator.clipboard) navigator.clipboard.writeText(inp.value).then(done, function () { inp.select(); document.execCommand("copy"); done(); }); else { inp.select(); document.execCommand("copy"); done(); } return; }
    if (act === "share") { navigator.share({ title: meta().name + " \u00b7 Dynasty League", text: "Join my Garcia Report Dynasty League and claim a gym:", url: absLeagueUrl(L.code) }).catch(function () {}); return; }
    if (act === "st-view") { ui.stView = b.getAttribute("data-v") || "table"; try { var su = new URL(location.href); su.searchParams.delete("tab"); su.searchParams.delete("week"); history.replaceState(null, "", su.pathname + su.search + "#" + (ui.stView === "table" ? "standings" : ui.stView)); } catch (e2) {} if (ui.tab !== "standings") ui.tab = "standings"; render(); window.scrollTo(0, 0); return; }
    if (act === "rc-week") { var d0 = recapData(); var wi = parseInt(b.getAttribute("data-v"), 10); if (d0 && wi >= 0 && wi < d0.weeks.length) { ui.rcWeek = wi === d0.weeks.length - 1 ? null : wi; render(); } return; }
    if (act === "rc-share") { rcShare(); return; }
    if (act === "rc-copy") { rcCopy(rcText()); return; }
    if (act === "rc-all") { e.preventDefault(); ui.rcAll = !ui.rcAll; render(); return; }
    if (act === "open-gym") { var tid = b.getAttribute("data-tid"); ui.openGym = ui.openGym === tid ? null : tid; render(); return; }
    if (act === "view-gym") {
      var vtid = b.getAttribute("data-tid");
      ui.stView = "table"; ui.openGym = vtid;
      setTab("standings");
      setTimeout(function () { var el = document.querySelector(".dy-srow.open"); if (el) el.scrollIntoView({ behavior: "smooth", block: "center" }); }, 40);
      return;
    }
    if (act === "open-round") { var r = Number(b.getAttribute("data-r")); ui.openRound = ui.openRound === r ? 0 : r; render(); return; }
    if (act === "edit-gym") { ui.editGym = true; render(); var gi = $("dy-gym-name"); if (gi) gi.focus(); return; }
    if (act === "cancel-gym") { ui.editGym = false; render(); return; }
    if (act === "save-gym") { var nm = ($("dy-gym-name").value || "").trim(), er = gymNameError(nm); if (er) return setStatus("dy-gym-status", er, "err"); LREF().child("members/" + me.uid + "/gym").set(nm).then(function () { ui.editGym = false; if (document.activeElement) document.activeElement.blur(); render(); }).catch(function () { setStatus("dy-gym-status", "Couldn't save that name.", "err"); }); return; }
    if (act === "gym-sport") { ui.gymSport = b.getAttribute("data-v"); render(); return; }
    if (act === "gym-sort") { ui.gymSort = b.getAttribute("data-v") || "draft"; render(); return; }
    if (act === "fa-sport") { ui.faSport = b.getAttribute("data-v"); ui.faDiv = ""; ui.faLimit = FA_PAGE; render(); return; }
    if (act === "fa-soon") { ui.faSoon = !ui.faSoon; ui.faLimit = FA_PAGE; render(); return; }
    if (act === "fa-clear") { ui.faQ = ""; ui.faSport = "all"; ui.faDiv = ""; ui.faSoon = false; ui.faLimit = FA_PAGE; render(); return; }
    if (act === "df-sport") { ui.dfSport = b.getAttribute("data-v"); ui.dfDiv = ""; ui.dfLimit = DF_PAGE; render(); return; }
    if (act === "df-soon") { ui.dfSoon = !ui.dfSoon; ui.dfLimit = DF_PAGE; render(); return; }
    if (act === "df-clear") { ui.dfQ = ""; ui.dfSport = "all"; ui.dfDiv = ""; ui.dfSoon = false; ui.dfLimit = DF_PAGE; render(); return; }
    if (act === "df-feed") { ui.dfFeed = b.getAttribute("data-v") === "board" ? "board" : "latest"; render(true); return; }
    if (act === "q-collapse") { ui.qOpen = !ui.qOpen; render(true); return; }
    if (act === "fa-more") { ui.faLimit += FA_PAGE; refreshLists(); return; }
    if (act === "df-more") { ui.dfLimit += DF_PAGE; refreshLists(); return; }
    if (act === "cancel") { ui.confirm = null; refreshOrRender(); return; }
    if (act === "add" || act === "drop" || act === "pick") { ui.confirm = act + ":" + fid; refreshOrRender(); return; }
    if (act === "add-yes") { ui.confirm = null; addFighter(fid).then(function () { flash(fighter(fid).n + " joined your Gym.", "ok"); }).catch(function (err) { flash(err && err.message === "full" ? "Your Gym is full (" + D.MAX_ROSTER + "). Drop someone first." : "Couldn't add " + fighter(fid).n + ". He may have just been taken or locked.", "err"); }); return; }
    if (act === "drop-yes") { ui.confirm = null; dropFighter(fid).then(function () { flash(fighter(fid).n + " is now a free agent.", "ok"); }).catch(function () { flash("Couldn't drop " + fighter(fid).n + ". He may be locked for a fight.", "err"); }); return; }
    if (act === "swap") { ui.swapFor = fid; var sf = focusedInput(); if (sf) sf.blur(); render(true); return; } // a focused search box would otherwise swallow the sheet (phones keep it focused on a button tap)
    if (act === "swap-close") { ui.swapFor = null; render(); return; }
    if (act === "swap-yes") { var add = ui.swapFor; ui.swapFor = null; addFighter(add, fid).then(function () { flash("Swapped: + " + fighter(add).n + ", \u2212 " + fighter(fid).n + ".", "ok"); }).catch(function () { flash("Couldn't make that swap. Someone may be locked or already taken.", "err"); }); return; }
    if (act === "q-add") { qAdd(fid); return; }
    if (act === "q-del") { qRemove(fid); return; }
    if (act === "q-up") { qMove(fid, -1); return; }
    if (act === "q-down") { qMove(fid, 1); return; }
    if (act === "q-top") { qMoveTo(Q.list.indexOf(fid), 0); return; }
    if (act === "q-clean") { var gone = qList().filter(function (x) { return x.skip === "taken" || x.skip === "gone"; }).map(function (x) { return x.f.id; }); saveQueue(Q.list.filter(function (id) { return gone.indexOf(id) === -1; })); return; }
    if (act === "q-clear") { if (confirm("Clear your whole draft queue?")) saveQueue([]); return; }
    if (act === "q-all") { ui.qAll = !ui.qAll; render(true); return; }
    if (act === "dq-toggle") { ui.dqOpen = !ui.dqOpen; render(true); if (ui.dqOpen) setTimeout(function () { var a = $("dy-queue-add"); if (a) a.scrollIntoView({ behavior: "smooth", block: "start" }); }, 30); return; }
    if (act === "dq-sport") { ui.dqSport = b.getAttribute("data-v"); ui.dqDiv = ""; ui.dqLimit = DQ_PAGE; render(true); return; }
    if (act === "dq-clear") { ui.dqQ = ""; ui.dqSport = "all"; ui.dqDiv = ""; ui.dqLimit = DQ_PAGE; render(true); return; }
    if (act === "dq-more") { ui.dqLimit += DQ_PAGE; var dqm = $("dy-dq-list"); if (dqm) dqm.innerHTML = dqListHtml(); return; }
    if (act === "q-open") { ui.dqOpen = Q.list.length === 0 || ui.dqOpen; setTab("draft"); setTimeout(function () { var qc = $("dy-queue"); if (qc) qc.scrollIntoView({ behavior: "smooth", block: "start" }); }, 40); return; }
    if (/^tr-/.test(act) && tradeClick(act, b)) return;
    if (act === "pick-yes") { ui.confirm = null; pending = true; pickFighter(fid, false).then(function () { pending = false; }).catch(function () { pending = false; flash("That pick didn't go through. Try again.", "err"); }); return; }
  });
  function refreshOrRender() { if ($("dy-fa-list") || $("dy-draft-list") || $("dy-dq-list")) { if (ui.tab === "gym") render(); else refreshLists(); } else render(); }
  app.addEventListener("input", function (e) {
    if (lookInput(e)) return;
    if (pzInput(e)) return;
    if (e.target.id === "dy-tr-msg" && ui.tr) { ui.tr.msg = e.target.value.slice(0, 140); return; }
    if (e.target.id === "fa-q") { ui.faQ = e.target.value; ui.faLimit = FA_PAGE; refreshLists(); }
    if (e.target.id === "df-q") { ui.dfQ = e.target.value; ui.dfLimit = DF_PAGE; refreshLists(); }
    if (e.target.id === "dq-q") { ui.dqQ = e.target.value; ui.dqLimit = DQ_PAGE; var dql = $("dy-dq-list"); if (dql) dql.innerHTML = dqListHtml(); }
  });
  app.addEventListener("change", function (e) {
    var id = e.target.id;
    if (id === "dy-lk-pc" || id === "dy-lk-sc") { lookInput(e); refreshLook(true); return; }
    if (id === "dy-pz-on") { pzInput(e); return; }
    if (id === "fa-div") { ui.faDiv = e.target.value; ui.faLimit = FA_PAGE; e.target.blur(); render(); }
    if (id === "df-div") { ui.dfDiv = e.target.value; ui.dfLimit = DF_PAGE; e.target.blur(); render(); }
    if (id === "dq-div") { ui.dqDiv = e.target.value; ui.dqLimit = DQ_PAGE; e.target.blur(); render(true); }
    if (id === "dy-automine") { try { localStorage.setItem("tgrDynAuto:" + L.code, e.target.checked ? "1" : "0"); } catch (x) {} alertCheck(); }
    var alk = e.target.getAttribute && e.target.getAttribute("data-al");
    if (alk) {
      var ap = alertPrefs(); ap[alk] = !!e.target.checked; saveAlertPrefs(ap);
      if (alk === "sound" && ap.sound) { unlockAudio(); playTone("test"); }
      if (alk === "vibe" && ap.vibe) buzz("test");
      if (alk === "notify" && ap.notify && HAS_NOTIF && Notification.permission === "default") { try { var rq = Notification.requestPermission(function () { render(true); }); if (rq && rq.then) rq.then(function () {}, function () {}); } catch (x) {} }
      syncWake();
    }
    if (id === "dy-set-trw" && isCommish()) { e.target.blur(); LREF().child("meta/trw").set(Number(e.target.value)).then(function () { flash("Trade review window saved.", "ok"); }).catch(function () { flash("Couldn't change that setting.", "err"); }); }
    if (id === "dy-set-clock" && isCommish()) { e.target.blur(); LREF().child("meta/clock").set(Number(e.target.value)).catch(function () { flash("Couldn't change that setting.", "err"); }); }
  });
  app.addEventListener("keydown", function (e) {
    if (e.key !== "Enter") return;
    var map = { "dy-uname": "uname", "dy-pin": joinStep === "create" ? null : "signin", "dy-pin2": "create", "dy-code": "goto-code", "dy-join-gym": "join", "dy-ai-gym": "create-ai", "dy-lk-name": "lk-save", "dy-lk-mono": "lk-save" };
    var act = map[e.target.id]; if (!act) return;
    e.preventDefault();
    var btn = app.querySelector('[data-act="' + act + '"]'); if (btn) btn.click();
  });
  app.addEventListener("focusout", function () { if (render._dirty) { render._dirty = false; setTimeout(function () { if (!focusedInput()) render(); else render._dirty = true; }, 50); } });


  // ---------- League chat / trash talk (Dec 15, 2026). Data: dynastyChat/{CODE} (rules: dynasty-rules.js, coaches only).
  // The chat's DOM is built once and moved into #dy-chat-slot on every render, so the text being typed, the scroll spot and
  // the phone keyboard survive league updates. Messages are plain text (escaped; http(s) links are linkified safely).
  var CH = { uid: null, code: null, refs: [], msgs: {}, ready: false, hasMore: false, loadingOlder: false, readAt: 0, readLoaded: false, savedRead: 0,
    mutes: {}, sysk: {}, syskLoaded: false, el: null, open: null, confirm: null, reply: null, pillN: 0, lastSent: 0, sending: false,
    sysBusy: {}, sysSeen: {}, expanded: {}, beepAt: 0, flashId: null, err: "" };
  var CHATLOG = window.TGRDyChatLog = []; // what this page sent / posted (for tests and support)
  var CH_RX = {}; D.CHAT_REACTS.forEach(function (r) { CH_RX[r[0]] = r; });
  var CH_RECENT_DRAFT = 12 * 3600000, CH_RECENT_TRADE = 48 * 3600000, CH_RECENT_RECAP = 10 * 86400000;
  function chatOn() { return !!(MODE === "league" && me && L.code && myMember() && rdb); }
  function chP(p) { return "dynastyChat/" + L.code + (p ? "/" + p : ""); }
  function unwatchChat() {
    CH.refs.forEach(function (r) { try { r.off(); } catch (e) {} });
    CH.refs = []; CH.msgs = {}; CH.ready = false; CH.uid = null; CH.code = null; CH.readLoaded = false; CH.syskLoaded = false; CH.sysk = {}; CH.mutes = {}; CH.open = null; CH.reply = null; CH.confirm = null;
    chatRenderAll(); chatBadge();
  }
  function watchChat() {
    if (!chatOn()) { if (CH.uid) unwatchChat(); return; }
    if (CH.uid === me.uid && CH.code === L.code) return;
    if (CH.uid) unwatchChat();
    CH.uid = me.uid; CH.code = L.code;
    var q = rdb.ref(chP("m")).limitToLast(D.CHAT_PAGE); CH.refs.push(q);
    q.on("child_added", function (s) { chatPut(s.key, s.val(), true); }, function () { CH.err = "denied"; });
    q.on("child_changed", function (s) { chatPut(s.key, s.val(), false); });
    // child_removed also fires when a message just slides out of the newest-100 window, so check it's really gone
    q.on("child_removed", function (s) { var id = s.key; rdb.ref(chP("m/" + id)).once("value").then(function (x) { if (!x.exists()) { delete CH.msgs[id]; if (CH.open === id) CH.open = null; if (CH.reply === id) { CH.reply = null; chatRenderComposer(); } chatRenderList(); chatBadge(); } }, function () {}); });
    q.once("value").then(function (s) { CH.ready = true; CH.hasMore = s.numChildren() >= D.CHAT_PAGE; chatRenderList(); chatBadge(); if (ui.tab === "chat") { chatToBottom(); chatMarkRead(); } }, function () { CH.ready = true; chatRenderList(); });
    var rr = rdb.ref(chP("read/" + me.uid)); CH.refs.push(rr);
    rr.on("value", function (s) { CH.readAt = Math.max(Number(s.val()) || 0, CH.savedRead); CH.readLoaded = true; chatBadge(); }, function () {});
    var mr = rdb.ref(chP("mute")); CH.refs.push(mr);
    mr.on("value", function (s) { CH.mutes = s.val() || {}; chatRenderComposer(); chatRenderTop(); }, function () {});
    var kr = rdb.ref(chP("sysk")); CH.refs.push(kr);
    kr.on("value", function (s) { CH.sysk = s.val() || {}; CH.syskLoaded = true; chatSysTick(false); }, function () {});
  }
  function chatPut(id, v, added) {
    if (!v) return;
    var isNew = added && CH.ready && !CH.msgs[id];
    CH.msgs[id] = v;
    if (!CH.ready) return;
    var mine = v.u === me.uid && !v.s;
    if (isNew) {
      var atBottom = chatNearBottom(), here = ui.tab === "chat" && !document.hidden;
      chatRenderList();
      if (mine || (here && atBottom)) { chatToBottom(); if (here) chatMarkRead(); }
      else if (ui.tab === "chat") { CH.pillN++; chatPill(); }
      if (!mine && v.u !== me.uid) chatBeep(v);
    } else chatRenderList();
    chatBadge();
  }
  function chatSorted() { return Object.keys(CH.msgs).sort().map(function (k) { var m = CH.msgs[k]; return { id: k, m: m }; }); }
  function chatUnreadN() { if (!CH.ready || !CH.readLoaded) return 0; return D.chatUnread(chatSorted().map(function (x) { return x.m; }), CH.readAt, me && me.uid); }
  function chatMuteOf(uid) { var v = CH.mutes[uid]; return v && Number(v.until) > serverNow() ? Number(v.until) : 0; }
  function chatMuted() { return me ? chatMuteOf(me.uid) : 0; }
  function chatWho(m) {
    var mem = members()[m.u];
    if (mem && mem.seat) return { tid: mem.seat, gym: mem.gym || m.n || "Gym", live: true, commish: meta().commish === m.u };
    return { tid: m.t, gym: m.n || "Former coach", live: false, commish: false };
  }
  function chatCrest(w, size) { return w.live ? crest(w.tid, size, true) : D.crestSvg(D.defaultLook(w.gym, false), { size: size, mini: true, title: w.gym + " logo" }); }
  function chTime(ms) { try { return new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }); } catch (e) { return ""; } }
  function chDay(ms) {
    var d = new Date(ms), t = new Date(), y = new Date(t.getTime() - 86400000);
    var same = function (a, b) { return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate(); };
    if (same(d, t)) return "Today"; if (same(d, y)) return "Yesterday";
    try { return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }); } catch (e) { return ""; }
  }
  function chDayKey(ms) { var d = new Date(ms); return d.getFullYear() + "-" + d.getMonth() + "-" + d.getDate(); }
  // ---- system posts: built from league data (they carry no free text)
  function chNames(t, keys) { return keys.map(function (k) { return t[k]; }).filter(Boolean).map(function (f) { return fighter(f).n; }); }
  function chJoin(a) { return a.length < 2 ? a.join("") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1]; }
  function chatSysBody(id, m) {
    var dm = (draft() || {}).meta || {};
    if (m.s === "draft") {
      var n = list(dm.order).length || gymList().length;
      return { ic: "\uD83D\uDD14", text: "The draft is underway: " + plural(n, "Gym") + ", " + (Number(dm.rounds) || D.DRAFT_ROUNDS) + " rounds. Good luck, coaches.", extra: ui.tab === "draft" ? "" : '<button type="button" class="lg-link dy-cm-go" data-tab="draft">Go to the Draft</button>' };
    }
    if (m.s === "round") {
      var r = Number(m.d) || 0, per = dm.total && dm.rounds ? dm.total / dm.rounds : 0, log = list((draft() || {}).log), last = r === Number(dm.rounds);
      var picks = [], raw = (draft() || {}).log || {};
      for (var i = (r - 1) * per; per && i < r * per; i++) { var e = raw[i]; if (e && e.f) picks.push(e); }
      var open = !!CH.expanded[id];
      var extra = picks.length ? '<button type="button" class="lg-link dy-cm-more" data-act="ch-expand" data-id="' + esc(id) + '" aria-expanded="' + open + '">' + (open ? "Hide picks" : "Show " + plural(picks.length, "pick")) + "</button>" +
        (open ? '<ol class="dy-cm-picks">' + picks.map(function (e) { var g = gymByTid(e.t); return "<li>" + crest(e.t, 18, true) + '<span class="dy-cm-pg">' + esc(g.gym) + '</span><span class="dy-cm-pf">' + esc(fighter(e.f).n) + (e.auto ? ' <em class="dy-cm-auto">auto</em>' : "") + "</span></li>"; }).join("") + "</ol>" : "") : "";
      return { ic: last ? "\uD83C\uDFC1" : "\uD83D\uDCCB", text: "Round " + r + " is in." + (last ? " The draft is complete and free agency is open." : ""), extra: extra };
    }
    if (m.s === "trade") {
      var t = (LD().trades || {})[m.d];
      if (!t) return { ic: "\u21C4", text: "A trade was settled.", extra: "" };
      var F = gymByTid(t.f).gym, T = gymByTid(t.t).gym, give = chNames(t, D.TRADE_KEYS.g), get = chNames(t, D.TRADE_KEYS.r);
      if (t.st === "done") return { ic: "\u21C4", text: "Trade done: " + F + " sends " + chJoin(give) + " to " + T + " for " + chJoin(get) + ".", extra: "" };
      if (t.st === "vetoed") return { ic: "\u26D4\uFE0F", text: "Trade vetoed by the commissioner: " + F + " and " + T + "." + (t.vr ? " Reason: " + t.vr : ""), extra: "" };
      return { ic: "\u26A0\uFE0F", text: "The trade between " + F + " and " + T + " didn't go through.", extra: "" };
    }
    if (m.s === "recap") {
      var rd = recapData(), w = rd ? rd.weeks.filter(function (x) { return x.key === m.d; })[0] : null;
      var txt = w ? w.label + " recap is in" + (w.topGym ? ": " + w.topGym.gym + " led the way with " + RC.signed(w.topGym.pts) + " points." : ".") : "A new weekly recap is in.";
      return { ic: "\uD83D\uDCF0", text: txt, extra: w ? '<button type="button" class="lg-link dy-cm-go" data-act="ch-recap" data-w="' + (w.index - 1) + '">Read the recap</button>' : "" };
    }
    return { ic: "\u2139\uFE0F", text: "League update.", extra: "" };
  }
  function chatSnippet(m) { return m.s ? chatSysBody("", m).text : m.x || ""; }
  function chatMsgHtml(x, prev) {
    var id = x.id, m = x.m;
    if (m.s) { var b = chatSysBody(id, m); return '<li class="dy-cm-sys" data-id="' + esc(id) + '"><div class="dy-cm-sysb"' + (isCommish() ? ' data-act="ch-open" data-id="' + esc(id) + '" role="button" tabindex="0"' : "") + '><span class="dy-cm-sysic" aria-hidden="true">' + b.ic + '</span><span class="dy-cm-syst">' + esc(b.text) + '</span><time class="dy-cm-time">' + esc(chTime(m.at)) + "</time></div>" + (b.extra ? '<div class="dy-cm-sysx">' + b.extra + "</div>" : "") + (isCommish() && CH.open === id ? chatActsHtml(id, m) : "") + "</li>"; }
    var w = chatWho(m), mine = m.u === me.uid;
    var cont = prev && !prev.m.s && prev.m.u === m.u && m.at - prev.m.at < 5 * 60000 && chDayKey(m.at) === chDayKey(prev.m.at) && !m.rq;
    var rx = m.rx || {}, chips = D.CHAT_REACTS.map(function (r) { var who = rx[r[0]] || {}, n = Object.keys(who).length; if (!n) return ""; var me1 = !!who[me.uid];
      return '<button type="button" class="dy-rx' + (me1 ? " on" : "") + (r[0] === "ko" ? " dy-rx-ko" : "") + '" data-act="ch-rx" data-id="' + esc(id) + '" data-k="' + r[0] + '" aria-pressed="' + me1 + '" aria-label="' + r[2] + " " + n + '"><span class="dy-rx-i">' + r[1] + '</span><span class="dy-rx-n">' + n + "</span></button>"; }).join("");
    var q = m.rq ? '<button type="button" class="dy-cm-quote" data-act="ch-jump" data-id="' + esc(m.rp || "") + '"><strong>' + esc(m.rq.n || gymByTid(m.rq.t).gym) + "</strong><span>" + esc(m.rq.x) + "</span></button>" : "";
    return '<li class="dy-cm' + (mine ? " mine" : "") + (cont ? " cont" : "") + (CH.flashId === id ? " flash" : "") + (CH.open === id ? " open" : "") + '" data-id="' + esc(id) + '">' +
      (cont ? "" : '<div class="dy-cm-head">' + chatCrest(w, 22) + '<strong class="dy-cm-gym">' + esc(w.gym) + "</strong>" + (w.commish ? '<span class="dy-cm-tag">Commish</span>' : "") + '<time class="dy-cm-time">' + esc(chTime(m.at)) + "</time></div>") +
      '<div class="dy-cm-bub" data-act="ch-open" data-id="' + esc(id) + '" role="button" tabindex="0" aria-label="Message from ' + esc(w.gym) + ', tap for reactions and reply">' + q + '<div class="dy-cm-text">' + D.chatHtml(m.x, esc) + "</div></div>" +
      (chips ? '<div class="dy-cm-rx">' + chips + "</div>" : "") + (CH.open === id ? chatActsHtml(id, m) : "") + "</li>";
  }
  function chatActsHtml(id, m) {
    if (m.s && !isCommish()) return "";
    var mine = m.u === me.uid, canDel = (mine && !m.s) || isCommish(), canMute = isCommish() && !m.s && !mine && members()[m.u] && !chatMuteOf(m.u), muted = !!chatMuted();
    if (CH.confirm && CH.confirm.id === id) {
      var mute = CH.confirm.k === "mute", w = chatWho(m);
      return '<div class="dy-cm-acts dy-cm-confirm"><span>' + (mute ? "Mute " + esc(w.gym) + " for 24 hours? They can still read the chat." : "Delete this message for everyone?") + '</span><button type="button" class="dy-btn dy-btn-red" data-act="' + (mute ? "ch-mute-yes" : "ch-del-yes") + '" data-id="' + esc(id) + '">' + (mute ? "Mute 24h" : "Delete") + '</button><button type="button" class="dy-btn dy-btn-ghost" data-act="ch-cancel">Cancel</button></div>';
    }
    if (m.s) return '<div class="dy-cm-acts dy-cm-acts-sys"><button type="button" class="lg-link dy-cm-a dy-neg" data-act="ch-del" data-id="' + esc(id) + '">Delete this update</button></div>';
    return '<div class="dy-cm-acts">' + (muted ? "" : '<div class="dy-cm-rxbar" role="group" aria-label="React">' + D.CHAT_REACTS.map(function (r) { var on = !!((m.rx || {})[r[0]] || {})[me.uid];
      return '<button type="button" class="dy-rxb' + (on ? " on" : "") + (r[0] === "ko" ? " dy-rx-ko" : "") + '" data-act="ch-rx" data-id="' + esc(id) + '" data-k="' + r[0] + '" aria-pressed="' + on + '" aria-label="' + r[2] + '">' + r[1] + "</button>"; }).join("") + "</div>") +
      '<div class="dy-cm-arow">' + (muted ? "" : '<button type="button" class="lg-link dy-cm-a" data-act="ch-reply" data-id="' + esc(id) + '">Reply</button>') +
      (canDel ? '<button type="button" class="lg-link dy-cm-a dy-neg" data-act="ch-del" data-id="' + esc(id) + '">Delete</button>' : "") +
      (canMute ? '<button type="button" class="lg-link dy-cm-a dy-neg" data-act="ch-mute" data-id="' + esc(id) + '">Mute 24h</button>' : "") + "</div></div>";
  }
  function chatListHtml() {
    if (!CH.ready) return '<li class="dy-ch-empty">Loading the chat\u2026</li>';
    var xs = chatSorted(), out = [], lastDay = "";
    if (!xs.length) return '<li class="dy-ch-empty dy-empty-art">' + emptyArt("\uD83D\uDCAC", "No messages yet.", "Start the trash talk. Only coaches in " + esc(meta().name || "this league") + " can read it.", chatMuted() ? "" : '<label for="dy-ch-input" class="dy-btn dy-btn-red dy-es-cta">Talk your trash</label>') + "</li>";
    if (!CH.hasMore) out.push('<li class="dy-ch-start">This is the start of ' + esc(meta().name || "the league") + "'s chat. Only the league's coaches can read it.</li>");
    xs.forEach(function (x, i) {
      var dk = chDayKey(x.m.at), sep = dk !== lastDay; lastDay = dk;
      if (sep) out.push('<li class="dy-ch-day"><span>' + esc(chDay(x.m.at)) + "</span></li>");
      out.push(chatMsgHtml(x, sep ? null : xs[i - 1]));
    });
    return out.join("");
  }
  function chatBuild() {
    var el = document.createElement("div");
    el.className = "dy-chat"; el.id = "dy-chat";
    el.innerHTML = '<div id="dy-ch-top"></div><div class="dy-ch-olderw" id="dy-ch-olderw"></div><ol class="dy-ch-list" id="dy-ch-list" aria-live="polite" aria-relevant="additions"></ol>' +
      '<div class="dy-ch-comp" id="dy-ch-comp"><button type="button" class="dy-ch-pill" id="dy-ch-pill" data-act="ch-pill" hidden></button><div id="dy-ch-state"></div>' +
      '<div class="dy-ch-row"><textarea id="dy-ch-input" rows="1" maxlength="' + D.CHAT_MAX + '" placeholder="Talk your trash\u2026" enterkeyhint="send" autocomplete="off" aria-label="Message the league"></textarea>' +
      '<button type="button" class="dy-ch-send" data-act="ch-send" aria-label="Send"><svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="currentColor" d="M3.4 20.4 21 12 3.4 3.6l-.01 6.53L15 12 3.39 13.87z"/></svg></button></div>' +
      '<div class="dy-ch-meta"><span id="dy-ch-status" class="dy-ch-status" role="status"></span><span id="dy-ch-count" class="dy-ch-count"></span></div></div>';
    CH.el = el;
    return el;
  }
  function chatRenderAll() { if (!CH.el) return; chatRenderTop(); chatRenderList(); chatRenderComposer(); }
  function chatRenderTop() {
    if (!CH.el) return;
    var top = CH.el.querySelector("#dy-ch-top"), h = "";
    if (isCommish()) {
      var mm = Object.keys(CH.mutes).filter(function (u) { return chatMuteOf(u) && members()[u]; });
      if (mm.length) h = '<div class="dy-ch-mutes"><strong>Muted:</strong> ' + mm.map(function (u) { var g = members()[u]; return '<span class="dy-ch-mu">' + crest(g.seat, 18, true) + esc(g.gym) + ' <span class="dy-fine">until ' + esc(chTime(chatMuteOf(u))) + '</span> <button type="button" class="lg-link" data-act="ch-unmute" data-uid="' + esc(u) + '">Unmute</button></span>'; }).join("") + "</div>";
    }
    top.innerHTML = h;
    var ow = CH.el.querySelector("#dy-ch-olderw");
    ow.innerHTML = CH.ready && CH.hasMore ? '<button type="button" class="lg-btn lg-btn-ghost dy-ch-older" data-act="ch-older"' + (CH.loadingOlder ? " disabled" : "") + ">" + (CH.loadingOlder ? "Loading\u2026" : "Load older messages") + "</button>" : "";
  }
  function chatRenderList() {
    if (!CH.el) return;
    var ul = CH.el.querySelector("#dy-ch-list");
    ul.innerHTML = chatListHtml();
    chatRenderTop();
  }
  function chatRenderComposer() {
    if (!CH.el) return;
    var st = CH.el.querySelector("#dy-ch-state"), ta = CH.el.querySelector("#dy-ch-input"), send = CH.el.querySelector(".dy-ch-send"), mu = chatMuted(), h = "";
    if (mu) h = '<p class="dy-ch-muted">The commissioner muted you until ' + esc(chTime(mu)) + (new Date(mu).getDate() !== new Date().getDate() ? " tomorrow" : "") + ". You can still read along.</p>";
    else if (CH.reply && CH.msgs[CH.reply]) { var r = CH.msgs[CH.reply], w = r.s ? { gym: "League update" } : chatWho(r);
      h = '<div class="dy-ch-reply"><div><span class="dy-fine">Replying to</span> <strong>' + esc(w.gym) + "</strong><span class=\"dy-ch-rq\">" + esc(D.chatQuote(chatSnippet(r))) + '</span></div><button type="button" class="dy-ch-x" data-act="ch-reply-x" aria-label="Cancel reply">\u00D7</button></div>'; }
    st.innerHTML = h;
    ta.disabled = !!mu; send.disabled = !!mu;
    ta.placeholder = mu ? "You're muted for now" : CH.reply ? "Write your reply\u2026" : "Talk your trash\u2026";
  }
  function chatPill() { if (!CH.el) return; var p = CH.el.querySelector("#dy-ch-pill"); if (!p) return; if (CH.pillN > 0) { p.hidden = false; p.textContent = "\u2193 " + CH.pillN + " new message" + (CH.pillN === 1 ? "" : "s"); } else p.hidden = true; }
  function chatStatus(text, kind) { if (!CH.el) return; var s = CH.el.querySelector("#dy-ch-status"); s.textContent = text || ""; s.className = "dy-ch-status" + (kind ? " dy-ch-status-" + kind : ""); clearTimeout(chatStatus._t); if (text) chatStatus._t = setTimeout(function () { s.textContent = ""; }, 5000); }
  function chatCount() { if (!CH.el) return; var ta = CH.el.querySelector("#dy-ch-input"), c = CH.el.querySelector("#dy-ch-count"), n = ta.value.length; c.textContent = n >= D.CHAT_MAX - 100 ? n + "/" + D.CHAT_MAX : ""; c.className = "dy-ch-count" + (n >= D.CHAT_MAX ? " full" : ""); }
  function chatAutosize() { if (!CH.el) return; var ta = CH.el.querySelector("#dy-ch-input"); ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 132) + "px"; }
  function chatMount(slot) {
    if (!chatOn()) { slot.innerHTML = '<div class="dy-card"><h2 class="dy-h2">League chat</h2><p class="dy-fine">Only this league\'s coaches can read and post in the chat.</p></div>'; return; }
    var el = CH.el || chatBuild();
    slot.appendChild(el);
    chatRenderAll(); chatPill(); chatCount(); chatAutosize();
  }
  /** jump without the site's smooth scrolling (html { scroll-behavior: smooth }) */
  function chScrollTo(y) { try { window.scrollTo({ top: y, behavior: "instant" }); } catch (e) { window.scrollTo(0, y); } }
  function chatNearBottom() { var d = document.documentElement; return window.innerHeight + window.scrollY >= d.scrollHeight - 160; }
  function chatToBottom() { if (ui.tab !== "chat") return; var go = function () { try { window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }); } catch (e) { window.scrollTo(0, document.documentElement.scrollHeight); } }; go(); requestAnimationFrame(go); CH.pillN = 0; chatPill(); }
  var chatReadT = null;
  function chatMarkRead() {
    if (!chatOn() || !CH.ready || ui.tab !== "chat" || document.hidden) return;
    var xs = chatSorted(), newest = 0; xs.forEach(function (x) { var a = Number(x.m.at) || 0; if (a > newest) newest = a; });
    if (!newest || newest <= CH.readAt) { chatBadge(); return; }
    CH.readAt = newest; chatBadge();
    clearTimeout(chatReadT);
    chatReadT = setTimeout(function () { if (CH.readAt <= CH.savedRead) return; var v = Math.min(CH.readAt, serverNow() + 4000); CH.savedRead = v; rdb.ref(chP("read/" + me.uid)).set(v).catch(function () { CH.savedRead = 0; }); }, 700);
  }
  function chatBadge() {
    var b = document.querySelector('.dy-tab[data-tab="chat"]'); if (!b) return;
    var n = ui.tab === "chat" && !document.hidden ? 0 : chatUnreadN(), old = b.querySelector(".dy-badge");
    if (!n) { if (old) old.remove(); return; }
    var txt = n > 99 ? "99+" : String(n);
    if (!old) { old = document.createElement("span"); old.className = "dy-badge dy-badge-n"; b.appendChild(old); }
    old.textContent = txt; old.setAttribute("aria-label", n + " unread");
  }
  function chatBadgeHtml() { var n = ui.tab === "chat" ? 0 : chatUnreadN(); return n ? '<span class="dy-badge dy-badge-n" aria-label="' + n + ' unread">' + (n > 99 ? "99+" : n) + "</span>" : ""; }
  // a soft sound (and a notification if the page is hidden) for new messages, through the "Enable draft alerts" settings
  function chatBeep(m) {
    var p = alertPrefs(); if (!p.on || !p.chat) return;
    var away = document.hidden || ui.tab !== "chat"; if (!away) return;
    var now = Date.now(); if (now - CH.beepAt < 8000) return; CH.beepAt = now;
    if (p.sound) playTone("chat");
    if (p.notify && document.hidden && notifState() === "granted") {
      var w = m.s ? { gym: meta().name || "League" } : chatWho(m);
      var opt = { body: D.chatQuote(chatSnippet(m)), tag: "tgr-dy-chat-" + L.code, renotify: true, icon: "/assets/icon-192.png", badge: "/assets/favicon.png", data: { url: absLeagueUrl(L.code) + "#chat" } };
      var title = (m.s ? "" : w.gym + " in ") + (meta().name || "Dynasty") + " chat";
      var viaPage = function () { try { var n = new Notification(title, opt); n.onclick = function () { window.focus(); setTab("chat"); n.close(); }; } catch (e) {} };
      if ("serviceWorker" in navigator) navigator.serviceWorker.getRegistration().then(function (reg) { if (reg && reg.showNotification) return reg.showNotification(title, opt); viaPage(); }).catch(viaPage); else viaPage();
    }
    ALOG.push({ kind: "chat", at: now, hidden: document.hidden, sound: !!p.sound });
  }
  function chatSend() {
    if (!chatOn() || !CH.el) return;
    var ta = CH.el.querySelector("#dy-ch-input"), x = D.chatClean(ta.value);
    if (!x) { ta.value = ""; chatAutosize(); return; }
    if (chatMuted()) { chatStatus("You're muted right now.", "err"); return; }
    if (CH.sending) return;
    var waitMs = CH.lastSent + D.CHAT_GAP_MS + 250 - serverNow();
    if (waitMs > 0) { chatStatus("One message every 2 seconds. Sending\u2026"); clearTimeout(chatSend._t); chatSend._t = setTimeout(chatSend, waitMs); return; }
    var mm = myMember(), id = rdb.ref(chP("m")).push().key, msg = { u: me.uid, t: mm.seat, n: String(mm.gym || "Gym").slice(0, 40), x: x, at: sv() }, p = {};
    var rp = CH.reply && CH.msgs[CH.reply] ? CH.reply : null;
    if (rp) { var r = CH.msgs[rp], rw = r.s ? { gym: "League update", tid: r.t } : chatWho(r); msg.rp = rp; msg.rq = { t: r.t, n: String(rw.gym).slice(0, 40), x: D.chatQuote(chatSnippet(r)) || "\u2026" }; }
    p[chP("m/" + id)] = msg; p[chP("last/" + me.uid)] = sv();
    CH.sending = true; CH.lastSent = serverNow();
    var keep = ta.value; ta.value = ""; chatAutosize(); chatCount(); CH.reply = null; chatRenderComposer();
    rdb.ref().update(p).then(function () { CHATLOG.push({ act: "send", id: id, at: Date.now() }); chatStatus(""); }, function () {
      if (!ta.value) { ta.value = keep; chatAutosize(); chatCount(); }
      chatStatus(chatMuted() ? "You're muted right now." : "Didn't send. Wait a second and try again.", "err");
      CHATLOG.push({ act: "send-fail", id: id, at: Date.now() });
    }).then(function () { CH.sending = false; });
    chatToBottom();
  }
  function chatToggleRx(id, k) {
    var m = CH.msgs[id]; if (!m || !CH_RX[k] || chatMuted()) return;
    var on = !!((m.rx || {})[k] || {})[me.uid];
    rdb.ref(chP("m/" + id + "/rx/" + k + "/" + me.uid)).set(on ? null : true).then(function () { CHATLOG.push({ act: on ? "unreact" : "react", id: id, k: k }); }, function () { chatStatus("Couldn't react right now.", "err"); });
  }
  function chatOlder() {
    var xs = chatSorted(); if (!xs.length || CH.loadingOlder) return;
    CH.loadingOlder = true; chatRenderTop();
    var h0 = document.documentElement.scrollHeight, y0 = window.scrollY;
    rdb.ref(chP("m")).orderByKey().endBefore(xs[0].id).limitToLast(D.CHAT_PAGE).once("value").then(function (s) {
      var n = 0; s.forEach(function (c) { if (!CH.msgs[c.key]) { CH.msgs[c.key] = c.val(); n++; } });
      CH.hasMore = s.numChildren() >= D.CHAT_PAGE; CH.loadingOlder = false;
      chatRenderList();
      chScrollTo(y0 + (document.documentElement.scrollHeight - h0));
    }, function () { CH.loadingOlder = false; chatRenderTop(); chatStatus("Couldn't load older messages.", "err"); });
  }
  function chatJump(id) {
    var li = CH.el && CH.el.querySelector('li[data-id="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]');
    if (!li) { chatStatus("That message is older than what's loaded. Tap \u201cLoad older messages\u201d at the top."); return; }
    CH.flashId = id; li.classList.add("flash"); li.scrollIntoView({ block: "center", behavior: "smooth" });
    setTimeout(function () { CH.flashId = null; li.classList.remove("flash"); }, 1600);
  }
  /** chat taps: returns true when handled (runs before the generic blur so the keyboard stays up on Send) */
  function chatClick(act, b) {
    var id = b.getAttribute("data-id");
    if (act === "ch-send") { chatSend(); return true; }
    if (act === "ch-open") { if (window.getSelection && String(window.getSelection()).length) return true; CH.open = CH.open === id ? null : id; CH.confirm = null; chatRenderList(); return true; }
    if (act === "ch-rx") { chatToggleRx(id, b.getAttribute("data-k")); CH.open = null; chatRenderList(); return true; }
    if (act === "ch-reply") { CH.reply = id; CH.open = null; chatRenderList(); chatRenderComposer(); var ta = CH.el.querySelector("#dy-ch-input"); try { ta.focus(); } catch (e) {} return true; }
    if (act === "ch-reply-x") { CH.reply = null; chatRenderComposer(); return true; }
    if (act === "ch-del") { CH.confirm = { id: id, k: "del" }; CH.open = id; chatRenderList(); return true; }
    if (act === "ch-mute") { CH.confirm = { id: id, k: "mute" }; CH.open = id; chatRenderList(); return true; }
    if (act === "ch-cancel") { CH.confirm = null; CH.open = null; chatRenderList(); return true; }
    if (act === "ch-del-yes") { CH.confirm = null; CH.open = null; rdb.ref(chP("m/" + id)).remove().then(function () { CHATLOG.push({ act: "delete", id: id }); chatStatus("Message deleted."); }, function () { chatStatus("Couldn't delete that message.", "err"); }); chatRenderList(); return true; }
    if (act === "ch-mute-yes") {
      var m = CH.msgs[id]; CH.confirm = null; CH.open = null; chatRenderList();
      if (!m || !isCommish()) return true;
      var g = chatWho(m).gym;
      rdb.ref(chP("mute/" + m.u)).set({ until: serverNow() + D.CHAT_MUTE_MS, by: me.uid }).then(function () { CHATLOG.push({ act: "mute", uid: m.u }); chatStatus(g + " is muted for 24 hours."); }, function () { chatStatus("Couldn't mute right now.", "err"); });
      return true;
    }
    if (act === "ch-unmute") { var u = b.getAttribute("data-uid"); rdb.ref(chP("mute/" + u)).remove().then(function () { CHATLOG.push({ act: "unmute", uid: u }); chatStatus("Unmuted."); }, function () { chatStatus("Couldn't unmute right now.", "err"); }); return true; }
    if (act === "ch-older") { chatOlder(); return true; }
    if (act === "ch-pill") { chatToBottom(); chatMarkRead(); return true; }
    if (act === "ch-jump") { if (id) chatJump(id); return true; }
    if (act === "ch-expand") { CH.expanded[id] = !CH.expanded[id]; chatRenderList(); return true; }
    if (act === "ch-recap") { ui.stView = "recap"; ui.rcWeek = Number(b.getAttribute("data-w")) || 0; setTab("standings"); return true; }
    return false;
  }
  // ---- system posts. The page that does the thing (starts the draft, makes the last pick of a round, processes or vetoes a
  // trade) posts right away; any other coach's open page backs it up a few seconds later. sysk/{event} makes it exactly once.
  function chatDueEvents() {
    var out = [], now = serverNow(), dr = draft(), dm = dr && dr.meta;
    if (dm && dm.order && meta().status !== "lobby") {
      if (Number(dm.startedAt) && now - Number(dm.startedAt) < CH_RECENT_DRAFT) out.push({ e: "draft", s: "draft", d: 0 });
      var per = dm.total && dm.rounds ? dm.total / dm.rounds : 0, done = per ? Math.floor((Number(dm.pickIndex) || 0) / per) : 0, raw = dr.log || {};
      for (var r = 1; r <= done && r <= dm.rounds; r++) { var e = raw[r * per - 1]; if (e && Number(e.ts) && now - Number(e.ts) < CH_RECENT_DRAFT) out.push({ e: "r" + r, s: "round", d: r }); }
    }
    var tr = LD().trades || {};
    Object.keys(tr).forEach(function (id) { var t = tr[id]; if (t && /^(done|vetoed|failed)$/.test(t.st) && Number(t.xa) && now - Number(t.xa) < CH_RECENT_TRADE && /^[A-Za-z0-9_-]{1,38}$/.test(id)) out.push({ e: "tr" + id, s: "trade", d: id }); });
    if (meta().status === "season" && LD().scoredCards) {
      var rd = recapData(), w = rd && rd.latest;
      if (w && /^20\d\d-[01]\d-[0-3]\d$/.test(w.key)) {
        var cards = (LD().scoredCards || {})[SEASON.season] || {}, newest = 0;
        Object.keys(cards).forEach(function (k) { var c = cards[k] || {}, a = Number(c.at) || Date.parse(String(c.date || "") + "T12:00:00Z") || 0; if (a > newest) newest = a; });
        if (newest && now - newest < CH_RECENT_RECAP) out.push({ e: "wk" + w.key, s: "recap", d: w.key });
      }
    }
    return out;
  }
  function chatSysTick(mine) {
    if (!chatOn() || !CH.syskLoaded || !poolReady) return;
    var evs; try { evs = chatDueEvents(); } catch (e) { return; }
    var now = Date.now();
    evs.forEach(function (x) {
      if (CH.sysk[x.e] || CH.sysBusy[x.e]) return;
      if (!CH.sysSeen[x.e]) CH.sysSeen[x.e] = now;
      if (!mine && now - CH.sysSeen[x.e] < 2500 + JITTER) return;
      var mm = myMember(), id = rdb.ref(chP("m")).push().key, p = {};
      p[chP("m/" + id)] = { u: me.uid, t: mm.seat, n: String(mm.gym || "Gym").slice(0, 40), at: sv(), s: x.s, d: x.d, e: x.e };
      p[chP("sysk/" + x.e)] = id;
      CH.sysBusy[x.e] = true;
      rdb.ref().update(p).then(function () { CHATLOG.push({ act: "sys", e: x.e, at: Date.now() }); }, function () { setTimeout(function () { delete CH.sysBusy[x.e]; }, 8000 + JITTER); });
    });
  }
  setInterval(function () { if (MODE === "league" && L.data) chatSysTick(false); }, 4000);
  // the phone keyboard: while typing, hide the tab bar and keep the composer just above the keyboard (iPhone visualViewport)
  function chatKb() {
    var vv = window.visualViewport, typing = document.body.classList.contains("dy-ch-typing");
    var kb = typing && vv ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0;
    document.documentElement.style.setProperty("--dy-kb", kb + "px");
  }
  if (window.visualViewport) { window.visualViewport.addEventListener("resize", chatKb); window.visualViewport.addEventListener("scroll", chatKb); }
  app.addEventListener("focusin", function (e) { if (e.target && e.target.id === "dy-ch-input") { var bottom = chatNearBottom(); document.body.classList.add("dy-ch-typing"); chatKb(); if (bottom) setTimeout(chatToBottom, 320); } });
  app.addEventListener("focusout", function (e) { if (e.target && e.target.id === "dy-ch-input") { document.body.classList.remove("dy-ch-typing"); chatKb(); } });
  // keep the keyboard up when Send is tapped
  app.addEventListener("mousedown", function (e) { if (e.target.closest && e.target.closest('[data-act="ch-send"]')) e.preventDefault(); });
  app.addEventListener("keydown", function (e) {
    if (e.target && e.target.id === "dy-ch-input" && e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); chatSend(); }
  });
  app.addEventListener("input", function (e) { if (e.target && e.target.id === "dy-ch-input") { chatAutosize(); chatCount(); } });
  window.addEventListener("scroll", function () { if (ui.tab !== "chat" || !CH.el) return; if (chatNearBottom()) { if (CH.pillN) { CH.pillN = 0; chatPill(); } chatMarkRead(); } }, { passive: true });
  document.addEventListener("visibilitychange", function () { if (!document.hidden && ui.tab === "chat" && chatNearBottom()) chatMarkRead(); chatBadge(); });

  // ---------- boot
  function afterAuth() {
    if (MODE === "hub") {
      if (myLeaguesShown && (!me || me.uid !== myLeaguesShown)) { myLeagues = null; }
      myLeaguesShown = null;
      render();
      loadMyLeagues().then(function () {
        if (me && myLeagues && myLeagues.length) writeMyLeaguesCache(me.uid, myLeagues);
        if (me && myLeagues && !myLeagues.length) { try { localStorage.removeItem(MYL_KEY + me.uid); } catch (e) {} }
        myLeaguesShown = null;
        render();
      });
      return;
    }
    watchQueue();
    watchTrades();
    watchChat();
    render(true);
  }
  if (MODE === "league") {
    var code = (new URLSearchParams(location.search).get("code") || "").trim().toUpperCase();
    L.code = code;
    if (!CODE_RE.test(code)) { L.loaded = true; L.data = null; }
  }
  showEarlyRememberedLeagues();
  render();
  if (MODE === "hub") loadPool(); // hub doesn't show fighters; don't wait for pool.json before Firebase starts
  (MODE === "hub" ? ensureSdk() : Promise.all([ensureSdk(), loadPool()])).then(function () {
    initFirebase();
    watchAuth(afterAuth, showRememberedLeagues);
    if (MODE === "league" && CODE_RE.test(L.code)) {
      LREF().on("value", function (s) {
        var was = L.data && L.data.meta ? L.data.meta.status : null;
        L.data = s.val(); L.loaded = true;
        if (was === "lobby" && L.data && L.data.meta && L.data.meta.status === "drafting") ui.tab = "draft";
        render();
        try { alertCheck(); } catch (e) {}
        try { watchChat(); chatSysTick(false); } catch (e) {}
      }, function () { L.loaded = true; L.data = null; render(); });
      rdb.ref("dynastyLocks").on("value", function (s) { LOCKS = s.val() || {}; render(); });
    }
    setInterval(tick, 500);
  }).catch(function () { app.innerHTML = '<p class="lg-muted">Couldn\'t load the Dynasty League. Check your connection and refresh.</p>'; });

  // ---------- Floating Jump-to-Top button on phones (Dec 21, 2026)
  (function initTopBtn() {
    if (MODE !== "league") return;
    var btn = document.createElement("button");
    btn.type = "button";
    btn.id = "dy-top-btn";
    btn.className = "dy-top-btn";
    btn.setAttribute("aria-label", "Back to top");
    btn.textContent = "\u2191 Top";
    btn.addEventListener("click", function () { window.scrollTo({ top: 0, behavior: "smooth" }); });
    document.body.appendChild(btn);
    var sync = function () {
      var onList = ui.tab === "fa" || ui.tab === "draft" || ui.tab === "gym" || ui.tab === "standings" || ui.tab === "league";
      btn.classList.toggle("show", onList && window.scrollY > 500);
    };
    window.addEventListener("scroll", sync, { passive: true });
    window.addEventListener("hashchange", sync, { passive: true });
  })();
})();
