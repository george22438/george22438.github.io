/* The Garcia Report — Dynasty League shared rules (browser + Node). One file so the site and the
 * scoring script (pickem-backend/dynasty/score-dynasty.js) can't drift apart. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.TGRDynasty = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  var MAX_ROSTER = 20; // fighters per gym (slots s01..s20)
  var DRAFT_ROUNDS = 20; // the snake draft is always 20 rounds, so every gym ends the draft with MAX_ROSTER fighters
  var CLOCK_CHOICES = [30, 60, 90, 120];
  var MAX_COACHES = 12;
  // Per fight, for the gym that rostered the fighter when the fight happened (mirrors the Pick'em tiers).
  var POINTS = { KO: 10, SUB: 10, DEC: 5, LDEC: -5, LKO: -10, LSUB: -10, NONE: 0 };
  var RULES = [
    { label: "Win by KO/TKO or submission", pts: 10 },
    { label: "Win by decision (any)", pts: 5 },
    { label: "Loss by decision", pts: -5 },
    { label: "Loss by KO/TKO or submission", pts: -10 },
    { label: "Draw, no contest or cancelled", pts: 0 },
  ];
  /** result = {winner: "A"|"B"|"draw"|"nc"|"cancelled", method: "KO"|"SUB"|"DEC"}; side = "A"|"B" */
  function pointsFor(result, side) {
    if (!result || (result.winner !== "A" && result.winner !== "B")) return 0;
    var m = String(result.method || "").toUpperCase();
    if (m === "TKO" || m === "DQ" || m === "RTD") m = "KO";
    if (m !== "KO" && m !== "SUB" && m !== "DEC") m = "DEC"; // unknown method scores as a decision (the scorer warns)
    var won = result.winner === side;
    if (won) return m === "DEC" ? POINTS.DEC : POINTS.KO;
    return m === "DEC" ? POINTS.LDEC : POINTS.LKO;
  }
  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function seatId(n) { return "t" + pad2(n); }
  function slotId(n) { return "s" + pad2(n); }
  /** snake order: round 1 forward, round 2 reversed, ... */
  function snakeTurns(order, rounds) {
    var out = [];
    for (var r = 0; r < rounds; r++) for (var i = 0; i < order.length; i++) out.push(order[r % 2 === 0 ? i : order.length - 1 - i]);
    return out;
  }
  function firstOpenSlot(gym) {
    gym = gym || {};
    for (var i = 1; i <= MAX_ROSTER; i++) if (!gym[slotId(i)]) return slotId(i);
    return null;
  }
  function rosterCount(gym) { return Object.keys(gym || {}).filter(function (k) { return !!gym[k]; }).length; }
  function isLocked(locks, fid, now) { var l = locks && locks[fid]; return !!(l && typeof l.at === "number" && now >= l.at); }
  /** best available = highest pool value not owned, not locked (pool is pre-sorted by value) */
  function bestAvailable(pool, owners, locks, now, filter) {
    for (var i = 0; i < pool.length; i++) {
      var f = pool[i];
      if (owners && owners[f.id]) continue;
      if (isLocked(locks, f.id, now)) continue;
      if (filter && !filter(f)) continue;
      return f;
    }
    return null;
  }
  // ---- A.I. gyms (fill empty seats; draft best available with a light style lean, then hold their roster)
  var AI_GYMS = [["KO Factory", "Knockout Kenny"], ["Lights Out Academy", "Lights Out Larry"], ["Ground Game Gym", "Ground Game Gus"], ["Ring Savvy Club", "Ring Savvy Sue"], ["One Punch Barn", "One Punch Paulie"], ["Cageside Collective", "Cageside Casey"], ["Highlight Reel Gym", "Highlight Reel Rita"], ["Southpaw Syndicate", "Southpaw Sam"], ["Body Shot Lab", "Body Shot Betty"], ["Top Control MMA", "Top Control Tony"], ["Even Steven Boxing", "Even Steven"]];
  var AI_STYLES = ["balanced", "ufc", "boxing", "ranked"];
  var AI_STYLE_BLURB = { balanced: "takes the best fighter on the board", ufc: "leans UFC", boxing: "leans boxing", ranked: "goes after ranked fighters and champions" };
  function shuffled(arr, rand) { var a = arr.slice(); for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(rand() * (i + 1)); var t = a[i]; a[i] = a[j]; a[j] = t; } return a; }
  function makeAiGyms(seats, rand) {
    rand = rand || Math.random;
    var names = shuffled(AI_GYMS, rand), styles = shuffled(AI_STYLES, rand), out = {};
    for (var i = 0; i < seats.length; i++) out[seats[i]] = { name: names[i % names.length][0], coach: names[i % names.length][1], style: styles[i % styles.length], ai: true };
    return out;
  }
  function aiPick(pool, owners, locks, now, style, rand) {
    rand = rand || Math.random;
    var avail = [];
    for (var i = 0; i < pool.length && avail.length < 60; i++) { var f = pool[i]; if (owners && owners[f.id]) continue; if (isLocked(locks, f.id, now)) continue; if (/jake[\s_-]*paul/i.test(f.n || "")) continue; avail.push(f); }
    if (!avail.length) return null;
    var pref = style === "ufc" ? function (f) { return f.s === "ufc"; } : style === "boxing" ? function (f) { return f.s === "boxing"; } : style === "ranked" ? function (f) { return !!f.rk; } : null;
    var list = pref ? avail.filter(pref) : avail;
    if (!list.length || (pref && rand() < 0.25)) list = avail; // a lean, not a rule
    var top = list.slice(0, 3), r = rand();
    return top[top.length === 1 || r < 0.6 ? 0 : top.length === 2 || r < 0.85 ? 1 : 2];
  }

  // ---------- pre-draft rankings queue (Dec 14, 2026). Each coach's private ranked list (dynastyQueue/{CODE}/{uid}/q).
  var QUEUE_MAX = 100;
  /** queue -> plain array of fighter ids (RTDB may hand back an object keyed 0..n) */
  function queueList(q) {
    if (!q) return [];
    var arr = Array.isArray(q) ? q : Object.keys(q).sort(function (a, b) { return Number(a) - Number(b); }).map(function (k) { return q[k]; });
    var seen = {}, out = [];
    for (var i = 0; i < arr.length; i++) { var f = arr[i]; if (typeof f === "string" && f && !seen[f]) { seen[f] = 1; out.push(f); } }
    return out;
  }
  /** why a queued fighter can't be drafted right now: "taken" | "locked" | "gone" (not in the pool) | "blocked" | null (draftable) */
  function queueSkip(fid, poolBy, owners, locks, now) {
    if (owners && owners[fid]) return "taken";
    var f = poolBy ? poolBy[fid] : null;
    if (poolBy && !f) return "gone";
    if (f && /jake[\s_-]*paul/i.test(f.n || "")) return "blocked";
    if (isLocked(locks, fid, now)) return "locked";
    return null;
  }
  /** highest fighter in the coach's queue that can still be drafted for that gym (open roster slot, in the pool, not taken, not locked); null = fall back */
  function queuePick(queue, poolBy, owners, locks, now, gym) {
    if (gym !== undefined && !firstOpenSlot(gym)) return null; // a full Gym (20) can't add anyone
    var q = queueList(queue);
    for (var i = 0; i < q.length; i++) if (!queueSkip(q[i], poolBy, owners, locks, now)) return poolBy ? poolBy[q[i]] : { id: q[i] };
    return null;
  }
  /** what an auto-pick drafts for a coach: top of the queue, else best available (the old logic) */
  function autoPickFor(queue, pool, poolBy, owners, locks, now, gym) {
    var f = queuePick(queue, poolBy, owners, locks, now, gym);
    return f ? { f: f, from: "queue" } : (function () { var b = bestAvailable(pool, owners, locks, now); return b ? { f: b, from: "best" } : null; })();
  }
  // ---- Matchups (Dec 14, 2026): head-to-head = both fighters of a bout rostered by two DIFFERENT gyms.
  // Then any negative points either fighter earns in that bout are doubled (2x penalty); positive points unchanged.
  // snap: {fighterId: gymId} ownership at the card lock. Returns {boutId: true}.
  function h2hBouts(bouts, snap) {
    var out = {};
    snap = snap || {};
    (bouts || []).forEach(function (b) {
      if (!b || !b.id || !b.aId || !b.bId) return;
      var ta = snap[b.aId], tb = snap[b.bId];
      if (ta && tb && ta !== tb) out[b.id] = true;
    });
    return out;
  }
  function applyH2H(points, isH2H) { return isH2H && points < 0 ? points * 2 : points; }
  // ---- Draft start (shared by the Start button, the scheduled auto-start and dynasty-admin.js start, Dec 14, 2026)
  /** coaches' seats in draft order: the commissioner's saved order first, then any other seat by seat id */
  function coachOrder(members, savedOrder) {
    var bySeat = {}, out = [];
    Object.keys(members || {}).forEach(function (uid) { var m = members[uid]; if (m && m.seat) bySeat[m.seat] = true; });
    (savedOrder || []).forEach(function (t) { if (bySeat[t]) { out.push(t); delete bySeat[t]; } });
    Object.keys(bySeat).sort().forEach(function (t) { out.push(t); });
    return out;
  }
  /** o = {order: coach seats in order, maxCoaches, taken: {seat: uid}, ai: A.I. gyms wanted, clock, rand}
   *  -> {order, turns, total, rounds, clock, bots|null, solo}. A.I. gyms take the lowest open seats and drop into random spots. */
  function draftStartPlan(o) {
    var rand = o.rand || Math.random, order = (o.order || []).slice(), taken = o.taken || {}, ai = Math.max(0, Number(o.ai) || 0), botSeats = [];
    for (var i = 1; i <= (Number(o.maxCoaches) || 2) && botSeats.length < ai; i++) { var sid = seatId(i); if (!taken[sid]) botSeats.push(sid); }
    var bots = botSeats.length ? makeAiGyms(botSeats, rand) : null;
    var humans = order.length;
    botSeats.forEach(function (sid) { order.splice(Math.floor(rand() * (order.length + 1)), 0, sid); });
    var turns = snakeTurns(order, DRAFT_ROUNDS);
    return { order: order, turns: turns, total: turns.length, rounds: DRAFT_ROUNDS, clock: Number(o.clock) || 120, bots: bots, solo: humans === 1 && botSeats.length > 0 };
  }
  /** a scheduled draft is due (ms epoch in meta.draftAt) */
  function draftDue(meta, now) { var at = meta && Number(meta.draftAt); return !!(meta && meta.status === "lobby" && at > 0 && now >= at); }

  // ---------- draft reminders + alerts (Dec 14, 2026). No server: calendar files carry the 24h/1h reminders,
  // and the open league page raises the on-the-clock alerts.
  /** which alert a coach should get at this pick: "turn" (on the clock), "next" (one pick away) or null */
  function turnAlertKind(turns, idx, tid) {
    if (!tid || !turns || idx == null || idx < 0 || idx >= turns.length) return null;
    if (turns[idx] === tid) return "turn";
    if (turns[idx + 1] === tid) return "next";
    return null;
  }
  function icsEsc(s) { return String(s == null ? "" : s).replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/([,;])/g, "\\$1"); }
  /** RFC 5545 line folding: lines over 75 octets continue on the next line after CRLF + one space (UTF-8 safe) */
  function icsFold(line) {
    var out = [], cur = "", n = 0;
    for (var i = 0; i < line.length; i++) {
      var ch = line[i], code = line.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < line.length) { ch += line[i + 1]; i++; }
      var b = ch.length > 1 ? 4 : code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
      if (n + b > (out.length ? 74 : 75)) { out.push(cur); cur = ""; n = 0; }
      cur += ch; n += b;
    }
    out.push(cur);
    return out.join("\r\n ");
  }
  function icsUtc(ms) { var d = new Date(ms); return d.getUTCFullYear() + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate()) + "T" + pad2(d.getUTCHours()) + pad2(d.getUTCMinutes()) + pad2(d.getUTCSeconds()) + "Z"; }
  /** rough draft length for the calendar block: about half the clock per pick, 1 to 6 hours */
  function draftLengthMs(gyms, clock) { var g = Math.max(2, Number(gyms) || 8), c = Number(clock) || 120; return Math.min(6, Math.max(1, Math.ceil((g * DRAFT_ROUNDS * c * 0.5 + 60) / 3600))) * 3600000; }
  /** o = {code, name, at (ms), url, whenLabel ("Fri, Jan 1, 2027, 9:00 PM PT"), gyms, clock, now} -> .ics text (CRLF) with 24h and 1h alarms */
  function draftIcs(o) {
    var title = (o.name || "Dynasty") + " Dynasty Draft · The Garcia Report";
    var desc = "Live snake draft for the " + (o.name || "") + " Dynasty League on The Garcia Report.\n" +
      "Starts " + (o.whenLabel || "") + ". It starts by itself at that time.\n" +
      "Open the league a few minutes early and turn on draft alerts on the Draft tab:\n" + o.url;
    var lines = [
      "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//The Garcia Report//Dynasty League//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
      "BEGIN:VEVENT",
      "UID:dynasty-draft-" + String(o.code || "").toLowerCase() + "@thegarciareport.com",
      "DTSTAMP:" + icsUtc(o.now || Date.now()),
      "DTSTART:" + icsUtc(o.at),
      "DTEND:" + icsUtc(o.at + draftLengthMs(o.gyms, o.clock)),
      "SUMMARY:" + icsEsc(title),
      "DESCRIPTION:" + icsEsc(desc),
      "LOCATION:" + icsEsc(o.url),
      "URL:" + o.url,
      "STATUS:CONFIRMED", "TRANSP:OPAQUE",
      "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:" + icsEsc((o.name || "Dynasty") + " draft starts in 24 hours"), "TRIGGER:-PT24H", "END:VALARM",
      "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:" + icsEsc((o.name || "Dynasty") + " draft starts in 1 hour. Open the league page."), "TRIGGER:-PT1H", "END:VALARM",
      "END:VEVENT", "END:VCALENDAR"
    ];
    return lines.map(icsFold).join("\r\n") + "\r\n";
  }
  /** Google Calendar "add event" link (Google ignores reminders in links; it uses the coach's default reminders) */
  function googleCalUrl(o) {
    var title = (o.name || "Dynasty") + " Dynasty Draft · The Garcia Report";
    var details = "Live snake draft. Starts " + (o.whenLabel || "") + " and starts by itself. Open the league a few minutes early and turn on draft alerts on the Draft tab: " + o.url;
    return "https://calendar.google.com/calendar/render?action=TEMPLATE&text=" + encodeURIComponent(title) + "&dates=" + icsUtc(o.at) + "/" + icsUtc(o.at + draftLengthMs(o.gyms, o.clock)) +
      "&details=" + encodeURIComponent(details) + "&location=" + encodeURIComponent(o.url) + "&ctz=America%2FLos_Angeles";
  }

  // ---------- Gym look (Dec 14, 2026): colors + a crest (shape, 1-3 letter monogram, optional icon). Stored as small
  // data at dynasty/{CODE}/looks/{seat} = {u, p, s, sh, m, i?, at}; drawn as inline SVG (no uploads, no Storage).
  var LOOK_PALETTE = [
    ["#e10600", "Fight Red"], ["#9f1239", "Blood Red"], ["#7f1d1d", "Maroon"], ["#ea580c", "Orange"],
    ["#d4a017", "Gold"], ["#facc15", "Title Gold"], ["#f4f4f5", "White"], ["#9ca3af", "Silver"],
    ["#111114", "Black"], ["#1d4ed8", "Royal Blue"], ["#0b1f4b", "Navy"], ["#0ea5e9", "Sky Blue"],
    ["#047857", "Emerald"], ["#16a34a", "Green"], ["#6d28d9", "Purple"], ["#db2777", "Pink"]
  ];
  var LOOK_SHAPES = [["shield", "Shield"], ["belt", "Belt plate"], ["circle", "Circle"], ["diamond", "Diamond"], ["hex", "Hexagon"]];
  // 24x24 icons, drawn in one color (fill-rule evenodd)
  var LOOK_ICONS = {
    glove: ["Gloves", "M8 3h6.5A5.5 5.5 0 0 1 20 8.5V13a4.5 4.5 0 0 1-3 4.24V18H8v-1.1A5.5 5.5 0 0 1 4 11.6V7a4 4 0 0 1 4-4zm-.5 4.2a1.7 1.7 0 0 0-1.6 1.8v2.2c0 1.5 1.2 2.6 2.6 2.6h1.2v-1.6H8.6a1 1 0 0 1-1-1V9.1A1.7 1.7 0 0 0 7.5 7.2zM8 19h9v2.5H8z"],
    octagon: ["Octagon", "M8 2h8l6 6v8l-6 6H8l-6-6V8zm1.2 3L5 9.2v5.6L9.2 19h5.6l4.2-4.2V9.2L14.8 5z"],
    crown: ["Crown", "M3 18 4.8 7l4.7 4.6L12 4.5l2.5 7.1L19.2 7 21 18zm0 1.5h18V21H3z"],
    fist: ["Fist", "M7.5 7.2V5.6a1.6 1.6 0 0 1 3.2 0v1.1h.6V5.4a1.6 1.6 0 0 1 3.2 0v1.3h.4a1.6 1.6 0 0 1 3.1.5V14a6.5 6.5 0 0 1-6.5 6.5h-.8A5.7 5.7 0 0 1 5 14.8v-5a2.6 2.6 0 0 1 2.5-2.6zm.1 2a.7.7 0 0 0-.7.7v2.4c.8-.5 1.8-.8 3-.8h2.3V9.2z"],
    bolt: ["Lightning", "M13.5 2 4 14h7l-1.5 8L20 9.5h-7z"],
    star: ["Star", "M12 2l2.9 6.6 7.1.6-5.4 4.7 1.6 7L12 17.3 5.8 21l1.6-7L2 9.2l7.1-.6z"],
    flame: ["Flame", "M12 2c1.2 3.8 6 6.3 6 11.5a6 6 0 0 1-12 0c0-2.9 1.5-4.7 2.9-6 .2 1.9 1.1 3.1 2.2 3.6C10.8 8.4 12 5.4 12 2z"],
    belt: ["Title belt", "M1.5 8.5h4.2L8 5.5h8l2.3 3h4.2v7h-4.2L16 18.5H8l-2.3-3H1.5zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"],
    target: ["Target", "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 3.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13zm0 3a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z"]
  };
  var LOOK_ICON_IDS = ["glove", "octagon", "crown", "fist", "bolt", "star", "flame", "belt", "target"];
  // good-looking default pairs (primary, secondary)
  var LOOK_PAIRS = [["#e10600", "#f4f4f5"], ["#111114", "#d4a017"], ["#0b1f4b", "#e10600"], ["#9f1239", "#facc15"], ["#047857", "#f4f4f5"], ["#1d4ed8", "#f4f4f5"],
    ["#6d28d9", "#facc15"], ["#ea580c", "#111114"], ["#7f1d1d", "#d4a017"], ["#111114", "#e10600"], ["#0ea5e9", "#0b1f4b"], ["#16a34a", "#111114"], ["#d4a017", "#111114"], ["#db2777", "#111114"]];
  var MONO_BLOCK = /^(TGR|KKK|FAG|NIG|FUK|FCK|CUM|DIK|ASS|SEX|WTF|KYS)$/;
  var HEX_RE = /^#[0-9a-f]{6}$/;
  function hash32(s) { var h = 5381; s = String(s || ""); for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h; }
  function rgb(hex) { var n = parseInt(String(hex).slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
  function lum(hex) { return rgb(hex).map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }).reduce(function (a, v, i) { return a + v * [0.2126, 0.7152, 0.0722][i]; }, 0); }
  /** WCAG contrast ratio of two #rrggbb colors (1..21) */
  function contrast(a, b) { var x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); }
  /** readable text on a background: near-black or white, whichever has more contrast */
  function textOn(bg) { return contrast(bg, "#111114") >= contrast(bg, "#ffffff") ? "#111114" : "#ffffff"; }
  /** monogram/icon color on the crest: the secondary color when it reads clearly on the primary (>= 3:1), else black/white */
  function inkOn(p, s) { return contrast(p, s) >= 3 ? s : textOn(p); }
  function monoOk(m) { return /^[A-Z0-9]{1,3}$/.test(m || "") && !MONO_BLOCK.test(m); }
  /** "Test Run Three" -> "TRT", "KO Factory" -> "KF", "Southpaw" -> "S" */
  function autoMonogram(name) {
    var w = String(name || "").toUpperCase().replace(/[^A-Z0-9 ]+/g, " ").split(/\s+/).filter(function (x) { return x && x !== "THE" && x !== "OF" && x !== "AND"; });
    if (!w.length) w = String(name || "G").toUpperCase().replace(/[^A-Z0-9]+/g, "").split("") || ["G"];
    var m = w.map(function (x) { return x[0]; }).join("").slice(0, 3) || "G";
    if (!monoOk(m)) m = m[0];
    return monoOk(m) ? m : "G";
  }
  /** a tasteful look picked from the Gym name (Gyms that haven't customized, and A.I. Gyms with ai = true) */
  function defaultLook(name, ai) {
    var h = hash32(String(name || "").toLowerCase()), pair = LOOK_PAIRS[h % LOOK_PAIRS.length];
    return { p: pair[0], s: pair[1], sh: LOOK_SHAPES[(h >>> 4) % (ai ? LOOK_SHAPES.length : 3)][0], m: autoMonogram(name), i: ai ? LOOK_ICON_IDS[(h >>> 8) % LOOK_ICON_IDS.length] : "", auto: true };
  }
  /** clean a stored look; returns null when it's not valid (then the default is used) */
  function normLook(v) {
    if (!v || typeof v !== "object") return null;
    var p = String(v.p || "").toLowerCase(), s = String(v.s || "").toLowerCase(), sh = String(v.sh || ""), m = String(v.m || "").toUpperCase(), i = String(v.i || "");
    if (!HEX_RE.test(p) || !HEX_RE.test(s) || !LOOK_SHAPES.some(function (x) { return x[0] === sh; }) || !/^[A-Z0-9]{1,3}$/.test(m)) return null;
    if (i && !LOOK_ICONS[i]) i = "";
    return { p: p, s: s, sh: sh, m: m, i: i };
  }

  // ---------- Trades between Gyms (Dec 14, 2026). Pure helpers shared by the page (dynasty.js) and dynasty-admin.js.
  // A trade lists up to 3 fighters per side in fixed keys so the database rules can check every one of them:
  //   g1..g3 = fighters the proposing Gym (f) sends, r1..r3 = fighters the other Gym (t) sends,
  //   fd1..fd3 = the proposer's drops, td1..td3 = the other Gym's drops (picked when it accepts).
  var TRADE_MAX = 3;
  var TRADE_KEYS = { g: ["g1", "g2", "g3"], r: ["r1", "r2", "r3"], fd: ["fd1", "fd2", "fd3"], td: ["td1", "td2", "td3"] };
  var TRADE_REVIEW_MIN = 1440; // commissioner review window, minutes (meta/trw overrides: 1..4320)
  var TRADE_EXPIRE_MIN = 2880; // a proposal expires after 48 hours (meta/tex overrides: 1..10080)
  function tradeReviewMs(meta) { var v = meta && Number(meta.trw); return (v >= 1 ? v : TRADE_REVIEW_MIN) * 60000; }
  function tradeExpireMs(meta) { var v = meta && Number(meta.tex); return (v >= 1 ? v : TRADE_EXPIRE_MIN) * 60000; }
  function tradeList(t, k) { var out = []; (TRADE_KEYS[k] || []).forEach(function (key) { if (t && t[key]) out.push(t[key]); }); return out; }
  function tradeSides(t) { return { give: tradeList(t, "g"), get: tradeList(t, "r"), fdrop: tradeList(t, "fd"), tdrop: tradeList(t, "td") }; }
  /** write lists into the fixed keys ({g1:.., r1:.., ...}) */
  function tradeFields(give, get, fdrop, tdrop) {
    var o = {};
    [["g", give], ["r", get], ["fd", fdrop], ["td", tdrop]].forEach(function (x) { (x[1] || []).slice(0, TRADE_MAX).forEach(function (fid, i) { o[TRADE_KEYS[x[0]][i]] = fid; }); });
    return o;
  }
  /** roster size of each Gym after the trade (before free slots are checked) */
  function tradeCounts(t, gyms) {
    var s = tradeSides(t);
    return { from: rosterCount(gyms && gyms[t.f]) - s.give.length + s.get.length - s.fdrop.length, to: rosterCount(gyms && gyms[t.t]) - s.get.length + s.give.length - s.tdrop.length };
  }
  /** how many fighters a Gym must drop to take this trade (0 if it fits in MAX_ROSTER) */
  function tradeDropsNeeded(count, give, get) { return Math.max(0, count - give + get - MAX_ROSTER); }
  /** why a trade can't go through right now, or null. inPool(fid) optional. Checked when it's proposed, accepted and processed. */
  function tradeProblem(t, owners, gyms, locks, now, inPool) {
    var s = tradeSides(t), own = owners || {};
    var checks = [[s.give, t.f, "give"], [s.get, t.t, "get"], [s.fdrop, t.f, "fdrop"], [s.tdrop, t.t, "tdrop"]];
    for (var i = 0; i < checks.length; i++) {
      for (var j = 0; j < checks[i][0].length; j++) {
        var fid = checks[i][0][j], o = own[fid];
        if (!o || o.t !== checks[i][1]) return { code: "gone", fid: fid, tid: checks[i][1], side: checks[i][2] };
        if (isLocked(locks, fid, now)) return { code: "locked", fid: fid, tid: checks[i][1], side: checks[i][2] };
        if (inPool && (checks[i][2] === "give" || checks[i][2] === "get") && !inPool(fid)) return { code: "pool", fid: fid, tid: checks[i][1], side: checks[i][2] };
      }
    }
    var c = tradeCounts(t, gyms);
    if (c.from > MAX_ROSTER) return { code: "full", tid: t.f, over: c.from - MAX_ROSTER };
    if (c.to > MAX_ROSTER) return { code: "full", tid: t.t, over: c.to - MAX_ROSTER };
    return null;
  }
  /** the roster writes (relative to dynasty/{CODE}) that carry out a trade: fighters change Gyms (taking the slots the outgoing
   *  fighters and drops leave, then empty ones), drops are released, and emptied slots are cleared. ts = the server timestamp value. */
  function tradeRosterPatch(t, owners, gyms, ts) {
    var s = tradeSides(t), p = {}, own = owners || {};
    function side(tid, outgoing, drops, incoming) {
      var g = Object.assign({}, (gyms && gyms[tid]) || {}), freed = [];
      outgoing.concat(drops).forEach(function (fid) { var o = own[fid]; if (o && o.t === tid && o.s) { freed.push(o.s); delete g[o.s]; } });
      drops.forEach(function (fid) { p["owners/" + fid] = null; });
      var avail = freed.slice();
      for (var n = 1; n <= MAX_ROSTER; n++) { var sl = slotId(n); if (!g[sl] && avail.indexOf(sl) === -1) avail.push(sl); }
      var used = {};
      incoming.forEach(function (fid, i) { var sl = avail[i]; if (!sl) throw new Error("full"); used[sl] = true; p["owners/" + fid] = { t: tid, s: sl, at: ts }; p["gyms/" + tid + "/" + sl] = fid; });
      freed.forEach(function (sl) { if (!used[sl]) p["gyms/" + tid + "/" + sl] = null; });
    }
    side(t.t, s.get, s.tdrop, s.give);
    side(t.f, s.give, s.fdrop, s.get);
    return p;
  }
  /** a trade's state as the page shows it: pending | expired | accepted | declined | cancelled | countered | review | done | vetoed | failed */
  // a proposal expires tex minutes after it was sent (pa); a review ends trw minutes after it was accepted (aa). Not stored: the
  // rules compute both from the server timestamps and the league's current settings.
  function tradeExpiresAt(t, meta) { return (Number(t && t.pa) || 0) + tradeExpireMs(meta); }
  function tradeEndsAt(t, meta) { return (Number(t && t.aa) || 0) + tradeReviewMs(meta); }
  function tradeState(t, now, meta) { if (!t) return null; if (t.st === "pending" && now > tradeExpiresAt(t, meta)) return "expired"; return t.st || "pending"; }
  function tradeDue(t, now, meta) { return !!(t && t.st === "review" && (t.ok === true || now >= tradeEndsAt(t, meta))); }
  var SHAPE_PATHS = {
    shield: "M50 4 92 15v33c0 26-18 42-42 49C26 90 8 74 8 48V15z",
    belt: "M3 32h11l9-17h54l9 17h11v36H86l-9 17H23l-9-17H3z",
    circle: "M50 4a46 46 0 1 0 0.01 0z",
    diamond: "M50 3 97 50 50 97 3 50z",
    hex: "M50 3 91 26v48L50 97 9 74V26z"
  };
  // where the monogram (and icon) sit for each shape: [text center y, font size by length 1/2/3, scale with an icon]
  var SHAPE_FIT = { shield: { y: 52, f: [54, 46, 34], k: 0.78 }, belt: { y: 51, f: [46, 42, 34], k: 0.72 }, circle: { y: 51, f: [54, 46, 34], k: 0.8 }, diamond: { y: 51, f: [44, 36, 26], k: 0.74 }, hex: { y: 51, f: [52, 44, 32], k: 0.78 } };
  function xmlEsc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  /** the crest as an inline SVG string. o = {size (px), mini (monogram only, for tiny spots), title, cls} */
  function crestSvg(look, o) {
    o = o || {};
    var L = normLook(look) || defaultLook("Gym"), d = SHAPE_PATHS[L.sh], fit = SHAPE_FIT[L.sh], ink = inkOn(L.p, L.s), size = o.size || 40;
    var ring = contrast(L.p, L.s) >= 1.4 ? L.s : textOn(L.p);
    var icon = L.i && !o.mini ? LOOK_ICONS[L.i] : null;
    var n = Math.max(1, Math.min(3, L.m.length)), fs = fit.f[n - 1], ty = fit.y;
    var g = "";
    if (icon) {
      var is = L.sh === "diamond" ? 24 : L.sh === "belt" ? 22 : 28, iy = L.sh === "belt" ? 21 : L.sh === "diamond" ? 20 : 15;
      g += '<path transform="translate(' + (50 - is / 2) + " " + iy + ") scale(" + (is / 24) + ')" fill="' + ink + '" fill-rule="evenodd" d="' + icon[1] + '"/>';
      fs = Math.round(fs * fit.k * (n === 3 ? 0.92 : 1)); ty = iy + is + fs * 0.42 + 1;
    }
    g += '<text x="50" y="' + ty + '" text-anchor="middle" dominant-baseline="central" font-family="\'Bebas Neue\',Impact,\'Arial Narrow\',sans-serif" font-weight="700" font-size="' + fs + '" letter-spacing="' + (n === 3 ? 0 : 1) + '" fill="' + ink + '">' + xmlEsc(L.m) + "</text>";
    return '<svg class="dy-crest' + (o.cls ? " " + o.cls : "") + '" viewBox="0 0 100 100" width="' + size + '" height="' + size + '" role="img" aria-label="' + xmlEsc(o.title || "Gym logo") + '" focusable="false">' +
      '<path d="' + d + '" fill="' + L.p + '" stroke="' + ring + '" stroke-width="6" stroke-linejoin="round"/>' +
      '<path d="' + d + '" fill="none" stroke="' + ring + '" stroke-opacity="0.55" stroke-width="2.2" stroke-linejoin="round" transform="translate(9 9) scale(0.82)"/>' + g + "</svg>";
  }
  function iconSvg(id, size, color) { var ic = LOOK_ICONS[id]; if (!ic) return ""; return '<svg viewBox="0 0 24 24" width="' + (size || 22) + '" height="' + (size || 22) + '" aria-hidden="true" focusable="false"><path fill="' + (color || "currentColor") + '" fill-rule="evenodd" d="' + ic[1] + '"/></svg>'; }
  function shapeSvg(sh, size, fill, ring) { return '<svg viewBox="0 0 100 100" width="' + (size || 26) + '" height="' + (size || 26) + '" aria-hidden="true" focusable="false"><path d="' + SHAPE_PATHS[sh] + '" fill="' + (fill || "currentColor") + '" stroke="' + (ring || "none") + '" stroke-width="6" stroke-linejoin="round"/></svg>'; }

  // ---------- League chat (Dec 15, 2026)
  var CHAT_MAX = 500, CHAT_QUOTE_MAX = 140, CHAT_GAP_MS = 2000, CHAT_PAGE = 100, CHAT_MUTE_MS = 86400000 - 60000;
  // quick reactions: key (the rules allow exactly these), what shows, and a label for screen readers
  var CHAT_REACTS = [["fist", "\uD83D\uDC4A", "Fist bump"], ["fire", "\uD83D\uDD25", "Fire"], ["lol", "\uD83D\uDE02", "Laughing"], ["ko", "KO", "KO"], ["crown", "\uD83D\uDC51", "Crown"]];
  /** what gets saved: trimmed, no control characters, at most 2 blank lines in a row, max 500 characters */
  function chatClean(s) {
    s = String(s == null ? "" : s).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, "");
    s = s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    return s.length > CHAT_MAX ? s.slice(0, CHAT_MAX) : s;
  }
  function chatQuote(s) { s = String(s || "").replace(/\s+/g, " ").trim(); return s.length > CHAT_QUOTE_MAX ? s.slice(0, CHAT_QUOTE_MAX - 1) + "\u2026" : s; }
  /** plain text -> safe HTML: everything escaped, http(s) links (and www.) become links that open in a new tab */
  function chatHtml(s, esc) {
    s = String(s == null ? "" : s);
    var out = "", re = /\b((?:https?:\/\/|www\.)[^\s<>"']+)/gi, last = 0, m;
    while ((m = re.exec(s))) {
      var url = m[1], trail = "";
      while (/[.,!?;:)\]]$/.test(url)) { trail = url.slice(-1) + trail; url = url.slice(0, -1); }
      out += esc(s.slice(last, m.index));
      var href = /^www\./i.test(url) ? "https://" + url : url;
      if (/^https?:\/\/[^\s]+$/i.test(href) && url.length > 4) out += '<a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer nofollow ugc">' + esc(url.length > 60 ? url.slice(0, 57) + "\u2026" : url) + "</a>" + esc(trail);
      else out += esc(m[1]);
      last = m.index + m[1].length;
    }
    return (out + esc(s.slice(last))).replace(/\n/g, "<br>");
  }
  /** unread count: messages newer than readAt not written by me (system posts count too unless my page wrote them) */
  function chatUnread(msgs, readAt, myUid) {
    var n = 0; readAt = Number(readAt) || 0;
    (msgs || []).forEach(function (m) { if (m && Number(m.at) > readAt && m.u !== myUid) n++; });
    return n;
  }
  /** the round number a pick index completes (0 if it doesn't end a round) */
  function chatRoundDone(pickIndex, total, rounds) { var per = total && rounds ? total / rounds : 0; return per && pickIndex > 0 && pickIndex % per === 0 ? pickIndex / per : 0; }


  // ---------- Championship prize + belt (Dec 15, 2026). Free-entry prize only: no betting or odds words.
  // dynasty/{CODE}/prize = {on, n, c?, t?, d?, at, u}: commissioner-written (rules mirror these limits).
  var PRIZE_N = [3, 32], PRIZE_T = [2, 32], PRIZE_D = 80, PRIZE_CASH_MAX = 100000;
  var PRIZE_CHARS = /^[A-Za-z0-9 .,'!&+:()#-]*$/;
  // same words the rules reject (lowercased): keep it a prize, never a wager
  var PRIZE_BAN = /(odds|wager|parlay|moneyline|sportsbook|betonline|gambl|betting|buy-in|buyin|(^|[^a-z])bets?([^a-z]|$))/;
  function prizeClean(v) { return String(v == null ? "" : v).replace(/\s+/g, " ").trim(); }
  /** "" if the prize fields are fine, else a short message for the commissioner */
  function prizeError(p) {
    p = p || {};
    var n = prizeClean(p.n), t = prizeClean(p.t), d = prizeClean(p.d), c = p.c;
    if (n.length < PRIZE_N[0] || n.length > PRIZE_N[1]) return "Prize name: " + PRIZE_N[0] + " to " + PRIZE_N[1] + " characters.";
    if (t && (t.length < PRIZE_T[0] || t.length > PRIZE_T[1])) return "Title or belt: " + PRIZE_T[0] + " to " + PRIZE_T[1] + " characters, or leave it empty.";
    if (d.length > PRIZE_D) return "Description: " + PRIZE_D + " characters max.";
    if (![n, t, d].every(function (x) { return PRIZE_CHARS.test(x); })) return "Use letters, numbers, spaces and . , ' ! & + : ( ) # - only.";
    if ([n, t, d].some(function (x) { return PRIZE_BAN.test(x.toLowerCase()); })) return "This is a free-entry prize. Leave out betting and odds words.";
    if (c != null && c !== "" && !(typeof c === "number" && c % 1 === 0 && c >= 0 && c <= PRIZE_CASH_MAX)) return "Cash: a whole dollar amount from 0 to $" + PRIZE_CASH_MAX.toLocaleString("en-US") + ", or leave it empty.";
    return "";
  }
  /** the record to write (without at/u) from form values; c may be a string like "$1,000" */
  function prizeRecord(f) {
    f = f || {};
    var cs = String(f.c == null ? "" : f.c).replace(/[$,\s]/g, ""), c = cs === "" ? null : (/^\d+$/.test(cs) ? Number(cs) : NaN);
    var r = { on: !!f.on, n: prizeClean(f.n) };
    if (c != null) r.c = c;
    var t = prizeClean(f.t), d = prizeClean(f.d);
    if (t) r.t = t;
    if (d) r.d = d;
    return r;
  }
  function fmtCash(c) { return "$" + Number(c).toLocaleString("en-US"); }
  /** {name, award, tag, desc}: award = "$1,000 + Gold Championship", tag = the description's first sentence ("Winner takes all") */
  function prizeParts(p) {
    p = p || {};
    var award = [p.c ? fmtCash(p.c) : "", p.t || ""].filter(Boolean).join(" + ");
    var desc = prizeClean(p.d), tag = desc ? desc.split(/[.!](?:\s|$)/)[0].trim() : "";
    return { name: prizeClean(p.n), award: award, tag: tag, desc: desc };
  }
  function prizeLine(p) { var x = prizeParts(p); return [x.name.toUpperCase(), x.award, x.tag].filter(Boolean).join(" \u00b7 "); }
  /**
   * Season over (no server): content/dynasty.json seasonEnd (the date of UFC's last card of the season) is set AND a card
   * dated on or after it has been scored for the season (scoredCards/{season}). An admin crown record overrides this.
   */
  function seasonOver(cfg, scored) {
    if (!cfg || !cfg.seasonEnd) return false;
    var end = String(cfg.seasonEnd);
    return Object.keys(scored || {}).some(function (k) { var c = scored[k]; return !!(c && String(c.date || "") >= end); });
  }
  /** who holds the belt from sorted standings rows ({tid, pts, w, fin, rank, joinedAt?}); nCards = scored cards this season */
  function beltHolder(rows, nCards) {
    if (!nCards || !rows || !rows.length) return { kind: "vacant" };
    var top = rows.filter(function (r) { return r.rank === 1; });
    if (top.length === 1) return { kind: "leader", tid: top[0].tid, row: top[0], next: rows[1] || null };
    return { kind: "tie", tids: top.map(function (r) { return r.tid; }), rows: top };
  }
  var BELT_N = 0;
  function svgTxt(x, y, size, txt, o) {
    o = o || {};
    var fit = o.fit ? ' textLength="' + o.fit + '" lengthAdjust="spacingAndGlyphs"' : "";
    var base = ' x="' + x + '" text-anchor="middle" font-family="\'Bebas Neue\',Impact,\'Arial Narrow\',sans-serif" font-weight="700" font-size="' + size + '" letter-spacing="' + (o.ls || 0) + '"' + fit;
    return '<text' + base + ' y="' + (y + 1.6) + '" fill="#fff6cf" fill-opacity="0.75">' + xmlEsc(txt) + "</text>" +
      '<text' + base + ' y="' + y + '" fill="' + (o.fill || "#3a2703") + '">' + xmlEsc(txt) + "</text>";
  }
  function starPath(cx, cy, r) {
    var d = "";
    for (var i = 0; i < 10; i++) { var a = Math.PI / 5 * i - Math.PI / 2, rr = i % 2 ? r * 0.45 : r; d += (i ? "L" : "M") + (cx + rr * Math.cos(a)).toFixed(1) + " " + (cy + rr * Math.sin(a)).toFixed(1); }
    return d + "Z";
  }
  /**
   * A gold championship belt (pure SVG; no images). o: {league, year, top (prize name), title (belt name), crest (svg string of the
   * holding Gym's crest, shown on the two inner side plates), shine (default true), cls, label}
   */
  function beltSvg(o) {
    o = o || {};
    var id = "dyb" + (++BELT_N), league = String(o.league || "").toUpperCase(), year = String(o.year || ""), top = String(o.top || "Champion").toUpperCase();
    var bottom = ((league !== year.toUpperCase() && year ? year + "  " : "") + String(o.title || "Championship")).toUpperCase();
    var mid = league || year, midSize = mid.length <= 5 ? 62 : mid.length <= 9 ? 46 : 36, midFit = mid.length > 9 ? 168 : mid.length > 6 ? Math.min(168, mid.length * 22) : 0;
    var g = '<defs>' +
      '<linearGradient id="' + id + 'g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff4b8"/><stop offset=".22" stop-color="#f6d66e"/><stop offset=".5" stop-color="#d4a017"/><stop offset=".78" stop-color="#8f6610"/><stop offset="1" stop-color="#e9bd4c"/></linearGradient>' +
      '<linearGradient id="' + id + 'h" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#b8860b"/><stop offset=".5" stop-color="#ffe9a0"/><stop offset="1" stop-color="#8a6212"/></linearGradient>' +
      '<linearGradient id="' + id + 's" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2a2a30"/><stop offset=".5" stop-color="#09090b"/><stop offset="1" stop-color="#26262b"/></linearGradient>' +
      '<radialGradient id="' + id + 'r" cx=".35" cy=".35" r=".7"><stop offset="0" stop-color="#ffb3b0"/><stop offset=".45" stop-color="#e10600"/><stop offset="1" stop-color="#5a0200"/></radialGradient>' +
      '<linearGradient id="' + id + 'w" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff" stop-opacity=".6"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>' +
      '<clipPath id="' + id + 'c"><path d="M320 16L408 38L436 120L408 202L320 224L232 202L204 120L232 38Z"/><rect x="24" y="76" width="72" height="88" rx="12"/><rect x="114" y="70" width="76" height="100" rx="12"/><rect x="450" y="70" width="76" height="100" rx="12"/><rect x="544" y="76" width="72" height="88" rx="12"/></clipPath>' +
      "</defs>";
    // strap with stitching
    g += '<rect x="2" y="66" width="636" height="108" rx="22" fill="url(#' + id + 's)" stroke="#6b4c0a" stroke-width="2"/>' +
      '<rect x="10" y="74" width="620" height="92" rx="16" fill="none" stroke="#d4a017" stroke-opacity=".75" stroke-width="1.6" stroke-dasharray="7 5"/>';
    // side plates
    var plate = function (x, w, y, h, inner) {
      var cx = x + w / 2, cy = y + h / 2;
      var s = '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="12" fill="url(#' + id + 'g)" stroke="#5c4108" stroke-width="2.5"/>' +
        '<rect x="' + (x + 6) + '" y="' + (y + 6) + '" width="' + (w - 12) + '" height="' + (h - 12) + '" rx="8" fill="none" stroke="url(#' + id + 'h)" stroke-width="2"/>';
      if (inner && o.crest) s += String(o.crest).replace(/^<svg /, '<svg x="' + (cx - 25) + '" y="' + (cy - 25) + '" ').replace(/ width="\d+" height="\d+"/, ' width="50" height="50"');
      else s += '<path d="' + starPath(cx, cy, inner ? 20 : 16) + '" fill="#4a3305" fill-opacity=".85" stroke="#fff2c0" stroke-opacity=".55" stroke-width="1"/>';
      s += '<circle cx="' + cx + '" cy="' + (y + 12) + '" r="3" fill="url(#' + id + 'r)"/><circle cx="' + cx + '" cy="' + (y + h - 12) + '" r="3" fill="url(#' + id + 'r)"/>';
      return s;
    };
    g += plate(24, 72, 76, 88, false) + plate(114, 76, 70, 100, true) + plate(450, 76, 70, 100, true) + plate(544, 72, 76, 88, false);
    // center plate
    g += '<path d="M320 16L408 38L436 120L408 202L320 224L232 202L204 120L232 38Z" fill="url(#' + id + 'g)" stroke="#5c4108" stroke-width="3" stroke-linejoin="round"/>' +
      '<path d="M320 30L398 49L422 120L398 191L320 210L242 191L218 120L242 49Z" fill="none" stroke="url(#' + id + 'h)" stroke-width="3" stroke-linejoin="round"/>' +
      '<path d="M320 40L390 57L411 120L390 183L320 200L250 183L229 120L250 57Z" fill="#000" fill-opacity=".06" stroke="#5c4108" stroke-opacity=".45" stroke-width="1"/>';
    [[320, 30], [320, 210], [218, 120], [422, 120]].forEach(function (p) { g += '<circle cx="' + p[0] + '" cy="' + p[1] + '" r="7" fill="url(#' + id + 'r)" stroke="#5c4108" stroke-width="1.5"/><circle cx="' + (p[0] - 2) + '" cy="' + (p[1] - 2.2) + '" r="2" fill="#fff" fill-opacity=".8"/>'; });
    g += svgTxt(320, 82, top.length > 16 ? 15 : 17, top, { ls: 1.5, fit: top.length > 18 ? 150 : 0 }) +
      '<path d="M262 93H378" stroke="#5c4108" stroke-opacity=".55" stroke-width="1.2"/>' +
      svgTxt(320, 120 + midSize * 0.34, midSize, mid, { ls: mid.length <= 5 ? 3 : 1, fit: midFit }) +
      '<path d="M262 152H378" stroke="#5c4108" stroke-opacity=".55" stroke-width="1.2"/>' +
      svgTxt(320, 174, bottom.length > 20 ? 12 : 14, bottom, { ls: 1.2, fit: bottom.length > 20 ? 140 : 0 });
    if (o.shine !== false) g += '<g clip-path="url(#' + id + 'c)"><g class="dy-belt-shine"><rect x="-150" y="-20" width="90" height="280" fill="url(#' + id + 'w)" transform="skewX(-18)"/></g></g>';
    return '<svg class="dy-belt' + (o.cls ? " " + o.cls : "") + '" viewBox="0 0 640 240" role="img" aria-label="' + xmlEsc(o.label || (top + " belt")) + '" focusable="false" preserveAspectRatio="xMidYMid meet">' + g + "</svg>";
  }
  /** a small belt icon (standings / power rankings / header) */
  function beltIcon(size, label) {
    var w = size || 26, h = Math.round(w * 0.62);
    return '<svg class="dy-belt-ico" viewBox="0 0 40 25" width="' + w + '" height="' + h + '" role="img" aria-label="' + xmlEsc(label || "Holds the belt") + '" focusable="false">' +
      '<rect x="1" y="7.5" width="38" height="10" rx="4" fill="#111114" stroke="#d4a017" stroke-width="1.4"/>' +
      '<rect x="5" y="9" width="5" height="7" rx="1.5" fill="#d4a017"/><rect x="30" y="9" width="5" height="7" rx="1.5" fill="#d4a017"/>' +
      '<path d="M20 1.5L27 4.5L29.5 12.5L27 20.5L20 23.5L13 20.5L10.5 12.5L13 4.5Z" fill="#f2c94c" stroke="#8a6212" stroke-width="1.2" stroke-linejoin="round"/>' +
      '<circle cx="20" cy="12.5" r="3.2" fill="#e10600" stroke="#8a6212" stroke-width=".8"/></svg>';
  }

  return { PRIZE_N: PRIZE_N, PRIZE_T: PRIZE_T, PRIZE_D: PRIZE_D, PRIZE_CASH_MAX: PRIZE_CASH_MAX, prizeClean: prizeClean, prizeError: prizeError, prizeRecord: prizeRecord, prizeParts: prizeParts, prizeLine: prizeLine, fmtCash: fmtCash, seasonOver: seasonOver, beltHolder: beltHolder, beltSvg: beltSvg, beltIcon: beltIcon,
    LOOK_PALETTE: LOOK_PALETTE, LOOK_SHAPES: LOOK_SHAPES, LOOK_ICONS: LOOK_ICONS, LOOK_ICON_IDS: LOOK_ICON_IDS, MONO_BLOCK: MONO_BLOCK, contrast: contrast, textOn: textOn, inkOn: inkOn, monoOk: monoOk, autoMonogram: autoMonogram, defaultLook: defaultLook, normLook: normLook, crestSvg: crestSvg, iconSvg: iconSvg, shapeSvg: shapeSvg,
    QUEUE_MAX: QUEUE_MAX, queueList: queueList, queueSkip: queueSkip, queuePick: queuePick, autoPickFor: autoPickFor, turnAlertKind: turnAlertKind, draftIcs: draftIcs, googleCalUrl: googleCalUrl, draftLengthMs: draftLengthMs, coachOrder: coachOrder, draftStartPlan: draftStartPlan, draftDue: draftDue, h2hBouts: h2hBouts, applyH2H: applyH2H, MAX_ROSTER: MAX_ROSTER, DRAFT_ROUNDS: DRAFT_ROUNDS, CLOCK_CHOICES: CLOCK_CHOICES, MAX_COACHES: MAX_COACHES, POINTS: POINTS, RULES: RULES,
    pointsFor: pointsFor, pad2: pad2, seatId: seatId, slotId: slotId, snakeTurns: snakeTurns, firstOpenSlot: firstOpenSlot, rosterCount: rosterCount, isLocked: isLocked, bestAvailable: bestAvailable,
    TRADE_MAX: TRADE_MAX, TRADE_KEYS: TRADE_KEYS, TRADE_REVIEW_MIN: TRADE_REVIEW_MIN, TRADE_EXPIRE_MIN: TRADE_EXPIRE_MIN, tradeReviewMs: tradeReviewMs, tradeExpireMs: tradeExpireMs, tradeList: tradeList, tradeSides: tradeSides, tradeFields: tradeFields, tradeCounts: tradeCounts, tradeDropsNeeded: tradeDropsNeeded, tradeProblem: tradeProblem, tradeRosterPatch: tradeRosterPatch, tradeState: tradeState, tradeDue: tradeDue, tradeExpiresAt: tradeExpiresAt, tradeEndsAt: tradeEndsAt,
    CHAT_MAX: CHAT_MAX, CHAT_QUOTE_MAX: CHAT_QUOTE_MAX, CHAT_GAP_MS: CHAT_GAP_MS, CHAT_PAGE: CHAT_PAGE, CHAT_MUTE_MS: CHAT_MUTE_MS, CHAT_REACTS: CHAT_REACTS, chatClean: chatClean, chatQuote: chatQuote, chatHtml: chatHtml, chatUnread: chatUnread, chatRoundDone: chatRoundDone,
    AI_GYMS: AI_GYMS, AI_STYLES: AI_STYLES, AI_STYLE_BLURB: AI_STYLE_BLURB, makeAiGyms: makeAiGyms, aiPick: aiPick };
});
