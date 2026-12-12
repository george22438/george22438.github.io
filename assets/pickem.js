/* The Garcia Report — Pick'em (Firestore + anonymous auth). Separate from Fantasy. */
(function () {
  "use strict";
  var seedEl = document.getElementById("pk-seed");
  var app = document.getElementById("pk-app");
  if (!seedEl || !app) return;
  var SEED = JSON.parse(seedEl.textContent);
  var MODE = SEED.mode; // "picks" | "board"
  var LS_NAME = "tgrPickemName";
  var METHOD_LABEL = { KO: "KO/TKO", SUB: "Submission", DEC: "Decision" };
  var NAME_RE = /^[A-Za-z0-9_]{3,20}$/;
  // Mirrors the Firestore rules (the rules are the real gate).
  var BLOCK = [
    /(garciareport|thegarcia|tgrofficial|tgradmin|tgrstaff|[a4]dm[i1l]n|m[o0]d[e3]r[a4]t[o0]r|j[a4]k[e3]p[a4][uv][l1i])/,
    /(f[u]+[c]?k|fvck|phuck|sh[i1]t|b[i1]tch|cunt|d[i1]ck|c[o0]cksuck|pussy|wh[o0]re|slut|twat|wank|[a4]ssh[o0]l|b[a4]st[a4]rd|p[o0]rn|p[e3]n[i1]s|v[a4]g[i1]n[a4]|n[a4]z[i1]|h[i1]tl[e3]r)/,
    /(n[i1]gg|n[i1]g[a4]|f[a4]gg|f[a4]g[o0]t|r[e3]t[a4]rd|k[i1]k[e3]|ch[i1]nk|w[e3]tb[a4]ck|b[e3][a4]n[e3]r|tr[a4]nny|dyk[e3]|sp[i1]ck|g[o0][o0]k|r[a4]gh[e3][a4]d|t[o0]w[e3]lh[e3][a4]d)/
  ];

  var db, auth, uid = null, player = null;
  var picksByCard = {}; // cardId -> {boutId: "A:KO"}
  var cardDocs = {}; // cardId -> live Firestore card doc data
  var saveTimers = {};
  var saveState = {}; // cardId -> "dirty" | "saving" | "saved" | "error" | "locked"
  var selectedCard = null; // card shown alone (from ?card= / #card), null = all cards
  var inflight = {};
  // Live Fight-Night Mode (Dec 12, 2026): real-time onSnapshot listeners, keyed so none ever leak.
  var liveSubs = {}; // key -> unsubscribe()
  var liveEntry = {}; // cardId -> leaderboards/{cardId}/entries/{uid} (live provisional rank)
  var lastLivePts = {}; // cardId -> last rendered live points (for the tick-up flash)

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function el(html) { var d = document.createElement("div"); d.innerHTML = html.trim(); return d.firstChild; }
  function fmtLock(iso) {
    try {
      return new Date(iso).toLocaleString("en-US", { timeZone: "America/Los_Angeles", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " PT";
    } catch (e) { return iso; }
  }
  function lockMs(card) {
    var live = cardDocs[card.id];
    if (live && live.lockAt && live.lockAt.toMillis) return live.lockAt.toMillis();
    return Date.parse(card.lockAt);
  }
  // Per-bout locking (Dec 12, 2026): live UFC cards set perBoutLock + lockedBouts (written by live-poller-ufc.js as each
  // fight starts). Unstarted bouts stay open to pick until their own fight begins; results.{boutId} also counts as locked.
  function perBout(card) {
    var d = cardDocs[card.id];
    return !!(d && d.perBoutLock === true && d.status !== "final");
  }
  function boutLocked(card, bout) {
    var d = cardDocs[card.id] || {}, id = typeof bout === "string" ? bout : bout.id;
    return !!((d.lockedBouts && d.lockedBouts[id]) || (d.results && d.results[id]));
  }
  function boutCounts(card) {
    var open = 0, locked = 0;
    card.bouts.forEach(function (b) { if (boutLocked(card, b)) locked++; else open++; });
    return { open: open, locked: locked };
  }
  function isLocked(card) {
    var live = cardDocs[card.id];
    if (perBout(card)) return boutCounts(card).open === 0; // card-level lock only once EVERY bout has started
    return Date.now() >= lockMs(card) || (live && live.status && live.status !== "open");
  }

  // A page left open across the lock moment should switch to "Picks locked" and
  // disable its buttons without a reload. Firestore rules reject late writes either way.
  var lockTimers = {};
  function scheduleLockRefresh(card) {
    clearTimeout(lockTimers[card.id]);
    if (isLocked(card) || perBout(card)) return;
    var wait = lockMs(card) - Date.now();
    if (!isFinite(wait)) return;
    // setTimeout tops out around 24.8 days; re-arm in chunks for far-off cards.
    if (wait > 2147483000) { lockTimers[card.id] = setTimeout(function () { scheduleLockRefresh(card); }, 2147483000); return; }
    lockTimers[card.id] = setTimeout(function () {
      var sec = document.getElementById("card-" + card.id);
      if (sec && isLocked(card)) { var y = window.scrollY; sec.outerHTML = cardHtml(card); window.scrollTo(0, y); }
      else scheduleLockRefresh(card);
    }, Math.max(0, wait) + 1000);
  }
  function lineVal(l) { return l == null ? null : parseInt(l, 10); }
  function tone(mine, other) {
    var a = lineVal(mine), b = lineVal(other);
    if (a == null || b == null) return "even";
    return a < b ? "fav" : a > b ? "dog" : "even";
  }
  // Owner-name allowlist (admin-written Firestore reserved/{folded} = {uid}); only that signed-in account may use it.
  var RESERVED = {};
  function nameBlocked(n) {
    var s = n.toLowerCase().replace(/_/g, "");
    if (!BLOCK.some(function (re) { return re.test(s); })) return false;
    var key = s.replace(/[.\- ]/g, "");
    return !(uid && RESERVED[key] === uid);
  }
  function setStatus(id, text, kind) {
    var s = document.getElementById(id);
    if (!s) return;
    s.textContent = text || "";
    s.className = "pk-status" + (kind ? " pk-status-" + kind : "");
  }

  // ---------- player bar: username + 4-digit PIN
  // Under the hood each username gets a Firebase Email/Password login with a synthetic address
  // (pk-<username>@pickem.invalid, a reserved domain nobody receives mail at) and a password derived
  // from the PIN. Firebase Auth stores only its salted hash and throttles repeated wrong attempts.
  // New players link it to their anonymous session (same uid); returning players on another device
  // sign in to it and get the same uid, so their picks and points come back.
  var PIN_RE = /^\d{4}$/;
  var joinStep = "name"; // "name" | "signin" | "create"
  var joinName = "";
  var pinPromptDismissed = false;
  var settingPin = false;

  function pinEmail(name) { return "pk-" + name.toLowerCase() + "@pickem.invalid"; }
  function pinPassword(name, pin) { return "TGR-PK-" + name.toLowerCase() + "-" + pin; }
  function hasPinProvider(user) {
    return !!(user && user.providerData && user.providerData.some(function (p) { return p.providerId === "password"; }));
  }
  function pinField(id, label) {
    return '<div class="pk-pin-field"><label for="' + id + '">' + label + '</label>' +
      '<input id="' + id + '" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" placeholder="••••" /></div>';
  }
  var PIN_NOTE = '<p class="pk-fine pk-pin-note">Your PIN lets you sign in from any device. No account, email, or anything else that wastes your time in an unnecessary fashion needed. <strong class="pk-people"><em>(Built by the people, for the people.)</em></strong></p>';
  var FORGOT_NOTE = '<p class="pk-fine pk-forgot">Forgot PIN? Contact the site and we\'ll help you get back in.</p>';

  function renderPlayerBar() {
    var bar = document.getElementById("pk-player");
    if (!bar) return;
    if (player) {
      var needsPin = auth && auth.currentUser && !hasPinProvider(auth.currentUser);
      var html = '<div class="pk-you"><span class="pk-you-label">Playing as</span> <strong>' + esc(player.name) + '</strong> <a class="pk-you-link pk-profile-link" href="/fantasy/profile/">My profile</a>' +
        (MODE === "picks" ? ' <a class="pk-you-link pk-lb-pill" href="/pickem/leaderboard/"><span aria-hidden="true">🏆</span> View Leaderboard →</a>' : ' <a class="pk-you-link" href="/pickem/">Make your picks →</a>') +
        '</div>';
      if (needsPin && !pinPromptDismissed) {
        html += '<form class="pk-join pk-setpin" id="pk-setpin" autocomplete="off" novalidate>' +
          '<label for="pk-pin"><strong>Set a 4-digit PIN for ' + esc(player.name) + '</strong> <span>So you can sign back in from another phone or browser and keep your picks and points.</span></label>' +
          '<div class="pk-pin-row">' + pinField("pk-pin", "PIN") + pinField("pk-pin2", "Type PIN again") + '</div>' +
          '<div class="pk-join-actions"><button type="submit" class="pk-btn">Save PIN</button><button type="button" class="pk-btn-link" id="pk-setpin-later">Later</button></div>' +
          PIN_NOTE + '<p class="pk-status" id="pk-setpin-status" role="status" aria-live="polite"></p></form>';
      } else {
        html += '<p class="pk-fine">You\'re remembered on this device and browser.' + (needsPin ? "" : " On another device, enter the same username and PIN.") + '</p>';
      }
      // Don't wipe a PIN the visitor is typing in the set-PIN form.
      if (document.getElementById("pk-setpin") && needsPin && !pinPromptDismissed) return;
      if (bar.getAttribute("data-view") === (needsPin && !pinPromptDismissed ? "setpin:" : "you:") + player.name) return;
      bar.setAttribute("data-view", (needsPin && !pinPromptDismissed ? "setpin:" : "you:") + player.name);
      bar.innerHTML = html;
      var sp = document.getElementById("pk-setpin");
      if (sp) {
        sp.addEventListener("submit", onSetPin);
        document.getElementById("pk-setpin-later").addEventListener("click", function () { pinPromptDismissed = true; renderPlayerBar(); });
      }
      return;
    }
    if (MODE !== "picks") {
      // Leaderboard pages: the join CTA lives in the board's "your stats" strip.
      bar.innerHTML = "";
      bar.hidden = true;
      return;
    }
    // Keep what the visitor is typing while auth finishes connecting.
    if (document.getElementById("pk-join") && bar.getAttribute("data-step") === joinStep) return;
    bar.setAttribute("data-step", joinStep);
    if (joinStep === "name") {
      bar.innerHTML =
        '<form class="pk-join" id="pk-join" autocomplete="off" novalidate>' +
        '<label for="pk-name"><strong>Pick a username to show off</strong> <span class="pk-hook">Earn your hard-earned bragging rights over everyone else in the community.</span> <span>3–20 letters, numbers or underscores. No sign-up, no email.</span></label>' +
        '<div class="pk-join-row"><input id="pk-name" name="username" maxlength="20" inputmode="text" autocapitalize="off" spellcheck="false" placeholder="e.g. FightFan" value="' + esc(joinName) + '" required />' +
        '<button type="submit" class="pk-btn">Continue</button></div>' +
        PIN_NOTE + '<p class="pk-status" id="pk-join-status" role="status" aria-live="polite"></p></form>';
    } else if (joinStep === "signin") {
      bar.innerHTML =
        '<form class="pk-join" id="pk-join" autocomplete="off" novalidate>' +
        '<label for="pk-pin"><strong>Welcome back, ' + esc(joinName) + '</strong> <span>Enter your 4-digit PIN to sign in. Your picks and points come back with you.</span></label>' +
        '<div class="pk-join-row pk-pin-signin">' + pinField("pk-pin", "PIN") +
        '<button type="submit" class="pk-btn">Sign in</button></div>' +
        '<p class="pk-fine"><button type="button" class="pk-btn-link" data-join-back>← Use a different username</button></p>' +
        FORGOT_NOTE + '<p class="pk-status" id="pk-join-status" role="status" aria-live="polite"></p></form>';
    } else {
      bar.innerHTML =
        '<form class="pk-join" id="pk-join" autocomplete="off" novalidate>' +
        '<label for="pk-pin"><strong>Create a 4-digit PIN for ' + esc(joinName) + '</strong> <span>You\'ll use it with your username to sign in from any device.</span></label>' +
        '<div class="pk-pin-row">' + pinField("pk-pin", "PIN") + pinField("pk-pin2", "Type PIN again") + '</div>' +
        '<div class="pk-join-actions"><button type="submit" class="pk-btn">Start picking</button><button type="button" class="pk-btn-link" data-join-back>← Change username</button></div>' +
        PIN_NOTE + FORGOT_NOTE + '<p class="pk-status" id="pk-join-status" role="status" aria-live="polite"></p></form>';
    }
    document.getElementById("pk-join").addEventListener("submit", onJoin);
    Array.prototype.forEach.call(bar.querySelectorAll("[data-join-back]"), function (btn) {
      btn.addEventListener("click", function () { joinStep = "name"; renderPlayerBar(); var i = document.getElementById("pk-name"); if (i) i.focus(); });
    });
  }

  function readPin(id) {
    var el = document.getElementById(id);
    return el ? (el.value || "").trim() : "";
  }

  function onJoin(e) {
    e.preventDefault();
    if (joinStep === "name") return onJoinName();
    if (joinStep === "signin") return onJoinSignIn();
    return onJoinCreate();
  }

  function onJoinName() {
    var input = document.getElementById("pk-name");
    var name = (input.value || "").trim();
    if (!NAME_RE.test(name)) return setStatus("pk-join-status", "Use 3–20 letters, numbers or underscores (no spaces).", "err");
    var blockedName = nameBlocked(name);
    if (!uid && auth && auth.currentUser) uid = auth.currentUser.uid;
    if (!uid) return setStatus("pk-join-status", "Still connecting… try again in a second.", "err");
    setStatus("pk-join-status", "Checking…");
    db.collection("usernames").doc(name.toLowerCase()).get().then(function (snap) {
      joinName = name;
      if (!snap.exists) { if (blockedName) { joinName = ""; return setStatus("pk-join-status", "That username isn't allowed. Try another one.", "err"); } joinStep = "create"; renderPlayerBar(); focusPin(); return; }
      if (snap.data().pinSet === true) { joinStep = "signin"; renderPlayerBar(); focusPin(); return; }
      setStatus("pk-join-status", "That username is taken. If it's yours, open Pick'em on the device where you chose it and set a PIN there.", "err");
    }).catch(function () {
      setStatus("pk-join-status", "Couldn't check that username right now. Check your connection and try again.", "err");
    });
  }
  function focusPin() {
    var touch = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
    var i = document.getElementById("pk-pin");
    if (i && !touch) { try { i.focus({ preventScroll: true }); } catch (e) {} }
  }

  function friendlyAuthError(err, wrongPinText) {
    var code = err && err.code;
    if (code === "auth/invalid-credential" || code === "auth/wrong-password" || code === "auth/user-not-found" || code === "auth/invalid-login-credentials") return wrongPinText;
    if (code === "auth/too-many-requests") return "Too many tries. Please wait a few minutes and try again.";
    if (code === "auth/network-request-failed") return "Couldn't connect. Check your connection and try again.";
    return "Something went wrong. Please try again.";
  }

  function onJoinSignIn() {
    var pin = readPin("pk-pin");
    if (!PIN_RE.test(pin)) return setStatus("pk-join-status", "Enter your 4-digit PIN.", "err");
    setStatus("pk-join-status", "Signing in…");
    auth.signInWithEmailAndPassword(pinEmail(joinName), pinPassword(joinName, pin)).then(function (cred) {
      return db.collection("players").doc(cred.user.uid).get().then(function (s) {
        if (!s.exists) {
          // A login with no username behind it (e.g. an abandoned claim): don't pretend it's signed in.
          return auth.signOut().then(function () { throw new Error("no-player"); });
        }
        player = { name: s.data().name };
        try { localStorage.setItem(LS_NAME, player.name); } catch (e2) {}
        joinStep = "name"; joinName = "";
        renderPlayerBar();
        return loadMyPicks().then(renderAll);
      });
    }).catch(function (err) {
      if (err && err.message === "no-player") return setStatus("pk-join-status", "We couldn't find picks for that username. Try again or contact the site.", "err");
      setStatus("pk-join-status", friendlyAuthError(err, "That PIN doesn't match this username. Try again."), "err");
    });
  }

  function linkPin(name, pin) {
    var user = auth.currentUser;
    var cred = firebase.auth.EmailAuthProvider.credential(pinEmail(name), pinPassword(name, pin));
    if (!user) return Promise.reject(new Error("no-user"));
    if (hasPinProvider(user)) return Promise.resolve(user);
    return user.linkWithCredential(cred).then(function (res) { return res.user; });
  }

  function onJoinCreate() {
    var pin = readPin("pk-pin"), pin2 = readPin("pk-pin2");
    if (!PIN_RE.test(pin)) return setStatus("pk-join-status", "Your PIN must be 4 digits.", "err");
    if (pin !== pin2) return setStatus("pk-join-status", "Those PINs don't match. Type the same PIN twice.", "err");
    var name = joinName, lower = name.toLowerCase();
    setStatus("pk-join-status", "Saving…");
    linkPin(name, pin).then(function (user) {
      uid = user.uid;
      var unameRef = db.collection("usernames").doc(lower);
      var playerRef = db.collection("players").doc(uid);
      var ts = firebase.firestore.FieldValue.serverTimestamp();
      return db.runTransaction(function (tx) {
        return tx.get(unameRef).then(function (snap) {
          if (snap.exists) throw new Error("taken");
          tx.set(unameRef, { uid: uid, createdAt: ts, pinSet: true });
          tx.set(playerRef, { name: name, nameLower: lower, createdAt: ts });
        });
      });
    }).then(function () {
      player = { name: name };
      picksReady = true; // brand-new player: nothing saved yet
      try { localStorage.setItem(LS_NAME, name); } catch (e2) {}
      joinStep = "name"; joinName = "";
      renderPlayerBar();
      renderAll();
    }).catch(function (err) {
      var code = err && err.code;
      if ((err && err.message === "taken") || code === "auth/credential-already-in-use" || code === "auth/email-already-in-use" || code === "auth/provider-already-linked") {
        setStatus("pk-join-status", "That username is taken. Go back and try another one.", "err");
      } else if (code === "permission-denied") setStatus("pk-join-status", "That username isn't allowed or is taken. Go back and try another one.", "err");
      else setStatus("pk-join-status", friendlyAuthError(err, "Couldn't save right now. Please try again."), "err");
    });
  }

  // Existing username from before PINs, on the device that owns it: link a PIN to the same uid.
  function onSetPin(e) {
    e.preventDefault();
    if (settingPin) return;
    var pin = readPin("pk-pin"), pin2 = readPin("pk-pin2");
    if (!PIN_RE.test(pin)) return setStatus("pk-setpin-status", "Your PIN must be 4 digits.", "err");
    if (pin !== pin2) return setStatus("pk-setpin-status", "Those PINs don't match. Type the same PIN twice.", "err");
    settingPin = true;
    setStatus("pk-setpin-status", "Saving…");
    var name = player.name;
    linkPin(name, pin).then(function () {
      return db.collection("usernames").doc(name.toLowerCase()).update({ pinSet: true }).catch(function () {});
    }).then(function () {
      settingPin = false;
      var bar = document.getElementById("pk-player");
      if (bar) bar.removeAttribute("data-view");
      renderPlayerBar();
    }).catch(function (err) {
      settingPin = false;
      var code = err && err.code;
      if (code === "auth/credential-already-in-use" || code === "auth/email-already-in-use") setStatus("pk-setpin-status", "Couldn't set a PIN for this username. Contact the site for help.", "err");
      else setStatus("pk-setpin-status", friendlyAuthError(err, "Couldn't save your PIN. Please try again."), "err");
    });
  }

  // ---------- picks
  function fighterTile(card, bout, side, pick, locked) {
    var f = side === "A" ? bout.a : bout.b;
    var o = side === "A" ? bout.b : bout.a;
    var t = tone(f.line, o.line);
    var on = pick.w === side;
    var result = cardDocs[card.id] && cardDocs[card.id].results && cardDocs[card.id].results[bout.id];
    var won = result && result.winner === side;
    return '<button type="button" class="pk-f pk-' + t + (on ? " is-on" : "") + (won ? " is-winner" : "") + '" data-card="' + esc(card.id) + '" data-bout="' + esc(bout.id) + '" data-side="' + side + '" aria-pressed="' + (on ? "true" : "false") + '"' + (locked ? " disabled" : "") + '>' +
      '<span class="pk-f-name">' + esc(f.name) + '</span>' +
      '<span class="pk-f-info" aria-hidden="true">' + fighterInfoHtml(f) + '</span>' +
      '<span class="pk-sr">' + esc(fighterInfoLabel(f, t)) + (on ? ". Your pick. " + tierPts(pick) + " points if right" : ". " + PTS.winner + " point for a right winner") + '</span>' +
      (on ? '<span class="pk-f-check" aria-hidden="true">\u2713 Your pick</span>' : "") +
      '<span class="pk-f-pts" aria-hidden="true">' + (on ? plusPts(tierPts(pick)) + (tierPts(pick) === 1 ? " pt" : " pts") + " if right" : plusPts(PTS.winner) + " pt for the win") + '</span>' +
      '</button>';
  }
  // Fighter info under the name: the BetOnline moneyline on its own line (bigger, bold, red fav / green dog),
  // then a smaller muted line "Age 38 (36-2-1)". A 0-draw record drops the draw: 37-11-0 -> "(37-11)".
  // Missing age -> only the record; missing record -> only "Age 34"; both missing -> no second line.
  function lineText(l) { return String(l).replace(/^-/, "\u2212"); }
  function recordText(rec) {
    if (!rec) return "";
    var rp = String(rec).split("-");
    if (rp.length === 3 && rp[2] === "0") rp = rp.slice(0, 2);
    return rp.join("-");
  }
  function ageRecordText(f) {
    var rec = recordText(f.record);
    var age = f.age != null ? "Age " + f.age : "";
    if (age && rec) return age + " (" + rec + ")";
    if (age) return age;
    if (rec) return "(" + rec + ")";
    return "";
  }
  function fighterInfoHtml(f) {
    var ar = ageRecordText(f);
    return '<span class="pk-f-line">' + (f.line ? esc(lineText(f.line)) : "Line TBD") + "</span>" +
      (ar ? '<span class="pk-f-sub">' + esc(ar) + "</span>" : "");
  }
  function fighterInfoLabel(f, t) {
    var bits = [f.line ? "BetOnline " + (f.line.charAt(0) === "-" ? "minus " + f.line.slice(1) : "plus " + f.line.replace(/^\+/, "")) + (t === "fav" ? ", favorite" : t === "dog" ? ", underdog" : "") : "line TBD"];
    if (f.age != null) bits.push("age " + f.age);
    var rec = recordText(f.record);
    if (rec) { var rp = rec.split("-"); bits.push("record " + rp[0] + " wins, " + rp[1] + " losses" + (rp.length > 2 ? ", " + rp[2] + (rp[2] === "1" ? " draw" : " draws") : "")); }
    return bits.join(", ");
  }
  function parsePick(v) {
    var p = String(v || "").split(":");
    var r = p[2] && /^\d{1,2}$/.test(p[2]) ? parseInt(p[2], 10) : null;
    return { w: p[0] === "A" || p[0] === "B" ? p[0] : null, m: p[1] || null, r: r };
  }
  function formatPick(p) {
    if (!p || !p.w) return null;
    var v = p.w;
    if (p.m) v += ":" + p.m;
    if (p.m && p.m !== "DEC" && p.r) v += ":" + p.r;
    return v;
  }
  function fmtPts(n) { n = Number(n) || 0; return n < 0 ? "\u2212" + Math.abs(n) : String(n); }
  // Same tiers as pickem-backend/shared.js (server-side scorer).
  function scorePick(pickValue, result) {
    var p = parsePick(pickValue);
    if (!result || !p.w || (result.winner !== "A" && result.winner !== "B")) return { points: 0, winner: false };
    if (p.w !== result.winner) return { points: -(p.m && p.m !== "DEC" && p.r ? 10 : p.m ? 5 : 1), winner: false };
    var method = !!p.m && p.m === result.method;
    if (method && result.method !== "DEC" && p.r && Number(result.round) === p.r) return { points: 10, winner: true };
    if (method) return { points: 5, winner: true };
    return { points: 1, winner: true };
  }
  // Points a pick is worth. Mirrors scorePick above / pickem-backend/shared.js exactly:
  // right winner +1, + right method +5, + right round (KO/SUB only) +10; a wrong winner costs the same
  // amount as the tier you committed to (-1 / -5 / -10). Draw, no contest or no pick = 0.
  var PTS = { winner: 1, method: 5, round: 10 };
  function tierPts(p) { return p.m && p.m !== "DEC" && p.r ? PTS.round : p.m ? PTS.method : PTS.winner; }
  function plusPts(n) { return "+" + n; }
  function minusPts(n) { return "\u2212" + n; }
  function boutHasResult(card, bout) {
    var r = cardDocs[card.id] && cardDocs[card.id].results && cardDocs[card.id].results[bout.id];
    return !!r;
  }
  function boutTallyHtml(card, bout, pick) {
    if (!pick.w || boutHasResult(card, bout)) return "";
    var t = tierPts(pick);
    var mid = t > PTS.winner ? '<span class="pk-t-part">Winner only <b class="pk-pos">' + plusPts(PTS.winner) + "</b></span>" : "";
    return '<p class="pk-tally" aria-label="Points for this fight">' +
      '<span class="pk-t-part">' + (t > PTS.winner ? "Best case" : "If right") + ' <b class="pk-pos">' + plusPts(t) + "</b></span>" + mid +
      '<span class="pk-t-part">If wrong <b class="pk-neg">' + minusPts(t) + "</b></span></p>";
  }
  function cardTotals(card) {
    var picks = picksByCard[card.id] || {};
    var best = 0, worst = 0, n = 0;
    card.bouts.forEach(function (b) {
      var p = parsePick(picks[b.id]);
      if (!p.w || boutHasResult(card, b)) return;
      var t = tierPts(p); best += t; worst += t; n++;
    });
    return { best: best, worst: worst, n: n };
  }
  function totalLineHtml(card) {
    var t = cardTotals(card);
    if (!t.n) return "";
    return '<span class="pk-total" role="status" aria-live="polite">Card total ' +
      '<span class="pk-t-part">Best <b class="pk-pos">' + plusPts(t.best) + '</b></span>' +
      '<span class="pk-t-part">Worst <b class="pk-neg">' + minusPts(t.worst) + "</b></span>" +
      '<span class="pk-total-n">' + t.n + (t.n === 1 ? " fight" : " fights") + "</span></span>";
  }
  function pickLabel(p) {
    return (p.m ? " · " + (METHOD_LABEL[p.m] || p.m) : "") + (p.m && p.m !== "DEC" && p.r ? " · Rd " + p.r : "");
  }

  function boutHtml(card, bout, locked) {
    var pick = parsePick((picksByCard[card.id] || {})[bout.id]);
    var methods = card.kind === "boxing" ? ["KO", "DEC"] : ["KO", "SUB", "DEC"];
    var result = cardDocs[card.id] && cardDocs[card.id].results && cardDocs[card.id].results[bout.id];
    var resultHtml = "";
    if (result) {
      var wName = result.winner === "A" ? bout.a.name : result.winner === "B" ? bout.b.name : null;
      var mark = "";
      if (pick.w && wName) { var sc0 = scorePick(formatPick(pick), result); mark = (sc0.points > 0 ? " pk-res-good\">+" : sc0.points < 0 ? " pk-res-bad\">\u2212" : " pk-res\">") + Math.abs(sc0.points); }
      resultHtml = '<p class="pk-result">Result: ' + (wName ? esc(wName) + " by " + esc(METHOD_LABEL[result.method] || result.method) + (result.round && result.method !== "DEC" ? ", round " + esc(result.round) : "") : esc(String(result.winner).toUpperCase())) +
        (mark ? ' <span class="pk-res' + mark + "</span>" : "") + "</p>";
    }
    var profiles = [bout.a, bout.b].filter(function (f) { return f.url; }).map(function (f) {
      return '<a href="' + esc(f.url) + '">' + esc(f.name) + "</a>";
    });
    return '<article class="pk-bout' + (bout.label === "Main Event" || bout.label === "Co-Main Event" ? " pk-bout-feature" : "") + '">' +
      '<div class="pk-bout-top">' + (bout.label ? '<span class="pk-label">' + esc(bout.label) + "</span>" : "") + '<span class="pk-wc">' + esc(bout.weightClass) + "</span>" +
      (perBout(card) ? '<span class="pk-bstate pk-bs-open" title="This fight locks the moment it starts">OPEN \u00b7 LOCKS AT WALKOUT</span>' : "") + "</div>" +
      '<div class="pk-row">' + fighterTile(card, bout, "A", pick, locked) + '<span class="pk-vs" aria-hidden="true">VS</span>' + fighterTile(card, bout, "B", pick, locked) + "</div>" +
      '<div class="pk-methods" role="group" aria-label="Method (optional)"><span class="pk-m-label">Method <em>(optional)</em> <span class="pk-m-hint">with the right winner</span></span>' +
      '<div class="pk-m-grid pk-m-grid-' + methods.length + '">' +
      methods.map(function (m) {
        var on = pick.m === m;
        var hasRd = m !== "DEC" && parseInt(bout.scheduledRounds, 10) > 0;
        return '<button type="button" class="pk-m' + (on ? " is-on" : "") + '" data-card="' + esc(card.id) + '" data-bout="' + esc(bout.id) + '" data-method="' + m + '" aria-pressed="' + (on ? "true" : "false") + '"' + (locked || !pick.w ? " disabled" : "") + ">" +
          '<span class="pk-m-name">' + METHOD_LABEL[m] + "</span>" +
          '<span class="pk-m-pts">' + plusPts(PTS.method) + " pts</span>" +
          '<span class="pk-m-sub">' + (on ? "\u2713 Your pick" : hasRd ? plusPts(PTS.round) + " with round" : "No round") + "</span>" +
          "</button>";
      }).join("") + "</div></div>" +
      roundPickerHtml(card, bout, pick, locked) +
      boutTallyHtml(card, bout, pick) +
      resultHtml +
      (profiles.length ? '<p class="pk-profiles">Fighter pages: ' + profiles.join(" · ") + "</p>" : "") +
      "</article>";
  }

  function roundPickerHtml(card, bout, pick, locked) {
    if (!pick.w || (pick.m !== "KO" && pick.m !== "SUB")) return "";
    var n = parseInt(bout.scheduledRounds, 10);
    if (!n || n < 1) return "";
    var btns = "";
    for (var i = 1; i <= n; i++) {
      var on = pick.r === i;
      btns += '<button type="button" class="pk-r' + (on ? " is-on" : "") + '" data-card="' + esc(card.id) + '" data-bout="' + esc(bout.id) + '" data-round="' + i + '" aria-pressed="' + (on ? "true" : "false") + '" aria-label="Round ' + i + '"' + (locked ? " disabled" : "") + ">" + i + "</button>";
    }
    return '<div class="pk-rounds" role="group" aria-label="Round of the finish (optional)"><span class="pk-m-label">Round <em>(optional · ' + n + ' scheduled)</em> <span class="pk-m-hint">' + plusPts(PTS.round) + ' pts total</span></span><div class="pk-round-btns">' + btns + "</div></div>";
  }

  // ---------- Live Fight-Night Mode (card status "live", written by pickem-backend/score-live.js)
  function liveDoc(card) { var d = cardDocs[card.id]; return d && d.status === "live" ? d : null; }
  function liveCounts(d) {
    var total = d.totalBouts || (d.boutIds || []).length || (d.bouts || []).length;
    var n = d.boutsScored != null ? d.boutsScored : Object.keys(d.results || {}).length;
    return { n: n, total: total };
  }
  function liveTime(d) { var ms = toMillis(d.liveUpdatedAt || d.updatedAt); return isFinite(ms) ? ptDate(ms, true) : ""; }
  function mvHtml(delta, signed) {
    delta = Number(delta) || 0;
    if (delta > 0) return '<span class="pk-mv pk-mv-up" title="Up ' + delta + ' since the last bout">▲ ' + (signed ? "+" : "") + delta + "</span>";
    if (delta < 0) return '<span class="pk-mv pk-mv-down" title="Down ' + Math.abs(delta) + ' since the last bout">▼ ' + (signed ? "−" : "") + Math.abs(delta) + "</span>";
    return '<span class="pk-mv pk-mv-same" title="No change">—</span>';
  }
  function signedPts(n) { n = Number(n) || 0; return n > 0 ? "+" + n : n < 0 ? "−" + Math.abs(n) : "0"; }
  function myLiveScore(card) {
    var picks = picksByCard[card.id] || {}, res = (cardDocs[card.id] || {}).results || {};
    var o = { pts: 0, w: 0, l: 0, left: 0, picked: 0 };
    card.bouts.forEach(function (b) {
      var p = parsePick(picks[b.id]);
      if (!p.w) return;
      o.picked++;
      var r = res[b.id];
      if (!r) { o.left++; return; }
      var sc = scorePick(picks[b.id], r);
      o.pts += sc.points;
      if (r.winner === "A" || r.winner === "B") { if (sc.winner) o.w++; else o.l++; }
    });
    return o;
  }
  function liveHeadHtml(card) {
    var d = liveDoc(card);
    if (!d) return "";
    var c = liveCounts(d), t = liveTime(d);
    return '<div class="pk-live-strip" role="status" aria-live="polite"><span class="pk-live-dot" aria-hidden="true"></span>' +
      '<span class="pk-live-txt"><b>Live fight night</b><span class="pk-live-sep" aria-hidden="true"> · </span><span class="pk-live-n">' + c.n + " of " + c.total + " bouts final</span></span>" +
      '<span class="pk-live-upd">' + (t ? "Updated " + esc(t) + " · " : "") + "Auto-updating</span>" +
      '<a class="pk-live-btn" href="' + esc(boardHref(card.id)) + '">Live Standings <span aria-hidden="true">→</span></a></div>' + liveScoreHtml(card, d, c);
  }
  function liveScoreHtml(card, d, c) {
    var watch = '<a class="pk-btn pk-live-cta" href="' + esc(boardHref(card.id)) + '">Watch Live Leaderboard <span aria-hidden="true">→</span></a>';
    if (!player || !uid) return '<div class="pk-live-out"><span><b>' + esc(card.shortName || card.name) + " is LIVE</b> — " + c.n + " of " + c.total + " bouts scored</span>" + watch + "</div>";
    var m = myLiveScore(card), e = liveEntry[card.id];
    if (!m.picked) return '<div class="pk-live-out"><span><b>No picks on this card</b> — ' + c.n + " of " + c.total + " bouts scored</span>" + watch + "</div>";
    var prev = lastLivePts[card.id];
    var flash = prev != null && m.pts !== prev ? (m.pts > prev ? " is-up" : " is-down") : "";
    lastLivePts[card.id] = m.pts;
    var rank = e && e.rank != null ? "#" + esc(e.rank) + ' <small>of ' + esc(e.of || "") + "</small>" : "—";
    return '<div class="pk-live-me" aria-label="Your live score">' +
      '<div class="pk-lm-pts' + flash + (m.pts < 0 ? " is-neg" : "") + '"><b>' + signedPts(m.pts) + " <small>pts</small></b><span>Your live points</span></div>" +
      '<div class="pk-lm-stat"><b>' + m.w + "-" + m.l + "</b><span>Record</span></div>" +
      '<div class="pk-lm-stat"><b>' + rank + "</b><span>Live rank " + (e ? mvHtml(e.rankDelta, true) : "") + "</span></div>" +
      '<div class="pk-lm-stat"><b>' + (m.left ? m.left : "Done") + "</b><span>" + (m.left ? "Picks left" : "All picks in") + "</span></div></div>";
  }
  function liveBoutHtml(card, bout) {
    var pick = parsePick((picksByCard[card.id] || {})[bout.id]);
    var r = (cardDocs[card.id].results || {})[bout.id] || null;
    var decided = r && (r.winner === "A" || r.winner === "B");
    var sc = r && pick.w ? scorePick(formatPick(pick), r) : null;
    var st = !r ? "pending" : !pick.w ? "nopick" : !decided ? "void" : sc.winner ? "win" : "loss";
    function side(sd) {
      var f = sd === "A" ? bout.a : bout.b;
      var cls = (pick.w === sd ? " is-pick" : "") + (decided ? (r.winner === sd ? " is-won" : " is-lost") : "");
      var rec = recordText(f.record);
      return '<div class="pk-lf' + cls + '"><span class="pk-lf-name">' + esc(f.name) + "</span>" +
        (rec ? '<span class="pk-lf-sub">(' + esc(rec) + ")</span>" : "") +
        (pick.w === sd ? '<span class="pk-lf-tag">Your pick</span>' : "") + (decided && r.winner === sd ? '<span class="pk-lf-w">Winner</span>' : "") + "</div>";
    }
    var resPill = "";
    if (r) {
      var wn = r.winner === "A" ? bout.a.name : r.winner === "B" ? bout.b.name : null;
      resPill = '<span class="pk-lres">' + (wn ? esc(wn) + " · " + esc(METHOD_LABEL[r.method] || r.method) + (r.round && r.method !== "DEC" ? " · Rd " + esc(r.round) : "") : esc(VOID_LABEL[r.winner] || String(r.winner).toUpperCase())) + "</span>";
    }
    var pickTxt = pick.w ? "<b>" + esc(pick.w === "A" ? bout.a.name : bout.b.name) + "</b>" + (pick.m ? " · " + esc(METHOD_LABEL[pick.m] || pick.m) + (pick.m !== "DEC" && pick.r ? " · Rd " + pick.r : "") : " · winner only") : '<span class="pk-muted">No pick</span>';
    var score = st === "pending" ? '<span class="pk-lscore pk-ls-pending">Pending</span>'
      : st === "nopick" ? '<span class="pk-lscore pk-ls-zero">0</span>'
      : st === "void" ? '<span class="pk-lscore pk-ls-zero">0</span>'
      : '<span class="pk-lscore pk-ls-' + (sc.points >= 10 ? "p10" : sc.points >= 5 ? "p5" : sc.points > 0 ? "p1" : sc.points <= -10 ? "m10" : sc.points <= -5 ? "m5" : "m1") + '">' + signedPts(sc.points) + "</span>";
    return '<article class="pk-bout pk-lbout pk-lb-' + st + (bout.label === "Main Event" || bout.label === "Co-Main Event" ? " pk-bout-feature" : "") + '">' +
      '<div class="pk-bout-top">' + (bout.label ? '<span class="pk-label">' + esc(bout.label) + "</span>" : "") + '<span class="pk-wc">' + esc(bout.weightClass) + "</span>" +
      '<span class="pk-bstate pk-bs-' + (r ? "final" : perBout(card) ? "locked" : "pending") + '">' + (r ? (perBout(card) ? "FINAL" : "Final") : perBout(card) ? "LOCKED \u00b7 LIVE" : "Pending") + "</span></div>" +
      '<div class="pk-lrow">' + side("A") + '<span class="pk-vs" aria-hidden="true">VS</span>' + side("B") + "</div>" +
      (r ? '<div class="pk-lresult"><span class="pk-k">Result</span>' + resPill + "</div>" : "") +
      '<div class="pk-lpick"><span class="pk-k">' + (r ? "Your pick" : "Your locked pick") + '</span><span class="pk-lpick-v">' + pickTxt + "</span>" + score + "</div>" +
      "</article>";
  }

  var lockNotes = {}; // cardId -> notice when a fight started before the player's change for it was saved
  function perBoutBannerHtml(card) {
    var c = boutCounts(card);
    var main = c.open
      ? '<span class="pk-pb-dot" aria-hidden="true"></span><b>' + c.open + (c.open === 1 ? " fight is" : " fights are") + ' still OPEN to pick</b> \u00b7 each fight locks the moment it starts' + (c.locked ? " \u00b7 " + c.locked + " locked" : "")
      : "\ud83d\udd12 <b>All fights have started</b> \u00b7 every pick is locked";
    return '<p class="pk-lock pk-lock-perbout' + (c.open ? "" : " is-locked") + '" role="status" aria-live="polite">' + main + "</p>" +
      (lockNotes[card.id] ? '<p class="pk-fine pk-pb-note" role="status">' + esc(lockNotes[card.id]) + "</p>" : "");
  }
  // If a fight locked while the player still had an unsaved change for it, put that fight back to the pick already saved
  // (the rules only accept writes that leave locked fights untouched) and tell the player.
  function reconcileLocked(card) {
    if (!perBout(card) || !picksReady) return [];
    var raw = picksByCard[card.id] || (picksByCard[card.id] = {}), saved = savedByCard[card.id] || {}, names = [];
    card.bouts.forEach(function (b) {
      if (!boutLocked(card, b) || (raw[b.id] || "") === (saved[b.id] || "")) return;
      if (saved[b.id]) raw[b.id] = saved[b.id]; else delete raw[b.id];
      names.push(b.a.name.split(" ").slice(-1)[0] + " vs. " + b.b.name.split(" ").slice(-1)[0]);
    });
    if (names.length) lockNotes[card.id] = "\u26a0 " + names.join(", ") + " started before your change saved \u2014 that pick stays as it was when the fight began.";
    return names;
  }

  function cardHtml(card) {
    var locked = isLocked(card);
    var pb = perBout(card);
    var isLive = !!liveDoc(card) && !pb; // per-bout cards keep the interactive layout (open fights stay pickable) + a live strip
    scheduleLockRefresh(card);
    var picks = picksByCard[card.id] || {};
    var count = card.bouts.filter(function (b) { return parsePick(picks[b.id]).w; }).length;
    var main = card.bouts.filter(function (b) { return b.card === "main"; });
    var pre = card.bouts.filter(function (b) { return b.card !== "main"; });
    var group = function (title, list) {
      return list.length ? '<h3 class="pk-group">' + esc(title) + "</h3>" + list.map(function (b) {
        if (isLive || (pb && boutLocked(card, b))) return liveBoutHtml(card, b);
        return boutHtml(card, b, pb ? false : locked);
      }).join("") : "";
    };
    if (isLive) {
      return '<section class="pk-card pk-card-live pk-card-' + esc(card.kind) + '" id="card-' + esc(card.id) + '">' +
        '<header class="pk-card-head"><p class="pk-kicker">' + (card.kind === "boxing" ? "Boxing" : "UFC") + "</p>" +
        '<h2>' + esc(card.name) + "</h2>" +
        '<p class="pk-when">' + esc(card.dateLabel) + (card.venue ? " · " + esc(card.venue) : "") + "</p>" +
        '<div class="pk-live-wrap">' + liveHeadHtml(card) + "</div></header>" + // Live: prelims first (they fight first), so finished bouts sit right under the live score.
        group("Prelims", pre) + group("Main Card", main) + "</section>";
    }
    return '<section class="pk-card pk-card-' + esc(card.kind) + '" id="card-' + esc(card.id) + '">' +
      '<header class="pk-card-head"><p class="pk-kicker">' + (card.kind === "boxing" ? "Boxing" : "UFC") + "</p>" +
      '<h2>' + esc(card.name) + "</h2>" +
      '<p class="pk-when">' + esc(card.dateLabel) + (card.venue ? " · " + esc(card.venue) : "") + "</p>" +
      (pb ? perBoutBannerHtml(card) : '<p class="pk-lock ' + (locked ? "is-locked" : "") + '">' + (locked ? "🔒 Picks locked " : "Picks lock ") + esc(fmtLock(new Date(lockMs(card)).toISOString())) + "</p>") +
      (pb && liveDoc(card) ? '<div class="pk-live-wrap">' + liveHeadHtml(card) + "</div>" : "") +
      '<p class="pk-odds">' + (card.oddsLabel ? esc(card.oddsLabel) + '. ' : 'BetOnline lines not posted yet. ') + '<span class="pk-fav-key">Red = favorite</span> · <span class="pk-dog-key">Green = underdog</span>. Under each fighter: BetOnline moneyline, then age and pro record.</p>' +
      (player ? '<div class="pk-progress"><span><strong id="pk-count-' + esc(card.id) + '">' + count + "</strong> of " + card.bouts.length + ' picked</span><span class="pk-save-group"><span class="pk-status" id="pk-save-' + esc(card.id) + '" data-save-status="' + esc(card.id) + '" role="status" aria-live="polite">' + esc(saveLabel(card.id)) + '</span>' +
        (locked ? "" : '<button type="button" class="pk-save-btn" data-save="' + esc(card.id) + '">Save picks</button>') + '</span><div class="pk-total-row">' + totalLineHtml(card) + '</div></div>' +
        '<p class="pk-fine pk-partial-note">' + (pb ? "Pick as many or as few fights as you want. Picks save automatically, and every fight that hasn't started is still open. Each fight locks the moment it begins." : "Pick as many or as few fights as you want. Picks save automatically, and you can come back to add more before lock.") + "</p>" : '<p class="pk-fine">Pick a username above to unlock picks.</p>') +
      "</header>" + (pb && boutCounts(card).locked ? group("Prelims", pre) + group("Main Card", main) : group("Main Card", main) + group("Prelims", pre)) + cardSummaryHtml(card) + "</section>";
  }

  // Keep the sticky "X of N picked / card total" bar just under the sticky site header.
  function syncStickyTop() {
    var h = document.querySelector("header.site-header");
    var pos = h ? getComputedStyle(h).position : "";
    var top = h && (pos === "sticky" || pos === "fixed") ? Math.round(h.getBoundingClientRect().height) : 0;
    document.documentElement.style.setProperty("--pk-sticky-top", top + "px");
  }
  window.addEventListener("resize", syncStickyTop);
  window.addEventListener("load", syncStickyTop);
  syncStickyTop();

  function cardSummaryHtml(card) {
    var t = cardTotals(card);
    var locked = isLocked(card);
    // Bottom Save picks button: same red button + same data-save handler as the top bar.
    var signedIn = !!player && !!uid;
    var saveRow = '<div class="pk-summary-save"><span class="pk-save-group"><span class="pk-status" data-save-status="' + esc(card.id) + '" aria-live="polite">' + esc(saveLabel(card.id)) + '</span>' +
      (locked ? "" : '<button type="button" class="pk-save-btn pk-save-btn-bottom" data-save="' + esc(card.id) + '"' + (signedIn ? "" : " disabled") + ">Save picks</button>") + "</span>" +
      (!signedIn && !locked ? '<p class="pk-fine">Pick a username above to unlock picks.</p>' : "") + "</div>";
    if (!t.n) return player && !locked ? '<div class="pk-summary pk-summary-noscore">' + saveRow + "</div>" : "";
    return '<div class="pk-summary"><p class="pk-summary-title">Your card: ' + t.n + (t.n === 1 ? " fight" : " fights") + ' picked</p>' +
      '<p class="pk-summary-line"><span>Most you can earn</span><b class="pk-pos">' + plusPts(t.best) + ' pts</b></p>' +
      '<p class="pk-summary-line"><span>Most you can lose</span><b class="pk-neg">' + minusPts(t.worst) + ' pts</b></p>' +
      '<p class="pk-fine">A wrong winner costs what a right one would have earned. Draws and no contests score 0.</p>' + saveRow + "</div>";
  }

  function saveLabel(cardId) {
    var st = saveState[cardId];
    return st === "dirty" ? "Unsaved changes" : st === "saving" ? "Saving…" : st === "saved" ? "All picks saved ✓" : st === "locked" ? "Picks are locked for this card." : st === "error" ? "Not saved — check your connection and tap Save picks." : "";
  }
  function showSave(cardId) {
    var st = saveState[cardId];
    // Top bar and bottom-of-card status share data-save-status, so both stay in sync.
    Array.prototype.forEach.call(document.querySelectorAll('[data-save-status="' + cardId + '"]'), function (s) {
      s.textContent = saveLabel(cardId) || "";
      s.className = "pk-status" + (st === "saved" ? " pk-status-ok" : (st === "error" || st === "locked") ? " pk-status-err" : "");
    });
    Array.prototype.forEach.call(document.querySelectorAll('button[data-save="' + cardId + '"]'), function (b) {
      b.disabled = !player || !uid || st === "locked";
    });
  }
  function updateTiles() {
    Array.prototype.forEach.call(document.querySelectorAll("[data-card]"), function (a) {
      if (!a.classList.contains("pk-tile")) return;
      var id = a.getAttribute("data-card");
      a.setAttribute("aria-current", selectedCard === id ? "true" : "false");
      var d = cardDocs[id], badge = a.querySelector(".pk-live-badge");
      if (d && d.status === "live") {
        var c = liveCounts(d);
        if (!badge) { badge = document.createElement("span"); badge.className = "pk-live-badge"; a.insertBefore(badge, a.firstChild); }
        badge.innerHTML = '<i aria-hidden="true"></i>LIVE · ' + c.n + "/" + c.total + " FINAL";
        a.classList.add("is-live");
        var tc = SEED.cards.filter(function (c) { return c.id === id; })[0], pbOpen = tc && perBout(tc) ? boutCounts(tc).open : 0;
        var lk = a.querySelector(".pk-tile-lock"); if (lk) lk.textContent = pbOpen ? pbOpen + (pbOpen === 1 ? " fight" : " fights") + " still open to pick · scoring live" : "Picks locked · scoring live";
        var cta = a.querySelector(".pk-tile-cta"); if (cta) cta.innerHTML = (pbOpen ? "Make picks + follow live" : "Follow live") + ' <span aria-hidden="true">→</span>';
      } else if (badge) { badge.parentNode.removeChild(badge); a.classList.remove("is-live"); }
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-count-for]"), function (el) {
      var id = el.getAttribute("data-count-for");
      var card = SEED.cards.filter(function (c) { return c.id === id; })[0];
      if (!card || !player) { el.hidden = true; return; }
      var n = card.bouts.filter(function (b) { return parsePick((picksByCard[id] || {})[b.id]).w; }).length;
      el.hidden = false;
      el.textContent = n ? "Your picks: " + n + " of " + card.bouts.length : "No picks yet";
    });
  }

  // ---------- card picker (tiles, ?card=, #hash)
  function cardFromLocation() {
    var q = new URLSearchParams(location.search).get("card");
    var h = decodeURIComponent((location.hash || "").replace(/^#/, "")).replace(/^card-/, "");
    var want = q || h;
    return want && SEED.cards.some(function (c) { return c.id === want; }) ? want : null;
  }
  function selectCard(id, push, scroll) {
    flushSaves();
    selectedCard = id;
    if (push) {
      var url = id ? location.pathname + "?card=" + encodeURIComponent(id) : location.pathname;
      try { history.pushState({ card: id }, "", url); } catch (e) {}
    }
    renderPicks();
    if (scroll) {
      if (id) landOnPlayer(true);
      else {
        var target = document.getElementById("pk-picker");
        if (target) {
          if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
          // Back to the picker: only scroll if the tiles aren't already fully in view below the header.
          var pr = target.getBoundingClientRect();
          var inView = pr.top >= headerOffset() - 12 && pr.bottom <= window.innerHeight;
          if (!inView) scrollToEl(target, true);
          try { target.focus({ preventScroll: true }); } catch (e) {}
        }
      }
    }
  }
  // Height of the sticky site header, so a scroll target never hides under it.
  function headerOffset() {
    var h = document.querySelector("header.site-header");
    var pos = h ? getComputedStyle(h).position : "";
    return (h && (pos === "sticky" || pos === "fixed") ? h.getBoundingClientRect().height : 0) + 12;
  }
  // Mobile keyboards shrink the visible area; keep the scroll target above it when possible.
  function visibleHeight() {
    var vv = window.visualViewport;
    return vv && vv.height ? Math.min(vv.height, window.innerHeight) : window.innerHeight;
  }
  function scrollToEl(el, smooth) {
    var off = headerOffset();
    document.documentElement.style.setProperty("--pk-scroll-top", off + "px");
    var y = el.getBoundingClientRect().top + window.scrollY - off;
    // If the keyboard covers the bottom, scroll a little further so the whole box stays visible.
    var vh = visibleHeight();
    var boxBottom = el.getBoundingClientRect().bottom + window.scrollY;
    if (boxBottom - y > vh - 8 && boxBottom - vh + 8 > y) y = boxBottom - vh + 8;
    window.scrollTo({ top: Math.max(0, y), behavior: smooth ? "smooth" : "auto" });
  }
  // After picking a card (tile tap, ?card=, #cardId): land on the username section at the top of
  // that card. No saved name -> the name box with its label (focus it on desktop only, so phones
  // don't pop the keyboard). Saved name -> the "Playing as" bar with the picks just below.
  function landOnPlayer(smooth) {
    var bar = document.getElementById("pk-player");
    if (!bar) return;
    var join = document.getElementById("pk-join");
    scrollToEl(join || bar, smooth);
    var input = document.getElementById("pk-name");
    if (input && document.activeElement === input) return; // tile tap already focused it; leave it
    var touch = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
    if (join && input && !touch) { try { input.focus({ preventScroll: true }); } catch (e) {} }
    else {
      if (!bar.hasAttribute("tabindex")) bar.setAttribute("tabindex", "-1");
      try { bar.focus({ preventScroll: true }); } catch (e) {}
    }
  }
  function onPickerClick(e) {
    var a = e.target.closest("a[data-card]");
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
    e.preventDefault();
    var id = a.getAttribute("data-card");
    selectCard(id === "all" ? null : id, true, true);
    // Tile tap (a real user gesture): put the cursor in the username box on phones too.
    // iOS Safari only opens the keyboard when focus() runs synchronously inside the tap,
    // so focus here with preventScroll; landOnPlayer() has already positioned the page.
    if (id !== "all") {
      focusNameInput();
      keepNameBoxVisible();
    }
  }
  // The on-screen keyboard resizes the visual viewport after the tap; re-check once it settles.
  function keepNameBoxVisible() {
    var vv = window.visualViewport;
    if (!vv) return;
    var input = document.getElementById("pk-name");
    if (!input || document.activeElement !== input) return;
    var run = function () {
      if (document.activeElement !== input) return;
      var join = document.getElementById("pk-join") || input;
      var off = headerOffset();
      var r = join.getBoundingClientRect();
      var vh = visibleHeight();
      if (r.top >= off - 1 && r.bottom <= vh - 8) return;
      var y = r.top + window.scrollY - off;
      if (r.height > vh - off - 8) y = r.bottom + window.scrollY - vh + 8;
      window.scrollTo({ top: Math.max(0, y), behavior: "auto" });
    };
    setTimeout(run, 350);
    var onResize = function () { run(); vv.removeEventListener("resize", onResize); };
    vv.addEventListener("resize", onResize);
  }
  function focusNameInput() {
    var input = document.getElementById("pk-name");
    if (!input || document.getElementById("pk-join") == null) return;
    try { input.focus({ preventScroll: true }); } catch (e) { try { input.focus(); } catch (e2) {} }
  }

  function renderPicks() {
    var wrap = document.getElementById("pk-cards");
    if (!wrap) return;
    var list = selectedCard ? SEED.cards.filter(function (c) { return c.id === selectedCard; }) : SEED.cards;
    wrap.innerHTML = (selectedCard ? '<p class="pk-back-all"><a href="/pickem/" data-card="all">← All cards</a></p>' : "") + list.map(cardHtml).join("");
    updateTiles();
  }

  function onPickClick(e) {
    var back = e.target.closest("a[data-card]");
    if (back) return onPickerClick(e);
    var saveBtn = e.target.closest("button[data-save]");
    if (saveBtn) {
      var sc = SEED.cards.filter(function (c) { return c.id === saveBtn.getAttribute("data-save"); })[0];
      if (sc) { clearTimeout(saveTimers[sc.id]); savePicks(sc); }
      return;
    }
    var btn = e.target.closest("button[data-bout]");
    if (!btn || btn.disabled) return;
    if (!player || !uid) { var pb = document.getElementById("pk-name"); if (pb) { pb.focus(); pb.scrollIntoView({ block: "center", behavior: "smooth" }); } return; }
    if (!picksReady) { setStatus("pk-save-" + btn.getAttribute("data-card"), "Loading your saved picks…"); return; }
    var cardId = btn.getAttribute("data-card"), boutId = btn.getAttribute("data-bout");
    var card = SEED.cards.filter(function (c) { return c.id === cardId; })[0];
    if (!card || isLocked(card)) return;
    if (perBout(card) && boutLocked(card, boutId)) { rerenderCard(cardId); return; } // that fight just started
    var picks = picksByCard[cardId] = picksByCard[cardId] || {};
    var cur = parsePick(picks[boutId]);
    if (btn.hasAttribute("data-side")) {
      var side = btn.getAttribute("data-side");
      if (cur.w === side) delete picks[boutId];
      else picks[boutId] = formatPick({ w: side, m: cur.m, r: cur.r });
    } else if (btn.hasAttribute("data-round")) {
      if (!cur.w || (cur.m !== "KO" && cur.m !== "SUB")) return;
      var r = parseInt(btn.getAttribute("data-round"), 10);
      picks[boutId] = formatPick({ w: cur.w, m: cur.m, r: cur.r === r ? null : r });
    } else {
      var m = btn.getAttribute("data-method");
      if (!cur.w) return;
      var nm = cur.m === m ? null : m;
      picks[boutId] = formatPick({ w: cur.w, m: nm, r: nm && nm !== "DEC" ? cur.r : null });
    }
    var y = window.scrollY;
    // Re-render only this card so the rest of the page keeps its state.
    var sec = document.getElementById("card-" + card.id);
    if (sec) sec.outerHTML = cardHtml(card);
    updateTiles();
    window.scrollTo(0, y);
    queueSave(card);
  }

  function queueSave(card) {
    saveState[card.id] = "dirty";
    showSave(card.id);
    clearTimeout(saveTimers[card.id]);
    saveTimers[card.id] = setTimeout(function () { savePicks(card); }, 700);
  }

  // Send any debounced saves right away (leaving the page, switching cards).
  function flushSaves() {
    SEED.cards.forEach(function (c) {
      if (saveState[c.id] === "dirty" || saveState[c.id] === "error") {
        clearTimeout(saveTimers[c.id]);
        savePicks(c);
      }
    });
  }

  // Saves for one card run one at a time, so an older write can't land after a newer one.
  function savePicks(card) {
    saveState[card.id] = "saving";
    showSave(card.id);
    var prev = inflight[card.id] || Promise.resolve();
    inflight[card.id] = prev.catch(function () {}).then(function () { return writePicks(card); });
    return inflight[card.id];
  }

  var savedByCard = {}; // cardId -> picks last known to be stored in Firestore (per-bout cards must resend locked fights unchanged)
  function writePicks(card, retried) {
    var valid = {};
    var raw = picksByCard[card.id] || {};
    var pb = perBout(card);
    if (pb) reconcileLocked(card);
    var saved = savedByCard[card.id] || {};
    card.bouts.forEach(function (b) {
      if (pb && boutLocked(card, b)) { if (saved[b.id]) valid[b.id] = saved[b.id]; } // locked/finished fight: resend the stored pick untouched
      else if (raw[b.id]) valid[b.id] = raw[b.id];
    });
    return db.collection("cards").doc(card.id).collection("picks").doc(uid).set({
      name: player.name,
      picks: valid,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    }).then(function () {
      savedByCard[card.id] = Object.assign({}, valid);
      if (saveState[card.id] !== "dirty") saveState[card.id] = "saved";
      showSave(card.id);
      if (pb && lockNotes[card.id]) rerenderCard(card.id);
    }).catch(function (err) {
      var denied = err && err.code === "permission-denied";
      if (pb && denied && !retried) {
        // Our view may be stale (another fight just locked, or picks saved on another device): reload both from the server and retry once.
        return Promise.all([
          db.collection("cards").doc(card.id).get({ source: "server" }),
          db.collection("cards").doc(card.id).collection("picks").doc(uid).get({ source: "server" })
        ]).then(function (rs) {
          if (rs[0].exists) cardDocs[card.id] = rs[0].data();
          savedByCard[card.id] = (rs[1].exists && rs[1].data().picks) || {};
          rerenderCard(card.id);
          return writePicks(card, true);
        }, function () { saveState[card.id] = "error"; showSave(card.id); });
      }
      saveState[card.id] = (denied && isLocked(card)) ? "locked" : "error";
      showSave(card.id);
    });
  }

  var picksReady = false;
  function loadMyPicks() {
    picksReady = false;
    if (!uid || !player) return Promise.resolve();
    return Promise.all(SEED.cards.map(function (c) {
      return db.collection("cards").doc(c.id).collection("picks").doc(uid).get().then(function (s) {
        var saved = (s.exists && s.data().picks) || {};
        // Keep anything tapped while loading on top of what was saved earlier.
        savedByCard[c.id] = Object.assign({}, saved);
        picksByCard[c.id] = Object.assign({}, saved, picksByCard[c.id] || {});
      });
    })).then(function () { picksReady = true; }, function () { picksReady = true; });
  }
  function loadCardDocs() {
    return Promise.all(SEED.cards.map(function (c) {
      return db.collection("cards").doc(c.id).get().then(function (s) { if (s.exists) cardDocs[c.id] = s.data(); }).catch(function () {});
    }));
  }

  // ---------- real-time listeners (Live Fight-Night Mode)
  function liveUnsub(keep) {
    Object.keys(liveSubs).forEach(function (k) {
      if (keep && keep[k]) return;
      try { liveSubs[k](); } catch (e) {}
      delete liveSubs[k];
    });
  }
  function liveSub(key, ref, onData) {
    if (liveSubs[key]) return;
    liveSubs[key] = ref.onSnapshot(onData, function () { delete liveSubs[key]; });
  }
  function cardSig(x) { return x ? [x.status, x.boutsScored, JSON.stringify(x.results || {}), toMillis(x.liveUpdatedAt), x.perBoutLock === true ? "pb" : "", Object.keys(x.lockedBouts || {}).sort().join(",")].join("|") : ""; }
  function rerenderCard(id) {
    var card = SEED.cards.filter(function (c) { return c.id === id; })[0];
    var sec = document.getElementById("card-" + id);
    if (card && sec) { var y = window.scrollY; sec.outerHTML = cardHtml(card); window.scrollTo(0, y); }
  }
  // Every non-final card on the page listens to cards/{id} (so the page flips to Live the moment scoring
  // starts); a live card also listens to the signed-in player's live entry for rank + movement.
  function syncPickSubs() {
    if (!db || MODE !== "picks") return;
    var want = {};
    SEED.cards.forEach(function (c) {
      var d = cardDocs[c.id];
      if (d && d.status === "final") return;
      want["card:" + c.id] = 1;
      if (uid && player && d && d.status === "live") want["entry:" + c.id] = 1;
    });
    liveUnsub(want);
    Object.keys(want).forEach(function (k) {
      var id = k.slice(k.indexOf(":") + 1);
      if (k.indexOf("card:") === 0) {
        liveSub(k, db.collection("cards").doc(id), function (s) {
          if (!s.exists) return;
          var d = s.data(), changed = cardSig(cardDocs[id]) !== cardSig(d);
          cardDocs[id] = d;
          if (!changed) return;
          var sc2 = SEED.cards.filter(function (c) { return c.id === id; })[0];
          if (sc2) reconcileLocked(sc2);
          rerenderCard(id); updateTiles(); syncPickSubs();
        });
      } else {
        var who = uid;
        liveSub(k, db.collection("leaderboards").doc(id).collection("entries").doc(who), function (s) {
          liveEntry[id] = s.exists ? s.data() : null;
          rerenderCard(id);
        });
      }
    });
  }
  window.addEventListener("pagehide", function () { liveUnsub(); });

  // ---------- history (past results)
  function renderHistory() {
    var box = document.getElementById("pk-history");
    if (!box) return;
    if (!player) { box.innerHTML = '<p class="pk-fine">Your saved picks and results show up here once you play.</p>'; return; }
    box.innerHTML = '<p class="pk-fine">Loading your results…</p>';
    db.collection("cards").orderBy("lockAt", "desc").limit(8).get().then(function (qs) {
      var rows = [];
      return Promise.all(qs.docs.map(function (d) {
        var c = d.data();
        return db.collection("cards").doc(d.id).collection("picks").doc(uid).get().then(function (ps) {
          if (!ps.exists) return;
          var picks = ps.data().picks || {};
          var entryP = c.status === "final" ? db.collection("leaderboards").doc(d.id).collection("entries").doc(uid).get() : Promise.resolve(null);
          return entryP.then(function (es) {
            rows.push({ id: d.id, card: c, picks: picks, entry: es && es.exists ? es.data() : null });
          });
        }).catch(function () {});
      })).then(function () { return rows; });
    }).then(function (rows) {
      rows.sort(function (a, b) { return b.card.lockAt.toMillis() - a.card.lockAt.toMillis(); });
      if (!rows.length) { box.innerHTML = '<p class="pk-fine">No saved picks yet. Make your first picks above.</p>'; return; }
      box.innerHTML = rows.map(function (r) {
        var c = r.card, res = c.results || {};
        var items = (c.bouts || []).filter(function (b) { return r.picks[b.id]; }).map(function (b) {
          var p = parsePick(r.picks[b.id]);
          var who = p.w === "A" ? b.a : b.b;
          var rr = res[b.id], mark = "";
          if (c.status === "final" && rr) {
            if (rr.winner !== "A" && rr.winner !== "B") mark = '<span class="pk-res">void</span>';
            else { var hs = scorePick(formatPick(p), rr); mark = '<span class="pk-res ' + (hs.points > 0 ? "pk-res-good" : "pk-res-bad") + '">' + fmtPts(hs.points) + "</span>"; }
          }
          return "<li><span>" + esc(who) + esc(pickLabel(p)) + '</span><span class="pk-h-vs">over ' + esc(p.w === "A" ? b.b : b.a) + "</span>" + mark + "</li>";
        }).join("");
        var status = c.status === "final"
          ? (r.entry ? "<strong>" + fmtPts(r.entry.points) + " pts</strong> · rank #" + r.entry.rank + " of " + r.entry.of : "Scored")
          : c.status === "live" ? "LIVE · scoring in progress" : (Date.now() >= c.lockAt.toMillis() ? "Locked · waiting on results" : "Open · picks can still change");
        return '<details class="pk-h"' + (c.status === "final" ? "" : " open") + '><summary><span>' + esc(c.name) + '</span><span class="pk-h-status">' + status + "</span></summary><ul>" + items + "</ul></details>";
      }).join("");
    }).catch(function () {
      box.innerHTML = '<p class="pk-fine">Couldn\'t load your results right now.</p>';
    });
  }

  // ---------- leaderboard (flagship redesign, Dec 11, 2026)
  // Boards (public get): leaderboards/alltime | alltime-ufc | alltime-boxing | {cardId}; each has top[] (with uid)
  // and entries/{uid}. alltime/entries/{uid} is the full player profile (cardHistory with bout-by-bout picks for
  // FINAL cards only). Routes: /pickem/leaderboard/ (all-time), /ufc/ and /boxing/ (sport standings + event cards),
  // ?board=<cardId> (one card). Older "#<cardId>" links still open a card board.
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var ICONS = {
    crown: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3 7l4.5 4L12 4l4.5 7L21 7l-2 11H5L3 7zm2.3 13h13.4v2H5.3z"/></svg>',
    medal: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M7 2h4l1 3 1-3h4l-3.2 6.4A6 6 0 1 1 9.2 8.4L7 2zm5 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zm0 1.6l1 2 2.2.3-1.6 1.5.4 2.2-2-1-2 1 .4-2.2-1.6-1.5 2.2-.3 1-2z"/></svg>',
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M6.4 5L12 10.6 17.6 5 19 6.4 13.4 12l5.6 5.6-1.4 1.4L12 13.4 6.4 19 5 17.6 10.6 12 5 6.4z"/></svg>',
    search: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M10 3a7 7 0 0 1 5.6 11.2l5.1 5.1-1.4 1.4-5.1-5.1A7 7 0 1 1 10 3zm0 2a5 5 0 1 0 0 10 5 5 0 0 0 0-10z"/></svg>',
    chev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M9 5l7 7-7 7-1.4-1.4 5.6-5.6-5.6-5.6z"/></svg>'
  };
  var BADGE_GLYPH = { "card-winner": "\u265B", "perfect-card": "\u2726", "sharp-shooter": "\u25CE", "method-master": "\u2737", "round-caller": "\u23F1", "underdog-hunter": "\u25B2", "hot-streak": "\u2605", "founding-picker": "\u2736" };
  var VOID_LABEL = { draw: "Draw", nc: "No contest", cancelled: "Cancelled" };

  function toMillis(v) {
    if (!v) return NaN;
    if (typeof v === "string") return Date.parse(v);
    if (v.toMillis) return v.toMillis();
    if (v instanceof Date) return v.getTime();
    if (typeof v.seconds === "number") return v.seconds * 1000;
    return NaN;
  }
  function ptDate(ms, withTime) {
    if (!isFinite(ms)) return "";
    var o = { timeZone: "America/Los_Angeles", month: "short", day: "numeric" };
    if (withTime) { o.hour = "numeric"; o.minute = "2-digit"; } else o.year = "numeric";
    try { return new Date(ms).toLocaleString("en-US", o) + (withTime ? " PT" : ""); } catch (e) { return ""; }
  }
  function isoDayLabel(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ""));
    return m ? MONTHS[parseInt(m[2], 10) - 1] + " " + parseInt(m[3], 10) + ", " + m[1] : "";
  }
  function pctOf(w, d) { return d > 0 ? Math.round((100 * w) / d) : 0; }
  function winPctOf(r) { return r.winPct != null ? r.winPct : pctOf(r.winners || 0, (r.winners || 0) + (r.wrong || 0)); }
  function recOf(w, l) { return (w || 0) + "-" + (l || 0); }
  function sportName(s) { return s === "ufc" ? "UFC" : s === "boxing" ? "Boxing" : "All-time"; }

  function boardHref(cardId) { return "/pickem/leaderboard/?board=" + encodeURIComponent(cardId); }
  function sportOf(c) { return c && c.kind === "boxing" ? "boxing" : "ufc"; }
  function lockMsOf(c) {
    if (!c) return 0;
    var ms = toMillis(c.lockAt);
    return isFinite(ms) ? ms : 0;
  }
  function cardDateLabel(c) {
    var d = isoDayLabel(c.date);
    if (d) return d;
    var ms = lockMsOf(c);
    return ms ? ptDate(ms, false) : "";
  }
  function mainEventOf(c) {
    var bouts = c.bouts || [];
    var me = null;
    for (var i = 0; i < bouts.length; i++) if (/^main event$/i.test(String(bouts[i].label || "").trim())) { me = bouts[i]; break; }
    me = me || bouts[0];
    if (!me) return "";
    var a = typeof me.a === "string" ? me.a : me.a && me.a.name;
    var b = typeof me.b === "string" ? me.b : me.b && me.b.name;
    return a && b ? a + " vs. " + b : "";
  }
  // UFC: "UFC 335 · Oliveira vs. Lopes". Boxing: "Fury vs. Joshua". (Date is shown separately.)
  function cardTitle(c) {
    var name = String(c.name || "").trim();
    var shortName = String(c.shortName || "").trim();
    if (sportOf(c) === "boxing") return name || shortName || mainEventOf(c);
    var parts = name.split(/\s*:\s*/);
    var head = parts[0].trim();
    var tail = parts.slice(1).join(": ").trim();
    var numbered = /^UFC\s+\d+$/i.test(head);
    var event = numbered ? head : (shortName && !/^UFC\s+Fight\s+Night$/i.test(shortName) ? shortName : head);
    var main = tail || (mainEventOf(c) !== event ? mainEventOf(c) : "");
    return [event, main].filter(Boolean).join(" · ");
  }
  function cardShort(c) { return String(c.shortName || c.name || c.id || ""); }
  function isJakePaulCard(c) {
    var txt = [c.name, c.shortName].concat((c.bouts || []).map(function (b) {
      return (typeof b.a === "string" ? b.a : b.a && b.a.name) + " " + (typeof b.b === "string" ? b.b : b.b && b.b.name);
    })).join(" ");
    return /jake\s*paul/i.test(txt);
  }
  // Merge Firestore card docs with the page's built-in card list (so a card missing from either still shows).
  function loadBoardCards() {
    var byId = {};
    (SEED.cards || []).forEach(function (c) { byId[c.id] = Object.assign({}, c); });
    return db.collection("cards").orderBy("lockAt", "desc").limit(50).get().then(function (qs) {
      qs.docs.forEach(function (d) { byId[d.id] = Object.assign({}, byId[d.id] || {}, d.data(), { id: d.id }); });
    }).catch(function () {}).then(function () {
      return Object.keys(byId).map(function (k) { return byId[k]; })
        .filter(function (c) { return !isJakePaulCard(c); })
        .sort(function (a, b) { return lockMsOf(b) - lockMsOf(a) || String(b.date || "").localeCompare(String(a.date || "")); });
    });
  }
  function cardState(c) {
    if (c.status === "final") return "final";
    if (c.status === "live") return "live";
    return Date.now() >= lockMsOf(c) ? "locked" : "open";
  }
  function nextOpenCard(cards, sport) {
    var open = cards.filter(function (c) { return cardState(c) === "open" && (!sport || sportOf(c) === sport); });
    open.sort(function (a, b) { return lockMsOf(a) - lockMsOf(b); });
    return open[0] || (sport ? nextOpenCard(cards, "") : null);
  }
  function getBoard(id) {
    return db.collection("leaderboards").doc(id).get().then(function (s) { return s.exists ? s.data() : null; });
  }
  function getEntry(boardId, who) {
    return db.collection("leaderboards").doc(boardId).collection("entries").doc(who).get().then(function (s) { return s.exists ? s.data() : null; });
  }

  var LBS = { rows: [], sort: "rank", q: "", boardId: null, label: "", cards: [], sport: "", cardId: null, profileCache: {} };
  var currentBoard = null;

  function setUpdated(d) {
    var u = document.getElementById("pk-updated");
    if (!u) return;
    var ms = d ? toMillis(d.updatedAt) : NaN;
    if (!isFinite(ms)) { u.hidden = true; return; }
    u.textContent = "Updated " + ptDate(ms, true);
    u.hidden = false;
  }
  function renderTabs(active) {
    var tabs = document.getElementById("pk-board-tabs");
    if (!tabs) return;
    var items = [
      { key: "alltime", label: "All-time", href: "/pickem/leaderboard/" },
      { key: "ufc", label: "UFC", href: "/pickem/leaderboard/ufc/" },
      { key: "boxing", label: "Boxing", href: "/pickem/leaderboard/boxing/" }
    ];
    tabs.innerHTML = items.map(function (t) {
      var on = t.key === active;
      return '<a class="pk-tab" href="' + t.href + '" data-tab="' + t.key + '"' + (on ? ' aria-current="page"' : "") + ">" + esc(t.label) + "</a>";
    }).join("");
  }
  function renderBoardTabs() {
    if (!document.getElementById("pk-board-tabs")) return;
    var listSport = MODE === "board-ufc" ? "ufc" : MODE === "board-boxing" ? "boxing" : "";
    var wantCard = "";
    try { wantCard = (new URLSearchParams(location.search).get("board") || "").trim(); } catch (e) {}
    if (!wantCard && !listSport && location.hash && location.hash.length > 1) {
      var h = decodeURIComponent(location.hash.slice(1)).replace(/^card=/, "");
      if (h !== "alltime") wantCard = h;
    }
    var box = document.getElementById("pk-board");
    box.innerHTML = '<div class="pk-skel" aria-hidden="true"><span></span><span></span><span></span></div><p class="pk-fine pk-sr">Loading leaderboard…</p>';
    loadBoardCards().then(function (cards) {
      LBS.cards = cards;
      if (listSport) { renderTabs(listSport); viewSport(listSport, cards); return; }
      if (wantCard && wantCard !== "alltime") {
        var card = cards.filter(function (c) { return c.id === wantCard; })[0] || null;
        renderTabs(card ? sportOf(card) : "");
        viewCard(wantCard, card, cards);
        return;
      }
      renderTabs("alltime");
      viewAlltime(cards);
    });
  }

  // ----- leader spotlight (1–2 players) / podium (3+)
  function statChips(r) {
    return '<div class="pk-chips">' +
      '<span class="pk-chip"><b>' + esc(recOf(r.winners, r.wrong)) + '</b><i>Record</i></span>' +
      '<span class="pk-chip"><b>' + winPctOf(r) + '%</b><i>Win %</i></span>' +
      '<span class="pk-chip"><b>' + esc(r.methods || 0) + '</b><i>Methods</i></span>' +
      '<span class="pk-chip"><b>' + esc(r.rounds || 0) + '</b><i>Rounds</i></span>' +
      '<span class="pk-chip"><b>' + esc(recOf(r.underdogWins, (r.underdogPicks || 0) - (r.underdogWins || 0))) + '</b><i>Underdogs</i></span>' +
      (r.streakLabel ? '<span class="pk-chip"><b>' + esc(r.streakLabel) + '</b><i>Streak</i></span>' : "") +
      "</div>";
  }
  function badgePills(list, max) {
    list = list || [];
    if (!list.length) return "";
    var shown = max ? list.slice(0, max) : list;
    return '<ul class="pk-badges">' + shown.map(function (b) {
      return '<li class="pk-badge pk-badge-' + esc(b.id) + '" title="' + esc(b.desc || b.label) + '"><span class="pk-badge-g" aria-hidden="true">' + (BADGE_GLYPH[b.id] || "\u2605") + "</span>" + esc(b.label) + (b.count > 1 ? " ×" + esc(b.count) : "") + "</li>";
    }).join("") + (max && list.length > max ? '<li class="pk-badge pk-badge-more">+' + (list.length - max) + "</li>" : "") + "</ul>";
  }
  function spotlightHtml(rows, ctx) {
    var r = rows[0];
    var leaderWord = ctx.kind === "live" ? "Live leader" : ctx.kind === "card" ? "Card winner" : ctx.kind === "ufc" ? "UFC leader" : ctx.kind === "boxing" ? "Boxing leader" : "All-time leader";
    var tied = rows.filter(function (x) { return x.rank === 1; }).length > 1;
    var runner = rows[1];
    return '<section class="pk-spot" aria-label="' + esc(leaderWord) + '">' +
      '<div class="pk-spot-glow" aria-hidden="true"></div>' +
      '<div class="pk-spot-head"><span class="pk-crown">' + ICONS.crown + '</span><span class="pk-spot-kicker">' + esc(leaderWord) + (tied ? " (tied)" : "") + '</span><span class="pk-spot-rank">#1</span></div>' +
      '<div class="pk-spot-main"><div class="pk-spot-who"><h2 class="pk-spot-name">' + esc(r.name) + (r.uid && r.uid === uid ? ' <span class="pk-me">You</span>' : "") + '</h2>' +
      (r.joined ? '<p class="pk-spot-sub">Picking since ' + esc(ptDate(toMillis(r.joined), false)) + (r.cards ? " · " + r.cards + " card" + (r.cards === 1 ? "" : "s") : "") + "</p>" : "") + "</div>" +
      '<div class="pk-spot-pts' + (r.points < 0 ? " is-neg" : "") + '"><b>' + fmtPts(r.points) + "</b><span>pts</span></div></div>" +
      statChips(r) + badgePills(r.badges, 6) +
      '<div class="pk-spot-foot">' + (r.uid ? '<button type="button" class="pk-btn pk-spot-btn" data-profile="' + esc(r.uid) + '">View full profile <span aria-hidden="true">→</span></button>' : "") +
      (runner ? '<button type="button" class="pk-runner" ' + (runner.uid ? 'data-profile="' + esc(runner.uid) + '"' : "disabled") + '><span>#' + esc(runner.rank) + "</span> " + esc(runner.name) + ' <b>' + fmtPts(runner.points) + " pts</b></button>" : "") +
      "</div></section>";
  }
  function podiumHtml(rows) {
    var spots = [rows[1], rows[0], rows[2]];
    var cls = ["pk-pod-2", "pk-pod-1", "pk-pod-3"];
    return '<section class="pk-podium" aria-label="Top three">' + spots.map(function (r, i) {
      return '<button type="button" class="pk-pod ' + cls[i] + '"' + (r.uid ? ' data-profile="' + esc(r.uid) + '"' : " disabled") + ">" +
        '<span class="pk-pod-medal">' + (i === 1 ? ICONS.crown : ICONS.medal) + "</span>" +
        '<span class="pk-pod-rank">#' + esc(r.rank) + "</span>" +
        '<span class="pk-pod-name">' + esc(r.name).replace(/_/g, "_<wbr>") + "</span>" +
        '<span class="pk-pod-pts' + (r.points < 0 ? " is-neg" : "") + '">' + fmtPts(r.points) + "<small> pts</small></span>" +
        '<span class="pk-pod-sub">' + esc(recOf(r.winners, r.wrong)) + " · " + winPctOf(r) + "%</span>" +
        (LBS.live ? '<span class="pk-pod-live">' + mvHtml(r.rankDelta) + '<span class="pk-left">' + (r.remainingPicks ? esc(r.remainingPicks) + " left" : "Done") + "</span></span>" : "") +
        '<span class="pk-pod-step" aria-hidden="true"></span></button>';
    }).join("") + "</section>";
  }
  function leadersHtml(rows, ctx) {
    if (!rows.length) return "";
    return rows.length >= 3 ? podiumHtml(rows) : spotlightHtml(rows, ctx);
  }

  // ----- standings table
  var SORTS = [
    { key: "rank", label: "Rank", th: "#" },
    { key: "points", label: "Points" },
    { key: "winPct", label: "Win %" },
    { key: "winners", label: "Wins" },
    { key: "methods", label: "Methods" },
    { key: "rounds", label: "Rounds" },
    { key: "dogs", label: "Underdog wins" }
  ];
  function sortVal(r, k) {
    if (k === "winPct") return winPctOf(r);
    if (k === "dogs") return r.underdogWins || 0;
    if (k === "left") return r.remainingPicks || 0;
    return Number(r[k]) || 0;
  }
  function sortedRows() {
    var q = LBS.q.trim().toLowerCase();
    var rows = LBS.rows.filter(function (r) { return !q || String(r.name).toLowerCase().indexOf(q) !== -1; });
    var k = LBS.sort;
    return rows.slice().sort(function (a, b) {
      if (k === "rank" || k === "points") return (a.rank - b.rank) || String(a.name).localeCompare(String(b.name));
      return (sortVal(b, k) - sortVal(a, k)) || (a.rank - b.rank);
    });
  }
  function th(key, label, cls, title) {
    var on = LBS.sort === key || (key === "points" && LBS.sort === "rank");
    return '<th class="' + cls + '" scope="col"' + (on ? ' aria-sort="descending"' : "") + '><button type="button" class="pk-sort' + (on ? " is-on" : "") + '" data-sort="' + key + '" title="Sort by ' + esc(title || label) + '">' + label + "</button></th>";
  }
  function rowHtml(r) {
    var me = (r.uid && r.uid === uid) || (player && String(r.name).toLowerCase() === player.name.toLowerCase());
    var badges = (r.badges || []).length;
    var podium = r.rank <= 3 ? " is-top" + r.rank : "";
    return '<tr class="pk-lbrow' + (me ? " is-me" : "") + podium + (r.uid ? " is-click" : "") + '"' + (r.uid ? ' data-profile="' + esc(r.uid) + '"' : "") + ">" +
      '<td class="pk-rank"><span class="pk-rk">' + esc(r.rank) + "</span>" + (LBS.live ? mvHtml(r.rankDelta) : "") + "</td>" +
      '<td class="pk-name">' + (r.uid ? '<button type="button" class="pk-pl" data-profile="' + esc(r.uid) + '" aria-label="Open ' + esc(r.name) + '\'s profile">' : '<span class="pk-pl">') +
      '<span class="pk-name-line"><span class="pk-name-text">' + esc(r.name) + "</span>" + (me ? '<span class="pk-me">You</span>' : "") + "</span>" +
      '<span class="pk-name-sub">' + (badges ? '<span class="pk-mini-badges" title="' + badges + ' badge' + (badges === 1 ? "" : "s") + '">' + (r.badges || []).slice(0, 4).map(function (b) { return '<span class="pk-mb pk-badge-' + esc(b.id) + '" aria-hidden="true">' + (BADGE_GLYPH[b.id] || "\u2605") + "</span>"; }).join("") + (badges > 4 ? '<span class="pk-mb-more">+' + (badges - 4) + "</span>" : "") + "</span>" : "") +
      (r.uid ? '<span class="pk-tapcue">Profile</span>' : "") + "</span>" +
      (r.uid ? "</button>" : "</span>") + "</td>" +
      '<td class="pk-pts' + (r.points < 0 ? " is-neg" : "") + '">' + fmtPts(r.points) + "</td>" +
      '<td class="pk-num c-wl">' + esc(recOf(r.winners, r.wrong)) + "</td>" +
      '<td class="pk-num c-pct">' + winPctOf(r) + "%</td>" +
      '<td class="pk-num c-mth">' + esc(r.methods || 0) + "</td>" +
      '<td class="pk-num c-rd">' + esc(r.rounds || 0) + "</td>" +
      '<td class="pk-num c-dog">' + esc(r.underdogWins || 0) + "</td>" +
      (LBS.live ? '<td class="pk-num c-left"><span class="pk-left' + (r.remainingPicks ? "" : " is-done") + '">' + (r.remainingPicks ? esc(r.remainingPicks) + " left" : "Done") + "</span></td>" : "") + "</tr>";
  }
  function tableBodyHtml() {
    var rows = sortedRows();
    if (!rows.length) return '<tr class="pk-gap"><td colspan="8">No players match “' + esc(LBS.q) + '”.</td></tr>';
    return rows.map(rowHtml).join("");
  }
  function standingsHtml(d, title) {
    var n = d.players || LBS.rows.length;
    var shown = LBS.rows.length;
    return '<section class="pk-standings" aria-label="' + esc(title) + '">' +
      '<div class="pk-st-head"><div><h2 class="pk-h2 pk-st-title">' + esc(title) + '</h2><p class="pk-st-meta">' + n + " player" + (n === 1 ? "" : "s") +
      (d.cardsScored != null ? " · " + d.cardsScored + " scored card" + (d.cardsScored === 1 ? "" : "s") : "") + (n > shown ? " · top " + shown + " shown" : "") + "</p></div>" +
      '<div class="pk-st-ctrls"><label class="pk-search">' + ICONS.search + '<span class="pk-sr">Search players</span><input type="search" id="pk-q" placeholder="Search players" autocomplete="off" spellcheck="false" value="' + esc(LBS.q) + '"></label>' +
      '<label class="pk-sortsel"><span class="pk-sr">Sort by</span><select id="pk-sortsel">' + SORTS.filter(function (s) { return s.key !== "points"; }).map(function (s) { return '<option value="' + s.key + '"' + (LBS.sort === s.key ? " selected" : "") + ">Sort: " + esc(s.label) + "</option>"; }).join("") + "</select></label></div></div>" +
      '<div class="pk-table-wrap"><table class="pk-table pk-lb' + (LBS.live ? " is-live" : "") + '"><thead><tr>' +
      th("rank", "#", "pk-rank", "rank") + '<th scope="col" class="pk-name-h">Player</th>' + th("points", "Pts", "pk-pts", "points") +
      th("winners", "W-L", "pk-num c-wl", "wins") + th("winPct", "Win%", "pk-num c-pct", "win %") + th("methods", "Mth", "pk-num c-mth", "exact methods") +
      th("rounds", "Rd", "pk-num c-rd", "exact rounds") + th("dogs", "Dogs", "pk-num c-dog", "underdog wins") + (LBS.live ? th("left", "Left", "pk-num c-left", "picks left") : "") +
      '</tr></thead><tbody id="pk-tbody">' + tableBodyHtml() + "</tbody></table></div>" +
      '<p class="pk-legend">' + (LBS.live ? "<b>▲▼</b> rank moves since the last bout · <b>Left</b> picks still to be decided · " : "") + 'Tap a player for their profile' + (LBS.cardId ? " and bout-by-bout picks" : "") + ". <b>Mth</b> exact methods (+5) · <b>Rd</b> exact rounds (+10) · <b>Dogs</b> underdog winners (BetOnline line).</p>" +
      "</section>";
  }
  function refreshTable() {
    var tb = document.getElementById("pk-tbody");
    if (tb) tb.innerHTML = tableBodyHtml();
    Array.prototype.forEach.call(document.querySelectorAll(".pk-lb .pk-sort"), function (b) {
      var on = LBS.sort === b.getAttribute("data-sort") || (b.getAttribute("data-sort") === "points" && LBS.sort === "rank");
      b.classList.toggle("is-on", on);
      if (on) b.parentNode.setAttribute("aria-sort", "descending"); else b.parentNode.removeAttribute("aria-sort");
    });
    var sel = document.getElementById("pk-sortsel");
    if (sel) sel.value = LBS.sort === "points" ? "rank" : LBS.sort;
  }

  // ----- "your stats" strip / join CTA
  function myStripHtml() { return '<div id="pk-mystats" class="pk-mystats" aria-live="polite"></div>'; }
  function fillMyStats(boardId, cards) {
    var box = document.getElementById("pk-mystats");
    if (!box) return;
    var next = nextOpenCard(cards || LBS.cards, LBS.sport || "");
    var nextTxt = next ? esc(cardShort(next)) + " — picks lock " + esc(fmtLock(new Date(lockMsOf(next)).toISOString())) : "";
    if (!player || !uid) {
      box.innerHTML = '<div class="pk-join-cta"><div><strong>Think you can top the board?</strong><span>' + (next ? "Pick a username and get in on " + nextTxt + "." : "Pick a username and make your picks for the next card.") + '</span></div><a class="pk-btn" href="/pickem/' + (next ? "?card=" + encodeURIComponent(next.id) : "") + '">Make your picks</a></div>';
      return;
    }
    getEntry(boardId, uid).then(function (e) {
      if (!e) {
        box.innerHTML = '<div class="pk-join-cta"><div><strong>' + esc(player.name) + ", you're not on this board yet.</strong><span>" + (next ? "Get on it with " + nextTxt + "." : "Make picks on the next card to get on it.") + '</span></div><a class="pk-btn" href="/pickem/">Make your picks</a></div>';
        return;
      }
      box.innerHTML = '<div class="pk-you-stats"><span class="pk-ys-tag">You</span>' +
        '<span class="pk-ys"><b>#' + esc(e.rank) + '</b><i>of ' + esc(e.of || "") + "</i></span>" +
        '<span class="pk-ys"><b class="pk-gold">' + fmtPts(e.points) + "</b><i>pts</i></span>" +
        '<span class="pk-ys"><b>' + esc(recOf(e.winners, e.wrong)) + "</b><i>W-L</i></span>" +
        '<span class="pk-ys"><b>' + winPctOf(e) + "%</b><i>win</i></span>" +
        (e.isLive ? '<span class="pk-ys"><b>' + (e.remainingPicks ? esc(e.remainingPicks) : "0") + "</b><i>left</i></span>" + mvHtml(e.rankDelta, true) : "") +
        '<button type="button" class="pk-ys-btn" data-profile="' + esc(uid) + '">My profile <span aria-hidden="true">→</span></button></div>';
    }).catch(function () { box.innerHTML = ""; });
  }

  // ----- views
  function emptyHtml(title, body, btn) {
    return '<div class="pk-empty pk-empty-lg"><p class="pk-empty-title">' + title + "</p>" + (body ? "<p>" + body + "</p>" : "") + (btn != null ? btn : '<p><a class="pk-btn" href="/pickem/">Make your picks</a></p>') + "</div>";
  }
  function mountStandings(d, ctx, before, title) {
    LBS.rows = (d.top || []).slice();
    if (!ctx.keep) { LBS.q = ""; LBS.sort = "rank"; }
    var box = document.getElementById("pk-board");
    box.innerHTML = before + myStripHtml() + leadersHtml(LBS.rows, ctx) + standingsHtml(d, title) + (ctx.after || "");
  }
  function viewAlltime(cards) {
    liveUnsub();
    var id = "alltime";
    currentBoard = id; LBS.boardId = id; LBS.sport = ""; LBS.cardId = null;
    getBoard(id).then(function (d) {
      if (currentBoard !== id) return;
      setUpdated(d);
      if (!d || !(d.top || []).length) {
        document.getElementById("pk-board").innerHTML = myStripHtml() + emptyHtml("The all-time board fills in after the first card is scored.", "");
      } else mountStandings(d, { kind: "alltime" }, "", "All-time standings");
      fillMyStats(id, cards);
    }).catch(loadErr);
  }
  function eventCardsHtml(list, sport, boards) {
    if (!list.length) return emptyHtml("No " + sportName(sport) + " Pick'em cards yet.", "Check back when the next card is posted.");
    return '<section class="pk-events" aria-label="' + sportName(sport) + ' event cards"><h2 class="pk-h2">' + sportName(sport) + ' event boards</h2><ul class="pk-evgrid">' + list.map(function (c) {
      var st = cardState(c), b = boards[c.id];
      var lc = st === "live" ? liveCounts(c) : null;
      var status = st === "final" ? "Final" : st === "live" ? "LIVE · " + lc.n + "/" + lc.total + " FINAL" : st === "locked" ? "Locked · awaiting results" : "Open · picks lock " + fmtLock(new Date(lockMsOf(c)).toISOString());
      var top = b && b.top && b.top[0];
      return '<li><a class="pk-ev pk-ev-' + st + '" href="' + esc(boardHref(c.id)) + '">' +
        '<span class="pk-ev-top"><span class="pk-sport pk-sport-' + sportOf(c) + '">' + sportName(sportOf(c)) + '</span><span class="pk-ev-date">' + esc(cardDateLabel(c)) + "</span></span>" +
        '<span class="pk-ev-title">' + esc(cardTitle(c)) + "</span>" +
        '<span class="pk-ev-status pk-st-' + st + '">' + (st === "live" ? '<i class="pk-live-dot" aria-hidden="true"></i>' : "") + esc(status) + "</span>" +
        (top ? '<span class="pk-ev-win"><span class="pk-crown">' + ICONS.crown + "</span>" + esc(top.name) + " <b>" + fmtPts(top.points) + " pts</b><i>" + esc(b.players) + " player" + (b.players === 1 ? "" : "s") + "</i></span>" : "") +
        '<span class="pk-ev-cta">' + (st === "final" ? "View board" : st === "live" ? "Live standings" : "Board posts after the card") + ' <span aria-hidden="true">→</span></span></a></li>';
    }).join("") + "</ul></section>";
  }
  function viewSport(sport, cards) {
    liveUnsub();
    var id = "alltime-" + sport;
    currentBoard = id; LBS.boardId = id; LBS.sport = sport; LBS.cardId = null;
    var list = cards.filter(function (c) { return sportOf(c) === sport; });
    var finals = list.filter(function (c) { return c.status === "final" || c.status === "live"; }).slice(0, 12);
    var boards = {};
    Promise.all([getBoard(id).catch(function () { return null; })].concat(finals.map(function (c) {
      return getBoard(c.id).then(function (b) { boards[c.id] = b; }).catch(function () {});
    }))).then(function (res) {
      if (currentBoard !== id) return;
      var d = res[0];
      setUpdated(d);
      var events = eventCardsHtml(list, sport, boards);
      if (!d || !(d.top || []).length) {
        var next = nextOpenCard(cards, sport);
        document.getElementById("pk-board").innerHTML = myStripHtml() +
          emptyHtml(sportName(sport) + " standings start after the first " + sportName(sport) + " card is scored.",
            next ? esc(cardShort(next)) + " picks lock " + esc(fmtLock(new Date(lockMsOf(next)).toISOString())) + ". First " + sportName(sport) + " standings post after the card." : "",
            " ") + events;
      } else mountStandings(d, { kind: sport, after: events }, "", sportName(sport) + " all-time standings");
      fillMyStats(id, cards);
    }).catch(loadErr);
  }
  function viewCard(id, card, cards) {
    liveUnsub();
    currentBoard = id; LBS.boardId = id; LBS.sport = card ? sportOf(card) : ""; LBS.cardId = id;
    getBoard(id).catch(function () { return null; }).then(function (d) {
      if (currentBoard !== id) return;
      renderCardBoard(id, card, d, cards, false);
      // Open, locked or live cards keep a live connection so standings, points, rank arrows and the
      // bout count update by themselves (no refresh). Final cards are static.
      if (card && card.status !== "final") {
        var lastSig = boardSig(d);
        liveSub("board:" + id, db.collection("leaderboards").doc(id), function (s) {
          if (currentBoard !== id) return;
          var nd = s.exists ? s.data() : null;
          if (boardSig(nd) === lastSig) return;
          lastSig = boardSig(nd); d = nd;
          renderCardBoard(id, card, d, cards, true);
        });
        var cs = cardSig(card);
        liveSub("bcard:" + id, db.collection("cards").doc(id), function (s) {
          if (currentBoard !== id || !s.exists) return;
          var cd = s.data();
          if (cardSig(cd) === cs) return;
          cs = cardSig(cd);
          Object.assign(card, cd);
          renderCardBoard(id, card, d, cards, true);
          if (card.status === "final") liveUnsub();
        });
      }
    });
  }
  function boardSig(d) { return d ? [d.status, d.boutsScored, toMillis(d.updatedAt), d.players].join("|") : ""; }
  function renderCardBoard(id, card, d, cards, refresh) {
    var box = document.getElementById("pk-board");
    if (!box) return;
    var y = window.scrollY;
    setUpdated(d);
    if (!card && !d) {
      box.innerHTML = '<p class="pk-back"><a href="/pickem/leaderboard/">← All-time standings</a></p>' +
        emptyHtml("Card not found.", "We couldn't find a Pick'em board for “" + esc(id) + "”. It may have been renamed or removed.", '<p><a class="pk-btn" href="/pickem/leaderboard/">Back to the leaderboard</a></p>');
      return;
    }
    var sport = card ? sportOf(card) : (d && d.sport) || "";
    var st = card ? cardState(card) : "final";
    var live = st === "live";
    LBS.live = live && !!d && !!(d.isLive || d.status === "live");
    var lc = live ? liveCounts(card) : null;
    var title = card ? cardTitle(card) : (d.title || id);
    var nb = card ? (card.bouts || []).length : d.bouts;
    var back = sport ? '<p class="pk-back"><a href="/pickem/leaderboard/' + sport + '/">← All ' + sportName(sport) + " boards</a></p>" : '<p class="pk-back"><a href="/pickem/leaderboard/">← All-time standings</a></p>';
    var liveBanner = live ? '<div class="pk-live-banner" role="status" aria-live="polite"><span class="pk-live-dot" aria-hidden="true"></span><div><b>Live provisional standings · ' + lc.n + " of " + lc.total + " bouts final</b>" +
      "<span>Auto-updating — no refresh needed · All-time standings update when the card finishes</span></div></div>" : "";
    var banner = back + '<section class="pk-evbanner pk-ev-' + st + '"><div class="pk-ev-top">' + (sport ? '<span class="pk-sport pk-sport-' + sport + '">' + sportName(sport) + "</span>" : "") +
      '<span class="pk-ev-date">' + esc(card ? cardDateLabel(card) : isoDayLabel(d.date)) + (card && card.venue ? " · " + esc(card.venue) : "") + "</span></div>" +
      '<h2 class="pk-evb-title">' + esc(title) + "</h2>" +
      '<div class="pk-evb-stats"><span><b>' + esc(d ? d.players : 0) + "</b> player" + (d && d.players === 1 ? "" : "s") + "</span><span><b>" + esc(nb || 0) + "</b> bouts</span>" +
      '<span class="pk-st-' + st + '">' + (st === "final" ? "Final" : live ? "Live · " + lc.n + "/" + lc.total + " final" : st === "locked" ? "Locked · awaiting results" : "Open · locks " + esc(fmtLock(new Date(lockMsOf(card)).toISOString()))) + "</span></div></section>" + liveBanner;
    if (!d || !(d.top || []).length) {
      box.innerHTML = banner + myStripHtml() + emptyHtml(st === "final" ? "No scored players on this card." : live ? "Live standings post after the first bout is scored." : "This board is scored after the card finishes.", st === "open" ? "Picks lock at the start of the card. Get yours in now." : "");
    } else mountStandings(d, { kind: LBS.live ? "live" : "card", keep: refresh }, banner, LBS.live ? "Live card standings" : "Card standings");
    fillMyStats(id, cards);
    if (refresh) window.scrollTo(0, y);
  }
  function loadErr() {
    var box = document.getElementById("pk-board");
    if (box) box.innerHTML = emptyHtml("Couldn't load the leaderboard right now.", "Refresh to try again.", "");
  }

  // ----- player profile drawer
  var drawerReturn = null;
  function methodText(m, r) { return m ? (METHOD_LABEL[m] || m) + (r ? " · Rd " + r : "") : ""; }
  function ptsPill(n, outcome) {
    if (outcome === "void") return '<span class="pk-pp pk-pp-void">0</span>';
    if (outcome === "pending") return '<span class="pk-pp pk-pp-void">—</span>';
    var cls = n >= 10 ? "p10" : n >= 5 ? "p5" : n > 0 ? "p1" : n <= -10 ? "m10" : n <= -5 ? "m5" : "m1";
    return '<span class="pk-pp pk-pp-' + cls + '">' + (n > 0 ? "+" : "") + fmtPts(n) + "</span>";
  }
  function lineTag(line, role) { return line ? '<span class="pk-ln pk-ln-' + (role || "even") + '" title="BetOnline moneyline">' + esc(line) + "</span>" : ""; }
  function boutPicksHtml(list) {
    if (!list || !list.length) return '<p class="pk-fine">No bout-by-bout picks saved for this card.</p>';
    return '<ol class="pk-bps">' + list.map(function (b) {
      var res = b.outcome === "void" ? (VOID_LABEL[b.winnerSide] || "No result") : b.winnerFighter ? esc(b.winnerFighter) + (b.actualMethod ? " · " + esc(methodText(b.actualMethod, b.actualRound)) : "") : "Awaiting result";
      return '<li class="pk-bp pk-bp-' + esc(b.outcome) + '"><div class="pk-bp-top"><span class="pk-bp-label">' + esc([b.label, b.weightClass].filter(Boolean).join(" · ")) + "</span>" + ptsPill(b.pts, b.outcome) + "</div>" +
        '<p class="pk-bp-vs">' + esc(b.fighterA) + " vs. " + esc(b.fighterB) + "</p>" +
        '<div class="pk-bp-row"><span class="pk-k">Pick</span><span class="pk-v"><b>' + esc(b.pickFighter || "—") + "</b>" + (b.pickMethod ? " · " + esc(methodText(b.pickMethod, b.pickRound)) : " · winner only") + " " + lineTag(b.pickedLine, b.pickedRole) + "</span></div>" +
        '<div class="pk-bp-row"><span class="pk-k">Result</span><span class="pk-v">' + res + (b.outcome === "win" ? ' <span class="pk-ok" aria-label="correct">✓</span>' : b.outcome === "loss" ? ' <span class="pk-x" aria-label="wrong">✗</span>' : "") + "</span></div></li>";
    }).join("") + "</ol>";
  }
  function tiersHtml(t) {
    t = t || {};
    var parts = [["p10", "+10"], ["p5", "+5"], ["p1", "+1"], ["m1", "\u22121"], ["m5", "\u22125"], ["m10", "\u221210"]];
    var total = parts.reduce(function (s, p) { return s + (t[p[0]] || 0); }, 0);
    return '<div class="pk-tiers"><div class="pk-tierbar" aria-hidden="true">' + parts.map(function (p) {
      var n = t[p[0]] || 0;
      return n ? '<span class="pk-tb-' + p[0] + '" style="flex:' + n + '"></span>' : "";
    }).join("") + (total ? "" : '<span class="pk-tb-none"></span>') + '</div><ul class="pk-tierlist">' + parts.map(function (p) {
      return '<li class="pk-tl-' + p[0] + '"><b>' + p[1] + "</b><span>" + (t[p[0]] || 0) + "</span></li>";
    }).join("") + "</ul></div>";
  }
  function splitHtml(s) {
    s = s || {};
    var u = s.ufc || {}, b = s.boxing || {};
    var tot = (u.picks || 0) + (b.picks || 0);
    function card(k, x) {
      return '<div class="pk-split pk-split-' + k + '"><span class="pk-sport pk-sport-' + k + '">' + sportName(k) + "</span>" +
        (x.cards ? '<b class="' + ((x.points || 0) < 0 ? "is-neg" : "") + '">' + fmtPts(x.points || 0) + ' <small>pts</small></b><span>' + recOf(x.winners, x.wrong) + " · " + (x.winPct || 0) + "% · " + x.cards + " card" + (x.cards === 1 ? "" : "s") + "</span><span>" + (x.methods || 0) + " methods · " + (x.rounds || 0) + " rounds</span>"
          : '<b class="pk-split-none">—</b><span>No ' + sportName(k) + " cards scored yet</span>") + "</div>";
    }
    return '<div class="pk-splitbar" aria-hidden="true"><span class="pk-sb-ufc" style="flex:' + (u.picks || 0) + '"></span><span class="pk-sb-boxing" style="flex:' + (b.picks || 0) + '"></span>' + (tot ? "" : '<span class="pk-tb-none"></span>') + "</div>" +
      '<div class="pk-splits">' + card("boxing", b) + card("ufc", u) + "</div>";
  }
  function historyHtml(list, openId) {
    if (!list || !list.length) return '<p class="pk-fine">No scored cards yet.</p>';
    return list.map(function (c, i) {
      var open = openId ? c.cardId === openId : i === 0;
      return '<details class="pk-ch"' + (open ? " open" : "") + '><summary><span class="pk-ch-main"><span class="pk-sport pk-sport-' + esc(c.kind) + '">' + sportName(c.kind) + "</span>" +
        '<span class="pk-ch-title">' + esc(c.shortName || c.title) + '</span><span class="pk-ch-date">' + esc(isoDayLabel(c.date)) + "</span></span>" +
        '<span class="pk-ch-side"><span class="pk-ch-rank">#' + esc(c.rank) + " of " + esc(c.of) + '</span><span class="pk-ch-pts' + (c.points < 0 ? " is-neg" : "") + '">' + fmtPts(c.points) + " pts</span></span></summary>" +
        '<p class="pk-ch-line">' + recOf(c.winners, c.wrong) + " · " + (c.winPct != null ? c.winPct : pctOf(c.winners, c.winners + c.wrong)) + "% · " + (c.methods || 0) + " methods · " + (c.rounds || 0) + " rounds · " + (c.picks || 0) + ' picks <a href="' + esc(boardHref(c.cardId)) + '">Card board →</a></p>' +
        boutPicksHtml(c.boutPicks) + "</details>";
    }).join("");
  }
  function profileHtml(p, opts) {
    var bc = p.bestCard;
    var dogsL = (p.underdogPicks || 0) - (p.underdogWins || 0);
    return '<header class="pk-dr-head"><div class="pk-dr-id"><span class="pk-dr-rank">' + (p.rank === 1 ? ICONS.crown : "") + "#" + esc(p.rank) + ' <small>all-time of ' + esc(p.of || "") + "</small></span>" +
      '<h2 id="pk-dr-title" class="pk-dr-name">' + esc(p.name) + (p.uid === uid ? ' <span class="pk-me">You</span>' : "") + "</h2>" +
      '<p class="pk-dr-sub">' + (p.joined ? "Member since " + esc(ptDate(toMillis(p.joined), false)) + " · " : "") + esc(p.cards || 0) + " card" + (p.cards === 1 ? "" : "s") + " scored</p></div>" +
      '<div class="pk-dr-pts' + (p.points < 0 ? " is-neg" : "") + '"><b>' + fmtPts(p.points) + "</b><span>total pts</span></div></header>" +
      badgePills(p.badges) +
      '<div class="pk-tiles">' +
      '<div class="pk-tile2"><b>' + recOf(p.winners, p.wrong) + "</b><span>Record</span></div>" +
      '<div class="pk-tile2"><b>' + winPctOf(p) + "%</b><span>Win %</span></div>" +
      '<div class="pk-tile2"><b>' + (p.methods || 0) + "</b><span>Exact methods <em>+5</em></span></div>" +
      '<div class="pk-tile2"><b>' + (p.rounds || 0) + "</b><span>Exact rounds <em>+10</em></span></div>" +
      '<div class="pk-tile2"><b>' + recOf(p.underdogWins, dogsL) + "</b><span>Underdog record</span></div>" +
      '<div class="pk-tile2"><b>' + esc(p.streakLabel || "—") + "</b><span>Streak" + (p.bestStreak ? " · best W" + p.bestStreak : "") + "</span></div>" +
      '<div class="pk-tile2 pk-tile-wide"><b>' + (bc ? fmtPts(bc.points) + " pts" : "—") + "</b><span>Best card" + (bc ? " · " + esc(bc.shortName || bc.title) + " (#" + esc(bc.rank) + " of " + esc(bc.of) + ")" : "") + "</span></div>" +
      "</div>" +
      '<section class="pk-dr-sec"><h3>Boxing vs. UFC</h3>' + splitHtml(p.sportSplits) + "</section>" +
      '<section class="pk-dr-sec"><h3>Points breakdown</h3>' + tiersHtml(p.tiers) + "</section>" +
      '<section class="pk-dr-sec"><h3>Card-by-card picks</h3>' + historyHtml(p.cardHistory, opts.cardId) + "</section>";
  }
  function ensureDrawer() {
    var root = document.getElementById("pk-drawer-root");
    if (root) return root;
    root = el('<div id="pk-drawer-root" class="pk-dr-root" hidden><div class="pk-dr-backdrop" data-close="1"></div>' +
      '<aside class="pk-drawer" role="dialog" aria-modal="true" aria-labelledby="pk-dr-title" tabindex="-1"><button type="button" class="pk-dr-close" data-close="1" aria-label="Close profile">' + ICONS.close + '</button><div class="pk-dr-body" id="pk-dr-body"></div></aside></div>');
    document.body.appendChild(root);
    root.addEventListener("click", function (e) {
      var t = e.target.closest ? e.target.closest("[data-close]") : null;
      if (t) closeProfile();
    });
    document.addEventListener("keydown", function (e) {
      if (root.hidden) return;
      if (e.key === "Escape") { e.preventDefault(); closeProfile(); return; }
      if (e.key === "Tab") {
        var f = root.querySelectorAll('button, a[href], summary, input, [tabindex]:not([tabindex="-1"])');
        if (!f.length) return;
        var first = f[0], last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    });
    return root;
  }
  function openProfile(who) {
    if (!who) return;
    var root = ensureDrawer();
    var body = document.getElementById("pk-dr-body");
    drawerReturn = document.activeElement;
    body.innerHTML = '<div class="pk-skel" aria-hidden="true"><span></span><span></span><span></span></div><p class="pk-sr" id="pk-dr-title">Loading profile…</p>';
    root.hidden = false;
    document.documentElement.classList.add("pk-dr-open");
    requestAnimationFrame(function () { root.classList.add("is-open"); });
    root.querySelector(".pk-dr-close").focus();
    var opts = { cardId: LBS.cardId };
    var p = LBS.profileCache[who] ? Promise.resolve(LBS.profileCache[who]) : getEntry("alltime", who);
    var liveP = LBS.live && LBS.cardId ? getEntry(LBS.cardId, who).catch(function () { return null; }) : Promise.resolve(null);
    var addLive = function (le) {
      if (!le) return;
      var head = body.querySelector(".pk-dr-head");
      var sec = '<section class="pk-dr-sec pk-dr-live"><h3><span class="pk-live-dot" aria-hidden="true"></span>Live card · #' + esc(le.rank) + " of " + esc(le.of || "") + " · " + signedPts(le.points) + " pts</h3>" +
        '<p class="pk-fine">Finished bouts only' + (le.remainingPicks ? " · " + esc(le.remainingPicks) + " pick" + (le.remainingPicks === 1 ? "" : "s") + " still pending (hidden until decided)" : "") + ".</p>" + boutPicksHtml(le.boutPicks) + "</section>";
      if (head) head.insertAdjacentHTML("afterend", sec); else body.insertAdjacentHTML("afterbegin", sec);
    };
    Promise.all([p, liveP]).then(function (both) {
      var e = both[0], le = both[1];
      if (!e) {
        var row = LBS.rows.filter(function (r) { return r.uid === who; })[0];
        body.innerHTML = row ? profileHtml(Object.assign({ uid: who }, row, LBS.live ? { rank: "—", of: "", cardHistory: [] } : {}), opts) : '<p class="pk-fine" id="pk-dr-title">This player has no scored cards yet.</p>';
        addLive(le);
        return;
      }
      LBS.profileCache[who] = e;
      body.innerHTML = profileHtml(Object.assign({ uid: who }, e), opts);
      addLive(le);
      if (opts.cardId) { var openEl = body.querySelector("details.pk-ch[open]"); if (openEl && openEl !== body.querySelector("details.pk-ch")) openEl.scrollIntoView({ block: "start" }); }
    }).catch(function () { body.innerHTML = '<p class="pk-fine" id="pk-dr-title">Couldn\'t load this profile right now.</p>'; });
  }
  function closeProfile() {
    var root = document.getElementById("pk-drawer-root");
    if (!root || root.hidden) return;
    root.classList.remove("is-open");
    document.documentElement.classList.remove("pk-dr-open");
    setTimeout(function () { root.hidden = true; }, 220);
    if (drawerReturn && drawerReturn.focus) { try { drawerReturn.focus({ preventScroll: true }); } catch (e) {} }
  }
  function wireBoard() {
    var box = document.getElementById("pk-board");
    if (!box || box.getAttribute("data-wired")) return;
    box.setAttribute("data-wired", "1");
    box.addEventListener("click", function (e) {
      var s = e.target.closest && e.target.closest("[data-sort]");
      if (s) { LBS.sort = s.getAttribute("data-sort"); refreshTable(); return; }
      var t = e.target.closest && e.target.closest("[data-profile]");
      if (t) { e.preventDefault(); openProfile(t.getAttribute("data-profile")); }
    });
    var mystats = document.getElementById("pk-app");
    if (mystats) mystats.addEventListener("click", function (e) {
      var t = e.target.closest && e.target.closest(".pk-ys-btn");
      if (t && !box.contains(t)) openProfile(t.getAttribute("data-profile"));
    });
    box.addEventListener("input", function (e) { if (e.target && e.target.id === "pk-q") { LBS.q = e.target.value || ""; refreshTable(); } });
    box.addEventListener("change", function (e) { if (e.target && e.target.id === "pk-sortsel") { LBS.sort = e.target.value; refreshTable(); } });
  }

  function renderAll() {
    if (MODE === "picks") { renderPicks(); renderHistory(); syncPickSubs(); }
    else if (LBS.boardId) { fillMyStats(LBS.boardId); refreshTable(); } // board already drawn before sign-in finished
    else { wireBoard(); renderBoardTabs(); }
  }

  // ---------- boot
  function boot() {
    if (!window.firebase || !SEED.firebase || !SEED.firebase.apiKey) {
      app.insertAdjacentHTML("afterbegin", '<p class="pk-fine">Pick\'em is offline right now. Please try again later.</p>');
      return;
    }
    var fbApp = firebase.apps.length ? firebase.app() : firebase.initializeApp(SEED.firebase);
    db = fbApp.firestore();
    auth = fbApp.auth();
    try { var cached = localStorage.getItem(LS_NAME); if (cached) player = { name: cached, cached: true }; } catch (e) {}
    renderPlayerBar();
    // Leaderboards are public reads: draw them right away instead of waiting for anonymous sign-in.
    if (MODE !== "picks") { wireBoard(); renderBoardTabs(); }
    if (MODE === "picks") {
      selectedCard = cardFromLocation();
      renderPicks();
      document.getElementById("pk-cards").addEventListener("click", onPickClick);
      var picker = document.getElementById("pk-picker");
      if (picker) picker.addEventListener("click", onPickerClick);
      window.addEventListener("popstate", function () { selectCard(cardFromLocation(), false, false); });
      window.addEventListener("hashchange", function () { var c = cardFromLocation(); if (c) selectCard(c, false, true); });
      window.addEventListener("pagehide", flushSaves);
      document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") flushSaves(); });
      if (selectedCard) {
        try { if ("scrollRestoration" in history) history.scrollRestoration = "manual"; } catch (e) {}
        setTimeout(function () { landOnPlayer(false); }, 50);
      }
    }
    auth.onAuthStateChanged(function (user) {
      if (!user) {
        auth.signInAnonymously().catch(function () {
          app.insertAdjacentHTML("afterbegin", '<p class="pk-status pk-status-err">Couldn\'t connect to Pick\'em. Refresh to try again.</p>');
        });
        return;
      }
      uid = user.uid;
      db.collection("reserved").doc("thegarciareport").get().then(function (r) { if (r.exists) RESERVED.thegarciareport = r.data().uid; }).catch(function () {});
      db.collection("players").doc(uid).get().then(function (s) {
        if (s.exists) {
          player = { name: s.data().name };
          try { localStorage.setItem(LS_NAME, player.name); } catch (e) {}
        } else {
          player = null;
          try { localStorage.removeItem(LS_NAME); } catch (e) {}
        }
      }).catch(function () {}).then(function () {
        renderPlayerBar();
        return MODE === "picks" ? Promise.all([loadCardDocs(), loadMyPicks()]) : null;
      }).then(renderAll);
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
