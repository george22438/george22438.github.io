/* The Garcia Report — self-serve Fantasy Leagues.
 * Pages: /fantasy/leagues/ (create / join / my leagues), /fantasy/league/?code=XXXXXX (one league),
 * and the "My leagues" strip on /fantasy/.
 * Accounts are the Pick'em username + 4-digit PIN (Firebase email/password under the hood,
 * pk-<username>@pickem.invalid). League data lives in the Realtime Database under leagues/<CODE>;
 * the security rules (pickem-backend/leagues/build-rules.js) are the real gate. The live draft
 * room is the same fantasy-draft.js used by the hand-run rooms, mounted in league mode. */
(function () {
  "use strict";
  var seedEl = document.getElementById("lg-seed");
  var app = document.getElementById("lg-app");
  if (!seedEl || !app) return;
  var SEED = JSON.parse(seedEl.textContent);
  var MODE = SEED.mode; // "leagues" | "league" | "hub" | "profile"
  var LS_NAME = "tgrPickemName";
  var NAME_RE = /^[A-Za-z0-9_]{3,20}$/;
  var TEAM_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/;
  var PIN_RE = /^\d{4}$/;
  var CODE_RE = /^[A-Z0-9]{6,10}$/;
  var CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  var MAX_SLOTS = 5;
  var MAX_PER_TEAM = 8;
  var PICK_SECONDS = 90;
  var COUNTDOWN_SECONDS = 90;
  var BLOCK = /(garciareport|thegarcia|tgrofficial|tgradmin|tgrstaff|[a4]dm[i1l]n|m[o0]d[e3]r[a4]t[o0]r|j[a4]k[e3]p[a4][uv][l1i]|f[u]+[c]?k|fvck|phuck|sh[i1]t|b[i1]tch|cunt|d[i1]ck|c[o0]cksuck|pussy|wh[o0]re|slut|twat|wank|[a4]ssh[o0]l|b[a4]st[a4]rd|p[o0]rn|p[e3]n[i1]s|v[a4]g[i1]n[a4]|n[a4]z[i1]|h[i1]tl[e3]r|n[i1]gg|n[i1]g[a4]|f[a4]gg|f[a4]g[o0]t|r[e3]t[a4]rd|k[i1]k[e3]|ch[i1]nk|w[e3]tb[a4]ck|b[e3][a4]n[e3]r|tr[a4]nny|dyk[e3]|sp[i1]ck|g[o0][o0]k|r[a4]gh[e3][a4]d|t[o0]w[e3]lh[e3][a4]d)/;
  var MAX_SOLO = 3; // active "Play vs AI" games per account (their own cap, separate from the 5 friend leagues)
  var BOT_NAMES = {
    favorites: ["Chalk Charlie", "Sure Thing Sid", "Favorite Frank", "Heavy Chalk Hank"],
    underdogs: ["Longshot Lou", "Upset Ursula", "Underdog Uma", "Plus Money Pete"],
    finisher: ["Finisher Fiona", "Knockout Kenny", "Lights Out Larry", "Highlight Reel Rita"],
    balanced: ["Balanced Bart", "Even Steven", "Ring Savvy Sue", "Cageside Casey"],
    grappler: ["Ground Game Gus", "Top Control Tony", "Grappling Greta", "Mat Work Marty"],
  };
  var BOT_BLURB = { favorites: "leans on the favorites", underdogs: "hunts underdogs for the boost", finisher: "chases finishers and strikers", grappler: "grinds out takedowns and control time", balanced: "mixes it up" };
  var SCR = window.TGRScoring; // shared scoring rules (league-scoring.js, loaded first)
  var DOG = { minLine: 100, firstBandMax: 299, firstBandMult: 1.1, stepStart: 300, stepSize: 200, stepStartMult: 1.5, stepIncrement: 0.5 };
  var DOG_SUMMARY = "If a drafted BetOnline underdog (plus-money) wins, that fighter's points are multiplied: +100 to +299 \u2192 1.1x \u00b7 +300 to +499 \u2192 1.5x \u00b7 +500 to +699 \u2192 2x \u00b7 then +0.5x per extra +200. Lines lock when your draft starts.";

  var fbApp, auth, rdb, fsdb;
  var me = null; // {uid, name}
  var authReady = false;
  var legacyNoPin = false;
  var joinStep = "name", joinName = "";

  // ---------- helpers
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function $(id) { return document.getElementById(id); }
  function setStatus(id, text, kind) {
    var s = $(id);
    if (!s) return;
    s.textContent = text || "";
    s.className = "lg-status" + (kind ? " lg-status-" + kind : "");
  }
  function folded(s) { return String(s || "").toLowerCase().replace(/[ _.\-]/g, ""); }
  // Owner-name allowlist (admin-written reserved/names/<folded> = uid). Only that signed-in account may use it.
  var RESERVED = {};
  function reservedForMe(s) { var u = RESERVED[folded(s)]; return !!(u && me && u === me.uid); }
  function nameBlocked(s) { return BLOCK.test(folded(s)) && !reservedForMe(s); }
  function loadReserved() {
    if (!rdb) return Promise.resolve();
    return rdb.ref("reserved/names").once("value").then(function (sn) { RESERVED = sn.val() || {}; }).catch(function () {});
  }
  function teamNameError(s, min, max) {
    s = String(s || "").trim();
    if (s.length < min || s.length > max) return "Use " + min + "\u2013" + max + " characters.";
    if (!TEAM_RE.test(s)) return "Letters, numbers, spaces, _ . - only (start with a letter or number).";
    if (nameBlocked(s)) return "That name isn't allowed. Try another one.";
    return "";
  }
  function fmtTime(ms) {
    try {
      return new Date(ms).toLocaleString("en-US", { timeZone: "America/Los_Angeles", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " PT";
    } catch (e) { return ""; }
  }
  function cardByKey(k) {
    for (var i = 0; i < (SEED.cards || []).length; i++) if (SEED.cards[i].key === k) return SEED.cards[i];
    return null;
  }
  // ---------- Sport (UFC | Boxing, Dec 9, 2026): one engine, a sport flag on each card and league (meta.sport).
  var SPORT_LS = "tgrFantasySport";
  var PICK_SPORT = (function () {
    var q = (location.search.match(/[?&]sport=(ufc|boxing)/) || [])[1];
    if (q) { try { localStorage.setItem(SPORT_LS, q); } catch (e) {} return q; }
    try { var v = localStorage.getItem(SPORT_LS); if (v === "ufc" || v === "boxing") return v; } catch (e) {}
    return "ufc";
  })();
  function sportOf(x) { return x && x.sport === "boxing" ? "boxing" : "ufc"; }
  function SX(sport) { return SCR.sport(sport === "boxing" ? "boxing" : "ufc"); }
  function sportName(sp) { return sp === "boxing" ? "boxing" : "UFC"; }
  function sportChip(sp) { return '<span class="lg-chip lg-chip-sport lg-sp-' + (sp === "boxing" ? "boxing" : "ufc") + '">' + (sp === "boxing" ? "\uD83E\uDD4A Boxing" : "UFC") + "</span>"; }
  function sportToggleHtml() {
    return '<div class="lg-sport" role="group" aria-label="Sport">' + ["ufc", "boxing"].map(function (sp) {
      var n = openCards(sp).length;
      return '<button type="button" class="lg-sport-btn' + (PICK_SPORT === sp ? " on" : "") + '" data-act="sport" data-sport="' + sp + '" aria-pressed="' + (PICK_SPORT === sp) + '">' +
        (sp === "boxing" ? "\uD83E\uDD4A Boxing" : "UFC") + "<small>" + (n ? n + " card" + (n === 1 ? "" : "s") + " open" : "No card open") + "</small></button>";
    }).join("") + "</div>";
  }
  function setSport(sp) {
    if (sp !== "ufc" && sp !== "boxing") return;
    PICK_SPORT = sp;
    try { localStorage.setItem(SPORT_LS, sp); } catch (e) {}
    delete SC_EDIT["lg-new-sc"]; delete SC_EDIT["lg-solo-sc"]; // the two sports have different scoring fields
    render();
  }
  function leagueUrl(code) { return "/fantasy/league/?code=" + encodeURIComponent(code); }
  function absLeagueUrl(code) { return location.origin + leagueUrl(code); }
  function underdogMult(line) {
    if (line == null) return 1;
    var n = Number(String(line).replace(/\u2212/g, "-").replace(/[^0-9+\-.]/g, ""));
    if (!isFinite(n) || n < DOG.minLine) return 1;
    if (n <= DOG.firstBandMax) return DOG.firstBandMult;
    return Math.round((DOG.stepStartMult + DOG.stepIncrement * Math.floor((n - DOG.stepStart) / DOG.stepSize)) * 100) / 100;
  }
  function r2(n) { return Math.round(n * 100) / 100; }
  function shuffle(a) {
    a = a.slice();
    for (var k = a.length - 1; k > 0; k--) { var j = Math.floor(Math.random() * (k + 1)); var t = a[k]; a[k] = a[j]; a[j] = t; }
    return a;
  }
  var AI_TAG = ' <span class="lg-ai" title="AI-controlled team">AI</span>';
  /** One AI team per seat, strategies mixed (never all alike), unique fun names. Names are all filter-safe. */
  // Boxing A.I. styles: favorites, upset hunter (underdogs), KO hunter (finisher), balanced. No grappler.
  var BOX_BOT_NAMES = {
    favorites: ["Chalk Charlie", "Sure Thing Sid", "Favorite Frank", "Safe Hands Hank"],
    underdogs: ["Upset Ursula", "Longshot Lou", "Underdog Uma", "Dark Horse Dana"],
    finisher: ["Knockout Kenny", "Lights Out Larry", "Highlight Reel Rita", "One Punch Paulie"],
    balanced: ["Balanced Bart", "Even Steven", "Ring Savvy Sue", "Ringside Casey"],
  };
  function makeBots(seats, sport) {
    var boxing = sport === "boxing";
    var NAMES = boxing ? BOX_BOT_NAMES : BOT_NAMES;
    var strategies = shuffle(boxing ? ["favorites", "underdogs", "finisher", "balanced"] : ["favorites", "underdogs", "finisher", "grappler", "balanced"]);
    var used = {}, out = {};
    seats.forEach(function (seat, i) {
      var strat = strategies[i % strategies.length];
      var pool = shuffle(NAMES[strat]).filter(function (n) { return !used[n]; });
      if (!pool.length) pool = shuffle(NAMES.balanced).filter(function (n) { return !used[n]; });
      var name = pool[0];
      used[name] = 1;
      out[seat] = { name: name, strategy: strat, ai: true };
    });
    return out;
  }
  function list(v) {
    if (!v) return [];
    return Array.isArray(v) ? v.filter(Boolean) : Object.keys(v).map(function (k) { return v[k]; }).filter(Boolean);
  }
  // Standings math lives in league-scoring.js (the same file finalize uses on the box).
  // Gyms handed to the A.I. after the draft started (handoffs/<seat>) count as A.I. teams in standings.
  function withHandoffs(draft, handoffs) {
    if (!draft || !handoffs || !Object.keys(handoffs).length) return draft;
    var teams = Object.assign({}, draft.teams || {});
    Object.keys(handoffs).forEach(function (st) { if (handoffs[st]) teams[st] = Object.assign({}, teams[st] || {}, { ai: true, owner: "AI" }); });
    return Object.assign({}, draft, { teams: teams });
  }
  function computeStandings() { return SCR.computeStandings(withHandoffs(L.draft, L.handoffs), L.stats, L.points, L.members, L.scoring, sportOf(L.meta)); }

  // ---------- Scoring settings (custom scoring per league)
  var SC_EDIT = {}; // in-progress form values by form prefix, so re-renders don't wipe what's typed
  function scVal(px, key, saved) {
    var e = SC_EDIT[px];
    if (e && e[key] != null) return e[key];
    return saved[key];
  }
  function fmtN(n) { return String(Math.round(Number(n) * 100) / 100); }
  function scoringFormHtml(px, savedRaw, sport) {
    var X = SX(sport);
    var saved = savedRaw && savedRaw.preset === "custom" ? X.normalize(savedRaw) : X.customDefaults();
    var preset = scVal(px, "preset", { preset: savedRaw && savedRaw.preset === "custom" ? "custom" : "standard" });
    var custom = preset === "custom";
    var groups = {};
    X.FIELDS.forEach(function (f) { (groups[f.group] = groups[f.group] || []).push(f); });
    var grid = Object.keys(groups).map(function (g) {
      return '<fieldset class="lg-sc-group"><legend>' + esc(g === "Win" ? "Win method" : g === "Bonus" ? "Bonuses" : g === "Penalty" ? "Penalties (subtracted)" : g === "Main event" ? "Main event pick" : "Fight stats") + "</legend>" + groups[g].map(function (f) {
        return '<label class="lg-sc-f"><span class="lg-sc-l">' + esc(f.label) + (f.tip ? "<small>" + esc(f.tip) + "</small>" : "") + "</span>" +
          '<span class="lg-sc-in"><input type="number" inputmode="decimal" min="0" max="' + f.max + '" step="' + f.step + '" id="' + px + "-" + f.key + '" data-sc-in="' + px + '" data-sc-key="' + f.key + '" value="' + esc(fmtN(scVal(px, f.key, saved))) + '" /><em>' + esc(f.unit) + "</em></span></label>";
      }).join("") + "</fieldset>";
    }).join("");
    var dog = scVal(px, "dog", saved);
    var dogSel = '<label class="lg-sc-f lg-sc-dog"><span class="lg-sc-l">\uD83D\uDC36 Underdog win boost<small>Standard: 1.1x at +100, 1.5x at +300, 2x at +500, +0.5x per +200 more. Mild: half the extra.</small></span><span class="lg-sc-in"><select id="' + px + '-dog" data-sc-in="' + px + '" data-sc-key="dog">' +
      Object.keys(SCR.DOG_MODES).map(function (k) { return '<option value="' + k + '"' + (dog === k ? " selected" : "") + ">" + esc(SCR.DOG_MODES[k]) + "</option>"; }).join("") + "</select></span></label>";
    return '<div class="lg-sc" id="' + px + '">' +
      '<label class="lg-field"><span>Scoring</span><select id="' + px + '-preset" data-sc-in="' + px + '" data-sc-key="preset" data-sc-preset="' + px + '">' +
      '<option value="standard"' + (custom ? "" : " selected") + '>Garcia Report standard</option><option value="custom"' + (custom ? " selected" : "") + ">Custom</option></select></label>" +
      '<div class="lg-sc-grid" id="' + px + '-grid"' + (custom ? "" : " hidden") + ">" + grid + (X.boost ? '<fieldset class="lg-sc-group"><legend>Boost</legend>' + dogSel + "</fieldset>" : "") +
      (X.boost ? '<p class="lg-fine">Set any category to 0 to turn it off. Decimals are fine (like 0.25 per strike). Ground control is new: it pays per minute on top, prorated by the second.</p>'
        : '<p class="lg-fine">Set any category to 0 to turn it off. Decimals are fine. KO bonuses add on top of the KO/TKO win. Penalties are entered as positive numbers and subtracted.</p>') +
      '<p class="lg-fine"><button type="button" class="lg-link" data-act="sc-reset" data-px="' + px + '" data-sport="' + X.id + '">Reset to the standard values</button></p></div></div>';
  }
  /** -> {s: null} for standard, {s: settings} for custom, or {err}. */
  function readScoring(px, sport) {
    var X = SX(sport);
    var pr = $(px + "-preset");
    if (!pr || pr.value !== "custom") return { s: null };
    var out = X.boost ? { preset: "custom", dog: ($(px + "-dog") || {}).value || "standard" } : { preset: "custom" };
    X.FIELDS.forEach(function (f) {
      var el = $(px + "-" + f.key), raw = el ? String(el.value).trim() : "";
      out[f.key] = raw === "" ? NaN : Math.round(Number(raw) * 100) / 100;
    });
    var err = X.validate(out);
    if (err) return { err: err };
    if (X.isStandard(out)) return { s: null }; // custom form left at the standard numbers
    return { s: out };
  }
  function scoringListHtml(raw, sport) {
    var X = SX(sport);
    var s = X.normalize(raw);
    var items = X.FIELDS.map(function (f) {
      var v = s[f.key];
      return '<li class="' + (v > 0 ? "" : "off") + '"><span>' + esc(f.label) + "</span><strong>" + (v > 0 ? (f.neg ? "\u2212" : "") + esc(fmtN(v)) + (f.unit === "per min" ? " / min" : f.unit === "each" ? " each" : "") : "Off") + "</strong></li>";
    }).join("");
    if (X.boost) items += '<li class="' + (s.dog === "off" ? "off" : "") + '"><span>\uD83D\uDC36 Underdog win boost</span><strong>' + (s.dog === "standard" ? "Standard" : s.dog === "mild" ? "Mild (half)" : "Off") + "</strong></li>";
    return '<ul class="lg-sc-list">' + items + "</ul>" +
      (X.boost && s.gc > 0 ? '<p class="lg-fine"><strong>Ground control:</strong> ' + esc(SCR.FIELDS.filter(function (f) { return f.key === "gc"; })[0].tip) + "</p>" : "") +
      (X.boost ? "" : '<p class="lg-fine">Boxing points come from the official result (winner, method, round), title status and knockdowns from the fight reports. The upset win goes to a boxer who beats the pre-fight favorite (lines locked when your draft started). Round 1 of a boxing draft is the Main Event pick: a fighter plus a method (KO/TKO round window, or UD/MD/SD, or the shared Draw). Each combo can be taken once. A DQ win counts as a KO/TKO in the round it ended (a decision if no round was given); a technical decision counts as a unanimous decision.</p>');
  }
  function scoringBadge(raw, sport) {
    return SX(sport).isStandard(raw) ? '<span class="lg-std">Garcia Report standard</span>' : '<span class="lg-custom">Custom scoring</span>';
  }
  function scoringPanelHtml() {
    var raw = L.scoring || null;
    var editable = isCommish() && L.meta.status === "lobby" && !L.meta.open && !L.draft;
    var sp = sportOf(L.meta);
    var h = '<section class="lg-panel lg-sc-panel" id="lg-sc-panel"><h2>Scoring <em>rules</em> ' + scoringBadge(raw, sp) + "</h2>";
    if (L.meta.open) h += '<p class="lg-muted">The Open always plays Garcia Report standard rules.</p>';
    h += scoringListHtml(raw, sp);
    if (editable) {
      h += '<details class="lg-sc-edit"' + (SC_EDIT["lg-ed-sc"] ? " open" : "") + "><summary>Change the scoring (commissioner)</summary>" + scoringFormHtml("lg-ed-sc", raw, sp) +
        '<div class="lg-actions"><button type="button" class="lg-btn lg-btn-primary" data-act="save-scoring">Save scoring</button></div>' +
        '<p class="lg-status" id="lg-sc-status" role="status"></p><p class="lg-fine">Everyone in the league sees these rules. They lock when the draft starts.</p></details>';
    } else if (L.meta.status !== "lobby" || L.draft) {
      h += '<p class="lg-fine">Locked when the draft started. Points are worked out from the official fight stats with these rules.</p>';
    } else {
      h += '<p class="lg-fine">Set by the commissioner. Locks when the draft starts.</p>';
    }
    return h + "</section>";
  }
  function dogSummary(mode) {
    if (mode === "mild") return "Mild boost: if a drafted BetOnline underdog (plus-money) wins, that fighter's points get half the usual boost: +100 to +299 \u2192 1.05x \u00b7 +300 to +499 \u2192 1.25x \u00b7 +500 to +699 \u2192 1.5x \u00b7 then +0.25x per extra +200. Lines lock when your draft starts.";
    return DOG_SUMMARY;
  }

  // ---------- Firebase
  function loadScript(src) {
    return new Promise(function (res, rej) {
      var s = document.createElement("script");
      s.src = src; s.onload = res; s.onerror = rej;
      document.head.appendChild(s);
    });
  }
  var SDK = "https://www.gstatic.com/firebasejs/10.14.1/";
  function ensureSdk() {
    if (window.firebase && firebase.database && firebase.auth && firebase.firestore) return Promise.resolve();
    return loadScript(SDK + "firebase-app-compat.js").then(function () {
      return Promise.all([
        loadScript(SDK + "firebase-auth-compat.js"),
        loadScript(SDK + "firebase-database-compat.js"),
        loadScript(SDK + "firebase-firestore-compat.js"),
      ]);
    });
  }
  function initFirebase() {
    fbApp = firebase.apps.length ? firebase.app() : firebase.initializeApp(SEED.firebase);
    auth = fbApp.auth();
    rdb = fbApp.database();
    fsdb = fbApp.firestore();
    // fantasy-draft.js reads these globals when it is mounted in league mode.
    window.__TGR_FIREBASE_CONFIG__ = SEED.firebase;
    window.__TGR_FIREBASE_READY__ = true;
  }
  function hasPinProvider(user) {
    return !!(user && user.providerData && user.providerData.some(function (p) { return p.providerId === "password"; }));
  }
  function pinEmail(name) { return "pk-" + name.toLowerCase() + "@pickem.invalid"; }
  function pinPassword(name, pin) { return "TGR-PK-" + name.toLowerCase() + "-" + pin; }

  function watchAuth(cb) {
    auth.onAuthStateChanged(function (user) {
      legacyNoPin = false;
      if (!user) { me = null; authReady = true; cb(); return; }
      fsdb.collection("players").doc(user.uid).get().then(function (s) {
        if (s.exists && hasPinProvider(user)) {
          me = { uid: user.uid, name: s.data().name, since: s.data().createdAt || null };
          try { localStorage.setItem(LS_NAME, me.name); } catch (e) {}
        } else {
          me = null;
          legacyNoPin = !!(s.exists && !hasPinProvider(user));
        }
      }).catch(function () { me = null; }).then(function () { authReady = true; cb(); });
    });
  }

  // ---------- account bar (same username + PIN as Pick'em)
  function pinField(id, label) {
    return '<div class="lg-pin-field"><label for="' + id + '">' + label + '</label><input id="' + id + '" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" placeholder="\u2022\u2022\u2022\u2022" /></div>';
  }
  function accountHtml() {
    if (!authReady) return '<div class="lg-account"><p class="lg-muted">Connecting\u2026</p></div>';
    if (me) {
      return '<div class="lg-account lg-account-in"><span>Signed in as <strong>' + esc(me.name) + '</strong></span>' + (MODE === "profile" ? "" : ' <a class="lg-btn lg-btn-gold lg-profile-link" href="/fantasy/profile/">My profile</a>') + ' <button type="button" class="lg-link" data-act="signout">Sign out</button></div>';
    }
    if (legacyNoPin) {
      return '<div class="lg-account"><p>Your Pick\'em username doesn\'t have a PIN yet. <a href="/pickem/">Set a PIN on Pick\'em</a>, then come back here.</p></div>';
    }
    var body;
    if (joinStep === "name") {
      body = '<label for="lg-uname">' + (MODE === "profile" ? "" : '<strong>Sign in or pick a username</strong> ') + '<span class="lg-muted">Same username + PIN as Pick\'em. 3\u201320 letters, numbers or underscores. No email needed.</span></label>' +
        '<div class="lg-row"><input id="lg-uname" type="text" maxlength="20" autocomplete="username" autocapitalize="off" spellcheck="false" placeholder="Username" /><button type="button" class="lg-btn" data-act="uname">Continue</button></div>';
    } else if (joinStep === "signin") {
      body = '<p><strong>Welcome back, ' + esc(joinName) + '.</strong> Enter your 4-digit PIN.</p><div class="lg-row">' + pinField("lg-pin", "PIN") + '<button type="button" class="lg-btn" data-act="signin">Sign in</button></div><button type="button" class="lg-link" data-act="back">Use a different username</button>';
    } else {
      body = '<p><strong>' + esc(joinName) + '</strong> is free. Choose a 4-digit PIN so you can sign in from any device.</p><div class="lg-row">' + pinField("lg-pin", "PIN") + pinField("lg-pin2", "Confirm PIN") + '<button type="button" class="lg-btn" data-act="create">Create account</button></div><button type="button" class="lg-link" data-act="back">Use a different username</button>';
    }
    return '<div class="lg-account" id="lg-account">' + body + '<p class="lg-status" id="lg-acct-status" role="status"></p></div>';
  }
  function friendlyAuthError(err, wrong) {
    var code = err && err.code;
    if (code === "auth/invalid-credential" || code === "auth/wrong-password" || code === "auth/user-not-found" || code === "auth/invalid-login-credentials") return wrong;
    if (code === "auth/too-many-requests") return "Too many tries. Please wait a few minutes and try again.";
    if (code === "auth/network-request-failed") return "Couldn't connect. Check your connection and try again.";
    return "Something went wrong. Please try again.";
  }
  function onAccountClick(e) {
    var b = e.target.closest("[data-act]");
    if (!b) return;
    var act = b.getAttribute("data-act");
    if (act === "signout") { auth.signOut(); try { localStorage.removeItem(LS_NAME); } catch (x) {} return; }
    if (act === "back") { joinStep = "name"; joinName = ""; render(); return; }
    if (act === "uname") {
      var name = ($("lg-uname").value || "").trim();
      if (!NAME_RE.test(name)) return setStatus("lg-acct-status", "Use 3\u201320 letters, numbers or underscores (no spaces).", "err");
      var blockedName = nameBlocked(name);
      setStatus("lg-acct-status", "Checking\u2026");
      fsdb.collection("usernames").doc(name.toLowerCase()).get().then(function (snap) {
        joinName = name;
        if (!snap.exists) { if (blockedName) { joinName = ""; return setStatus("lg-acct-status", "That username isn't allowed. Try another one.", "err"); } joinStep = "create"; render(); return; }
        if (snap.data().pinSet === true) { joinStep = "signin"; render(); return; }
        setStatus("lg-acct-status", "That username is taken. If it's yours, open Pick'em on the device where you chose it and set a PIN there.", "err");
      }).catch(function () { setStatus("lg-acct-status", "Couldn't check that username right now. Try again.", "err"); });
      return;
    }
    if (act === "signin") {
      var pin = ($("lg-pin").value || "").trim();
      if (!PIN_RE.test(pin)) return setStatus("lg-acct-status", "Enter your 4-digit PIN.", "err");
      setStatus("lg-acct-status", "Signing in\u2026");
      auth.signInWithEmailAndPassword(pinEmail(joinName), pinPassword(joinName, pin)).then(function () {
        joinStep = "name"; joinName = "";
      }).catch(function (err) { setStatus("lg-acct-status", friendlyAuthError(err, "That PIN doesn't match this username. Try again."), "err"); });
      return;
    }
    if (act === "create") {
      var p1 = ($("lg-pin").value || "").trim(), p2 = ($("lg-pin2").value || "").trim();
      if (!PIN_RE.test(p1)) return setStatus("lg-acct-status", "Your PIN must be 4 digits.", "err");
      if (p1 !== p2) return setStatus("lg-acct-status", "Those PINs don't match.", "err");
      var nm = joinName, lower = nm.toLowerCase();
      setStatus("lg-acct-status", "Saving\u2026");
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
        render();
      }).catch(function (err) {
        var code = err && err.code;
        if ((err && err.message === "taken") || code === "auth/credential-already-in-use" || code === "auth/email-already-in-use" || code === "auth/provider-already-linked") setStatus("lg-acct-status", "That username is taken. Go back and try another one.", "err");
        else if (code === "permission-denied") setStatus("lg-acct-status", "That username isn't allowed or is taken. Try another one.", "err");
        else setStatus("lg-acct-status", friendlyAuthError(err, "Couldn't save right now. Please try again."), "err");
      });
    }
  }

  // ---------- my leagues (hub + leagues page)
  var myLeagues = null; // [{code, meta, slot, drafted}]
  var myHistory = null;
  var myHistRaw = null; // userLeagueHistory/<uid> as stored (profile page)
  function loadMyLeagues() {
    if (!me) { myLeagues = null; myHistory = null; myHistRaw = null; return Promise.resolve(); }
    return Promise.all([
      rdb.ref("userLeagues/" + me.uid).once("value"),
      rdb.ref("userLeagueHistory/" + me.uid).once("value").catch(function () { return null; }),
    ]).then(function (res) {
      var slots = res[0].val() || {};
      var hist = (res[1] && res[1].val()) || {};
      myHistRaw = hist;
      var codes = Object.keys(slots).map(function (s) { return { slot: s, code: slots[s] }; });
      return Promise.all(codes.map(function (c) {
        return Promise.all([
          rdb.ref("leagues/" + c.code + "/meta").once("value"),
          rdb.ref("leagues/" + c.code + "/members/" + me.uid).once("value"),
          rdb.ref("leagues/" + c.code + "/draft/meta/status").once("value"),
        ]).then(function (r) {
          return { slot: c.slot, code: c.code, meta: r[0].val(), member: r[1].val(), draft: r[2].val() };
        });
      })).then(function (rows) {
        // A slot whose league is gone or that removed you is freed automatically.
        rows.forEach(function (r) {
          if (!r.meta || (!r.member && r.meta.status === "lobby")) rdb.ref("userLeagues/" + me.uid + "/" + r.slot).remove().catch(function () {});
        });
        myLeagues = rows.filter(function (r) { return r.meta && r.member; });
        myHistory = Object.keys(hist).map(function (k) { return { code: k, name: hist[k].name, cardKey: hist[k].cardKey, at: hist[k].at }; })
          .sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
      });
    }).catch(function () { myLeagues = []; myHistory = []; myHistRaw = {}; });
  }
  // ---------- Manage a league from "My leagues" (Dec 14, 2026): delete, hand gym to A.I., remove from list
  function manageBtn(code, kind, name, past) {
    return '<button type="button" class="lg-my-manage" data-act="my-manage" data-code="' + esc(code) + '" data-kind="' + kind + '"' + (past ? ' data-past="1"' : "") + ' data-name="' + esc(name || "this league") + '" aria-label="Manage ' + esc(name || "league") + '" aria-haspopup="dialog">\u22ef</button>';
  }
  var SHEET = null;
  function closeSheet() {
    Array.prototype.forEach.call(document.querySelectorAll(".lg-sheet, .lg-sheet-bg"), function (el) { el.remove(); });
    document.body.style.overflow = SHEET ? SHEET.prevOverflow : "";
    SHEET = null;
  }
  function openSheet(o) {
    closeSheet();
    SHEET = { prevOverflow: document.body.style.overflow, busy: false };
    document.body.style.overflow = "hidden";
    var bg = document.createElement("div"); bg.className = "lg-sheet-bg"; bg.setAttribute("data-sheet-close", "1");
    var sh = document.createElement("div"); sh.className = "lg-sheet"; sh.setAttribute("role", "dialog"); sh.setAttribute("aria-modal", "true"); sh.setAttribute("aria-labelledby", "lg-sheet-title");
    sh.innerHTML = '<h2 id="lg-sheet-title">' + esc(o.title) + "</h2><p>" + o.body + "</p>" +
      '<div class="lg-sheet-actions"><button type="button" class="lg-btn lg-sheet-danger" data-sheet-go="1">' + esc(o.confirm) + "</button>" +
      '<button type="button" class="lg-btn lg-sheet-cancel" data-sheet-close="1">Cancel</button></div><p class="lg-status" id="lg-sheet-status" role="status"></p>';
    document.body.appendChild(bg); document.body.appendChild(sh);
    sh.addEventListener("click", function (e) {
      var t = e.target.closest("[data-sheet-go]");
      if (!t || !SHEET || SHEET.busy) return;
      SHEET.busy = true; t.disabled = true;
      setStatus("lg-sheet-status", "Working\u2026", "");
      o.run().then(function () { closeSheet(); return loadMyLeagues(); }).then(function () { render(); })
        .catch(function (err) { if (SHEET) SHEET.busy = false; t.disabled = false; setStatus("lg-sheet-status", (err && err.userMsg) || "That didn't work. Check your connection and try again.", "err"); });
    });
    var cancel = sh.querySelector(".lg-sheet-cancel"); if (cancel) cancel.focus();
  }
  document.addEventListener("click", function (e) {
    if (SHEET && e.target.closest && e.target.closest("[data-sheet-close]")) closeSheet();
  });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && SHEET) closeSheet(); });
  function fail(msg) { var e = new Error(msg); e.userMsg = msg; return e; }
  function clearMySlots(code) {
    return rdb.ref("userLeagues/" + me.uid).once("value").then(function (s) {
      var slots = s.val() || {}, p = {};
      Object.keys(slots).forEach(function (k) { if (slots[k] === code) p[k] = null; });
      return Object.keys(p).length ? rdb.ref("userLeagues/" + me.uid).update(p) : null;
    });
  }
  function deleteLeague(code) {
    // The commissioner (or the solo player) deletes the league for everyone. Other members' slots are freed
    // the next time they load "My leagues" (a slot whose league is gone is removed automatically).
    return rdb.ref("leagues/" + code + "/meta").once("value").then(function (s) {
      var m = s.val();
      if (!m) return null;
      if (m.commish !== me.uid) throw fail("Only the commissioner can delete this league.");
      return rdb.ref("leagues/" + code).remove();
    }).then(function () { return clearMySlots(code); });
  }
  function handoffGym(code) {
    return Promise.all([
      rdb.ref("leagues/" + code + "/meta").once("value"),
      rdb.ref("leagues/" + code + "/members/" + me.uid).once("value"),
      rdb.ref("leagues/" + code + "/draft").once("value"),
    ]).then(function (r) {
      var m = r[0].val(), mm = r[1].val(), d = r[2].val();
      if (!m) throw fail("This league no longer exists.");
      if (!mm) throw fail("You're not in this league any more.");
      if (m.commish === me.uid) throw fail("The commissioner can't hand off their Gym. Delete the league instead.");
      var p = {};
      p["leagues/" + code + "/members/" + me.uid] = null;
      if (mm.slot) p["userLeagues/" + me.uid + "/" + mm.slot] = null;
      if (m.status === "lobby" || !d) {
        // Lobby: free the seat and remember the gym; Start turns it into an A.I. team with the same name.
        p["leagues/" + code + "/seats/" + mm.seat] = null;
        p["leagues/" + code + "/handoffs/" + mm.seat] = { name: mm.team, strategy: "balanced", ai: true };
      } else {
        // Draft running or done: the seat stays taken, the gym keeps its roster, and handoffs/<seat> marks it
        // A.I.-controlled (other players' draft rooms pick for it; standings show it as an A.I. team).
        var t = (d.teams && d.teams[mm.seat]) || {};
        p["leagues/" + code + "/handoffs/" + mm.seat] = { name: String(mm.team || t.name || mm.seat).slice(0, 24), strategy: t.strategy || "balanced", ai: true };
      }
      return rdb.ref().update(p);
    });
  }
  function removeFromList(code) {
    return rdb.ref("userLeagueHistory/" + me.uid + "/" + code).remove();
  }
  function openManage(b) {
    var code = b.getAttribute("data-code"), kind = b.getAttribute("data-kind"), past = b.getAttribute("data-past") === "1";
    var name = "<strong>" + esc(b.getAttribute("data-name")) + "</strong>";
    if (kind === "past") {
      var decide = function (solo) {
        if (solo) openSheet({ title: "Delete this past A.I. game?", body: name + " will be deleted and removed from your past leagues and your profile history. This can't be undone.", confirm: "Delete league", run: function () { return deleteLeague(code).catch(function () {}).then(function () { return removeFromList(code); }); } });
        else openSheet({ title: "Remove from my list?", body: name + " will be removed from your past leagues and your profile history. The league itself stays for the other players.", confirm: "Remove from my list", run: function () { return removeFromList(code); } });
      };
      if (past) {
        rdb.ref("userLeagueHistory/" + me.uid + "/" + code + "/solo").once("value").then(function (s) { decide(s.val() === true); }).catch(function () { decide(false); });
      } else {
        var row = (myLeagues || []).filter(function (r) { return r.code === code; })[0];
        var solo = !!(row && row.meta.solo);
        if (solo && row.meta.commish === me.uid) openSheet({ title: "Delete this past A.I. game?", body: name + " will be deleted and removed from your list. This can't be undone.", confirm: "Delete league", run: function () { return deleteLeague(code); } });
        else openSheet({ title: "Remove from my list?", body: name + " will be removed from your leagues list. The league itself stays for the other players.", confirm: "Remove from my list", run: function () {
          return clearMySlots(code).then(function () { return rdb.ref("leagues/" + code + "/members/" + me.uid).once("value"); }).then(function () { return null; });
        } });
      }
      return;
    }
    if (kind === "solo") {
      openSheet({ title: "Delete this A.I. game?", body: name + " will be deleted and your A.I.-game spot freed, so you can start a new one.", confirm: "Delete league", run: function () { return deleteLeague(code); } });
    } else if (kind === "commish") {
      openSheet({ title: "Delete this league for everyone?", body: "You're the commissioner of " + name + ". Deleting it removes the league, its draft and its standings <strong>for every player</strong>, and frees everyone's league spot. This can't be undone.", confirm: "Delete league for everyone", run: function () { return deleteLeague(code); } });
    } else {
      openSheet({ title: "Hand your Gym to A.I.?", body: "You'll leave " + name + " and your league spot is freed. Your Gym stays in the league as an A.I.-controlled gym: it keeps its name and roster, and the A.I. drafts for it.", confirm: "Hand my Gym to A.I.", run: function () { return handoffGym(code); } });
    }
  }

  function statusChip(meta, draftStatus) {
    if (meta.status === "archived") return '<span class="lg-chip">Final</span>';
    if (draftStatus === "complete") return '<span class="lg-chip lg-chip-done">Drafted</span>';
    if (meta.status === "drafting") return '<span class="lg-chip lg-chip-live">Drafting now</span>';
    return '<span class="lg-chip">Lobby</span>';
  }
  function myLeaguesHtml(compact) {
    if (!me) return "";
    if (myLeagues == null) return '<p class="lg-muted">Loading your leagues\u2026</p>';
    var rows = myLeagues.map(function (r) {
      var card = cardByKey(r.meta.cardKey);
      var live = r.meta.status === "drafting" && r.draft !== "complete";
      var kind = r.meta.solo ? "solo" : r.meta.commish === me.uid ? "commish" : "member";
      if (r.meta.status === "archived") kind = "past";
      return '<li class="lg-my-row' + (live ? ' lg-my-live' : '') + '"><a href="' + leagueUrl(r.code) + '">' + (live ? '<span class="lg-my-dot" aria-hidden="true"></span>' : '') + '<strong>' + esc(r.meta.name) + '</strong> ' + statusChip(r.meta, r.draft) + (r.meta.solo ? ' <span class="lg-chip lg-chip-ai">vs A.I.</span>' : "") + (sportOf(r.meta) === "boxing" ? " " + sportChip("boxing") : "") +
        '<span class="lg-muted">' + esc(card ? card.shortName + " \u00b7 " + card.dateLabel : r.meta.cardKey) + " \u00b7 " + esc(r.member.team) + (r.meta.commish === me.uid ? " \u00b7 Commissioner" : "") + '</span></a>' + manageBtn(r.code, kind, r.meta.name, false) + "</li>";
    }).join("");
    var hist = (myHistory || []).slice(0, compact ? 3 : 10).map(function (h) {
      return '<li class="lg-my-row"><a href="' + leagueUrl(h.code) + '"><strong>' + esc(h.name) + '</strong> <span class="lg-chip">Final</span></a>' + manageBtn(h.code, "past", h.name, true) + "</li>";
    }).join("");
    return '<div class="lg-my"><p class="lg-my-kicker">Your leagues</p><div class="lg-my-head"><h2>My <em>leagues</em></h2>' + (compact ? '<a class="lg-profile-link lg-btn lg-btn-gold" href="/fantasy/profile/">My profile \u2192</a>' : "") + '</div>' +
      (rows ? '<ul class="lg-list">' + rows + "</ul>" : '<p class="lg-muted">You\'re not in a league yet.' + (compact ? ' <a href="/fantasy/leagues/">Create or join one \u2192</a>' : "") + "</p>") +
      (hist ? '<h3 class="lg-h3">Past leagues</h3><ul class="lg-list lg-list-past">' + hist + "</ul>" : "") +
      '<p class="lg-fine">' + myLeagues.filter(function (r) { return !r.meta.solo; }).length + " of " + MAX_SLOTS + " friend-league spots used \u00b7 " + myLeagues.filter(function (r) { return r.meta.solo; }).length + " of " + MAX_SOLO + " A.I. games used.</p></div>";
  }

  // ---------- Play against A.I. (solo league: you + A.I. teams, draft starts right away)
  // Replaced the public "Garcia Report Open" on Dec 9, 2026.
  // Hub sign-in (Dec 16, 2026): signed-out visitors can sign in right on /fantasy/.
  // Signed-in players see "My leagues" (with its My profile link) as before.
  function hubAccountHtml() {
    if (me) return myLeaguesHtml(true);
    if (!authReady) return "";
    return '<section class="lg-panel fh-signin" id="lg-acct-top" aria-label="Sign in">' + accountHtml() + "</section>";
  }

  // Hub "Choose your league" card for Play against A.I. (Dec 16, 2026 v2), in the hub card style.
  // Signed out, the button opens the Leagues page sign-in (Play against A.I. section) for the chosen sport.
  // Signed in, it starts the A.I. game right here, as before.
  function hubAiHtml() {
    var cards = openCards(PICK_SPORT), sx = "-h";
    var h = '<span class="fx-hub-kicker">Solo \u00b7 one card</span><h2 class="fh-ai-title">Play against <em>A.I.</em></h2>' +
      '<p class="fh-ai-desc"><span class="fh-desc-long">Draft a UFC or boxing card on your own against A.I. teams, right away.</span><span class="fh-desc-short">Draft a UFC or boxing card against A.I. teams.</span></p>' +
      sportToggleHtml();
    if (!cards.length) return h + '<p class="lg-muted">' + esc(noCardText(PICK_SPORT)) + "</p>";
    if (!me) {
      return h + '<a class="fx-hub-go lg-solo-cta" href="/fantasy/leagues/?sport=' + PICK_SPORT + '#vs-ai">Play against A.I. &rarr;</a>' +
        '<p class="lg-fine fh-ai-fine">Sign in or make a username in 10 seconds, then start.</p>';
    }
    var cardOpts = cards.map(function (c) { return '<option value="' + esc(c.key) + '">' + esc(c.shortName + " \u00b7 " + c.dateLabel) + "</option>"; }).join("");
    var teamOpts = "";
    for (var n = 2; n <= 8; n++) teamOpts += '<option value="' + n + '"' + (n === 8 ? " selected" : "") + ">" + n + " teams (you + " + (n - 1) + " A.I.)</option>";
    var cardSel = cards.length > 1 ? '<label class="lg-field lg-grow"><span>Card</span><select id="lg-solo-card' + sx + '">' + cardOpts + "</select></label>" : '<input type="hidden" id="lg-solo-card' + sx + '" value="' + esc(cards[0].key) + '" />';
    h += (cards.length === 1 ? cardSel : '<div class="lg-row">' + cardSel + "</div>") +
      '<button type="button" class="fx-hub-go lg-solo-cta" data-act="solo" data-suffix="' + sx + '">Play against A.I. &rarr;</button>' +
      '<p class="lg-status" id="lg-solo-status' + sx + '" role="status"></p>' +
      '<details class="lg-solo-opts"' + (SC_EDIT["lg-solo-sc" + sx] ? " open" : "") + '><summary>Options: team count</summary>' +
      '<label class="lg-field"><span>Starting A.I. teams (you can change this before you start)</span><select id="lg-solo-teams' + sx + '">' + teamOpts + "</select></label></details>";
    return h;
  }

  function soloFormHtml(compact) {
    if (compact && MODE === "hub") return hubAiHtml();
    var cards = openCards(PICK_SPORT), boxing = PICK_SPORT === "boxing";
    var sx = compact ? "-h" : "";
    var head = '<div class="lg-solo-head"><p class="lg-solo-tagline">Friends that don\u2019t match your interests or don\u2019t have time? No worries! <span class="lg-tg-w">The Garcia</span> <span class="lg-tg-r">Report</span> is here for YOU.</p><h2 class="lg-solo-title">Play against <em>A.I.</em></h2>' +
      sportToggleHtml() +
      '<p class="lg-muted">Draft against A.I. teams right now, no waiting and no invite links. ' + (boxing
        ? "Each A.I. team plays differently: one leans on favorites, one hunts upsets, one chases knockouts, one keeps it balanced."
        : "Each A.I. team plays differently: one leans on favorites, one hunts underdogs, one chases finishers, one grinds on the mat.") + "</p></div>";
    if (!cards.length) return head + '<p class="lg-muted">' + esc(noCardText(PICK_SPORT)) + "</p>";
    if (!me) {
      // Signed out: one tap takes you to the sign-in box just below.
      // Hub: the sign-in box is now on the hub itself, so scroll to it instead of leaving the page.
      if (compact && MODE === "hub" && authReady && !legacyNoPin) return head + '<button type="button" class="lg-btn lg-btn-primary lg-solo-cta" data-act="solo-signin">Play against A.I.</button><p class="lg-fine">Sign in or make a username below (10 seconds), then tap it again.</p>';
      if (compact) return head + '<a class="lg-btn lg-btn-primary lg-solo-cta" href="/fantasy/leagues/?sport=' + PICK_SPORT + '#vs-ai">Play against A.I.</a><p class="lg-fine">Sign in or make a username in 10 seconds, then start.</p>';
      return head + '<button type="button" class="lg-btn lg-btn-primary lg-solo-cta" data-act="solo-signin">Play against A.I.</button>' +
        '<p class="lg-fine">Sign in or pick a username below (10 seconds), then tap it again. Private to you: you + 7 A.I. teams by default.</p>';
    }
    var cardOpts = cards.map(function (c) { return '<option value="' + esc(c.key) + '">' + esc(c.shortName + " \u00b7 " + c.dateLabel) + "</option>"; }).join("");
    var teamOpts = "";
    for (var n = 2; n <= 8; n++) teamOpts += '<option value="' + n + '"' + (n === 8 ? " selected" : "") + ">" + n + " teams (you + " + (n - 1) + " A.I.)</option>";
    var cardSel = cards.length > 1 ? '<label class="lg-field lg-grow"><span>Card</span><select id="lg-solo-card' + sx + '">' + cardOpts + "</select></label>" : '<input type="hidden" id="lg-solo-card' + sx + '" value="' + esc(cards[0].key) + '" />';
    return head +
      (cards.length === 1 ? "" : '<div class="lg-row">' + cardSel + "</div>") +
      (cards.length === 1 ? cardSel : "") +
      '<button type="button" class="lg-btn lg-btn-primary lg-solo-cta" data-act="solo" data-suffix="' + sx + '">Play against A.I.</button>' +
      '<p class="lg-status" id="lg-solo-status' + sx + '" role="status"></p>' +
      '<details class="lg-solo-opts"' + (SC_EDIT["lg-solo-sc" + sx] ? " open" : "") + '><summary>Options: team count' + (compact ? "" : " and scoring") + "</summary>" +
      '<label class="lg-field"><span>Starting A.I. teams (you can change this before you start)</span><select id="lg-solo-teams' + sx + '">' + teamOpts + "</select></label>" +
      (compact ? "" : scoringFormHtml("lg-solo-sc", null, PICK_SPORT)) + "</details>" +
      '<p class="lg-fine">Private to you. ' + (cards[0].shortName ? esc(cards[0].shortName) + " \u00b7 " : "") + "8 teams by default (you + 7 A.I.). Up to " + MAX_SOLO + " A.I. games at a time." +
      (compact ? ' <a href="/fantasy/leagues/#vs-ai">Custom scoring on the Leagues page</a>.' : "") + "</p>";
  }

  // ---------- /fantasy/leagues/ : create + join
  function openCards(sport) {
    var now = Date.now();
    return (SEED.cards || []).filter(function (c) { return c.lockAt && c.lockAt > now && (!sport || sportOf(c) === sport); });
  }
  function noCardText(sp) {
    var other = sp === "boxing" ? "ufc" : "boxing";
    return "No upcoming " + sportName(sp) + " card is open for drafting right now." + (openCards(other).length ? " Switch to " + (other === "boxing" ? "Boxing" : "UFC") + " above, or check back when the next card is posted." : " Check back when the next card is posted.");
  }
  function leaguesPageHtml() {
    var cards = openCards(PICK_SPORT);
    var cardOpts = cards.map(function (c) { return '<option value="' + esc(c.key) + '">' + esc(c.shortName + " \u00b7 " + c.dateLabel + " (" + c.fighters + " fighters)") + "</option>"; }).join("");
    var teamOpts = "";
    for (var n = 2; n <= 8; n++) teamOpts += '<option value="' + n + '"' + (n === 4 ? " selected" : "") + ">" + n + " teams</option>";
    var createForm = !me
      ? '<p class="lg-muted">Sign in above to create a league.</p>'
      : !cards.length
        ? sportToggleHtml() + '<p class="lg-muted">' + esc(noCardText(PICK_SPORT)) + "</p>"
        : sportToggleHtml() + '<div class="lg-form">' +
          '<label class="lg-field"><span>League name</span><input id="lg-new-name" type="text" maxlength="32" placeholder="e.g. Fresno Fight Club" /></label>' +
          '<label class="lg-field"><span>' + (PICK_SPORT === "boxing" ? "Boxing card" : "UFC card") + '</span><select id="lg-new-card">' + cardOpts + "</select></label>" +
          '<label class="lg-field"><span>Max teams</span><select id="lg-new-teams">' + teamOpts + "</select></label>" +
          '<label class="lg-field"><span>Your team name</span><input id="lg-new-team" type="text" maxlength="24" value="' + esc(me.name) + '" /></label>' +
          scoringFormHtml("lg-new-sc", null, PICK_SPORT) +
          '<button type="button" class="lg-btn lg-btn-primary" data-act="create-league">Create league</button>' +
          '<p class="lg-status" id="lg-create-status" role="status"></p>' +
          '<p class="lg-fine">You\'ll get a join link to text your friends. You\'re the commissioner: you set the draft order and press Start. Picks per team depend on how many join (up to ' + MAX_PER_TEAM + ").</p></div>";
    var soloSec = '<section class="lg-panel lg-panel-ai lg-hero-ai" id="vs-ai">' + soloFormHtml(false) + "</section>";
    var acctSec = '<section class="lg-panel" id="lg-acct-top">' + accountHtml() + "</section>";
    return (me ? acctSec + soloSec : soloSec + acctSec) +
      (me ? '<section class="lg-panel">' + myLeaguesHtml(false) + "</section>" : "") +
      '<div class="lg-grid">' +
      '<section class="lg-panel"><h2>Create a <em>league</em></h2>' + createForm + "</section>" +
      '<section class="lg-panel"><h2>Join with a <em>code</em></h2><p class="lg-muted">Got a link from a friend? Just open it. Or type the 6-letter code here.</p>' +
      '<div class="lg-row"><input id="lg-join-code" type="text" maxlength="10" autocapitalize="characters" autocomplete="off" spellcheck="false" placeholder="ABC234" /><button type="button" class="lg-btn" data-act="goto-code">Go</button></div><p class="lg-status" id="lg-code-status" role="status"></p>' +
      "</section></div>" + rulesHtml();
  }
  function rulesHtml(leaguePage) {
    return '<section class="lg-panel lg-rules"><h2>How it <em>works</em></h2><ol class="lg-steps">' +
      "<li><strong>Sign in</strong> with your Pick'em username and PIN, or make one in 10 seconds.</li>" +
      "<li><strong>Create a league</strong> for the next UFC or boxing card and text the join link to your friends.</li>" +
      "<li><strong>Friends join</strong> from the link and name their team. The commissioner sets the draft order and presses Start.</li>" +
      "<li><strong>No friends yet?</strong> Tap <em>Play against A.I.</em> and A.I. teams fill the other seats.</li>" +
      "<li><strong>Live snake draft:</strong> 90 seconds a pick, auto-pick if the clock runs out. You can draft both fighters from one bout.</li>" +
      "<li><strong>Scoring is automatic</strong> after the card. Standings show up on your league page.</li></ol>" +
      (leaguePage ? '<p class="lg-muted">This league\'s point values are in <a href="#lg-sc-panel">Scoring rules</a> above.</p></section>' :
      '<p class="lg-muted"><strong>Commissioners can customize scoring:</strong> change any point value, turn categories off, add ground control (points per minute on top), and pick a standard, mild or no underdog boost.</p>' +
      '<p class="lg-muted"><strong>\uD83E\uDD4A Boxing standard scoring:</strong> ' + esc(SX("boxing").summary(null)) + ". Commissioners can change any value.</p>" +
      '<p class="lg-muted"><strong>UFC standard scoring:</strong> UD win 10 \u00b7 MD 8 \u00b7 SD 6 \u00b7 KO/TKO or submission 25 \u00b7 draw 5 \u00b7 knockdown 5 \u00b7 takedown 3 \u00b7 takedown stopped 3 \u00b7 significant strike 0.25 \u00b7 FOTN / POTN +5 each.</p>' +
      '<p class="lg-muted"><strong>\uD83D\uDC36 Underdog win boost:</strong> ' + esc(DOG_SUMMARY) + "</p></section>");
  }
  function genCode() {
    var s = "";
    var buf = new Uint32Array(6);
    (window.crypto || window.msCrypto).getRandomValues(buf);
    for (var i = 0; i < 6; i++) s += CODE_CHARS[buf[i] % CODE_CHARS.length];
    return s;
  }
  function freeSlot(prefix, max) {
    prefix = prefix || "s"; max = max || MAX_SLOTS;
    return rdb.ref("userLeagues/" + me.uid).once("value").then(function (s) {
      var used = s.val() || {};
      for (var i = 1; i <= max; i++) if (!used[prefix + i]) return prefix + i;
      return null;
    });
  }
  function createLeague() {
    var name = ($("lg-new-name").value || "").trim();
    var team = ($("lg-new-team").value || "").trim();
    var cardKey = $("lg-new-card").value;
    var teams = Number($("lg-new-teams").value) || 4;
    var err = teamNameError(name, 3, 32);
    if (err) return setStatus("lg-create-status", "League name: " + err, "err");
    err = teamNameError(team, 2, 24);
    if (err) return setStatus("lg-create-status", "Team name: " + err, "err");
    var card = cardByKey(cardKey);
    if (!card) return setStatus("lg-create-status", "Pick a card.", "err");
    var sc = readScoring("lg-new-sc", sportOf(card));
    if (sc.err) return setStatus("lg-create-status", "Scoring: " + sc.err, "err");
    setStatus("lg-create-status", "Creating\u2026");
    var code, slot;
    freeSlot().then(function (s) {
      if (!s) throw new Error("cap");
      slot = s;
      return rdb.ref("fantasyCards/" + cardKey).once("value");
    }).then(function (cs) {
      var fc = cs.val();
      if (!fc || fc.status !== "open") throw new Error("card");
      var tries = 0;
      function attempt() {
        code = genCode();
        return rdb.ref("leagues/" + code + "/meta").once("value").then(function (m) {
          if (m.exists() && ++tries < 5) return attempt();
          var p = {};
          var sv = firebase.database.ServerValue.TIMESTAMP;
          p["leagues/" + code + "/meta"] = { name: name, cardKey: cardKey, lockAt: fc.lockAt, teamCount: teams, maxSeat: "t" + teams, commish: me.uid, commishName: me.name, createdAt: sv, status: "lobby", slot: slot, sport: sportOf(card) };
          p["leagues/" + code + "/seats/t1"] = me.uid;
          p["leagues/" + code + "/members/" + me.uid] = { name: me.name, team: team, seat: "t1", joinedAt: sv, slot: slot };
          p["userLeagues/" + me.uid + "/" + slot] = code;
          p["leagueIndex/" + cardKey + "/" + code] = true;
          if (sc.s) p["leagues/" + code + "/scoring"] = sc.s;
          return rdb.ref().update(p);
        });
      }
      return attempt();
    }).then(function () {
      location.href = leagueUrl(code) + "&new=1";
    }).catch(function (e) {
      if (e && e.message === "cap") setStatus("lg-create-status", "You're already in " + MAX_SLOTS + " active leagues. Leave one (or wait for a card to finish) to start another.", "err");
      else if (e && e.message === "card") setStatus("lg-create-status", "That card isn't open for new leagues anymore.", "err");
      else setStatus("lg-create-status", "Couldn't create the league. Check the names and try again.", "err");
    });
  }

  function createSolo(suffix) {
    var cardKey = ($("lg-solo-card" + suffix) || {}).value;
    var teams = Number(($("lg-solo-teams" + suffix) || {}).value) || 8;
    var card = cardByKey(cardKey);
    var st = "lg-solo-status" + suffix;
    if (!me || !card) return setStatus(st, "Sign in first.", "err");
    var sc = suffix ? { s: null } : readScoring("lg-solo-sc", sportOf(card));
    if (sc.err) return setStatus(st, "Scoring: " + sc.err, "err");
    setStatus(st, "Setting up your game\u2026");
    var code, slot, cardData, fc;
    freeSlot("a", MAX_SOLO).then(function (sl) {
      if (!sl) throw new Error("cap");
      slot = sl;
      return Promise.all([rdb.ref("fantasyCards/" + cardKey).once("value"), fetch(card.url, { cache: "no-cache" }).then(function (r) { return r.json(); })]);
    }).then(function (res) {
      fc = res[0].val(); cardData = res[1];
      if (!fc || fc.status !== "open") throw new Error("card");
      code = genCode();
      var p = {}, sv = firebase.database.ServerValue.TIMESTAMP;
      p["leagues/" + code + "/meta"] = { name: "Play against A.I.", cardKey: cardKey, lockAt: fc.lockAt, teamCount: 8, maxSeat: "t8", aiTeams: Math.max(1, Math.min(7, teams - 1)), commish: me.uid, commishName: me.name, createdAt: sv, status: "lobby", slot: slot, solo: true, sport: sportOf(card) };
      p["leagues/" + code + "/seats/t1"] = me.uid;
      p["leagues/" + code + "/members/" + me.uid] = { name: me.name, team: me.name, seat: "t1", joinedAt: sv, slot: slot };
      p["userLeagues/" + me.uid + "/" + slot] = code;
      p["leagueIndex/" + cardKey + "/" + code] = true;
      if (sc.s) p["leagues/" + code + "/scoring"] = sc.s;
      return rdb.ref().update(p);
    }).then(function () {
      location.href = leagueUrl(code);
    }).catch(function (e) {
      if (e && e.message === "cap") setStatus(st, "You already have " + MAX_SOLO + " A.I. games going. Finish one (they clear after the card is scored) to start another.", "err");
      else if (e && e.message === "card") setStatus(st, "That card isn't open for new drafts anymore.", "err");
      else if (code) location.href = leagueUrl(code); // league exists; open it (the draft starts from its page)
      else setStatus(st, "Couldn't start that right now. Try again.", "err");
    });
  }

  // ---------- /fantasy/league/?code= : one league
  var L = { code: null, scoring: null, scoringLoaded: false, stats: null, meta: undefined, members: {}, seats: {}, order: null, kicked: {}, final: null, draft: null, points: null, card: null, mounted: false, busy: false, err: "" };
  function myMember() { return me && L.members && L.members[me.uid] ? L.members[me.uid] : null; }
  function isCommish() { return !!(me && L.meta && L.meta.commish === me.uid); }
  function seatList() {
    // Seats in the commissioner's order, then anyone not yet placed (by join time).
    var bySeat = {};
    Object.keys(L.members || {}).forEach(function (uid) { var m = L.members[uid]; if (m && m.seat) bySeat[m.seat] = Object.assign({ uid: uid }, m); });
    var out = [];
    (L.order || []).forEach(function (s) { if (bySeat[s]) { out.push(bySeat[s]); delete bySeat[s]; } });
    Object.keys(bySeat).map(function (k) { return bySeat[k]; }).sort(function (a, b) { return (a.joinedAt || 0) - (b.joinedAt || 0); }).forEach(function (m) { out.push(m); });
    return out;
  }
  function poolFighters() {
    var out = [];
    ((L.card && L.card.bouts) || []).forEach(function (b) {
      ["fighterA", "fighterB"].forEach(function (side) { if (b[side] && b[side].id) out.push(b[side]); });
    });
    return out;
  }
  function slotsFor(n) { return Math.max(1, Math.min(MAX_PER_TEAM, Math.floor(poolFighters().length / Math.max(1, n)))); }
  // AI teams: the commissioner picks how many before Start. teamCount is the table's capacity (humans + AI).
  function humanCount() { return Object.keys(L.members || {}).length; }
  function aiBounds() {
    var max = Math.max(0, (L.meta.teamCount || 2) - humanCount());
    var min = L.meta.solo ? Math.min(1, max) : 0;
    return { min: min, max: max };
  }
  function lobbyHandoffs(members) {
    var taken = (members || seatList()).map(function (m) { return m.seat; }), out = {};
    Object.keys(L.handoffs || {}).forEach(function (st) { if (taken.indexOf(st) === -1 && L.handoffs[st]) out[st] = L.handoffs[st]; });
    return out;
  }
  function aiCount() {
    var b = aiBounds();
    var raw = L.meta.aiTeams != null ? Number(L.meta.aiTeams) : (L.meta.solo ? (L.meta.teamCount || 2) - humanCount() : 0);
    if (!isFinite(raw)) raw = 0;
    return Math.max(b.min, Math.min(b.max, Math.round(raw)));
  }
  // Solo: the human's chosen draft slot (1-based). 0 = Random/unset.
  function chosenPos(total) {
    var v = L.meta && L.meta.draftPos != null ? Number(L.meta.draftPos) : 0;
    if (!v || !isFinite(v) || v < 1) return 0;
    return Math.min(Math.round(v), total);
  }
  function ordinal(n) {
    var s = n % 10, t = n % 100;
    return n + (t >= 11 && t <= 13 ? "th" : s === 1 ? "st" : s === 2 ? "nd" : s === 3 ? "rd" : "th");
  }
  // Read-only scout view of the fight card for the lobby.
  function lobbyCardHtml() {
    var card = L.card;
    if (!card || !card.bouts || !card.bouts.length) return "";
    var groups = [["main", "Main Card"], ["prelims", "Prelims"], ["early", "Early Prelims"]];
    function ml(f) {
      var ln = f && f.odds && f.odds.moneyline ? String(f.odds.moneyline) : "";
      return ln ? ' <span class="fd-ml ' + (/^-/.test(ln) ? "fav" : "dog") + '">' + esc(ln.replace(/^-/, "\u2212")) + "</span>" : "";
    }
    function side(f) {
      if (!f) return "";
      return '<div class="lg-scout-f"><strong>' + esc(f.name) + "</strong>" + ml(f) +
        '<span class="lg-scout-meta">' + (f.record ? esc(f.record) : "") + (f.age != null ? (f.record ? " \u00b7 " : "") + "Age " + esc(String(f.age)) : "") + "</span></div>";
    }
    var h = "";
    groups.forEach(function (g) {
      var bs = card.bouts.filter(function (b) { return g[0] === "prelims" ? (b.card === "prelims" || (b.card !== "main" && b.card !== "early")) : b.card === g[0]; });
      if (!bs.length) return;
      h += '<h3 class="fx-group">' + g[1] + '</h3><div class="lg-scout-grid">' + bs.map(function (b) {
        return '<article class="lg-scout-bout"><div class="fx-bout-meta"><span class="fx-wc">' + esc(b.weightClass || "") + "</span>" + (b.label ? '<span class="fx-card-tag">' + esc(b.label) + "</span>" : "") + "</div>" +
          '<div class="lg-scout-row">' + side(b.fighterA) + '<span class="fx-vs">VS</span>' + side(b.fighterB) + "</div></article>";
      }).join("") + "</div>";
    });
    return '<section class="lg-panel lg-scout" id="lg-card-lineup"><h2>Fight <em>card lineup</em></h2>' +
      '<p class="lg-muted">Scout the card before you start. Nothing starts until the commissioner presses <strong>Start draft</strong> below.</p>' + h + "</section>";
  }
  function teamsLabel() {
    if (L.draft && L.draft.meta && L.draft.meta.snakeOrder) return L.draft.meta.snakeOrder.length + " teams";
    if (L.meta.status === "lobby") { var k = aiCount(), h = humanCount(); return (h + k) + " teams" + (k ? " (" + h + " + " + k + " AI)" : ""); }
    return humanCount() + " teams";
  }

  function inviteText() {
    var card = L.card || cardByKey(L.meta.cardKey) || {};
    return "Join my Garcia Report Fantasy league \"" + L.meta.name + "\" for " + (card.shortName || "the next card") + "! Code " + L.code + ": " + absLeagueUrl(L.code);
  }
  function leagueHtml() {
    if (L.meta === undefined) return '<p class="lg-muted">Loading league\u2026</p>';
    if (SEED.retired && SEED.retired[L.code]) return '<section class="lg-panel lg-retired"><h2>This league was <em>retired</em></h2>' +
      '<p class="lg-muted">The public ' + esc(SEED.retired[L.code]) + ' league has been replaced by <strong>Play against A.I.</strong>: you draft against A.I. teams right away, any time, with no waiting.</p>' +
      '<p><a class="lg-btn lg-btn-primary" href="/fantasy/leagues/#vs-ai">Play against A.I.</a></p></section>';
    if (!L.meta) return '<section class="lg-panel"><h2>League not found</h2><p class="lg-muted">Check the code <code>' + esc(L.code || "") + '</code> and try again.</p><p><a class="lg-btn" href="/fantasy/leagues/">Create or join a league</a></p></section>';
    var card = L.card || cardByKey(L.meta.cardKey) || {};
    var members = seatList();
    var mine = myMember();
    var status = L.meta.status;
    var draftStatus = L.draft && L.draft.meta && L.draft.meta.status;
    var h = '<div class="lg-hero"><span class="badge">' + (L.meta.solo ? "Play against A.I." : L.meta.open ? "Retired public league" : "Fantasy league") + "</span> " + sportChip(sportOf(L.meta)) + "<h1>" + esc(L.meta.name) + "</h1>" +
      '<p class="lead">' + esc((card.name || L.meta.cardKey) + (card.dateLabel ? " \u00b7 " + card.dateLabel : "")) + "</p>" +
      '<p class="lg-meta" id="lg-meta-line">' + metaLineInner(members, draftStatus) + "</p></div>";

    if (L.final) h += finalHtml();
    if (status === "lobby" && !L.meta.solo) {
      h += '<section class="lg-panel lg-invite"><h2>Invite your <em>friends</em></h2>' +
        (/[?&]new=1/.test(location.search) ? '<p class="lg-ok">League created. Send this link to your friends so they can join.</p>' : "") +
        '<div class="lg-share"><input id="lg-share-url" type="text" readonly value="' + esc(absLeagueUrl(L.code)) + '" aria-label="League link" />' +
        '<button type="button" class="lg-btn lg-btn-primary" data-act="copy">Copy link</button>' +
        (navigator.share ? '<button type="button" class="lg-btn" data-act="share">Share</button>' : "") + "</div>" +
        '<p class="lg-fine">Or tell them to open thegarciareport.com/fantasy/leagues and enter code <strong>' + esc(L.code) + "</strong>.</p>" +
        '<p class="lg-status" id="lg-share-status" role="status"></p></section>';
    }
    h += '<section class="lg-panel" id="lg-acct-wrap">' + accountHtml() + "</section>";

    if (status === "lobby") h += lobbyHtml(members, mine);
    h += scoringPanelHtml();
    if (status !== "lobby") {
      h += '<section class="lg-panel lg-draft-wrap"><div id="fd-app" aria-live="polite"><p class="fd-loading">Loading draft\u2026</p></div></section>';
      h += '<section class="lg-panel" id="lg-standings">' + standingsHtml() + "</section>";
    }
    h += rulesHtml(true);
    return h;
  }
  function metaLineInner(members, draftStatus) {
    return statusChip(L.meta, draftStatus) + " <span>Commissioner: <strong>" + esc(L.meta.commishName) + "</strong></span> <span>" + teamsLabel() + "</span> <span>Code <code>" + esc(L.code) + "</code></span>";
  }
  function lobbyHtml(members, mine) {
    var commish = isCommish();
    var lockPassed = L.meta.lockAt && Date.now() >= L.meta.lockAt;
    var rows = members.map(function (m, i) {
      var tools = "";
      if (commish && !L.meta.solo) {
        tools = '<span class="lg-tools">' +
          '<button type="button" class="lg-icon" data-act="up" data-seat="' + esc(m.seat) + '" aria-label="Move up"' + (i === 0 ? " disabled" : "") + ">\u2191</button>" +
          '<button type="button" class="lg-icon" data-act="down" data-seat="' + esc(m.seat) + '" aria-label="Move down"' + (i === members.length - 1 ? " disabled" : "") + ">\u2193</button>" +
          (m.uid !== me.uid ? '<button type="button" class="lg-icon lg-kick" data-act="kick" data-uid="' + esc(m.uid) + '" data-seat="' + esc(m.seat) + '" aria-label="Remove ' + esc(m.team) + '">\u2715</button>' : "") +
          "</span>";
      }
      return '<li><span class="lg-pos">' + (i + 1) + '</span><span class="lg-team"><strong>' + esc(m.team) + "</strong><span>" + esc(m.name) + (me && m.uid === me.uid ? " \u00b7 you" : "") + (m.uid === L.meta.commish ? " \u00b7 commissioner" : "") + "</span></span>" + tools + "</li>";
    }).join("");
    var n = members.length;
    var ai = aiCount();
    var bounds = aiBounds();
    var handedNow = lobbyHandoffs(members);
    var handedN = Object.keys(handedNow).length;
    var aiShown = Math.max(ai, handedN); // handed-off gyms stand in for planned A.I. teams
    var total = n + aiShown;
    var openSeats = L.meta.solo ? 0 : Math.max(0, L.meta.teamCount - n - aiShown);
    var soloHuman = !!L.meta.solo && n === 1;
    var pos = soloHuman ? chosenPos(total) : 0;
    if (soloHuman && pos) {
      // Preview: you at your chosen slot, AI teams in the remaining slots (shuffled at Start).
      rows = "";
      var aiLeft = ai;
      for (var k = 1; k <= total; k++) {
        if (k === pos) { var mm = members[0]; rows += '<li><span class="lg-pos">' + k + '</span><span class="lg-team"><strong>' + esc(mm.team) + "</strong><span>" + esc(mm.name) + " \u00b7 you \u00b7 your chosen spot</span></span></li>"; }
        else if (aiLeft-- > 0) rows += '<li class="lg-empty lg-ai-row"><span class="lg-pos">' + k + '</span><span class="lg-team"><strong>AI team' + AI_TAG + "</strong><span>Joins when the draft starts</span></span></li>";
      }
    } else {
      Object.keys(handedNow).forEach(function (st, e) { rows += '<li class="lg-empty lg-ai-row"><span class="lg-pos">' + (n + e + 1) + '</span><span class="lg-team"><strong>' + esc(handedNow[st].name) + AI_TAG + "</strong><span>Handed to the A.I. · joins when the draft starts</span></span></li>"; });
      for (var e = handedN; e < ai; e++) rows += '<li class="lg-empty lg-ai-row"><span class="lg-pos">' + (n + e + 1) + '</span><span class="lg-team"><strong>AI team' + AI_TAG + "</strong><span>Joins when the draft starts</span></span></li>";
      for (var o = 0; o < openSeats; o++) rows += '<li class="lg-empty"><span class="lg-pos">' + (n + ai + o + 1) + '</span><span class="lg-team"><strong>Open seat</strong><span>Waiting for a friend\u2026</span></span></li>';
    }
    var h = '<section class="lg-panel"><h2>Draft <em>order</em></h2>';
    // How many AI opponents: a clear control for the commissioner, editable until Start is pressed.
    if (commish) {
      h += '<div class="lg-ai-ctl"><div class="lg-ai-ctl-txt"><strong>AI opponents</strong><span>' + (L.meta.solo ? "Choose how many A.I. teams you play against." : "A.I. teams fill empty seats when you start.") + ' You can change this until you press Start.</span></div>' +
        '<div class="lg-stepper" role="group" aria-label="Number of AI teams">' +
        '<button type="button" class="lg-step" data-act="ai-dec" aria-label="Fewer AI teams"' + (ai <= bounds.min || L.busy ? " disabled" : "") + ">\u2212</button>" +
        '<output id="lg-ai-n" class="lg-step-n" aria-live="polite">' + ai + "</output>" +
        '<button type="button" class="lg-step" data-act="ai-inc" aria-label="More AI teams"' + (ai >= bounds.max || L.busy ? " disabled" : "") + ">+</button></div></div>" +
        '<p class="lg-fine">' + (L.meta.solo ? "1 to " + bounds.max + " A.I. teams (you + up to " + bounds.max + ")." : "0 to " + bounds.max + " A.I. teams (seats not taken by friends).") + "</p>";
    } else if (ai) {
      h += '<p class="lg-muted"><strong>' + ai + " A.I. team" + (ai === 1 ? "" : "s") + "</strong> will join when the commissioner starts the draft.</p>";
    }
    if (soloHuman) {
      var pb = "";
      for (var q = 1; q <= total; q++) pb += '<button type="button" class="lg-pos-btn' + (pos === q ? " on" : "") + '" data-act="pos-set" data-pos="' + q + '" aria-pressed="' + (pos === q) + '"' + (L.busy ? " disabled" : "") + ' aria-label="Pick ' + ordinal(q) + '">' + q + "</button>";
      h += '<div class="lg-ai-ctl lg-pos-ctl"><div class="lg-ai-ctl-txt"><strong>Your pick spot</strong><span>' +
        (pos ? "You're locked in to pick <strong>" + ordinal(pos) + "</strong>" + (L.posRandom ? " (chosen by Random)" : "") + "." : "Pick a spot, or press Random.") +
        " 1 to " + total + " (you + " + ai + " A.I.). You can change this until you press Start.</span></div>" +
        '<div class="lg-pos-grid" role="group" aria-label="Your pick spot">' + pb +
        '<button type="button" class="lg-pos-btn lg-pos-random' + (!pos ? " on" : "") + '" data-act="pos-random" aria-pressed="' + (!pos) + '"' + (L.busy ? " disabled" : "") + '>Random</button></div></div>';
    }
    h += '<p class="lg-muted">Snake draft: this order in odd rounds, reversed in even rounds. ' +
      (total >= 2 ? "With " + total + " teams, each team drafts <strong>" + slotsFor(total) + " fighters</strong>. " : "Needs at least 2 teams to start. ") +
      (ai ? (pos ? "The A.I. teams fill the other spots in a shuffled order at the start. " : soloHuman ? "Random: your spot is drawn when the draft starts. " : "The order is shuffled when the draft starts. ") : "") +
      (n === 1 && ai >= 1 ? "You're the only human, so there is no pick timer: take as long as you like. " : "") +
      (L.meta.autoStartAt ? "Scheduled for " + esc(fmtTime(L.meta.autoStartAt)) + " (the draft still only starts when the commissioner presses Start). " : "") +
      (L.meta.lockAt ? "Draft must start before " + esc(fmtTime(L.meta.lockAt)) + " (first fight)." : "") + "</p>" +
      '<ol class="lg-order">' + rows + "</ol>";
    h += "</section>" + lobbyCardHtml() + '<section class="lg-panel lg-start-panel">';
    if (L.err) h += '<p class="lg-status lg-status-err" role="alert">' + esc(L.err) + "</p>";
    if (commish) {
      h += '<div class="lg-actions">' +
        (L.meta.solo ? "" : '<button type="button" class="lg-btn" data-act="shuffle"' + (n < 2 || L.busy ? " disabled" : "") + ">Randomize order</button>") +
        '<button type="button" class="lg-btn lg-btn-primary lg-start" data-act="start"' + (total < 2 || L.busy || lockPassed ? " disabled" : "") + ">" +
        (L.meta.solo ? "Start draft vs " + ai + " AI" : "Start draft" + (total < 2 ? " (need 2+ teams)" : " with " + total + " teams")) + "</button></div>" +
        (L.meta.solo ? '<p class="lg-fine">Nothing starts until you press Start draft. Once it starts, the A.I. count and scoring lock.</p>'
          : '<p class="lg-fine">Nothing starts until you press Start draft. Make sure your friends have the page open. ' + (n >= 2 ? "Anyone who isn't there gets auto-picks when their 90-second clock runs out. " : "") + "Once it starts, the A.I. count and scoring lock.</p>");
    } else if (mine) {
      h += '<p class="lg-muted lg-wait">Waiting for the commissioner (<strong>' + esc(L.meta.commishName) + "</strong>) to start the draft. Keep this page open, and it'll switch to the draft room on its own.</p>";
    }
    h += "</section>";
    if (mine && !commish && !L.meta.open) h += '<section class="lg-panel"><p><button type="button" class="lg-link" data-act="leave">Leave this league</button></p></section>';
    if (!mine && authReady) h += joinHtml(members);
    return h;
  }
  function joinHtml(members) {
    var full = members.length >= L.meta.teamCount;
    var body;
    if (L.meta.lockAt && Date.now() >= L.meta.lockAt) body = '<p class="lg-muted">This card has started, so joining is closed.</p>';
    else if (full) body = '<p class="lg-muted">This league is full.' + (L.meta.open ? "" : " Ask the commissioner to make room, or") + ' <a href="/fantasy/leagues/">start your own league</a>.</p>';
    else if (!me) body = '<p class="lg-muted">Sign in above to join. Then you can name your team.</p>';
    else if (L.kicked && L.kicked[me.uid]) body = '<p class="lg-muted">The commissioner removed you from this league.</p>';
    else body = '<div class="lg-row"><label class="lg-field lg-grow"><span>Your team name</span><input id="lg-team" type="text" maxlength="24" value="' + esc(me.name) + '" /></label><button type="button" class="lg-btn lg-btn-primary" data-act="join">Join league</button></div><p class="lg-status" id="lg-join-status" role="status"></p>';
    return '<section class="lg-panel"><h2>Join <em>' + esc(L.meta.name) + "</em></h2>" + body + "</section>";
  }
  var MeTier = { exact: "exact", family: "right method", fighter: "right fighter", draw: "draw", miss: "missed", "void": "no contest" };
  // ---------- Live Fight-Night Mode (Dec 12, 2026): fighterStats/{cardKey}/_live is written by the box's
  // 20-second ufc.com poller (pickem-backend/live-poller-ufc.js). While it's there (and the league isn't final),
  // standings recompute on every RTDB update with live rank arrows, gold flashes and per-fighter live badges/stats.
  var LIVE = { sig: null, ranks: {}, prevRanks: {}, pts: {}, prevPts: {}, fpts: {}, prevFpts: {}, flashUntil: 0 };
  var LIVE_OPEN = {};
  function liveInfo() { var lv = L.stats && L.stats._live; return lv && !L.final && L.meta && L.meta.status !== "archived" ? lv : null; }
  function lastName(n) { n = String(n || ""); var p = n.trim().split(/\s+/); return p.length > 1 ? p.slice(1).join(" ") : n; }
  function fmtGc(s) { s = Math.max(0, Math.round(Number(s) || 0)); return Math.floor(s / 60) + ":" + (s % 60 < 10 ? "0" : "") + (s % 60); }
  var LIVE_M = { ko: "KO", sub: "SUB", ud: "UD", sd: "SD", md: "MD", dq: "DQ", draw: "Draw", nc: "NC" };
  function boutOfFighter(fid) {
    var bs = (L.card && L.card.bouts) || [];
    for (var i = 0; i < bs.length; i++) if ((bs[i].fighterA && bs[i].fighterA.id === fid) || (bs[i].fighterB && bs[i].fighterB.id === fid)) return bs[i].id;
    var st = L.stats && L.stats[fid];
    return st && st._boutId ? st._boutId : null;
  }
  function liveBadge(fid, lv) {
    var st = L.stats && L.stats[fid], bid = boutOfFighter(fid), b = (lv.bouts && bid && lv.bouts[bid]) || {};
    var s = (st && st._status) || b.s || "upcoming";
    if (s === "live") { var rd = (st && st._round) || b.r; return '<span class="lg-lv-b lg-lv-in"><i></i>IN FIGHT' + (rd ? " \u00b7 R" + esc(String(rd)) : "") + "</span>"; }
    if (s === "final" && st) {
      var res = st.res === "win" ? "W" : st.res === "loss" ? "L" : st.res === "draw" ? "D" : "NC";
      var m = LIVE_M[st.m] || "";
      var how = st.res === "win" || st.res === "loss" ? " (" + m + ((st.m === "ko" || st.m === "sub") && st.rd ? " R" + st.rd : "") + ")" : "";
      return '<span class="lg-lv-b lg-lv-fin lg-lv-' + res.toLowerCase() + '">FINAL \u00b7 ' + esc(res + how) + "</span>";
    }
    if (s === "cancelled") return '<span class="lg-lv-b lg-lv-up">CANCELLED</span>';
    return '<span class="lg-lv-b lg-lv-up">UPCOMING</span>';
  }
  function liveChips(fid) {
    var st = L.stats && L.stats[fid];
    if (!st || (st._status !== "live" && st._status !== "final")) return "";
    var c = [(Number(st.sig) || 0) + " SS", (Number(st.kd) || 0) + " KD", (Number(st.td) || 0) + " TD"];
    if (Number(st.tds)) c.push(st.tds + " TD STOP");
    c.push(fmtGc(st.gc) + " GC");
    return '<span class="lg-lv-chips">' + c.map(function (x) { return "<span>" + esc(x) + "</span>"; }).join("") + "</span>";
  }
  function liveTrack(st, lv) {
    var sig = String(lv.updatedAt || "") + "|" + st.map(function (t) { return t.seat + ":" + t.pts; }).join(",");
    if (sig === LIVE.sig) return;
    var first = LIVE.sig === null;
    LIVE.prevRanks = LIVE.ranks; LIVE.prevPts = LIVE.pts; LIVE.prevFpts = LIVE.fpts;
    LIVE.ranks = {}; LIVE.pts = {}; LIVE.fpts = {};
    st.forEach(function (t, i) { LIVE.ranks[t.seat] = i + 1; LIVE.pts[t.seat] = t.pts; t.fighters.forEach(function (f) { LIVE.fpts[t.seat + "/" + f.id] = f.pts; }); });
    if (first) { LIVE.prevRanks = LIVE.ranks; LIVE.prevPts = LIVE.pts; LIVE.prevFpts = LIVE.fpts; }
    LIVE.sig = sig;
    LIVE.flashUntil = first ? 0 : Date.now() + 1800;
  }
  function liveBannerHtml(lv) {
    var tot = lv.boutsTotal || 0, fin = lv.boutsFinal || 0;
    if (lv.status === "final") return '<div class="lg-live-banner lg-live-done"><span class="pk-live-dot lg-dot-off"></span><div><b>Fight night final \u00b7 ' + fin + " of " + tot + ' bouts final</b><span>Live points from ufc.com\u2019s fight tracker. Official stats lock in after the card.</span></div></div>';
    var a = lv.activeBout;
    return '<div class="lg-live-banner" role="status"><span class="pk-live-dot"></span><div><b>Live fight night \u00b7 ' + fin + " of " + tot + " bouts final \u00b7 Updating live</b>" +
      (a ? '<span class="lg-live-now">Now in Octagon: <strong>' + esc(lastName(a.a)) + " vs. " + esc(lastName(a.b)) + "</strong>" + (a.round ? " \u00b7 Rd " + esc(String(a.round)) : "") + (a.clock ? " \u00b7 " + esc(String(a.clock)) : "") + "</span>" : '<span class="lg-live-now">Between fights \u00b7 next bout up soon</span>') +
      "</div></div>";
  }
  function liveStandingsHtml(st, lv) {
    liveTrack(st, lv);
    var flash = Date.now() < LIVE.flashUntil;
    var pool = (L.draft.pool) || {};
    var lines = L.draft.lines || {};
    var my = me && myMember() && myMember().seat;
    var rows = st.map(function (t, i) {
      var fighters = t.fighters.map(function (f) {
        var nm = (pool[f.id] && pool[f.id].name) || f.id;
        var ln = lines[f.id];
        var pv = LIVE.prevFpts[t.seat + "/" + f.id];
        var fl = flash && pv != null && pv !== f.pts ? (f.pts > pv ? " lg-flash" : " lg-flash-dn") : "";
        return '<li class="lg-lv-f' + fl + '"><span class="lg-lv-name"><span>' + esc(nm) + (ln ? ' <span class="fd-ml ' + (/^-/.test(ln) ? "fav" : "dog") + '">' + esc(String(ln).replace(/^-/, "\u2212")) + "</span>" : "") + "</span>" +
          '<span class="lg-lv-meta">' + liveBadge(f.id, lv) + liveChips(f.id) + "</span></span><span class=\"lg-lv-pts\">" +
          (f.scored ? esc(String(f.pts)) + (f.mult > 1 ? ' <span class="lg-dog">\uD83D\uDC36 ' + f.mult + "x</span>" : "") : "\u2014") + "</span></li>";
      }).join("");
      if (t.me) fighters = '<li class="lg-me-row"><span>\uD83E\uDD4A Main event: ' + esc(t.me.label) + '</span><span>' + (t.me.scored ? esc(String(t.me.pts)) : "\u2014") + "</span></li>" + fighters;
      var d = (LIVE.prevRanks[t.seat] || i + 1) - (i + 1);
      var mv = d > 0 ? '<span class="lg-mv up">\u25B2' + d + "</span>" : d < 0 ? '<span class="lg-mv dn">\u25BC' + -d + "</span>" : '<span class="lg-mv">\u2014</span>';
      var pp = LIVE.prevPts[t.seat];
      var tfl = flash && pp != null && pp !== t.pts ? (t.pts > pp ? " lg-flash" : " lg-flash-dn") : "";
      var open = LIVE_OPEN[t.seat] != null ? LIVE_OPEN[t.seat] : t.seat === my;
      var left = t.fighters.filter(function (f) { var s = L.stats && L.stats[f.id]; return !s || s._status !== "final"; }).length;
      return '<li class="lg-st-row lg-st-live' + (t.seat === my ? " mine" : "") + '"><details data-live-seat="' + esc(t.seat) + '"' + (open ? " open" : "") + '><summary class="' + tfl.trim() + '"><span class="lg-pos">' + (i + 1) + "</span>" + mv +
        '<span class="lg-team"><strong>' + esc(t.team) + (t.ai ? AI_TAG : "") + "</strong><span>" + (t.ai ? "AI team" : esc(t.owner)) + " \u00b7 " + left + " left</span></span>" +
        '<span class="lg-pts">' + esc(String(t.pts)) + '<small>PTS</small></span></summary><ul class="lg-fighters lg-fighters-live">' + fighters + "</ul></details></li>";
    }).join("");
    return liveBannerHtml(lv) + '<h2>Live <em>standings</em> ' + (SX(sportOf(L.meta)).isStandard(L.scoring) ? "" : '<span class="lg-custom">Custom scoring</span>') + "</h2>" +
      '<p class="lg-muted">' + (lv.status === "final" ? "Every bout is in. Points update with the official stats after the card." : "Points tick up as the fights happen, with no refresh. Tap a team to see each fighter live.") + "</p>" +
      '<ol class="lg-standings lg-standings-live">' + rows + "</ol>";
  }
  document.addEventListener("toggle", function (e) {
    var d = e.target;
    if (d && d.getAttribute && d.getAttribute("data-live-seat")) LIVE_OPEN[d.getAttribute("data-live-seat")] = d.open;
  }, true);
  function standingsHtml() {
    if (!L.draft || !L.draft.meta) return "<h2>Standings</h2><p class=\"lg-muted\">Waiting for the draft\u2026</p>";
    var st = computeStandings();
    var lv = liveInfo();
    if (lv) return liveStandingsHtml(st, lv);
    var scored = (L.stats && Object.keys(L.stats).length) || (L.points && Object.keys(L.points).length);
    var pool = (L.draft.pool) || {};
    var lines = L.draft.lines || {};
    var rows = st.map(function (t, i) {
      var fighters = t.fighters.map(function (f) {
        var nm = (pool[f.id] && pool[f.id].name) || f.id;
        var ln = lines[f.id];
        return "<li><span>" + esc(nm) + (ln ? ' <span class="fd-ml ' + (/^-/.test(ln) ? "fav" : "dog") + '">' + esc(String(ln).replace(/^-/, "\u2212")) + "</span>" : "") + "</span><span>" +
          (f.scored ? esc(String(f.pts)) + (f.mult > 1 ? ' <span class="lg-dog">\uD83D\uDC36 ' + f.mult + "x</span>" : "") : "\u2014") + "</span></li>";
      }).join("");
      if (t.me) fighters = '<li class="lg-me-row"><span>\uD83E\uDD4A Main event: ' + esc(t.me.label) + '</span><span>' + (t.me.scored ? esc(String(t.me.pts)) + (t.me.tier ? ' <span class="lg-me-tier lg-me-' + esc(t.me.tier) + '">' + esc(MeTier[t.me.tier] || "") + "</span>" : "") : "\u2014") + "</span></li>" + fighters;
      return '<li class="lg-st-row' + (me && myMember() && myMember().seat === t.seat ? " mine" : "") + '"><details><summary><span class="lg-pos">' + (i + 1) + '</span><span class="lg-team"><strong>' + esc(t.team) + (t.ai ? AI_TAG : "") + "</strong><span>" + (t.ai ? "AI team" : esc(t.owner)) + '</span></span><span class="lg-pts">' + (scored ? esc(String(t.pts)) : "0") + '</span></summary><ul class="lg-fighters">' + fighters + "</ul></details></li>";
    }).join("");
    return '<h2>League <em>standings</em> ' + (SX(sportOf(L.meta)).isStandard(L.scoring) ? "" : '<span class="lg-custom">Custom scoring</span>') + "</h2>" +
      (scored ? '<p class="lg-muted">Points are in. Tap a team to see each fighter.</p>' : '<p class="lg-muted">Points post automatically after the card is scored. Tap a team to see its roster.</p>') +
      '<ol class="lg-standings">' + rows + "</ol>";
  }
  function finalHtml() {
    var f = L.final;
    var note = f && f.custom ? '<p class="lg-fine"><span class="lg-custom">Custom scoring</span> This league used its own point values.</p>' : "";
    return finalCore(f).replace(/<\/section>$/, note + "</section>");
  }
  function finalCore(f) {
    if (!f.champion) return '<section class="lg-panel lg-final"><h2>Final</h2><p class="lg-muted">' + esc(f.note || "This league didn't draft before the card.") + "</p></section>";
    if (f.champion.ai) {
      var best = (f.standings || []).filter(function (t) { return !t.ai; })[0];
      return '<section class="lg-panel lg-final"><span class="lg-kicker">League champion</span><h2>\uD83E\uDD16 ' + esc(f.champion.team) + AI_TAG + '</h2><p class="lg-ai-taunt"><strong>And you thought you could be champion? You got KO\u2019d by a sparring partner buddy! Better luck next time.</strong></p><p class="lg-muted">' + esc(f.champion.team) + " won with " + esc(String(f.champion.pts)) + " pts." +
        (best ? " Best human: <strong>" + esc(best.team) + "</strong> with " + esc(String(best.pts)) + " pts." : "") + "</p></section>";
    }
    var cme = (f.standings || []).filter(function (t) { return t.seat === f.champion.seat; })[0];
    cme = cme && cme.me;
    return '<section class="lg-panel lg-final"><span class="lg-kicker">League champion</span><h2>\uD83D\uDC51 ' + esc(f.champion.team) + '</h2><p class="lg-muted">' + esc(f.champion.owner) + " \u00b7 " + esc(String(f.champion.pts)) + " pts" + ((f.standings || []).some(function (t) { return t.ai; }) ? " \u00b7 beat the AI" : "") + "</p>" +
      (cme ? '<p class="lg-fine">\uD83E\uDD4A Main event pick: <strong>' + esc(cme.label) + "</strong> \u00b7 " + esc(String(cme.pts)) + " pts" + (cme.tier ? " (" + esc(MeTier[cme.tier] || cme.tier) + ")" : "") + "</p>" : "") + "</section>";
  }

  function leagueAct(act, b) {
    var code = L.code;
    if (act === "copy") {
      var inp = $("lg-share-url");
      var txt = inviteText();
      (navigator.clipboard ? navigator.clipboard.writeText(txt) : Promise.reject()).then(function () {
        setStatus("lg-share-status", "Invite copied. Paste it in a text to your friends.", "ok");
      }).catch(function () { inp.select(); document.execCommand && document.execCommand("copy"); setStatus("lg-share-status", "Link copied.", "ok"); });
      return;
    }
    if (act === "share") { navigator.share({ title: L.meta.name, text: inviteText(), url: absLeagueUrl(code) }).catch(function () {}); return; }
    if (act === "join") {
      var team = ($("lg-team").value || "").trim();
      var err = teamNameError(team, 2, 24);
      if (err) return setStatus("lg-join-status", err, "err");
      setStatus("lg-join-status", "Joining\u2026");
      var used = {}; Object.keys(L.seats || {}).forEach(function (s) { used[s] = 1; });
      var seat = null;
      for (var i = 1; i <= L.meta.teamCount; i++) if (!used["t" + i]) { seat = "t" + i; break; }
      if (!seat) return setStatus("lg-join-status", "This league just filled up.", "err");
      freeSlot().then(function (slot) {
        if (!slot && !L.meta.open) throw new Error("cap");
        var p = {}, sv = firebase.database.ServerValue.TIMESTAMP;
        var m = { name: me.name, team: team, seat: seat, joinedAt: sv };
        if (slot) { m.slot = slot; p["userLeagues/" + me.uid + "/" + slot] = code; }
        p["leagues/" + code + "/seats/" + seat] = me.uid;
        p["leagues/" + code + "/members/" + me.uid] = m;
        return rdb.ref().update(p);
      }).then(function () { setStatus("lg-join-status", "You're in!", "ok"); })
        .catch(function (e) {
          if (e && e.message === "cap") setStatus("lg-join-status", "You're already in " + MAX_SLOTS + " active leagues. Leave one first.", "err");
          else setStatus("lg-join-status", "Couldn't join. That seat may have just been taken, or the name isn't allowed. Try again.", "err");
        });
      return;
    }
    if (act === "leave") {
      if (!confirm("Leave " + L.meta.name + "?")) return;
      var mm = myMember(); var p2 = {};
      p2["leagues/" + code + "/members/" + me.uid] = null;
      p2["leagues/" + code + "/seats/" + mm.seat] = null;
      if (mm.slot) p2["userLeagues/" + me.uid + "/" + mm.slot] = null;
      rdb.ref().update(p2).catch(function () { L.err = "Couldn't leave right now."; render(); });
      return;
    }
    if (act === "kick") {
      var uid = b.getAttribute("data-uid"), seatK = b.getAttribute("data-seat");
      var who = L.members[uid];
      if (!confirm("Remove " + (who ? who.team : "this team") + " from the league?")) return;
      var p3 = {};
      p3["leagues/" + code + "/members/" + uid] = null;
      p3["leagues/" + code + "/seats/" + seatK] = null;
      p3["leagues/" + code + "/kicked/" + uid] = true;
      p3["leagues/" + code + "/order"] = seatList().map(function (m) { return m.seat; }).filter(function (s) { return s !== seatK; });
      rdb.ref().update(p3).catch(function () { L.err = "Couldn't remove that team."; render(); });
      return;
    }
    if (act === "up" || act === "down" || act === "shuffle") {
      var order = seatList().map(function (m) { return m.seat; });
      if (act === "shuffle") {
        for (var k = order.length - 1; k > 0; k--) { var j = Math.floor(Math.random() * (k + 1)); var t = order[k]; order[k] = order[j]; order[j] = t; }
      } else {
        var s = b.getAttribute("data-seat"), idx = order.indexOf(s), to = act === "up" ? idx - 1 : idx + 1;
        if (idx < 0 || to < 0 || to >= order.length) return;
        order[idx] = order[to]; order[to] = s;
      }
      rdb.ref("leagues/" + code + "/order").set(order).catch(function () { L.err = "Couldn't save the order."; render(); });
      return;
    }
    if (act === "start") startLeagueDraft();
    if (act === "ai-inc") changeAi(1);
    if (act === "ai-dec") changeAi(-1);
    if (act === "pos-set") setPos(Number(b.getAttribute("data-pos")), false);
    if (act === "pos-random") {
      var tot = humanCount() + aiCount();
      setPos(1 + Math.floor(Math.random() * tot), true);
    }
    if (act === "save-scoring") {
      if (!isCommish() || L.meta.status !== "lobby" || L.meta.open || L.draft) return;
      var sc = readScoring("lg-ed-sc", sportOf(L.meta));
      if (sc.err) return setStatus("lg-sc-status", sc.err, "err");
      setStatus("lg-sc-status", "Saving\u2026");
      rdb.ref("leagues/" + code + "/scoring").set(sc.s).then(function () {
        delete SC_EDIT["lg-ed-sc"];
        render();
        setStatus("lg-sc-status", sc.s ? "Saved. Custom scoring is on." : "Saved. Back to Garcia Report standard.", "ok");
      }).catch(function () { setStatus("lg-sc-status", "Couldn't save. Scoring locks once the draft starts.", "err"); });
    }
  }
  /** The whole draft document: snake turns, the fighter pool, BetOnline lines (locked now), team shells. */
  /** Boxing: the card's main event (label "Main Event", else the first bout) with both boxers, or null. */
  function mainBout(card) {
    var bs = (card.bouts || []).filter(function (b) { return b.fighterA && b.fighterA.id && b.fighterB && b.fighterB.id; });
    return bs.filter(function (b) { return b.label === "Main Event"; })[0] || bs[0] || null;
  }
  function makeDraft(card, leagueName, order, bySeat, bots) {
    var n = order.length, now = Date.now();
    bots = bots || {};
    // Boxing: round 1 is the Main Event round (fighter + method combos, each exclusive); both main-event boxers leave the regular pool.
    var mb = card.sport === "boxing" ? mainBout(card) : null;
    var me = mb ? SCR.meBoard([{ id: mb.fighterA.id, name: mb.fighterA.name }, { id: mb.fighterB.id, name: mb.fighterB.name }], mb.rounds || 12, n) : null;
    var fCount = cardFighterCount(card) - (me ? 2 : 0);
    var slots = Math.max(1, Math.min(MAX_PER_TEAM, Math.floor(fCount / n)));
    var turns = [];
    for (var i = 0; i < n * (slots + (me ? 1 : 0)); i++) {
      var r = Math.floor(i / n), pos = i % n;
      turns.push(order[r % 2 === 0 ? pos : n - 1 - pos]);
    }
    var pool = {}, lines = {};
    (card.bouts || []).forEach(function (b) {
      ["fighterA", "fighterB"].forEach(function (side) {
        var f = b[side];
        if (!f || !f.id) return;
        var opp = b[side === "fighterA" ? "fighterB" : "fighterA"];
        if (f.odds && f.odds.moneyline) lines[f.id] = String(f.odds.moneyline);
        if (me && mb && b.id === mb.id) return; // main-event boxers are drafted through the Main Event board, not the pool
        pool[f.id] = { id: f.id, name: f.name, rank: f.rank == null ? null : f.rank, boutId: b.id, opponentId: opp ? opp.id : null, weight: b.weightClass || "", card: b.card || "prelims", available: true };
      });
    });
    var teams = {};
    order.forEach(function (sd) {
      if (bots[sd]) teams[sd] = { id: sd, name: bots[sd].name, owner: "AI", claimed: true, ai: true, strategy: bots[sd].strategy };
      else teams[sd] = { id: sd, name: bySeat[sd].team, owner: bySeat[sd].name, claimed: true };
    });
    var humanN = order.filter(function (sd) { return !bots[sd]; }).length;
    var meta = { leagueName: leagueName, updatedAt: now, status: "drafting", draftLockAt: "", snakeOrder: order, turns: turns, round: 1, pickIndex: 0, slots: slots, pickSeconds: PICK_SECONDS, pickStartedAt: now, pickDeadlineMs: now + PICK_SECONDS * 1000, version: 1 };
    // Exactly one human against A.I. teams: no pick clock at all.
    if (humanN === 1) { delete meta.pickStartedAt; delete meta.pickDeadlineMs; meta.noClock = true; }
    else {
      // 2+ humans: 90 s pre-draft countdown on server time. startsAt = the server time the commissioner pressed Start, + 90 s.
      meta.startsAt = firebase.database.ServerValue.TIMESTAMP; // server time of Start; countdown ends COUNTDOWN_SECONDS later
      delete meta.pickStartedAt; delete meta.pickDeadlineMs;
    }
    if (me) { meta.meCount = n; me.picks = {}; }
    var out = { meta: meta, teams: teams, pool: pool, lines: lines };
    if (me) out.me = me;
    return out;
  }
  function cardFighterCount(card) {
    var c = 0;
    (card.bouts || []).forEach(function (b) { if (b.fighterA) c++; if (b.fighterB) c++; });
    return c;
  }
  function startLeagueDraft() {
    // Only the commissioner's button starts a draft (never a timer or a schedule).
    if (!L.meta || L.meta.status !== "lobby" || L.busy || !isCommish()) return;
    var humans = seatList().map(function (m) { return m.seat; });
    var order = humans.slice(), bots = {};
    var ai = aiCount();
    var handed = {};
    Object.keys(L.handoffs || {}).forEach(function (st) { if (humans.indexOf(st) === -1 && L.handoffs[st]) handed[st] = L.handoffs[st]; });
    var handedSeats = Object.keys(handed);
    if (humans.length + Math.max(ai, handedSeats.length) < 2) { L.err = L.meta.solo ? "Add at least one A.I. team." : "You need at least 2 teams (friends or A.I.)."; render(); return; }
    if (humans.length < 1) { L.err = "Join the league first."; render(); return; }
    if (!L.card) { L.err = "Card data is still loading. Try again in a second."; render(); return; }
    if (ai || handedSeats.length) {
      // The chosen number of A.I. teams take free seats, then the whole table is shuffled.
      // Gyms handed to the A.I. in the lobby keep their seat and name. They take the place of planned A.I.
      // teams so the table doesn't grow; any beyond that number are added.
      var free = [];
      var extraAi = Math.max(0, ai - handedSeats.length);
      for (var i = 1; i <= L.meta.teamCount && free.length < extraAi; i++) if (humans.indexOf("t" + i) === -1 && handedSeats.indexOf("t" + i) === -1) free.push("t" + i);
      bots = makeBots(free, sportOf(L.meta));
      handedSeats.forEach(function (st) { bots[st] = { name: handed[st].name, strategy: handed[st].strategy || "balanced", ai: true }; });
      free = free.concat(handedSeats);
      var posN = humans.length === 1 && L.meta.solo ? chosenPos(humans.length + ai) : 0;
      if (posN) {
        // Solo: you take your chosen spot; the A.I. teams are shuffled into the rest.
        var aiSh = shuffle(free.slice());
        order = [];
        for (var z = 1; z <= humans.length + ai; z++) order.push(z === posN ? humans[0] : aiSh.shift());
      } else {
        order = shuffle(humans.concat(free));
      }
    }
    L.busy = true; L.err = ""; render();
    var by = {};
    Object.keys(L.members).forEach(function (uid) { by[L.members[uid].seat] = L.members[uid]; });
    var p = {};
    if (Object.keys(bots).length) p["leagues/" + L.code + "/bots"] = bots;
    p["leagues/" + L.code + "/draft"] = makeDraft(L.card, L.meta.name, order, by, bots);
    p["leagues/" + L.code + "/meta/status"] = "drafting";
    rdb.ref().update(p).then(function () { L.busy = false; }).catch(function () {
      L.busy = false; L.err = "Couldn't start the draft. Someone may have just joined or left. Try again."; render();
    });
  }
  function changeAi(delta) {
    if (!isCommish() || !L.meta || L.meta.status !== "lobby" || L.draft || L.busy) return;
    var b = aiBounds(), cur = aiCount(), next = Math.max(b.min, Math.min(b.max, cur + delta));
    if (next === cur) return;
    L.err = "";
    rdb.ref("leagues/" + L.code + "/meta/aiTeams").set(next).then(function () { clampPosAfterAi(); }).catch(function () { L.err = "Couldn't change the A.I. count. The draft may have started."; render(); });
  }
  function setPos(v, viaRandom) {
    if (!isCommish() || !L.meta || !L.meta.solo || L.meta.status !== "lobby" || L.draft || L.busy) return;
    var tot = humanCount() + aiCount();
    if (!(v >= 1 && v <= tot)) return;
    L.err = "";
    rdb.ref("leagues/" + L.code + "/meta/draftPos").set(v).then(function () {
      L.posRandom = !!viaRandom;
      render();
    }).catch(function () { L.err = "Couldn't save your pick spot. The draft may have started."; render(); });
  }
  // The AI count changed: a chosen spot past the new team count moves to the last spot.
  function clampPosAfterAi() {
    if (!L.meta || !L.meta.solo || L.meta.status !== "lobby" || L.meta.draftPos == null || L.draft) return;
    var tot = humanCount() + aiCount();
    if (Number(L.meta.draftPos) > tot) rdb.ref("leagues/" + L.code + "/meta/draftPos").set(tot).catch(function () {});
  }
  function mountDraft() {
    if (L.mounted || !L.card || !L.draft || !L.draft.meta || !L.scoringLoaded || !$("fd-app")) return;
    L.mounted = true;
    var d = L.draft, lines = d.lines || {};
    var mine = myMember();
    var bySeat = {};
    Object.keys(L.members).forEach(function (uid) { bySeat[L.members[uid].seat] = L.members[uid]; });
    var bouts = (L.card.bouts || []).map(function (b) {
      var nb = JSON.parse(JSON.stringify(b));
      ["fighterA", "fighterB"].forEach(function (side) {
        var f = nb[side]; if (!f) return;
        var ln = lines[f.id];
        if (ln) f.odds = { moneyline: ln, role: /^-/.test(ln) ? "favorite" : "underdog", book: "BetOnline" };
        else delete f.odds;
      });
      return nb;
    });
    var seed = {
      leagueName: L.meta.name,
      title: L.meta.name,
      draftTitle: L.meta.name + " \u00b7 " + (sportOf(L.meta) === "boxing" ? "Boxing" : "UFC") + " live draft",
      subtitle: (L.card.name || "") + (L.card.dateLabel ? " \u00b7 " + L.card.dateLabel : ""),
      event: { aka: L.card.shortName },
      format: { fightersPerTeam: d.meta.slots, pickSeconds: d.meta.pickSeconds || PICK_SECONDS, rounds: d.meta.slots, draftType: "snake" },
      draftOrder: d.meta.snakeOrder,
      draftOrderBasis: null,
      eventKey: "lg-" + L.code,
      roomCode: L.code,
      draftPath: "leagues/" + L.code + "/draft",
      crowned: [],
      teams: d.meta.snakeOrder.map(function (s) { var m = bySeat[s] || {}; var t = (d.teams || {})[s] || {}; return { id: s, name: m.team || t.name || s, coach: m.name || t.owner || "", ai: !m.name && (!!t.ai || !!(L.handoffs && L.handoffs[s])), strategy: t.strategy || (L.handoffs && L.handoffs[s] && L.handoffs[s].strategy) || null }; }),
      bouts: bouts,
      scoring: !SX(sportOf(L.meta)).boost || SCR.normalize(L.scoring).dog === "off" ? {} : { underdogBoost: { summary: dogSummary(SCR.normalize(L.scoring).dog), formula: { type: "banded", minLine: DOG.minLine, firstBandMax: DOG.firstBandMax, firstBandMult: DOG.firstBandMult, stepStart: DOG.stepStart, stepSize: DOG.stepSize, stepStartMult: DOG.stepStartMult, stepIncrement: DOG.stepIncrement } } },
      league: { code: L.code, sport: sportOf(L.meta), me: !!(d.me && d.me.combos), scoring: L.scoring || null, humanCount: d.meta.snakeOrder.filter(function (sd) { return !(d.teams && d.teams[sd] && d.teams[sd].ai); }).length, myTeamId: mine ? mine.seat : null, myName: mine ? mine.name : (me ? me.name : "Spectator") },
    };
    var s = document.createElement("script");
    s.type = "application/json"; s.id = "fd-seed";
    s.textContent = JSON.stringify(seed);
    document.body.appendChild(s);
    loadScript(SEED.draftJs);
  }

  // ---------- My profile (/fantasy/profile/): everything one signed-in player has done on the site.
  // Cheap by design: finished leagues come from ONE read (userLeagueHistory/<uid>, a compact summary the
  // scoring job writes per player: place, points, opponents, drafted fighters). Active leagues use the
  // userLeagues slots already loaded for the hub. Details of an active league and Pick'em load only on tap.
  var PF = { open: {}, detail: {}, pk: null };
  var METHOD_LABEL_PF = { KO: "KO/TKO", SUB: "Submission", DEC: "Decision" };
  function ordinal(n) { var s = ["th", "st", "nd", "rd"], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); }
  function cardLabel(key) {
    var c = cardByKey(key);
    if (c) return c.shortName + " \u00b7 " + c.dateLabel;
    var m = String(key || "").match(/^ufc-(\d+)-/);
    return m ? "UFC " + m[1] : String(key || "");
  }
  function fmtDate(ms) {
    if (!ms) return "";
    try { return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }); } catch (e) { return ""; }
  }
  function finishedList() {
    var h = myHistRaw || {};
    return Object.keys(h).map(function (code) { var e = h[code] || {}; e.code = code; return e; })
      .sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
  }
  function pfStats(fin) {
    var scored = fin.filter(function (e) { return e.place; });
    var wins = scored.filter(function (e) { return e.champ; }).length;
    var pts = 0, placeSum = 0, best = null;
    scored.forEach(function (e) { pts += Number(e.pts) || 0; placeSum += e.place; if (best == null || e.place < best) best = e.place; });
    var bySolo = { ai: [0, 0], fr: [0, 0] };
    scored.forEach(function (e) { var b = e.solo ? bySolo.ai : bySolo.fr; b[1]++; if (e.champ) b[0]++; });
    var cnt = {}, top = null;
    fin.forEach(function (e) {
      (e.roster || []).forEach(function (r) {
        var c = cnt[r.id] || (cnt[r.id] = { name: r.n, n: 0, pts: 0 });
        c.n++; c.pts += Number(r.pts) || 0;
        if (!top || r.pts > top.pts) top = { name: r.n, pts: r.pts, league: e.name };
      });
    });
    var fav = null;
    Object.keys(cnt).forEach(function (k) { var c = cnt[k]; if (!fav || c.n > fav.n || (c.n === fav.n && c.pts > fav.pts)) fav = c; });
    return { scored: scored.length, wins: wins, pts: SCR.r2(pts), avg: scored.length ? Math.round(placeSum / scored.length * 10) / 10 : null, best: best, bySolo: bySolo, fav: fav, top: top };
  }
  function rateText(b) { return b[1] ? b[0] + " of " + b[1] + " (" + Math.round(b[0] / b[1] * 100) + "%)" : "No finished games yet"; }
  function oppText(e) {
    var parts = [];
    if (e.humans && e.humans.length) parts.push(e.humans.map(esc).join(", "));
    if (e.aiN) parts.push(e.aiN + " A.I. team" + (e.aiN === 1 ? "" : "s"));
    return parts.length ? parts.join(" + ") : (e.of ? "No opponents" : "");
  }
  function meLineHtml(m) {
    if (!m) return "";
    return '<p class="pf-me"><span class="pf-pk-n">\uD83E\uDD4A Main event pick</span><strong>' + esc(m.label) + '</strong><span class="pf-pk-pts' + (m.tier === "exact" || m.tier === "draw" ? " is-win" : "") + '">' +
      (m.scored === false ? "Not scored yet" : esc(fmtN(m.pts)) + " pts" + (m.tier ? " \u00b7 " + esc(MeTier[m.tier] || m.tier) : "")) + "</span></p>";
  }
  function rosterHtml(roster, meInfo) {
    if (!roster || !roster.length) return meLineHtml(meInfo) + '<p class="lg-fine">No fighters drafted.</p>';
    return meLineHtml(meInfo) + '<ol class="pf-picks">' + roster.map(function (r) {
      return '<li><span class="pf-pk-n">' + (r.r ? "Round " + r.r + " \u00b7 Pick " + r.p : "") + '</span><strong>' + esc(r.n) + '</strong>' +
        '<span class="pf-pk-pts' + (r.w ? " is-win" : "") + '">' + (r.scored === false ? "Not scored yet" : esc(fmtN(r.pts)) + " pts") + (r.w ? " \u00b7 W" : "") + "</span></li>";
    }).join("") + "</ol>";
  }
  // ---------- UFC-card sections: draft history grouped by event, headed "UFC 335 · Fighter A vs. Fighter B · date"
  var PF_SEC = {}; // section id -> user's explicit open/closed choice (survives re-renders)
  function cardWhen(key, lockAt) {
    if (lockAt) return Number(lockAt);
    var m = String(key || "").match(/(\d{4})-(\d\d)-(\d\d)$/);
    return m ? Date.parse(m[1] + "-" + m[2] + "-" + m[3] + "T20:00:00Z") : 0;
  }
  function msOf(v) {
    if (!v) return 0;
    if (typeof v === "number") return v;
    if (v.toMillis) return v.toMillis();
    if (v.seconds) return v.seconds * 1000;
    return 0;
  }
  /** Card heading info: the site's card list first, then whatever the history summary stored, then the key. */
  function cardHead(key, stored) {
    var c = cardByKey(key) || {}, st = stored || {};
    var name = c.shortName || st.cardName || "";
    var sport = c.sport ? sportOf(c) : st.sport === "boxing" ? "boxing" : /^ufc-/.test(String(key || "")) ? "ufc" : st.sport || "ufc";
    if (!name) { var m = String(key || "").match(/^ufc-(\d+)-/); name = m ? "UFC " + m[1] : String(key || "Other"); }
    var date = c.dateLabel || st.dateLabel || "";
    if (!date) { var d = String(key || "").match(/(\d{4})-(\d\d)-(\d\d)$/); if (d) date = new Date(Date.parse(d[1] + "-" + d[2] + "-" + d[3] + "T20:00:00Z")).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric", year: "numeric" }); }
    return { name: name, main: c.mainEvent || st.mainEvent || "", date: date, when: cardWhen(key, c.lockAt), sport: sport };
  }
  function cardSectionHtml(id, key, stored, n, inner, isNewest) {
    var h = cardHead(key, stored);
    var open = Object.prototype.hasOwnProperty.call(PF_SEC, id) ? PF_SEC[id] : isNewest;
    return '<details class="pf-card" data-sec="' + esc(id) + '"' + (open ? " open" : "") + '><summary class="pf-card-sum"><span class="pf-card-t"><span class="pf-card-ev">' + sportChip(h.sport) + " " + esc(h.name) + "</span>" +
      (h.main ? '<span class="pf-card-me">' + esc(h.main) + "</span>" : "") +
      (h.date ? '<span class="pf-card-dt">' + esc(h.date) + "</span>" : "") + "</span>" +
      '<span class="pf-card-n">' + n + "</span></summary><div class=\"pf-list\">" + inner + "</div></details>";
  }

  function finishedRowHtml(e) {
    var place = e.place ? (e.champ ? "\uD83C\uDFC6 1st" : ordinal(e.place)) + " of " + e.of : (e.note || "No result");
    var opp = oppText(e);
    return '<article class="pf-lg"><header><div><h3>' + esc(e.name) + '</h3><p class="lg-muted">' + (e.solo ? "vs A.I." : "With friends") + (e.custom ? " \u00b7 Custom scoring" : "") + (e.at ? " \u00b7 " + esc(fmtDate(e.at)) : "") + '</p></div>' +
      '<span class="pf-place' + (e.champ ? " is-champ" : "") + '">' + esc(place) + "</span></header>" +
      '<p class="pf-line"><span><strong>' + (e.pts != null ? esc(fmtN(e.pts)) : "\u2014") + "</strong> pts</span>" + (e.team ? '<span>Team: ' + esc(e.team) + "</span>" : "") + (opp ? "<span>vs " + opp + "</span>" : "") + '<span>Code ' + esc(e.code) + "</span></p>" +
      '<details class="pf-det"><summary>Draft picks (' + ((e.roster || []).length + (e.me ? 1 : 0)) + ')</summary>' + rosterHtml(e.roster, e.me) + "</details>" +
      '<a class="lg-btn pf-open" href="' + leagueUrl(e.code) + '">Open league</a></article>';
  }
  function activeRowHtml(r) {
    var m = r.meta, open = !!PF.open[r.code], d = PF.detail[r.code];
    var body = "";
    if (open) {
      if (!d) body = '<p class="lg-fine">Loading\u2026</p>';
      else if (d.err) body = '<p class="lg-fine">Couldn\'t load this league right now.</p>';
      else body = '<p class="pf-line">' + (d.rank ? "<span><strong>" + esc(ordinal(d.rank)) + "</strong> of " + d.of + " right now</span>" : "") + (d.pts != null ? "<span><strong>" + esc(fmtN(d.pts)) + "</strong> pts so far</span>" : "") + (d.opp ? "<span>vs " + d.opp + "</span>" : "") + "</p>" +
        (d.roster && d.roster.length || d.me ? rosterHtml(d.roster, d.me) : '<p class="lg-fine">' + esc(d.note || "No picks yet.") + "</p>");
    }
    return '<article class="pf-lg"><header><div><h3>' + esc(m.name) + '</h3><p class="lg-muted">' + (m.solo ? "vs A.I." : "With friends") + " \u00b7 " + esc(r.member.team) + (m.commish === me.uid ? " \u00b7 Commissioner" : "") + "</p></div>" + statusChip(m, r.draft) + "</header>" +
      '<div class="pf-btns"><button type="button" class="lg-btn" data-act="pf-toggle" data-code="' + esc(r.code) + '" aria-expanded="' + open + '">' + (open ? "Hide picks" : "Show picks") + '</button><a class="lg-btn pf-open" href="' + leagueUrl(r.code) + '">Open league</a></div>' + body + "</article>";
  }
  function loadActiveDetail(code) {
    var row = (myLeagues || []).filter(function (r) { return r.code === code; })[0];
    if (!row) return;
    rdb.ref("leagues/" + code).once("value").then(function (s) {
      var lg = s.val() || {};
      return Promise.all([rdb.ref("fighterStats/" + row.meta.cardKey).once("value"), rdb.ref("fighterPoints/" + row.meta.cardKey).once("value")]).then(function (r) {
        var members = lg.members || {}, mine = members[me.uid] || {};
        if (!lg.draft || !lg.draft.meta || !lg.draft.meta.snakeOrder) {
          var names = Object.keys(members).filter(function (u) { return u !== me.uid; }).map(function (u) { return esc(members[u].name); });
          PF.detail[code] = { roster: [], note: "The draft hasn't started yet.", opp: names.join(", ") };
          return;
        }
        var st = SCR.computeStandings(withHandoffs(lg.draft, lg.handoffs), r[0].val(), r[1].val(), members, lg.scoring || null, sportOf(lg.meta));
        var mineT = st.filter(function (t) { return t.seat === mine.seat; })[0];
        var log = SCR.list(lg.draft.log), n = lg.draft.meta.snakeOrder.length, pool = lg.draft.pool || {};
        var roster = mineT ? mineT.fighters.map(function (f) {
          var le = log.filter(function (x) { return x.fighterId === f.id && x.teamId === mine.seat; })[0] || {};
          var pick = Number(le.pickNumber) || 0;
          return { id: f.id, n: (pool[f.id] && pool[f.id].name) || f.id, r: pick ? Math.ceil(pick / n) - (lg.draft.meta.meCount ? 1 : 0) : 0, p: pick, pts: f.pts, w: f.won, scored: f.scored };
        }).sort(function (a, b) { return a.p - b.p; }) : [];
        var anyScored = roster.some(function (f) { return f.scored; }) || !!(mineT && mineT.me && mineT.me.scored);
        var ai = st.filter(function (t) { return t.ai; }).length;
        var hum = st.filter(function (t) { return !t.ai && t.seat !== mine.seat && t.owner; }).map(function (t) { return esc(t.owner); });
        PF.detail[code] = {
          roster: roster, of: st.length, me: mineT && mineT.me ? { label: mineT.me.label, pts: mineT.me.pts, tier: mineT.me.tier, scored: mineT.me.scored } : null,
          pts: mineT && anyScored ? mineT.pts : null,
          rank: mineT && anyScored ? 1 + st.filter(function (t) { return t.pts > mineT.pts; }).length : null,
          opp: hum.concat(ai ? [ai + " A.I. team" + (ai === 1 ? "" : "s")] : []).join(" + "),
          note: lg.draft.meta.status === "complete" ? "" : "The draft is still in progress.",
        };
      });
    }).catch(function () { PF.detail[code] = { err: true }; }).then(render);
  }
  // Pick'em record + per-card picks (Firestore, own picks only). Loaded on tap to keep reads small.
  function pkParse(v) {
    var p = String(v || "").split(":");
    return { w: p[0] === "A" || p[0] === "B" ? p[0] : null, m: p[1] || null, r: p[2] && /^\d{1,2}$/.test(p[2]) ? parseInt(p[2], 10) : null };
  }
  // Same tiers as pickem.js / pickem-backend/shared.js.
  function pkScore(v, res) {
    var p = pkParse(v);
    if (!res || !p.w || (res.winner !== "A" && res.winner !== "B")) return null;
    if (p.w !== res.winner) return { points: -(p.m && p.m !== "DEC" && p.r ? 10 : p.m ? 5 : 1), ok: false };
    var method = !!p.m && p.m === res.method;
    if (method && res.method !== "DEC" && p.r && Number(res.round) === p.r) return { points: 10, ok: true };
    return { points: method ? 5 : 1, ok: true };
  }
  function loadPickem() {
    PF.pk = { loading: true };
    render();
    fsdb.collection("cards").orderBy("lockAt", "desc").limit(10).get().then(function (qs) {
      var rows = [];
      return Promise.all(qs.docs.map(function (d) {
        var c = d.data();
        return fsdb.collection("cards").doc(d.id).collection("picks").doc(me.uid).get().then(function (ps) {
          if (!ps.exists) return;
          var entryP = c.status === "final" ? fsdb.collection("leaderboards").doc(d.id).collection("entries").doc(me.uid).get().catch(function () { return null; }) : Promise.resolve(null);
          return entryP.then(function (es) { rows.push({ id: d.id, card: c, picks: ps.data().picks || {}, entry: es && es.exists ? es.data() : null }); });
        }).catch(function () {});
      })).then(function () { return rows; });
    }).then(function (rows) {
      rows.sort(function (a, b) { return b.card.lockAt.toMillis() - a.card.lockAt.toMillis(); });
      var ok = 0, bad = 0, pts = 0, cardsScored = 0;
      rows.forEach(function (r) {
        var c = r.card, res = c.results || {}, any = false;
        (c.bouts || []).forEach(function (b) {
          if (!r.picks[b.id] || c.status !== "final") return;
          var sc = pkScore(r.picks[b.id], res[b.id]);
          if (!sc) return;
          any = true; sc.ok ? ok++ : bad++; pts += sc.points;
        });
        if (any) cardsScored++;
      });
      PF.pk = { rows: rows, ok: ok, bad: bad, pts: pts, cards: cardsScored };
    }).catch(function () { PF.pk = { err: true }; }).then(render);
  }
  /** Main-event headliner of a Pick'em card: its bout labelled "Main Event" (else the first bout). */
  function pickemMain(c) {
    var b = (c.bouts || []).filter(function (x) { return x.label === "Main Event"; })[0] || (c.bouts || [])[0];
    if (!b || !b.a || !b.b) return "";
    return (b.a.name || b.a) + " vs. " + (b.b.name || b.b);
  }
  function pickemHtml() {
    var pk = PF.pk;
    if (!pk) return '<p class="lg-muted">Your UFC and boxing winner and method picks.</p><button type="button" class="lg-btn" data-act="pf-pickem">Show my Pick\'em history</button>';
    if (pk.loading) return '<p class="lg-muted">Loading your Pick\'em picks\u2026</p>';
    if (pk.err) return '<p class="lg-muted">Couldn\'t load Pick\'em right now.</p><button type="button" class="lg-btn" data-act="pf-pickem">Try again</button>';
    if (!pk.rows.length) return '<p class="lg-muted">No Pick\'em picks yet.</p><a class="lg-btn lg-btn-primary" href="/pickem/">Make your picks</a>';
    var tot = pk.ok + pk.bad;
    var head = '<div class="pf-stats pf-stats-sm"><div><span>Record</span><strong>' + pk.ok + "\u2013" + pk.bad + '</strong></div><div><span>Winners right</span><strong>' + (tot ? Math.round(pk.ok / tot * 100) + "%" : "\u2014") + '</strong></div><div><span>Points</span><strong>' + (pk.cards ? (pk.pts < 0 ? "\u2212" + Math.abs(pk.pts) : pk.pts) : "\u2014") + '</strong></div><div><span>Cards scored</span><strong>' + pk.cards + "</strong></div></div>";
    return head + pk.rows.map(function (r, idx) {
      var c = r.card, res = c.results || {}, fin = c.status === "final";
      var items = (c.bouts || []).filter(function (b) { return r.picks[b.id]; }).map(function (b) {
        var p = pkParse(r.picks[b.id]), who = p.w === "A" ? b.a : b.b, other = p.w === "A" ? b.b : b.a;
        var sc = fin ? pkScore(r.picks[b.id], res[b.id]) : null;
        var mark = sc ? '<span class="pf-mark ' + (sc.ok ? "is-ok" : "is-bad") + '">' + (sc.ok ? "\u2713 +" : "\u2717 \u2212") + Math.abs(sc.points) + "</span>" : (fin && res[b.id] ? '<span class="pf-mark">void</span>' : "");
        var lab = (p.m ? " \u00b7 " + (METHOD_LABEL_PF[p.m] || p.m) : "") + (p.m && p.m !== "DEC" && p.r ? " \u00b7 Rd " + p.r : "");
        return "<li><span><strong>" + esc(who) + "</strong>" + esc(lab) + ' <em>over ' + esc(other) + "</em></span>" + mark + "</li>";
      }).join("");
      var status = fin ? (r.entry ? esc(String(r.entry.points)) + " pts \u00b7 #" + r.entry.rank + " of " + r.entry.of : "Scored") : (Date.now() >= c.lockAt.toMillis() ? "Locked" : "Open");
      var stored = { cardName: c.shortName || c.name, mainEvent: pickemMain(c), sport: c.kind === "boxing" || (!c.kind && !/^ufc-/.test(r.id)) ? "boxing" : "ufc" };
      var n = (c.bouts || []).filter(function (b) { return r.picks[b.id]; }).length;
      return cardSectionHtml("pk-" + r.id, r.id, stored, status, '<ul class="pf-pklist">' + items + "</ul>", idx === 0);
    }).join("");
  }
  // Public player profile (Dec 14, 2026): /fantasy/profile/?u=<username> shows that player's public info
  // (name, member since, public Pick'em all-time stats). Private history stays on the signed-in "My profile".
  var PUB = { u: null, state: "idle", player: null, pk: null };
  try { PUB.u = (new URLSearchParams(location.search).get("u") || "").trim() || null; } catch (e) { PUB.u = null; }
  function loadPublicProfile() {
    if (!PUB.u || PUB.state !== "idle") return;
    if (!/^[A-Za-z0-9_]{3,20}$/.test(PUB.u)) { PUB.state = "missing"; return; }
    PUB.state = "loading";
    fsdb.collection("usernames").doc(PUB.u.toLowerCase()).get().then(function (s) {
      if (!s.exists || !s.data().uid) { PUB.state = "missing"; render(); return null; }
      var uid = s.data().uid;
      return Promise.all([
        fsdb.collection("players").doc(uid).get(),
        fsdb.collection("leaderboards").doc("alltime").collection("entries").doc(uid).get().catch(function () { return null; })
      ]).then(function (r) {
        if (!r[0].exists) { PUB.state = "missing"; render(); return; }
        PUB.player = r[0].data(); PUB.pk = r[1] && r[1].exists ? r[1].data() : null; PUB.state = "ok"; render();
      });
    }).catch(function () { PUB.state = "error"; render(); });
  }
  function fmtMonth(v) {
    var ms = v && v.toMillis ? v.toMillis() : (v ? Date.parse(v) : 0);
    if (!ms) return "\u2014";
    try { return new Date(ms).toLocaleDateString(undefined, { month: "long", year: "numeric" }); } catch (e) { return "\u2014"; }
  }
  function publicProfileHtml() {
    loadPublicProfile();
    var hero = document.querySelector(".pf-hero");
    if (hero && !hero.getAttribute("data-public")) {
      hero.setAttribute("data-public", "1");
      hero.innerHTML = '<span class="badge">Player Profile</span><h1>Player <em>profile</em></h1><p class="lead">Public player profile on The Garcia Report.</p>';
      document.title = "Player Profile · The Garcia Report";
    }
    if (PUB.state === "idle" || PUB.state === "loading") return '<section class="lg-panel"><p class="lg-muted">Loading profile\u2026</p></section>';
    if (PUB.state === "missing") return '<section class="lg-panel"><h2>Player <em>not found</em></h2><p class="lg-muted">No Garcia Report player named "' + esc(PUB.u) + '".</p><p><a class="lg-btn" href="/fantasy/profile/">My profile \u2192</a></p></section>';
    if (PUB.state === "error") return '<section class="lg-panel"><p class="lg-muted">Couldn\'t load this profile right now.</p></section>';
    var pl = PUB.player || {}, k = PUB.pk, name = pl.name || PUB.u;
    var mineLink = me && me.name && me.name.toLowerCase() === String(name).toLowerCase() ? ' <a class="lg-btn lg-btn-gold lg-profile-link" href="/fantasy/profile/">My full profile \u2192</a>' : "";
    var h = '<section class="lg-panel pf-overview pf-public"><div class="pf-id"><span class="pf-avatar" aria-hidden="true">' + esc(String(name).charAt(0).toUpperCase()) + '</span><div><h2>' + esc(name) + '</h2><p class="lg-muted">Member since ' + esc(fmtMonth(pl.createdAt)) + "</p></div>" + mineLink + "</div>";
    if (k) {
      var bc = k.bestCard;
      h += '<h3 class="pf-pub-h">Pick\'em all-time' + (k.rank ? ' <span class="lg-muted">\u00b7 #' + esc(k.rank) + (k.of ? " of " + esc(k.of) : "") + "</span>" : "") + '</h3><div class="pf-stats">' +
        "<div><span>Points</span><strong>" + esc(k.points || 0) + "</strong></div>" +
        "<div><span>Cards played</span><strong>" + esc(k.cards || 0) + "</strong></div>" +
        "<div><span>Record</span><strong>" + esc(k.winners || 0) + "-" + esc(k.wrong || 0) + "</strong></div>" +
        "<div><span>Win %</span><strong>" + esc(k.winPct != null ? k.winPct : "\u2014") + (k.winPct != null ? "%" : "") + "</strong></div>" +
        "<div><span>Exact methods</span><strong>" + esc(k.methods || 0) + "</strong></div>" +
        "<div><span>Card wins</span><strong>" + esc(k.cardWins || 0) + "</strong></div></div>" +
        (bc ? '<p class="lg-muted">Best card: ' + esc(bc.shortName || bc.title || "") + " \u00b7 " + esc(bc.points) + " pts (#" + esc(bc.rank) + " of " + esc(bc.of) + ")</p>" : "");
      var badges = Array.isArray(k.badges) ? k.badges : [];
      if (badges.length) h += '<ul class="pf-pub-badges">' + badges.map(function (b) { return '<li title="' + esc(b.desc || "") + '">' + esc(b.icon || "") + " " + esc(b.label || "") + "</li>"; }).join("") + "</ul>";
    } else {
      h += '<p class="lg-muted">No scored Pick\'em cards yet.</p>';
    }
    h += '<p class="pf-pub-links"><a class="lg-btn" href="/pickem/leaderboard/">Pick\'em leaderboard \u2192</a> <a class="lg-btn" href="/dynasty/">Dynasty \u2192</a></p></section>';
    return h;
  }
  function profilePageHtml() {
    if (!authReady) return '<div class="lg-account"><p class="lg-muted">Connecting\u2026</p></div>';
    if (!me) return '<section class="lg-panel"><h2>Sign in to see <em>your profile</em></h2><p class="lg-muted">New here? Pick a username and a 4-digit PIN and you\'re in.</p>' + accountHtml() + "</section>";
    if (myLeagues == null) return '<p class="lg-muted">Loading your profile\u2026</p>';
    var fin = finishedList(), st = pfStats(fin), act = myLeagues;
    var since = me.since && me.since.toMillis ? me.since.toMillis() : (auth.currentUser && auth.currentUser.metadata && Date.parse(auth.currentUser.metadata.creationTime)) || 0;
    var played = fin.length + act.length;
    var ov = '<section class="lg-panel pf-overview"><div class="pf-id"><span class="pf-avatar" aria-hidden="true">' + esc(me.name.charAt(0).toUpperCase()) + '</span><div><h2>' + esc(me.name) + '</h2><p class="lg-muted">Member since ' + esc(since ? new Date(since).toLocaleDateString(undefined, { month: "long", year: "numeric" }) : "\u2014") + '</p></div><button type="button" class="lg-link" data-act="signout">Sign out</button></div>' +
      '<div class="pf-stats"><div><span>Leagues played</span><strong>' + played + '</strong></div><div><span>Championships</span><strong>' + st.wins + '</strong></div><div><span>Fantasy points</span><strong>' + (st.scored ? esc(fmtN(st.pts)) : "0") + '</strong></div><div><span>Avg finish</span><strong>' + (st.avg != null ? esc(st.avg) : "\u2014") + '</strong></div><div><span>Best finish</span><strong>' + (st.best != null ? esc(ordinal(st.best)) : "\u2014") + "</strong></div><div><span>In progress</span><strong>" + act.length + "</strong></div></div>" +
      (act.length || fin.length ? "" : '<p class="lg-muted">No leagues yet. <a href="/fantasy/leagues/">Play against A.I. or start a league \u2192</a></p>') + "</section>";
    var mine = '<section class="lg-panel"><h2>My <em>stats</em></h2><ul class="pf-facts">' +
      "<li><span>Most-drafted fighter</span><strong>" + (st.fav ? esc(st.fav.name) + " (" + st.fav.n + "x)" : "\u2014") + "</strong></li>" +
      "<li><span>Best single pick</span><strong>" + (st.top ? esc(st.top.name) + " \u00b7 " + esc(fmtN(st.top.pts)) + " pts" : "\u2014") + "</strong></li>" +
      "<li><span>Win rate vs A.I.</span><strong>" + esc(rateText(st.bySolo.ai)) + "</strong></li>" +
      "<li><span>Win rate vs friends</span><strong>" + esc(rateText(st.bySolo.fr)) + "</strong></li></ul></section>";
    // One section per UFC card (finished + in-progress leagues together), newest card first.
    var groups = {}, groupList = [];
    function grp(key) { if (!groups[key]) { groups[key] = { key: key, stored: null, rows: [], live: 0 }; groupList.push(groups[key]); } return groups[key]; }
    act.forEach(function (r) { var g = grp(r.meta.cardKey); g.live++; if (!g.stored) g.stored = { sport: sportOf(r.meta) }; g.rows.push({ live: true, html: activeRowHtml(r) }); });
    fin.forEach(function (e) { var g = grp(e.cardKey); if (!g.stored || (!g.stored.mainEvent && (e.mainEvent || e.cardName))) g.stored = e; g.rows.push({ live: false, html: finishedRowHtml(e) }); });
    groupList.forEach(function (g) { g.when = cardHead(g.key, g.stored).when; });
    groupList.sort(function (a, b) { return b.when - a.when; });
    var lgSec = '<section class="lg-panel"><h2>Draft history by <em>card</em></h2>' + (groupList.length
      ? groupList.map(function (g, i) {
          g.rows.sort(function (a, b) { return (b.live ? 1 : 0) - (a.live ? 1 : 0); });
          return cardSectionHtml("lg-" + g.key, g.key, g.stored, g.rows.length + " league" + (g.rows.length === 1 ? "" : "s"), g.rows.map(function (r) { return r.html; }).join(""), i === 0);
        }).join("")
      : '<p class="lg-muted">Your leagues show up here, grouped by UFC and boxing card. Finished leagues show your place, points and every fighter you drafted after each card is scored.</p>') + "</section>";
    var pkSec = '<section class="lg-panel"><h2>Pick\'em <em>history</em></h2>' + pickemHtml() + "</section>";
    return ov + mine + lgSec + pkSec;
  }
  function profileAct(act, b) {
    if (act === "pf-toggle") {
      var code = b.getAttribute("data-code");
      PF.open[code] = !PF.open[code];
      if (PF.open[code] && !PF.detail[code]) loadActiveDetail(code);
      render();
    } else if (act === "pf-pickem") loadPickem();
  }

  document.addEventListener("toggle", function (e) {
    var d = e.target;
    if (d && d.classList && d.classList.contains("pf-card") && d.getAttribute("data-sec")) PF_SEC[d.getAttribute("data-sec")] = d.open;
  }, true);

  // ---------- render + boot
  var joinStepRendered = null;
  function render() {
    if (MODE === "hub") {
      app.innerHTML = soloFormHtml(true);
      app.hidden = false;
      return;
    }
    if (MODE === "league" && L.mounted) {
      // The draft room owns #fd-app; only refresh the panels around it.
      var st = $("lg-standings"); if (st) st.innerHTML = standingsHtml();
      var aw = $("lg-acct-wrap"); if (aw && !aw.contains(document.activeElement)) aw.innerHTML = accountHtml();
      else if (aw && joinStepRendered !== joinStep) aw.innerHTML = accountHtml();
      joinStepRendered = joinStep;
      var ml = $("lg-meta-line"); if (ml && L.meta) ml.innerHTML = metaLineInner(seatList(), L.draft && L.draft.meta && L.draft.meta.status);
      return;
    }
    var y = window.scrollY;
    app.innerHTML = MODE === "leagues" ? leaguesPageHtml() : MODE === "profile" ? (PUB.u ? publicProfileHtml() : profilePageHtml()) : leagueHtml();
    window.scrollTo(0, y);
    if (MODE === "league") mountDraft();
  }
  function onClick(e) {
    var b = e.target.closest("[data-act]");
    if (!b || b.disabled) return;
    var act = b.getAttribute("data-act");
    if (["signout", "back", "uname", "signin", "create"].indexOf(act) !== -1) return onAccountClick(e);
    if (act.indexOf("pf-") === 0) return profileAct(act, b);
    if (act === "sport") return setSport(b.getAttribute("data-sport"));
    if (act === "create-league") return createLeague();
    if (act === "sc-reset") {
      var px = b.getAttribute("data-px"), X0 = SX(b.getAttribute("data-sport")), d0 = X0.standard();
      X0.FIELDS.forEach(function (f) { var el = $(px + "-" + f.key); if (el) el.value = fmtN(d0[f.key]); });
      var dg = $(px + "-dog"); if (dg) dg.value = "standard";
      captureScoring(px);
      return;
    }
    if (act === "solo") return createSolo(b.getAttribute("data-suffix") || "");
    if (act === "solo-signin") {
      var acct = $("lg-acct-top") || app.querySelector(".lg-account");
      if (acct) { acct.scrollIntoView({ behavior: "smooth", block: "center" }); var un = $("lg-uname"); if (un) setTimeout(function () { un.focus(); }, 350); }
      return;
    }
    if (act === "goto-code") {
      var c = ($("lg-join-code").value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (!CODE_RE.test(c)) return setStatus("lg-code-status", "Codes are 6 letters/numbers.", "err");
      location.href = leagueUrl(c);
      return;
    }
    if (act === "my-manage") return openManage(b);
    if (MODE === "league") leagueAct(act, b);
  }
  function captureScoring(px) {
    var e = SC_EDIT[px] = {};
    app.querySelectorAll('[data-sc-in="' + px + '"]').forEach(function (el) { e[el.getAttribute("data-sc-key")] = el.value; });
  }
  function onScoringInput(e) {
    var el = e.target, px = el && el.getAttribute && el.getAttribute("data-sc-in");
    if (!px) return;
    if (el.hasAttribute("data-sc-preset")) { var g = $(px + "-grid"); if (g) g.hidden = el.value !== "custom"; }
    captureScoring(px);
  }
  function onKey(e) {
    if (e.key !== "Enter") return;
    var id = e.target && e.target.id;
    var map = { "lg-uname": "uname", "lg-pin": joinStep === "signin" ? "signin" : null, "lg-pin2": "create", "lg-join-code": "goto-code", "lg-team": "join" };
    var act = map[id];
    if (!act) return;
    var b = app.querySelector('[data-act="' + act + '"]');
    if (b) { e.preventDefault(); b.click(); }
  }

  function bootLeague() {
    var m = location.search.match(/[?&]code=([A-Za-z0-9]+)/) || location.hash.match(/^#([A-Za-z0-9]{6,10})$/);
    L.code = m ? m[1].toUpperCase() : null;
    if (!L.code || !CODE_RE.test(L.code)) { L.meta = null; render(); return; }
    var base = rdb.ref("leagues/" + L.code);
    base.child("meta").on("value", function (s) {
      var prev = L.meta;
      L.meta = s.val();
      if (L.meta && !L.card) {
        var c = cardByKey(L.meta.cardKey);
        fetch((c && c.url) || "/fantasy/cards/" + encodeURIComponent(L.meta.cardKey) + ".json", { cache: "no-cache" })
          .then(function (r) { return r.json(); }).then(function (card) { L.card = card; render(); }).catch(function () {});
        rdb.ref("fighterPoints/" + L.meta.cardKey).on("value", function (ps) { L.points = ps.val(); render(); });
        rdb.ref("fighterStats/" + L.meta.cardKey).on("value", function (ps) { L.stats = ps.val(); render(); });
      }
      if (L.meta && prev && prev.status === "lobby" && L.meta.status !== "lobby") L.mounted = false;
      if (L.mounted && L.meta && L.meta.status === "archived" && prev && prev.status !== "archived") location.reload();
      render();
    }, function () { L.meta = null; render(); });
    base.child("scoring").on("value", function (s) {
      L.scoring = s.val(); L.scoringLoaded = true;
      if (!L.mounted) render();
    });
    base.child("members").on("value", function (s) { L.members = s.val() || {}; if (!L.mounted) render(); else render(); });
    base.child("seats").on("value", function (s) { L.seats = s.val() || {}; if (!L.mounted) render(); });
    base.child("order").on("value", function (s) { L.order = s.val(); if (!L.mounted) render(); });
    base.child("handoffs").on("value", function (s) { L.handoffs = s.val() || {}; if (!L.mounted) render(); });
    base.child("kicked").on("value", function (s) { L.kicked = s.val() || {}; if (!L.mounted) render(); });
    base.child("final").on("value", function (s) { var had = !!L.final; L.final = s.val(); if (!L.mounted || (!had && L.final)) { if (L.mounted && !had && L.final) location.reload(); else render(); } });
    base.child("draft").on("value", function (s) { L.draft = s.val(); render(); });
  }

  function boot() {
    if (MODE === "hub") {
      var cached = null;
      try { cached = localStorage.getItem(LS_NAME); } catch (e) {}
      app.hidden = false;
      render(); // show the "Play against A.I." card right away, before (or without) the SDK
    }
    app.addEventListener("click", onClick);
    app.addEventListener("keydown", onKey);
    app.addEventListener("input", onScoringInput);
    app.addEventListener("change", onScoringInput);
    ensureSdk().then(function () {
      initFirebase();
      loadReserved();
      var first = true;
      watchAuth(function () {
        var memberBefore = MODE === "league" && L.mounted;
        loadMyLeagues().then(function () {
          if (memberBefore && !first) { location.reload(); return; }
          render();
        });
        first = false;
      });
      if (MODE === "league") bootLeague();
      render();
    }).catch(function () {
      app.innerHTML = '<p class="lg-muted">Fantasy leagues couldn\'t load. Check your connection and refresh.</p>';
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
