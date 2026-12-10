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
  function isLocked(card) {
    var live = cardDocs[card.id];
    return Date.now() >= lockMs(card) || (live && live.status && live.status !== "open");
  }

  // A page left open across the lock moment should switch to "Picks locked" and
  // disable its buttons without a reload. Firestore rules reject late writes either way.
  var lockTimers = {};
  function scheduleLockRefresh(card) {
    clearTimeout(lockTimers[card.id]);
    if (isLocked(card)) return;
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
        (MODE === "picks" ? ' <a class="pk-you-link" href="/pickem/leaderboard/">Leaderboard →</a>' : ' <a class="pk-you-link" href="/pickem/">Make your picks →</a>') +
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
      bar.innerHTML = '<p class="pk-fine">Want on the board? <a href="/pickem/">Pick a username and make your picks →</a></p>';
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
      '<div class="pk-bout-top">' + (bout.label ? '<span class="pk-label">' + esc(bout.label) + "</span>" : "") + '<span class="pk-wc">' + esc(bout.weightClass) + "</span></div>" +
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

  function cardHtml(card) {
    var locked = isLocked(card);
    scheduleLockRefresh(card);
    var picks = picksByCard[card.id] || {};
    var count = card.bouts.filter(function (b) { return parsePick(picks[b.id]).w; }).length;
    var main = card.bouts.filter(function (b) { return b.card === "main"; });
    var pre = card.bouts.filter(function (b) { return b.card !== "main"; });
    var group = function (title, list) {
      return list.length ? '<h3 class="pk-group">' + esc(title) + "</h3>" + list.map(function (b) { return boutHtml(card, b, locked); }).join("") : "";
    };
    return '<section class="pk-card pk-card-' + esc(card.kind) + '" id="card-' + esc(card.id) + '">' +
      '<header class="pk-card-head"><p class="pk-kicker">' + (card.kind === "boxing" ? "Boxing" : "UFC") + "</p>" +
      '<h2>' + esc(card.name) + "</h2>" +
      '<p class="pk-when">' + esc(card.dateLabel) + (card.venue ? " · " + esc(card.venue) : "") + "</p>" +
      '<p class="pk-lock ' + (locked ? "is-locked" : "") + '">' + (locked ? "🔒 Picks locked " : "Picks lock ") + esc(fmtLock(new Date(lockMs(card)).toISOString())) + "</p>" +
      '<p class="pk-odds">' + (card.oddsLabel ? esc(card.oddsLabel) + '. ' : 'BetOnline lines not posted yet. ') + '<span class="pk-fav-key">Red = favorite</span> · <span class="pk-dog-key">Green = underdog</span>. Under each fighter: BetOnline moneyline, then age and pro record.</p>' +
      (player ? '<div class="pk-progress"><span><strong id="pk-count-' + esc(card.id) + '">' + count + "</strong> of " + card.bouts.length + ' picked</span><span class="pk-save-group"><span class="pk-status" id="pk-save-' + esc(card.id) + '" data-save-status="' + esc(card.id) + '" role="status" aria-live="polite">' + esc(saveLabel(card.id)) + '</span>' +
        (locked ? "" : '<button type="button" class="pk-save-btn" data-save="' + esc(card.id) + '">Save picks</button>') + '</span><div class="pk-total-row">' + totalLineHtml(card) + '</div></div>' +
        '<p class="pk-fine pk-partial-note">Pick as many or as few fights as you want. Picks save automatically, and you can come back to add more before lock.</p>' : '<p class="pk-fine">Pick a username above to unlock picks.</p>') +
      "</header>" + group("Main Card", main) + group("Prelims", pre) + cardSummaryHtml(card) + "</section>";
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

  function writePicks(card) {
    var valid = {};
    var raw = picksByCard[card.id] || {};
    card.bouts.forEach(function (b) { if (raw[b.id]) valid[b.id] = raw[b.id]; });
    return db.collection("cards").doc(card.id).collection("picks").doc(uid).set({
      name: player.name,
      picks: valid,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    }).then(function () {
      if (saveState[card.id] !== "dirty") saveState[card.id] = "saved";
      showSave(card.id);
    }).catch(function (err) {
      saveState[card.id] = (err && err.code === "permission-denied" && isLocked(card)) ? "locked" : "error";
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
        picksByCard[c.id] = Object.assign({}, saved, picksByCard[c.id] || {});
      });
    })).then(function () { picksReady = true; }, function () { picksReady = true; });
  }
  function loadCardDocs() {
    return Promise.all(SEED.cards.map(function (c) {
      return db.collection("cards").doc(c.id).get().then(function (s) { if (s.exists) cardDocs[c.id] = s.data(); }).catch(function () {});
    }));
  }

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
          : (Date.now() >= c.lockAt.toMillis() ? "Locked · waiting on results" : "Open · picks can still change");
        return '<details class="pk-h"' + (c.status === "final" ? "" : " open") + '><summary><span>' + esc(c.name) + '</span><span class="pk-h-status">' + status + "</span></summary><ul>" + items + "</ul></details>";
      }).join("");
    }).catch(function () {
      box.innerHTML = '<p class="pk-fine">Couldn\'t load your results right now.</p>';
    });
  }

  // ---------- leaderboard
  // Account creation date, written by the scorer from players/{uid}.createdAt as an ISO string.
  // Older board docs (or accounts without a timestamp) have no "joined": show nothing, never guess.
  function joinedHtml(r) {
    var v = r && r.joined;
    if (!v) return "";
    var ms = typeof v === "string" ? Date.parse(v) : v.toMillis ? v.toMillis() : v instanceof Date ? v.getTime() : NaN;
    if (!isFinite(ms)) return "";
    var d;
    try { d = new Date(ms).toLocaleDateString("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", year: "numeric" }); }
    catch (e) { d = new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }); }
    return '<span class="pk-joined">Joined ' + esc(d) + "</span>";
  }
  // Column order: #, Player, Pts (total points, first stat), Wins, Method.
  function boardRow(r, me) {
    return '<tr class="' + (me ? "is-me" : "") + '"><td class="pk-rank">' + esc(r.rank) + '</td>' +
      '<td class="pk-name"><span class="pk-name-line"><span class="pk-name-text">' + esc(r.name) + "</span>" + (me ? '<span class="pk-me">You</span>' : "") + "</span>" + joinedHtml(r) + "</td>" +
      '<td class="pk-pts' + (r.points < 0 ? " is-neg" : "") + '">' + fmtPts(r.points) + "</td>" +
      '<td class="pk-num">' + esc(r.winners) + '</td><td class="pk-num">' + esc(r.methods) + "</td></tr>";
  }
  var currentBoard = null;
  // Leaderboard navigation (Dec 9, 2026): three tabs, All-time · UFC · Boxing.
  //   /pickem/leaderboard/                 all-time board
  //   /pickem/leaderboard/ufc|boxing/      that sport's list of Pick'em cards (newest first)
  //   /pickem/leaderboard/?board=<cardId>  one card's board, with a back link to its sport list
  function boardHref(cardId) { return "/pickem/leaderboard/?board=" + encodeURIComponent(cardId); }
  function sportOf(c) { return c && c.kind === "boxing" ? "boxing" : "ufc"; }
  function lockMsOf(c) {
    if (!c) return 0;
    if (c.lockAt && c.lockAt.toMillis) return c.lockAt.toMillis();
    var ms = Date.parse(c.lockAt || "");
    return isFinite(ms) ? ms : 0;
  }
  // Card date "Dec 12, 2026" from the YYYY-MM-DD event date (no time-zone shift), else from lockAt in PT.
  function cardDateLabel(c) {
    var months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(c.date || ""));
    if (m) return months[parseInt(m[2], 10) - 1] + " " + parseInt(m[3], 10) + ", " + m[1];
    var ms = lockMsOf(c);
    if (!ms) return "";
    try { return new Date(ms).toLocaleDateString("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", year: "numeric" }); }
    catch (e) { return ""; }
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
  // UFC: "UFC 335 · Oliveira vs. Lopes · Dec 12, 2026". Unnumbered events use the event's own name
  // (shortName, e.g. "UFC Vegas 124" / "UFC Saudi Arabia") instead of a generic "UFC Fight Night".
  // Boxing: "Fury vs. Joshua · Dec 11, 2026".
  function cardListLabel(c) {
    var name = String(c.name || "").trim();
    var shortName = String(c.shortName || "").trim();
    var parts = name.split(/\s*:\s*/);
    var head = parts[0].trim();
    var tail = parts.slice(1).join(": ").trim();
    var date = cardDateLabel(c);
    var out;
    if (sportOf(c) === "boxing") {
      out = [name || shortName || mainEventOf(c)];
    } else {
      var numbered = /^UFC\s+\d+$/i.test(head);
      var event = numbered ? head : (shortName && !/^UFC\s+Fight\s+Night$/i.test(shortName) ? shortName : head);
      var main = tail || (mainEventOf(c) !== event ? mainEventOf(c) : "");
      out = [event, main];
    }
    var label = out.filter(Boolean).join(" · ");
    // HTML: the date never wraps onto its own line by itself.
    return date ? esc(label) + '\u00a0· <span class="pk-nowrap">' + esc(date) + "</span>" : esc(label);
  }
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
    if (!wantCard && location.hash && location.hash.length > 1) {
      var h = decodeURIComponent(location.hash.slice(1)).replace(/^card=/, "");
      if (h !== "alltime") wantCard = h;
    }
    loadBoardCards().then(function (cards) {
      if (listSport) { renderTabs(listSport); renderCardList(listSport, cards); return; }
      if (wantCard && wantCard !== "alltime") {
        var card = cards.filter(function (c) { return c.id === wantCard; })[0];
        var sport = card ? sportOf(card) : (/^ufc/i.test(wantCard) ? "ufc" : /^boxing|fury/i.test(wantCard) ? "boxing" : "");
        renderTabs(sport);
        showBoard(wantCard, { label: card ? cardListLabel(card) : "", labelHtml: true, final: card ? card.status === "final" : false, sport: sport, card: !!card });
        return;
      }
      renderTabs("alltime");
      showBoard("alltime", { label: "All-time" });
    });
  }
  function renderCardList(sport, cards) {
    var box = document.getElementById("pk-board");
    var sportName = sport === "ufc" ? "UFC" : "Boxing";
    var list = cards.filter(function (c) { return sportOf(c) === sport; });
    if (!list.length) {
      box.innerHTML = '<div class="pk-empty"><p><strong>No ' + sportName + ' Pick\'em cards yet.</strong> Check back when the next card is posted.</p><p><a class="pk-btn" href="/pickem/">Make your picks</a></p></div>';
      return;
    }
    box.innerHTML = '<ul class="pk-cardlist">' + list.map(function (c) {
      var fin = c.status === "final";
      return '<li><a class="pk-cardlist-item" href="' + esc(boardHref(c.id)) + '">' +
        '<span class="pk-cardlist-text"><span class="pk-cardlist-title">' + cardListLabel(c) + "</span>" +
        '<span class="pk-cardlist-status' + (fin ? " is-final" : "") + '">' + (fin ? "Scored · view board" : "Not scored yet") + "</span></span>" +
        '<span class="pk-cardlist-arrow" aria-hidden="true">›</span></a></li>';
    }).join("") + "</ul>";
  }
  function backLinkHtml(sport) {
    if (sport !== "ufc" && sport !== "boxing") return "";
    return '<p class="pk-back"><a href="/pickem/leaderboard/' + sport + '/">← All ' + (sport === "ufc" ? "UFC" : "boxing") + ' cards</a></p>';
  }
  function showBoard(id, meta) {
    meta = meta || {};
    currentBoard = id;
    var box = document.getElementById("pk-board");
    var back = id === "alltime" ? "" : backLinkHtml(meta.sport);
    box.innerHTML = back + '<p class="pk-fine">Loading leaderboard…</p>';
    db.collection("leaderboards").doc(id).get().then(function (s) {
      if (currentBoard !== id) return;
      if (!s.exists || !(s.data().top || []).length) {
        box.innerHTML = back + '<div class="pk-empty"><p><strong>' + (meta.labelHtml && meta.label ? meta.label : esc(meta.label || "This board")) + "</strong> " +
          (id === "alltime" ? "fills in after the first card is scored." : meta.final ? "has no scored players." : "is scored after the card finishes. Picks lock at the start of the card.") +
          '</p><p><a class="pk-btn" href="/pickem/">Make your picks</a></p></div>';
        return;
      }
      var d = s.data();
      var mine = player ? player.name.toLowerCase() : null;
      var inTop = false;
      var rows = d.top.map(function (r) {
        var me = mine && String(r.name).toLowerCase() === mine;
        if (me) inTop = true;
        return boardRow(r, me);
      }).join("");
      box.innerHTML = back + (id !== "alltime" && meta.label ? '<h2 class="pk-board-title">' + (meta.labelHtml ? meta.label : esc(meta.label)) + "</h2>" : "") +
        '<p class="pk-fine">' + d.players + " player" + (d.players === 1 ? "" : "s") + (id === "alltime" ? " across " + (d.cardsScored || 1) + " scored card" + ((d.cardsScored || 1) === 1 ? "" : "s") : "") + ". Top 25 shown.</p>" +
        '<div class="pk-table-wrap"><table class="pk-table"><thead><tr><th class="pk-rank">#</th><th>Player</th><th class="pk-pts" title="Total points">Pts</th><th class="pk-num" title="Correct winners">Wins</th><th class="pk-num" title="Correct methods">Method</th></tr></thead><tbody>' + rows + '</tbody><tbody id="pk-myrow"></tbody></table></div>';
      if (uid && player && !inTop) {
        db.collection("leaderboards").doc(id).collection("entries").doc(uid).get().then(function (es) {
          var t = document.getElementById("pk-myrow");
          if (!t || currentBoard !== id) return;
          if (es.exists) {
            var r = es.data();
            t.innerHTML = '<tr class="pk-gap"><td colspan="5">…</td></tr>' + boardRow(r, true);
          } else {
            t.innerHTML = '<tr class="pk-gap"><td colspan="5">You\'re not on this board yet.</td></tr>';
          }
        }).catch(function () {});
      }
    }).catch(function () {
      box.innerHTML = back + '<p class="pk-fine">Couldn\'t load the leaderboard right now.</p>';
    });
  }

  function renderAll() {
    if (MODE === "picks") { renderPicks(); renderHistory(); }
    else renderBoardTabs();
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
