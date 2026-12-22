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
  // Per fight, for the Gym that rostered the fighter when his fight started (mirrors the Pick'em tiers).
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
  function isStaleLock(locks, fid, now) { var l = locks && locks[fid]; if (!l || typeof l.at !== "number" || now < l.at) return false; var base = typeof l.cardAt === "number" ? l.cardAt : l.at; return base + 12 * 3600 * 1000 < now; }
  function compareGyms(a, b) {
    var ja = a.ai || a.openSeat ? Number.MAX_SAFE_INTEGER : (Number(a.joinedAt) || 0);
    var jb = b.ai || b.openSeat ? Number.MAX_SAFE_INTEGER : (Number(b.joinedAt) || 0);
    return (Number(b.pts) || 0) - (Number(a.pts) || 0) || (Number(b.w) || 0) - (Number(a.w) || 0) || (Number(b.fin) || 0) - (Number(a.fin) || 0) || ja - jb || String(a.tid || "").localeCompare(String(b.tid || ""));
  }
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
    if (o.shuffle && order.length > 1) order = shuffled(order, rand);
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
  var LOOK_SHAPES = [["shield", "Shield"], ["belt", "Belt plate"], ["circle", "Circle"], ["diamond", "Diamond"], ["hex", "Hexagon"], ["star", "Star"], ["banner", "Banner"], ["octagon", "Octagon"]];
  // crest patterns (Dec 16, 2026): "classic" is the original double-trim look and the default for every existing crest
  var LOOK_PATTERNS = [["classic", "Classic"], ["plain", "Plain"], ["split", "Split"], ["stripes", "Stripes"], ["sash", "Sash"], ["chevron", "Chevron"]];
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
    skull: ["Skull", "M12 2.5c-4.6 0-8 3.1-8 7.4 0 2.3 1 4 2.4 5.2V18c0 .8.6 1.4 1.4 1.4h.8V21h2v-1.6h2.8V21h2v-1.6h.8c.8 0 1.4-.6 1.4-1.4v-2.9C19 13.9 20 12.2 20 9.9c0-4.3-3.4-7.4-8-7.4zM8.6 9.2a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8zm6.8 0a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8zM12 13.4l1.1 2h-2.2z"],
    wings: ["Wings", "M12 6.5c-2-3-5.5-4.5-10.5-4 .8 1.2 1.6 2 2.6 2.6-1.2.2-2.3.1-3.3-.3.9 2.2 2.3 3.6 4.1 4.4-1.2.3-2.3.2-3.3-.2 1.2 2.4 3 3.7 5.3 4.1-1 .5-2 .7-3.1.6 2 2.2 4.6 3.2 7.4 2.8l.8-3zm0 0c2-3 5.5-4.5 10.5-4-.8 1.2-1.6 2-2.6 2.6 1.2.2 2.3.1 3.3-.3-.9 2.2-2.3 3.6-4.1 4.4 1.2.3 2.3.2 3.3-.2-1.2 2.4-3 3.7-5.3 4.1 1 .5 2 .7 3.1.6-2 2.2-4.6 3.2-7.4 2.8l-.8-3zM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z"],
    swords: ["Crossed swords", "M3 2.5 5.6 3l11.1 11.1-2.6 2.6L3 5.6zm18 0L18.4 3 7.3 14.1l2.6 2.6L21 5.6zM5.2 15.2l3.6 3.6-1.5 1.5 1.2 1.2-1.4 1.4-1.2-1.2-2 2-1.3-1.3 2-2-1.2-1.2 1.4-1.4 1.2 1.2zm13.6 0-3.6 3.6 1.5 1.5-1.2 1.2 1.4 1.4 1.2-1.2 2 2 1.3-1.3-2-2 1.2-1.2-1.4-1.4-1.2 1.2z"],
    trophy: ["Trophy", "M6 3h12v2h3v3.5c0 2.6-1.9 4.6-4.4 4.9A6 6 0 0 1 13 16.4V19h3.5v2.5h-9V19H11v-2.6a6 6 0 0 1-3.6-3C4.9 13.1 3 11.1 3 8.5V5h3zm-1 4v1.5c0 1.2.6 2.2 1.5 2.7A8 8 0 0 1 6 8.6V7zm14 0h-1v1.6c0 .9-.2 1.8-.5 2.6 1-.5 1.5-1.5 1.5-2.7z"],
    target: ["Target", "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 3.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13zm0 3a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z"]
  };
  var LOOK_ICON_IDS = ["glove", "octagon", "crown", "fist", "bolt", "star", "flame", "belt", "target", "skull", "wings", "swords", "trophy"];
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
    if (!HEX_RE.test(p) || !HEX_RE.test(s) || (!LOOK_SHAPES.some(function (x) { return x[0] === sh; }) && !isCrestDesign(sh)) || !/^[A-Z0-9]{1,3}$/.test(m)) return null;
    if (i && !LOOK_ICONS[i]) i = "";
    return { p: p, s: s, sh: sh, m: m, i: i }; // a saved pattern (pt) from Dec 16 previews is ignored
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
    var s = tradeSides(t), own = owners || {}, lockedHit = null;
    var checks = [[s.give, t.f, "give"], [s.get, t.t, "get"], [s.fdrop, t.f, "fdrop"], [s.tdrop, t.t, "tdrop"]];
    for (var i = 0; i < checks.length; i++) {
      for (var j = 0; j < checks[i][0].length; j++) {
        var fid = checks[i][0][j], o = own[fid];
        if (!o || o.t !== checks[i][1]) return { code: "gone", fid: fid, tid: checks[i][1], side: checks[i][2] };
        if (inPool && (checks[i][2] === "give" || checks[i][2] === "get") && !inPool(fid)) return { code: "pool", fid: fid, tid: checks[i][1], side: checks[i][2] };
        if (!lockedHit && isLocked(locks, fid, now)) lockedHit = { code: "locked", fid: fid, tid: checks[i][1], side: checks[i][2] };
      }
    }
    var c = tradeCounts(t, gyms);
    if (c.from > MAX_ROSTER) return { code: "full", tid: t.f, over: c.from - MAX_ROSTER };
    if (c.to > MAX_ROSTER) return { code: "full", tid: t.t, over: c.to - MAX_ROSTER };
    return lockedHit;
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
    hex: "M50 3 91 26v48L50 97 9 74V26z",
    star: "M50 3 61.2 36.3 96.5 36.6 68.1 57.5 78.7 91.2 50 70.7 21.3 91.2 31.9 57.5 3.5 36.6 38.8 36.3z",
    banner: "M9 5h82v89L50 78 9 94z",
    octagon: "M31 4h38l27 27v38L69 96H31L4 69V31z"
  };
  // where the monogram (and icon) sit for each shape: [text center y, font size by length 1/2/3, scale with an icon]
  var SHAPE_FIT = { shield: { y: 52, f: [54, 46, 34], k: 0.78 }, belt: { y: 51, f: [46, 42, 34], k: 0.72 }, circle: { y: 51, f: [54, 46, 34], k: 0.8 }, diamond: { y: 51, f: [44, 36, 26], k: 0.74 }, hex: { y: 51, f: [52, 44, 32], k: 0.78 }, star: { y: 52, f: [36, 30, 23], k: 0.76 }, banner: { y: 42, f: [50, 42, 32], k: 0.76 }, octagon: { y: 51, f: [54, 46, 34], k: 0.8 } };
  function xmlEsc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  /** the crest as an inline SVG string. o = {size (px), mini (monogram only, for tiny spots), title, cls} */
  // ---------- premium crest finish (Dec 16, 2026): gradient body, metallic rim in the second color, inner bevel + top
  // highlight, and embossed letters/icons. Inline SVG only. Small crests (< 30px) and mini crests drop the fine detail.
  function hexMix(a, b, t) { var A = rgb(a), B = rgb(b); return "#" + A.map(function (v, i) { return ("0" + Math.round(v + (B[i] - v) * t).toString(16)).slice(-2); }).join(""); }
  var lighten = function (c, t) { return hexMix(c, "#ffffff", t); }, darken = function (c, t) { return hexMix(c, "#000000", t); };
  // Detailed emblem art (24x24). f = filled shapes, h = holes cut out of the fill (evenodd), d = detail lines (only at larger sizes).
  var ICON_ART = {
    // Boxing glove, side view: padded body, thumb, and a cuff band separated by a gap.
    glove: { f: ["M8.6 2.2h5.2c3.6 0 6.3 2.8 6.3 6.4v3.6c0 2-1 3.7-2.6 4.6H6.9c-2-1-3.2-3-3.2-5.2V8.2L2.4 9.6c-.6-1.6.2-3.6 1.9-4.3l1.4-.5C6.4 3.2 7.4 2.2 8.6 2.2z", "M7 18.1h10.4c.4 0 .7.3.7.7v2.4c0 .4-.3.7-.7.7H7c-.4 0-.7-.3-.7-.7v-2.4c0-.4.3-.7.7-.7z"],
      h: [], d: ["M6.4 5.4c-.9 1.4-1 3.6-.3 5.2", "M9.2 14.4h8"] },
    // MMA octagon: outer cage ring with posts, inner fighting area.
    octagon: { f: ["M8 1.8h8l6.2 6.2v8L16 22.2H8L1.8 16V8z"], h: ["M8.9 4.2h6.2l4.7 4.7v6.2l-4.7 4.7H8.9l-4.7-4.7V8.9z"],
      d: ["M9.4 5.6h5.2l3.8 3.8v5.2l-3.8 3.8H9.4l-3.8-3.8V9.4z", "M8 1.8v2.4M16 1.8v2.4M8 19.8v2.4M16 19.8v2.4M1.8 8h2.4M1.8 16h2.4M19.8 8h2.4M19.8 16h2.4"] },
    // Crown: three points, band with three gems.
    crown: { f: ["M2.6 17.6 3.9 7.4l4.9 4.1L12 4.2l3.2 7.3 4.9-4.1 1.3 10.2z", "M3 18.8h18v2.8H3z"],
      h: ["M7.6 20.2a.9.9 0 1 0 .01 0z", "M12 20.2a.9.9 0 1 0 .01 0z", "M16.4 20.2a.9.9 0 1 0 .01 0z"], d: ["M8.8 13.2 12 9.6l3.2 3.6"] },
    // Fist: four knuckles on top, thumb wrapped across the front.
    fist: { f: ["M5.6 9.4V6.6a1.8 1.8 0 0 1 3.6 0V6a1.8 1.8 0 0 1 3.6 0v.3a1.8 1.8 0 0 1 3.6.1v.6a1.7 1.7 0 0 1 3.2.9v6.2a6.6 6.6 0 0 1-6.6 6.6h-.8A6.6 6.6 0 0 1 4.4 15v-3.8a1.9 1.9 0 0 1 1.2-1.8z"],
      h: [], d: ["M9.2 6.4v3.4M12.8 6.2v3.6M16.4 7v3", "M4.6 11.6c2.4-1.3 5.2-1.3 7.4.2", "M7.6 16c1.6 1 4.2 1 5.8 0"] },
    bolt: { f: ["M14.6 1.4 3.4 13.6h5.9l-1.6 9 12.9-13.2h-6.3l2.1-8z"], h: [], d: ["M13.2 4.2 6.6 11.8"] },
    star: { f: ["M12 1.6l3.1 6.5 7.1.9-5.2 4.9 1.3 7.1L12 17.5 5.7 21l1.3-7.1L1.8 9l7.1-.9z"], h: [], d: ["M12 4.6v8.6", "M12 13.2 6.2 9.5M12 13.2l5.8-3.7M12 13.2l-3.4 5.4M12 13.2l3.4 5.4"] },
    flame: { f: ["M12.6 1.4c.5 3.5 6 6.1 6 11.7a6.6 6.6 0 0 1-13.2 0c0-2.9 1.5-4.8 3-6.2.1 1.8.8 3 1.9 3.6-.4-3.2 1.2-6.2 2.3-9.1z"],
      h: ["M12.1 12.4c1.5 1.4 2.3 2.6 2.3 3.9a2.4 2.4 0 0 1-4.8 0c0-1.2.9-2.5 2.5-3.9z"], d: [] },
    belt: { f: ["M1.2 9h4.2v6H1.2z", "M18.6 9h4.2v6h-4.2z", "M5.9 7.4h2v9.2h-2z", "M16.1 7.4h2v9.2h-2z", "M8.4 5.2h7.2l1.4 2.2v9.2l-1.4 2.2H8.4L7 16.6V7.4z"],
      h: [], d: ["M9.6 7.4h4.8l.8 1.4v6.4l-.8 1.4H9.6l-.8-1.4V8.8z", "M3.2 10.6v2.8M20.8 10.6v2.8"] },
    target: { f: ["M12 1.8a10.2 10.2 0 1 0 .01 0z"], h: ["M12 4.6a7.4 7.4 0 1 0 .01 0z"],
      d: ["M12 7.2a4.8 4.8 0 1 0 .01 0z", "M12 10.4a1.6 1.6 0 1 0 .01 0z", "M12 1.8v2.8M12 19.4v2.8M1.8 12h2.8M19.4 12h2.8"] },
    skull: { f: ["M12 2c-4.9 0-8.4 3.3-8.4 7.8 0 2.4 1 4.2 2.6 5.4v2.5c0 .9.7 1.6 1.6 1.6h.8v2.1h2.2v-2.1h2.4v2.1h2.2v-2.1h.8c.9 0 1.6-.7 1.6-1.6v-2.5c1.6-1.2 2.6-3 2.6-5.4C20.4 5.3 16.9 2 12 2z"],
      h: ["M6.4 9.6a2.4 2.4 0 1 0 4.8 0 2.4 2.4 0 1 0-4.8 0z", "M12.8 9.6a2.4 2.4 0 1 0 4.8 0 2.4 2.4 0 1 0-4.8 0z", "M12 13.1l1.4 2.6h-2.8z"], d: ["M10.8 19.3v2.1M13.2 19.3v2.1"] },
    wings: { f: ["M11.3 9.2C9.4 5.6 6 3.6 1.2 3.8c1 1.3 2.1 2.1 3.3 2.6-1.2.2-2.4.1-3.6-.3 1 2 2.4 3.3 4.2 4-1.1.3-2.2.2-3.3-.2 1.2 2.2 3 3.4 5.2 3.7-1 .5-2 .7-3.1.6 2 2 4.5 2.8 7.4 2.4z",
      "M12.7 9.2c1.9-3.6 5.3-5.6 10.1-5.4-1 1.3-2.1 2.1-3.3 2.6 1.2.2 2.4.1 3.6-.3-1 2-2.4 3.3-4.2 4 1.1.3 2.2.2 3.3-.2-1.2 2.2-3 3.4-5.2 3.7 1 .5 2 .7 3.1.6-2 2-4.5 2.8-7.4 2.4z",
      "M12 13.4 14.3 17 12 21.4 9.7 17z"],
      h: [], d: ["M3.8 6.6c2.5.5 4.8 1.8 6.4 3.7M4.2 10.2c2.1.4 4 1.3 5.4 2.8M6.2 13.9c1.5.3 2.9.9 4 1.9", "M20.2 6.6c-2.5.5-4.8 1.8-6.4 3.7M19.8 10.2c-2.1.4-4 1.3-5.4 2.8M17.8 13.9c-1.5.3-2.9.9-4 1.9"] },
    swords: { f: ["M2.2 1.8 5.3 2.7l11.6 11.6-2.5 2.5L2.8 5.2z", "M21.8 1.8 18.7 2.7 7.1 14.3l2.5 2.5L21.2 5.2z",
      "M4.2 14.4 9.6 19.8l-1.3 1.3-5.4-5.4z", "M19.8 14.4 14.4 19.8l1.3 1.3 5.4-5.4z",
      "M7.6 18.6 5.2 21a1.1 1.1 0 0 1-1.6-1.6l2.4-2.4z", "M16.4 18.6 18.8 21a1.1 1.1 0 0 0 1.6-1.6l-2.4-2.4z",
      "M2.6 21.2a1.2 1.2 0 1 0 2.4 0 1.2 1.2 0 1 0-2.4 0z", "M19 21.2a1.2 1.2 0 1 0 2.4 0 1.2 1.2 0 1 0-2.4 0z"],
      h: [], d: ["M4.3 4.1 14 13.8", "M19.7 4.1 10 13.8"] },
    trophy: { f: ["M6.2 2.4h11.6v5.4a5.8 5.8 0 0 1-11.6 0z", "M3 3.8h3.2v1.8H4.8v2.2c0 1.2.7 2.2 1.8 2.6l-.5 1.8C4 11.6 3 9.8 3 7.8z", "M21 3.8h-3.2v1.8h1.4v2.2c0 1.2-.7 2.2-1.8 2.6l.5 1.8C20 11.6 21 9.8 21 7.8z",
      "M10.9 13.2h2.2v3.6h-2.2z", "M8.4 16.6h7.2v1.8H8.4z", "M6.6 18.4h10.8v3H6.6z"],
      h: [], d: ["M8.6 4.6c0 3 .8 5 3.4 5.8", "M8.6 19.9h6.8"] }
  };
  function artFill(a) { return a.f.concat(a.h || []).join(""); }
  /** emblem markup placed in a 24x24 box; detail = draw the fine lines */
  function artInner(id, ink, detail, outline) {
    var a = ICON_ART[id]; if (!a) return "";
    var fill = artFill(a), s = "";
    if (outline) s += '<path d="' + fill + '" fill="none" stroke="' + outline + '" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round" opacity="0.55"/>';
    s += '<path d="' + fill + '" fill="' + ink + '" fill-rule="evenodd"/>';
    if (detail && a.d && a.d.length) s += '<path d="' + a.d.join("") + '" fill="none" stroke="' + (ink === "currentColor" ? "#0b0b10" : (contrast(ink, "#000000") > contrast(ink, "#ffffff") ? "#000000" : "#ffffff")) + '" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" opacity="0.55" style="mix-blend-mode:normal"/>';
    return s;
  }
  // ---------- Fighting crest gallery (Dec 16, 2026). Each entry is a complete designed emblem in a 100x100 box.
  // Shared palette passed to every design (c):
  //   P main color, S second color, body = gradient of P, metal = metallic gradient of the rim color,
  //   ink = letters color on a P surface, inkE = its outline color, pInk/pInkE = letters on a second-color plate,
  //   Pd/Pl = darker/lighter P, Sd/Sl = darker/lighter S, det = draw fine detail (false on small crests).
  var CREST_DESIGNS = [
    ["champbelt", "Championship belt"], ["gloves", "Crossed gloves"], ["glove", "Boxing glove"], ["mmaglove", "MMA glove"],
    ["cage", "Octagon cage"], ["ring", "Boxing ring"], ["heavybag", "Heavy bag"], ["speedbag", "Speed bag"],
    ["headgear", "Headgear"], ["mouthguard", "Mouthguard"], ["wraps", "Hand wraps"], ["fist", "Fist"],
    ["corner", "Corner stool"], ["bell", "Ring bell"], ["cup", "Trophy cup"], ["laurel", "Laurel champion"],
    ["gloveshield", "Shield & gloves"], ["ticket", "Fight ticket"], ["boutcard", "Bout card"], ["burst", "Knockout burst"],
    ["rope", "Jump rope"], ["spartan", "Spartan helmet"], ["lion", "Lion"], ["wolf", "Wolf"]
  ];
  var CREST_IDS = CREST_DESIGNS.map(function (x) { return x[0]; });
  function isCrestDesign(sh) { return CREST_IDS.indexOf(sh) !== -1; }
  var FONT = "font-family=\"'Bebas Neue',Impact,'Arial Narrow',sans-serif\" font-weight=\"700\"";
  function txt(c, m, x, y, fs, fill, edge, det) {
    var n = m.length;
    if (!det && c.mini) fs = Math.round(fs * (n === 3 ? 1.3 : 1.18)); // mini crests (18-26px spots): bigger letters so they stay readable
    var a = 'x="' + x + '" text-anchor="middle" dominant-baseline="central" ' + FONT + ' font-size="' + fs + '" letter-spacing="' + (n === 3 ? 0 : 1) + '"';
    return (det ? '<text ' + a + ' y="' + (y + 1.3) + '" fill="' + edge + '" opacity="0.5">' + xmlEsc(m) + "</text>" : "") +
      '<text ' + a + ' y="' + y + '" fill="' + fill + '" stroke="' + edge + '" stroke-opacity="' + (det ? 0.55 : 0.4) + '" stroke-width="' + (det ? 1.6 : 2.2) + '" stroke-linejoin="round" paint-order="stroke fill">' + xmlEsc(m) + "</text>";
  }
  function fitFs(m, f) { return f[Math.max(0, Math.min(2, m.length - 1))]; }
  // a glove, 30 wide x 36 tall, drawn in a local box; used by the crossed-gloves and shield crests
  function gloveArt(c, fill) {
    return '<path d="M9 3h9c5 0 9 4 9 9v6c0 3-1.6 5.4-4 6.6V28H9v-3.2C5.6 23.4 3.5 20.4 3.5 17v-4.2L1 14.4C0 12 1 8.8 3.4 7.7l2-1C6.2 4.4 7.4 3 9 3z" fill="' + fill + '" stroke="' + c.metal + '" stroke-width="2.2" stroke-linejoin="round"/>' +
      (c.det ? '<path d="M6.5 8.4c-1.4 1.8-1.5 5-.6 7.2" fill="none" stroke="' + c.S + '" stroke-width="1.4" stroke-linecap="round" opacity="0.8"/>' : "") +
      '<rect x="7.5" y="28.6" width="17" height="6.4" rx="1.4" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="1"/>';
  }
// v3 boxing glove (Dec 18, 2026): side view. The thumb is a solid padded thumb laid over the front of the
// glove on the inner side, attached along the glove's left edge, with a seam where it meets the body.
// No loops, hooks or gaps. Local box about x 0..60, y 0..84.
// v4 boxing glove (Dec 18, 2026), drawn to match George's reference: classic side view with a rounded padded
// top, a plump rounded thumb that is part of the outline on the left and curves down into the wrist, a crease
// where the thumb meets the body, and a wide cuff. Local box about x -1..60, y 3..78.
var V2G={}; V2G.THUMB = "";
V2G.BODY = "M20 3 H38 C51 3 59 12 59 26 C59 39 57 50 53 57 L51 63 H15 L13 58 C11 54 10 51 9.5 48 C3 49 -1 44 -0.5 36 C0 28 4 22 10 21 C10.5 12 13 3 20 3 Z";
V2G.glove = function glove(c, style, o) {
  o = o || {};
  var s = '', F = c.S, E = c.Sd, K = c.P;
  var ow = style === 'bold' ? 3.4 : 2.2;
  if (o.cuff !== false) {
    s += '<path d="M13 63 H51 C53 63 54 64 54 66 V75 C54 77 53 78 51 78 H13 C11 78 10 77 10 75 V66 C10 64 11 63 13 63 Z" fill="' + F + '" stroke="' + E + '" stroke-width="' + ow + '" stroke-linejoin="round"/>';
  }
  s += '<path d="' + V2G.BODY + '" fill="' + F + '" stroke="' + E + '" stroke-width="' + ow + '" stroke-linejoin="round"/>';
  var lw = style === 'bold' ? 2.4 : 1.8;
  // crease where the thumb meets the body
  s += '<path d="M11 23 C15 27 17 34 16 41 C15.5 45 14 48 12 50" fill="none" stroke="' + K + '" stroke-width="' + lw + '" stroke-linecap="round"/>';
  if (c.det) {
    // small folds on the thumb pad
    s += '<path d="M4 30 L8 32 M3 36 L7.5 36.5 M4 42 L8 40.5" stroke="' + K + '" stroke-width="' + (lw * 0.6) + '" stroke-linecap="round" opacity="0.8"/>';
    // knuckle seam across the top padding
    s += '<path d="M26 11 C34 7.5 45 9.5 51 16" fill="none" stroke="' + K + '" stroke-width="' + (lw * 0.8) + '" stroke-linecap="round" opacity="0.85"/>';
  }
  // rolled top edge of the cuff
  if (o.cuff !== false) s += '<path d="M10.5 66 H53.5" stroke="' + E + '" stroke-width="1.2"/>';
  return s;
}

// v3 MMA glove (Dec 18, 2026): the thumb is a solid padded thumb, thicker, attached along the left side of
// the palm and angled up and out, with a seam where it joins. Not a loop. Local box about x 2..92, y 4..94.
var V2M = { mma: function (c, style) {
  var F = c.S, E = c.Sd, K = c.P, det = c.det;
  var ow = style === 'bold' ? 3.4 : 2.2, lw = style === 'bold' ? 2.6 : 1.9;
  var s = '';
  s += '<path d="M27 67 C15 68 5 64 2.5 55 C0.5 47 2.5 38 9 36 C14.5 34.5 18.5 39.5 20 46 C21 50.5 23.5 53.5 28 55 Z" fill="' + F + '" stroke="' + E + '" stroke-width="' + ow + '" stroke-linejoin="round"/>';
  var fingers = [[23, 17, 14.5], [38.5, 9, 15], [54.5, 11, 15], [70.5, 18, 14]];
  fingers.forEach(function (f) {
    var x = f[0], y = f[1], w = f[2], r = w / 2;
    s += '<path d="M' + x + ' 46 V' + (y + r) + ' A' + r + ' ' + r + ' 0 0 1 ' + (x + w) + ' ' + (y + r) + ' V46 Z" fill="' + F + '" stroke="' + E + '" stroke-width="' + ow + '" stroke-linejoin="round"/>';
  });
  s += '<path d="M21 36 H86 C88.5 36 90 37.5 90 40 V48 C90 50.5 88.5 52 86 52 H21 C18.5 52 17 50.5 17 48 V40 C17 37.5 18.5 36 21 36 Z" fill="' + F + '" stroke="' + E + '" stroke-width="' + ow + '" stroke-linejoin="round"/>';
  s += '<path d="M19 50 H88 V63 C88 68 85 71 80 72 H27 C22 71 19 68 19 63 Z" fill="' + F + '" stroke="' + E + '" stroke-width="' + ow + '" stroke-linejoin="round"/>';
  s += '<path d="M38 37 V51 M54 37 V51 M70 37 V51" fill="none" stroke="' + K + '" stroke-width="' + lw + '" stroke-linecap="round"/>';
  // thumb seam where the thumb joins the palm
  s += '<path d="M20 53.5 C19.5 58 20 62 21.5 66" fill="none" stroke="' + K + '" stroke-width="' + lw + '" stroke-linecap="round"/>';
  if (det) {
    s += '<path d="M27 24 a4 3 0 0 1 7 0 M42.5 16 a4 3 0 0 1 7 0 M58.5 18 a4 3 0 0 1 7 0 M74 25 a4 3 0 0 1 7 0" fill="none" stroke="' + K + '" stroke-width="' + (lw * 0.8) + '" stroke-linecap="round" opacity="0.85"/>';
    s += '<path d="M22 48.5 H85" fill="none" stroke="' + K + '" stroke-width="1" stroke-dasharray="1.8 1.6" opacity="0.7"/>';
    s += '<path d="M30 60 C40 64 66 64 78 59" fill="none" stroke="' + K + '" stroke-width="' + (lw * 0.8) + '" stroke-linecap="round" opacity="0.8"/>';
    // thumb pad line near the tip
    s += '<path d="M6 42 C8.5 42.5 11 44.5 12.5 47" fill="none" stroke="' + K + '" stroke-width="' + (lw * 0.8) + '" stroke-linecap="round" opacity="0.85"/>';
  }
  return s;
}};

// v2: gloves are drawn in the lighter of the Gym's two colors, so they stay bright and crisp on every color pair.
  function gloveTone(c) {
    if (lum(c.S) >= lum(c.P)) return c;
    var o = {}, k;
    for (k in c) o[k] = c[k];
    o.S = c.P; o.P = c.S; o.Sd = c.Pd; o.Pd = c.Sd;
    o.pInk = c.ink; o.pInkE = c.inkE;
    return o;
  }
  var GLOVE_STYLE = 'fill';
  var DESIGN_ART = {
    champbelt: function (c, m) {
      var riv = function (x, y) { return '<circle cx="' + x + '" cy="' + y + '" r="1.7" fill="' + c.metal + '" stroke="' + c.Sd + '" stroke-width="0.5"/>'; };
      var gem = function (x, y, r) { return '<circle cx="' + x + '" cy="' + y + '" r="' + r + '" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="0.9"/>' + (c.det ? '<circle cx="' + (x - r * 0.3) + '" cy="' + (y - r * 0.35) + '" r="' + (r * 0.3).toFixed(2) + '" fill="#ffffff" opacity="0.75"/>' : ""); };
      var s = '' +
        // leather strap with stitched edges
        '<path d="M1 35h98v30H1z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.6" stroke-linejoin="round"/>' +
        (c.det ? '<path d="M2 38.5h96M2 61.5h96" stroke="' + c.S + '" stroke-width="1" stroke-dasharray="2 1.8" opacity="0.75"/>' : "") +
        // side plates
        '<path d="M9 30h13l4 6v28l-4 6H9l-4-6V36z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.4" stroke-linejoin="round"/>' +
        '<path d="M91 30H78l-4 6v28l4 6h13l4-6V36z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.4" stroke-linejoin="round"/>' +
        '<path d="M11 38h9v24h-9zM80 38h9v24h-9z" fill="' + c.S + '" opacity="0.9"/>' +
        (c.det ? riv(15.5, 34) + riv(15.5, 66) + riv(84.5, 34) + riv(84.5, 66) : "") +
        // center plate: ornate shield with crown top
        '<path d="M50 8l7 5 9-2 2 7 8 3-2 8 4 7-5 6 1 8-7 3-3 7-8-1-6 5-6-5-8 1-3-7-7-3 1-8-5-6 4-7-2-8 8-3 2-7 9 2z" fill="' + c.metal + '" stroke="' + c.Sd + '" stroke-width="1" stroke-linejoin="round"/>' +
        '<path d="M50 15 71 24v20c0 15-8.5 26-21 33-12.5-7-21-18-21-33V24z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.6" stroke-linejoin="round"/>' +
        '<path d="M50 20.5 66 27.5V44c0 11.5-6.3 20.5-16 26.2C40.3 64.5 34 55.5 34 44V27.5z" fill="none" stroke="' + c.S + '" stroke-width="1.3" opacity="0.8"/>';
      if (c.det) {
        // jewels around the plate
        [[50, 12.5, 2.6], [33, 17, 2.2], [67, 17, 2.2], [26.5, 30, 2], [73.5, 30, 2], [26.5, 47, 2], [73.5, 47, 2], [32, 61, 2], [68, 61, 2], [41, 71, 2], [59, 71, 2], [50, 75.5, 2.4]].forEach(function (g) { s += gem(g[0], g[1], g[2]); });
        s += '<path d="M42 25.5 50 22l8 3.5" fill="none" stroke="' + c.S + '" stroke-width="1.5" stroke-linecap="round"/>';
      } else {
        s += gem(50, 12.5, 2.8);
      }
      return s + txt(c, m, 50, 46, fitFs(m, [28, 25, 18]), c.ink, c.inkE, c.det);
    },
    gloves: function (c, m) {
      c = gloveTone(c);
      // v2 (Dec 18, 2026): two white gloves that actually cross, handles crossing below the heads.
      var gl = V2G.glove(c, GLOVE_STYLE, { cuff: true });
      var k = 0.8, ang = 42, xr = 68, yr = 32;
      var halo = '<path d="M12 70 H54 C56 70 57 71 57 73 V81 C57 83 56 84 54 84 H12 C10 84 9 83 9 81 V73 C9 71 10 70 12 70 Z" fill="#0b0b10" stroke="#0b0b10" stroke-width="7" stroke-linejoin="round"/>' +
        '<path d="M17 60 H49 V71 H17 Z" fill="#0b0b10" stroke="#0b0b10" stroke-width="7"/>' +
        '<path d="' + V2G.BODY + '" fill="#0b0b10" stroke="#0b0b10" stroke-width="7" stroke-linejoin="round"/>' +
        '<path d="' + V2G.BODY + '" fill="#0b0b10" stroke="#0b0b10" stroke-width="7" stroke-linejoin="round"/>';
      var lt = 'translate(' + (100 - xr) + ' ' + yr + ') rotate(' + (-ang) + ') scale(' + k + ') translate(-30 -42)';
      // right glove (behind), leaning right; left glove (in front) with a dark keyline so the cross reads
      var s = '<g transform="translate(' + xr + ' ' + yr + ') rotate(' + ang + ') scale(' + k + ') translate(-30 -42)"><g transform="translate(62 0) scale(-1 1)">' + gl + '</g></g>' +
        '<g transform="' + lt + '">' + halo + gl + '</g>' +
        // banner
        '<path d="M8 62h84l-7 15 7 15H8l7-15z" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="1.6" stroke-linejoin="round"/>' +
        '<path d="M8 62 2 57v36l6-5zM92 62l6-5v36l-6-5z" fill="' + c.Sd + '"/>' +
        (c.det ? '<path d="M12 65.5h76M12 88.5h76" stroke="' + c.Sd + '" stroke-width="0.9" stroke-dasharray="1.8 1.8" opacity="0.7"/>' : "");
      return s + txt(c, m, 50, 77.5, fitFs(m, [28, 25, 19]), c.pInk, c.pInkE, c.det);
    },
    glove: function (c, m) {
      c = gloveTone(c);
      var tf = 'translate(50 48) scale(1.12) translate(-31 -45)';
      var s = '<g transform="' + tf + '">' +
        // big cuff carrying the monogram (drawn first so the laced wrist stays on top of its outline)
        '<path d="M9 62 H57 C59 62 60 63 60 65 V88 C60 90 59 91 57 91 H9 C7 91 6 90 6 88 V65 C6 63 7 62 9 62 Z" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="' + (GLOVE_STYLE === 'bold' ? 3 : 2.2) + '" stroke-linejoin="round"/>' + '<path d="M6.5 66 H59.5" stroke="' + c.Sd + '" stroke-width="1.3"/>' + V2G.glove(c, GLOVE_STYLE, { cuff: false }) +
        (c.det ? '<path d="M9 69 H57 M9 88 H57" stroke="' + c.P + '" stroke-width="1" stroke-dasharray="1.8 1.6" opacity="0.7"/>' : '') +
        '</g>';
      return s + '<g transform="' + tf + '">' + txt(c, m, 33, 79, fitFs(m, [22, 20, 15]), c.pInk, c.pInkE, c.det) + '</g>';
    },
    mmaglove: function (c, m) {
      c = gloveTone(c);
      var tf = 'rotate(-10 50 50) translate(50 50) scale(0.98) translate(-48 -48)';
      var s = '<g transform="' + tf + '">' + V2M.mma(c, GLOVE_STYLE) +
        '<path d="M20 71 h62 c2 0 3 1 3 3 v19 c0 2 -1 3 -3 3 H20 c-2 0 -3 -1 -3 -3 V74 c0 -2 1 -3 3 -3 z" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="' + (GLOVE_STYLE === 'bold' ? 3 : 2.2) + '" stroke-linejoin="round"/>' +
        (c.det ? '<path d="M21 74.5 v15 M81 74.5 v15" stroke="' + c.P + '" stroke-width="1.3" stroke-dasharray="1.5 1.6" opacity="0.8"/>' : '') +
        '</g>';
      var fp = fitFs(m, [22, 20, 15]);
      return s + '<g transform="' + tf + '">' + txt(c, m, 51, 83.5, fp, c.pInk, c.pInkE, c.det) + '</g>';
    },
    cage: function (c, m) {
      var oct = "M30 4h40l26 26v40L70 96H30L4 70V30z";
      var inner = "M33 11h34l22 22v34L67 89H33L11 67V33z";
      var uid = c.body.slice(5, -2);
      var s = '<defs><clipPath id="' + uid + 'k"><path d="' + oct + '"/></clipPath></defs>' +
        '<path d="' + oct + '" fill="' + c.Pd + '" stroke="' + c.metal + '" stroke-width="3" stroke-linejoin="round"/>';
      // fence mesh
      var mesh = "";
      for (var i = -100; i <= 200; i += 9) { mesh += "M" + i + " 0l100 100M" + (i + 100) + " 0l-100 100"; }
      s += '<g clip-path="url(#' + uid + 'k)"><path d="' + mesh + '" stroke="' + c.S + '" stroke-width="' + (c.det ? 1.1 : 1.8) + '" opacity="' + (c.det ? 0.55 : 0.45) + '" fill="none"/></g>';
      // padded frame rails
      s += '<path d="' + oct + '" fill="none" stroke="' + c.body + '" stroke-width="9" stroke-linejoin="round"/>' +
        '<path d="' + oct + '" fill="none" stroke="' + c.metal + '" stroke-width="2.4" stroke-linejoin="round"/>' +
        '<path d="' + inner + '" fill="none" stroke="' + c.metal + '" stroke-width="1.6" stroke-linejoin="round" opacity="0.9"/>';
      if (c.det) s += '<path d="' + oct + '" fill="none" stroke="' + c.S + '" stroke-width="0.9" stroke-dasharray="1.6 2" stroke-linejoin="round" transform="translate(2.2 2.2) scale(0.956)" opacity="0.7"/>';
      // padded posts at the 8 corners
      [[30, 4], [70, 4], [96, 30], [96, 70], [70, 96], [30, 96], [4, 70], [4, 30]].forEach(function (p) {
        s += '<circle cx="' + p[0] + '" cy="' + p[1] + '" r="5.2" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="1.8"/>';
      });
      // letter plate
      s += '<circle cx="50" cy="50" r="27" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="3"/>' +
        '<circle cx="50" cy="50" r="22.5" fill="none" stroke="' + c.S + '" stroke-width="1.3" opacity="0.75"/>';
      return s + txt(c, m, 50, 51, fitFs(m, [32, 28, 21]), c.ink, c.inkE, c.det);
    },
    ring: function (c, m) {
      var post = function (x, top, bot, w) {
        return '<path d="M' + (x - w / 2) + ' ' + top + 'h' + w + 'V' + bot + 'h-' + w + 'z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="1.8" stroke-linejoin="round"/>' +
          '<path d="M' + (x - w / 2 - 1) + ' ' + (top - 3) + 'h' + (w + 2) + 'v3h-' + (w + 2) + 'z" fill="' + c.metal + '"/>';
      };
      var pad = function (x, y, w, h) { return '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="1.6" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="0.9"/>'; };
      var s = '' +
        // back posts
        post(27, 12, 50, 5) + post(73, 12, 50, 5) +
        // canvas (perspective)
        '<path d="M27 36h46l17 26H10z" fill="' + c.Pl + '" fill-opacity="0.35" stroke="' + c.metal + '" stroke-width="1.4" stroke-linejoin="round"/>' +
        '<path d="M27 36h46l17 26H10z" fill="' + c.body + '" fill-opacity="0.55"/>';
      // ropes: back rope, side ropes, front ropes (three levels)
      var rope = function (d, w) { return '<path d="' + d + '" fill="none" stroke="' + c.metal + '" stroke-width="' + (w + 1.6) + '" stroke-linecap="round"/><path d="' + d + '" fill="none" stroke="' + c.S + '" stroke-width="' + w + '" stroke-linecap="round"/>'; };
      [16, 23, 30].forEach(function (y, k) {
        var dx = k * 0; 
        s += rope("M27 " + y + "H73", 1.6);
      });
      [16, 23, 30].forEach(function (y) {
        var t = (y - 16) / 14; // interpolate toward front
        s += rope("M27 " + y + "L" + (10 - 0) + " " + (y + 20), 1.6) + rope("M73 " + y + "L90 " + (y + 20), 1.6);
      });
      // front posts
      s += post(9, 28, 66, 7) + post(91, 28, 66, 7);
      // turnbuckle pads on front posts
      s += pad(5.5, 33, 7, 6) + pad(5.5, 40, 7, 6) + pad(5.5, 47, 7, 6) + pad(87.5, 33, 7, 6) + pad(87.5, 40, 7, 6) + pad(87.5, 47, 7, 6);
      s += pad(24.5, 14, 5, 4.5) + pad(24.5, 21, 5, 4.5) + pad(24.5, 28, 5, 4.5) + pad(70.5, 14, 5, 4.5) + pad(70.5, 21, 5, 4.5) + pad(70.5, 28, 5, 4.5);
      // front ropes across
      [36, 43, 50].forEach(function (y) { s += rope("M9 " + y + "H91", 2); });
      // apron with letters
      s += '<path d="M4 62h92v32c0 2-1 3-3 3H7c-2 0-3-1-3-3z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.6" stroke-linejoin="round"/>' +
        '<path d="M4 62h92v5H4z" fill="' + c.S + '"/>' +
        '<rect x="14" y="70" width="72" height="23" rx="3" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="1.2"/>' +
        (c.det ? '<path d="M7 94.5h86" stroke="' + c.S + '" stroke-width="1" stroke-dasharray="2 2" opacity="0.6"/>' : "");
      return s + txt(c, m, 50, 82, fitFs(m, [24, 22, 17]), c.pInk, c.pInkE, c.det);
    },
    heavybag: function (c, m) {
      var link = function (x, y, ry) { return '<ellipse cx="' + x + '" cy="' + y + '" rx="3" ry="' + ry + '" fill="none" stroke="' + c.metal + '" stroke-width="1.8"/>'; };
      var s = '' +
        // chain
        '<circle cx="50" cy="3" r="2.6" fill="none" stroke="' + c.metal + '" stroke-width="1.8"/>' +
        link(50, 8.5, 3.4) + link(50, 15, 3.4) +
        // swivel + straps to the bag top
        '<circle cx="50" cy="20" r="2.4" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="1.2"/>' +
        '<path d="M48 21 33 28M52 21l15 7M42 24 36 28M58 24l6 4" stroke="' + c.S + '" stroke-width="2" stroke-linecap="round"/>' +
        // bag body, slightly tilted for dynamism
        '<g transform="rotate(6 50 60)">' +
        '<path d="M29 27h42c3.5 0 6 2.5 6 6v55c0 5.5-4.5 9-10 9H33c-5.5 0-10-3.5-10-9V33c0-3.5 2.5-6 6-6z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="3.2" stroke-linejoin="round"/>' +
        // top and bottom bands
        '<path d="M23.5 33h53v6h-53zM23.5 87h53v4.5c-1.5 3.5-5 5.5-9.5 5.5H33c-4.5 0-8-2-9.5-5.5z" fill="' + c.S + '" opacity="0.92"/>' +
        (c.det ? '<path d="M24 39.8h52M24 86.2h52" stroke="' + c.Sd + '" stroke-width="0.9" stroke-dasharray="1.6 1.6" opacity="0.8"/>' +
          // stitched seams
          '<path d="M35 41v45M65 41v45" stroke="' + c.S + '" stroke-width="1.1" stroke-dasharray="2 1.8" opacity="0.75"/>' +
          '<path d="M31 42c-2 12-2 30 0 42" fill="none" stroke="#ffffff" stroke-opacity="0.25" stroke-width="2.4" stroke-linecap="round"/>' : "") +
        // letter plate
        '<rect x="27" y="48" width="46" height="30" rx="4" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="1.8"/>' +
        txt(c, m, 50, 63.5, fitFs(m, [28, 25, 19]), c.pInk, c.pInkE, c.det) +
        '</g>';
      return s;
    },
    speedbag: function (c, m) {
      var s = '' +
        // platform
        '<path d="M6 4h88v8H6z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.4" stroke-linejoin="round"/>' +
        '<path d="M6 12h88v3H6z" fill="' + c.S + '" opacity="0.9"/>' +
        (c.det ? '<circle cx="11" cy="8" r="1.3" fill="' + c.S + '"/><circle cx="89" cy="8" r="1.3" fill="' + c.S + '"/>' : "") +
        // swivel
        '<path d="M46 15h8v4h-8z" fill="' + c.metal + '"/>' +
        // bag swung to the side
        '<g transform="rotate(16 50 20)">' +
        '<path d="M50 19c11 0 18 11 18 25 0 14-8 25-18 25S32 58 32 44c0-14 7-25 18-25z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="3" stroke-linejoin="round"/>' +
        '<path d="M44 19h12l-2 5h-8z" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="0.8"/>' +
        (c.det ? '<path d="M50 25v42" stroke="' + c.S + '" stroke-width="1" stroke-dasharray="2 1.8" opacity="0.7"/>' +
          '<path d="M40 32c-2.5 5-3.5 11-2.5 17" fill="none" stroke="#ffffff" stroke-opacity="0.3" stroke-width="2.2" stroke-linecap="round"/>' : "") +
        // motion arcs
        (c.det ? '<path d="M24 40c-3 6-3 14 0 20M76 40c3 6 3 14 0 20" fill="none" stroke="' + c.S + '" stroke-width="1.4" stroke-linecap="round" opacity="0.6"/>' : "") +
        '</g>' +
        // banner
        '<path d="M14 72h72l-5 12 5 12H14l5-12z" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="1.6" stroke-linejoin="round"/>' +
        '<path d="M14 72 8 68v32l6-4zM86 72l6-4v32l-6-4z" fill="' + c.Sd + '"/>';
      return s + txt(c, m, 50, 84.5, fitFs(m, [24, 22, 17]), c.pInk, c.pInkE, c.det);
    },
    headgear: function (c, m) {
      var face = "#0c0c11";
      var s = '' +
        // ear cups
        '<path d="M17 40c-7 0-11 6-11 15s4 15 11 15zM83 40c7 0 11 6 11 15s-4 15-11 15z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="3" stroke-linejoin="round"/>' +
        // shell: crown, sides, cheek guards, chin cup
        '<path d="M50 4c17 0 30 10 31 27l1 17c0 9-1 17-3 23-3 12-13 21-29 21S24 83 21 71c-2-6-3-14-3-23l1-17C20 14 33 4 50 4z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="3.2" stroke-linejoin="round"/>' +
        // open face opening
        '<path d="M36 33h28c3 0 5 2 5 5v10c0 11-7 19-19 19s-19-8-19-19V38c0-3 2-5 5-5z" fill="' + face + '" stroke="' + c.metal + '" stroke-width="2.2" stroke-linejoin="round"/>' +
        // padded forehead band with letters
        '<path d="M19.6 15.5C25 8 36.5 4 50 4s25 4 30.4 11.5V29H19.6z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="2.2" stroke-linejoin="round"/>' +
        // chin strap
        '<path d="M31 75c5 6 11 9 19 9s14-3 19-9" fill="none" stroke="' + c.S + '" stroke-width="4.2" stroke-linecap="round"/>';
      if (c.det) s += '<circle cx="13" cy="55" r="4" fill="none" stroke="' + c.S + '" stroke-width="1.6"/><circle cx="87" cy="55" r="4" fill="none" stroke="' + c.S + '" stroke-width="1.6"/>' +
        '<path d="M27 33c-2 10-2 24 1 34M73 33c2 10 2 24-1 34" fill="none" stroke="' + c.S + '" stroke-width="1.3" stroke-dasharray="1.8 1.8" opacity="0.85"/>' +
        '<path d="M22 31.5h56" stroke="' + c.Sd + '" stroke-width="1.2" stroke-dasharray="1.8 1.8" opacity="0.8"/>' +
        '<path d="M50 5v9" stroke="' + c.Sd + '" stroke-width="1.2" stroke-dasharray="1.8 1.8" opacity="0.8"/>';
      return s + txt(c, m, 50, 17, fitFs(m, [22, 20, 15]), c.pInk, c.pInkE, c.det);
    },
    mouthguard: function (c, m) {
      var s = '<g transform="rotate(-6 50 44)">' +
        // U-shaped guard seen from above: outer wall, open at the back (bottom)
        '<path d="M12 70V36C12 16 28 5 50 5s38 11 38 31v34c0 4-3 6-7 6h-8c-4 0-6-2-6-6V40c0-11-7-17-17-17s-17 6-17 17v30c0 4-2 6-6 6h-8c-4 0-7-2-7-6z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="3" stroke-linejoin="round"/>' +
        // bite channel
        '<path d="M20 68V38c0-14 12-23 30-23s30 9 30 23v30" fill="none" stroke="' + c.Pd + '" stroke-width="9" stroke-linecap="round"/>' +
        '<path d="M20 68V38c0-14 12-23 30-23s30 9 30 23v30" fill="none" stroke="' + c.S + '" stroke-width="1.2" stroke-linecap="round" opacity="0.7"/>' +
        // tooth impressions along the front
        (c.det ? '<path d="M28 30v12M36 23v13M44 20.5v13M56 20.5v13M64 23v13M72 30v12" stroke="' + c.S + '" stroke-width="1.3" stroke-linecap="round" opacity="0.85"/>' +
          '<path d="M15 44v22M85 44v22" stroke="#ffffff" stroke-opacity="0.25" stroke-width="2" stroke-linecap="round"/>' : "") +
        '</g>' +
        // letter plate across the bottom
        '<path d="M16 76h68l-4 20H20z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="1.8" stroke-linejoin="round"/>';
      return s + txt(c, m, 50, 86.5, fitFs(m, [22, 21, 16]), c.pInk, c.pInkE, c.det);
    },
    wraps: function (c, m) {
      var s = '' +
        // loose tail of the wrap trailing off to the side
        '<path d="M70 62c10 2 18 8 22 18l-8 4c-3-7-8-11-16-13z" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="1.2" stroke-linejoin="round"/>' +
        // roll (cylinder seen at an angle)
        '<path d="M24 14h40v62c0 6-9 10-20 10s-20-4-20-10z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="3" stroke-linejoin="round"/>' +
        '<ellipse cx="44" cy="14" rx="20" ry="8" fill="' + c.Pl + '" stroke="' + c.metal + '" stroke-width="2.4"/>' +
        '<ellipse cx="44" cy="14" rx="13" ry="5" fill="none" stroke="' + c.S + '" stroke-width="1.3" opacity="0.85"/>' +
        '<ellipse cx="44" cy="14" rx="6" ry="2.3" fill="' + c.Pd + '"/>' +
        // wrap layers
        '<path d="M24 30c6 4 14 6 20 6s14-2 20-6M24 66c6 4 14 6 20 6s14-2 20-6" fill="none" stroke="' + c.S + '" stroke-width="2.2" opacity="0.85"/>' +
        (c.det ? '<path d="M30 20v58" stroke="#ffffff" stroke-opacity="0.22" stroke-width="2.4" stroke-linecap="round"/>' : "") +
        // velcro tab
        '<rect x="56" y="52" width="10" height="12" rx="1.5" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="1"/>' +
        // letter band around the roll
        '<path d="M22 40h44v18H22z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="1.6"/>' +
        '<path d="M22 58c6 3 14 4.5 22 4.5S60 61 66 58" fill="none" stroke="' + c.Sd + '" stroke-width="1" opacity="0.6"/>';
      return s + txt(c, m, 44, 49.5, fitFs(m, [22, 20, 15]), c.pInk, c.pInkE, c.det);
    },
    fist: function (c, m) {
      var s = '<g transform="rotate(-10 50 50)">' +
        // wrist
        '<path d="M32 66h34v10H32z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.6"/>' +
        // fist body
        '<path d="M22 40V25a7 7 0 0 1 14 0v-4a7 7 0 0 1 14 0v2a7 7 0 0 1 14 0v3a6.5 6.5 0 0 1 13 2v22c0 9-4 15-10 18H31c-7-3-11-10-11-19v-5a7 7 0 0 1 2-4z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="3.2" stroke-linejoin="round"/>' +
        // knuckle bumps
        '<path d="M23 25a6.5 6.5 0 0 1 12 0M37 21a6.5 6.5 0 0 1 12 0M51 23a6.5 6.5 0 0 1 12 0M65 26a6 6 0 0 1 11 1" fill="none" stroke="' + c.S + '" stroke-width="1.6" opacity="0.8"/>' +
        (c.det ? '<path d="M36 26v13M50 22v17M64 26v13" stroke="' + c.Pd + '" stroke-width="2" stroke-linecap="round"/>' +
          '<path d="M24 44c6 4 12 5 18 4" fill="none" stroke="' + c.Pd + '" stroke-width="1.8" stroke-linecap="round"/>' +
          '<path d="M40 52c8 3 18 3 26 0" fill="none" stroke="' + c.Pd + '" stroke-width="1.4" opacity="0.6"/>' : "") +
        // thumb wrapped across the front
        '<path d="M20 42c6-5 16-6 24-3l20 5c4 1 5 6 2 9s-8 2-12 0L36 50c-6-1-12 0-16 3z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.4" stroke-linejoin="round"/>' +
        (c.det ? '<path d="M50 43.5c3 1 5 3 5 6" fill="none" stroke="' + c.Pd + '" stroke-width="1.3"/>' : "") +
        '</g>' +
        // wrist plate
        '<path d="M18 74h64l-4 22H22z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="1.8" stroke-linejoin="round"/>';
      return s + txt(c, m, 50, 85.5, fitFs(m, [22, 21, 16]), c.pInk, c.pInkE, c.det);
    },
    corner: function (c, m) {
      var s = '' +
        // backrest posts and padded backrest
        '<path d="M12 14h5v30h-5zM55 14h5v30h-5z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="1.8" stroke-linejoin="round"/>' +
        '<path d="M8 8h56c2 0 3 1 3 3v12c0 2-1 3-3 3H8c-2 0-3-1-3-3V11c0-2 1-3 3-3z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="2.2" stroke-linejoin="round"/>' +
        (c.det ? '<path d="M8 11.5h56M8 22.5h56" stroke="' + c.Sd + '" stroke-width="0.9" stroke-dasharray="1.6 1.6" opacity="0.8"/><path d="M36 8v18" stroke="' + c.Sd + '" stroke-width="1" opacity="0.6"/>' : "") +
        // towel draped over the backrest
        '<path d="M42 6h15v26c0 1.5-1 2.5-2.5 2.5h-2l-1.5-2.5-1.5 2.5h-2l-1.5-2.5-1.5 2.5H42z" fill="#f4f4f5" fill-opacity="0.92" stroke="' + c.Sd + '" stroke-width="1" stroke-linejoin="round"/>' +
        '<path d="M42 12h15M42 27h15" stroke="' + c.S + '" stroke-width="1.6"/>' +
        // seat
        '<path d="M5 42h62c2 0 3 1 3 3v8c0 2-1 3-3 3H5c-2 0-3-1-3-3v-8c0-2 1-3 3-3z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="2.2" stroke-linejoin="round"/>' +
        (c.det ? '<circle cx="14" cy="49" r="1.2" fill="' + c.Sd + '"/><circle cx="58" cy="49" r="1.2" fill="' + c.Sd + '"/><path d="M5 45.5h62" stroke="' + c.Sd + '" stroke-width="0.9" stroke-dasharray="1.6 1.6" opacity="0.7"/>' : "") +
        // legs
        '<path d="M9 56 3 97h9l6-41zM63 56l6 41h-9l-6-41z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.4" stroke-linejoin="round"/>' +
        // cross braces
        '<path d="M11 72h50M14 86h44" stroke="' + c.S + '" stroke-width="3" stroke-linecap="round"/>' +
        // letter plate between the braces
        '<rect x="16" y="74.5" width="40" height="22" rx="2.5" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="1.8"/>' +
        // water bottle on the floor beside the stool
        '<path d="M80 62h8v5h-8z" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="1"/>' +
        '<path d="M77 67h14c1.5 0 2.5 1 2.5 2.5V94c0 1.6-1 2.6-2.5 2.6H77c-1.5 0-2.5-1-2.5-2.6V69.5c0-1.5 1-2.5 2.5-2.5z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.2" stroke-linejoin="round"/>' +
        '<path d="M75 76h18v8H75z" fill="' + c.S + '" opacity="0.9"/>' +
        (c.det ? '<path d="M78.5 70v24" stroke="#ffffff" stroke-opacity="0.3" stroke-width="1.6" stroke-linecap="round"/>' : "");
      return s + txt(c, m, 36, 86, fitFs(m, [22, 20, 15]), c.ink, c.inkE, c.det);
    },
    bell: function (c, m) {
      var s = '' +
        // wall mount bracket
        '<path d="M4 6h12v60H4z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.2" stroke-linejoin="round"/>' +
        (c.det ? '<circle cx="10" cy="12" r="1.8" fill="' + c.S + '"/><circle cx="10" cy="60" r="1.8" fill="' + c.S + '"/>' : "") +
        '<path d="M14 14h34v6H14z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="1.6" stroke-linejoin="round"/>' +
        '<path d="M16 20 30 30" stroke="' + c.metal + '" stroke-width="2.4"/>' +
        // bell crown loop
        '<path d="M48 14a5 5 0 0 1 10 0" fill="none" stroke="' + c.metal + '" stroke-width="2.6"/>' +
        // bell
        '<path d="M53 18c16 0 27 12 28 31l3 15H22l3-15c1-19 12-31 28-31z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="3" stroke-linejoin="round"/>' +
        (c.det ? '<path d="M36 30c-4 5-6 11-6 18" fill="none" stroke="#ffffff" stroke-opacity="0.32" stroke-width="2.6" stroke-linecap="round"/>' +
          '<path d="M28 52h50" stroke="' + c.S + '" stroke-width="1.2" opacity="0.6"/>' : "") +
        // rim
        '<path d="M16 64h74c1.5 0 2.5 1 2.5 2.5v4c0 1.5-1 2.5-2.5 2.5H16c-1.5 0-2.5-1-2.5-2.5v-4c0-1.5 1-2.5 2.5-2.5z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="1.8" stroke-linejoin="round"/>' +
        // clapper
        '<circle cx="53" cy="77" r="3.4" fill="' + c.metal + '"/>' +
        // hammer, angled, striking
        '<g transform="rotate(-35 84 84)">' +
        '<path d="M82 60h4v30h-4z" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="1"/>' +
        '<rect x="75" y="52" width="18" height="10" rx="3" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2"/>' +
        '</g>' +
        (c.det ? '<path d="M90 30c3 3 4 7 3 11M94 24c5 5 6 12 4 18" fill="none" stroke="' + c.S + '" stroke-width="1.5" stroke-linecap="round" opacity="0.7"/>' : "") +
        // letter plate
        '<path d="M24 80h58l-3 17H27z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="1.8" stroke-linejoin="round"/>';
      return s + txt(c, m, 53, 89, fitFs(m, [20, 19, 14.5]), c.pInk, c.pInkE, c.det);
    },
    cup: function (c, m) {
      var s = '' +
        // handles
        '<path d="M26 16H10v10c0 12 7 20 18 21M74 16h16v10c0 12-7 20-18 21" fill="none" stroke="' + c.metal + '" stroke-width="4.5" stroke-linejoin="round"/>' +
        '<path d="M26 16H10v10c0 12 7 20 18 21M74 16h16v10c0 12-7 20-18 21" fill="none" stroke="' + c.S + '" stroke-width="1.6" stroke-linejoin="round" opacity="0.8"/>' +
        // bowl
        '<path d="M22 6h56v24c0 17-12 30-28 30S22 47 22 30z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="3.2" stroke-linejoin="round"/>' +
        // rim lip
        '<path d="M19 4h62v6H19z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="1.8" stroke-linejoin="round"/>' +
        (c.det ? '<path d="M29 14c-1 8 0 18 3 25" fill="none" stroke="#ffffff" stroke-opacity="0.3" stroke-width="2.6" stroke-linecap="round"/>' +
          '<path d="M26 50c6 6 14 9 24 9s18-3 24-9" fill="none" stroke="' + c.S + '" stroke-width="1.4" opacity="0.7"/>' : "") +
        // stem with knob
        '<path d="M44 59h12v6H44z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="1.8"/>' +
        '<ellipse cx="50" cy="67" rx="8" ry="3" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="1.4"/>' +
        '<path d="M45 69h10v5H45z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="1.6"/>' +
        // stepped base
        '<path d="M32 74h36v6H32z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2" stroke-linejoin="round"/>' +
        '<path d="M22 80h56v16H22z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="2" stroke-linejoin="round"/>' +
        (c.det ? '<circle cx="27" cy="88" r="1.6" fill="' + c.metal + '"/><circle cx="73" cy="88" r="1.6" fill="' + c.metal + '"/>' : "");
      return s + txt(c, m, 50, 32, fitFs(m, [28, 25, 18]), c.ink, c.inkE, c.det) + txt(c, "★", 50, 88.5, 11, c.pInk, c.pInkE, false);
    },
    laurel: function (c, m) {
      var leaf = function (x, y, r, k) {
        k = k || 1;
        return '<g transform="translate(' + x + ' ' + y + ') rotate(' + r + ') scale(' + k + ')"><path d="M-7 0C-4-4.2 3-4.6 8 0 3 4.6-4 4.2-7 0z" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="0.8" stroke-linejoin="round"/>' +
          (c.det ? '<path d="M-5.5 0H6" stroke="' + c.Sd + '" stroke-width="0.7" opacity="0.75"/>' : "") + '</g>';
      };
      var s = '' +
        // ribbon tails
        '<path d="M41 70 31 98l9-5 6 5 4-22zM59 70l10 28-9-5-6 5-4-22z" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="1.2" stroke-linejoin="round"/>' +
        (c.det ? '<path d="M39 78 34 92M61 78l5 14" stroke="' + c.Sd + '" stroke-width="0.9" opacity="0.7"/>' : "") +
        // medal disc
        '<circle cx="50" cy="44" r="35" fill="' + c.metal + '"/>' +
        '<circle cx="50" cy="44" r="31.5" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.2"/>' +
        '<circle cx="50" cy="44" r="26.5" fill="none" stroke="' + c.S + '" stroke-width="1.3" opacity="0.75"/>' +
        (c.det ? '<circle cx="50" cy="44" r="33.2" fill="none" stroke="' + c.Sd + '" stroke-width="0.7" stroke-dasharray="1 1.6" opacity="0.6"/>' : "");
      // laurel branches: stems curving up the sides, leaves angled along the tangent, tips up
      var cx = 50, cy = 44, R = 38.5;
      s += '<path d="M40 79C22 72 12 56 14 38c1-10 6-19 13-26M60 79c18-7 28-23 26-41-1-10-6-19-13-26" fill="none" stroke="' + c.Sd + '" stroke-width="1.6"/>';
      var angs = [118, 140, 162, 184, 206, 228, 248];
      angs.forEach(function (deg, i) {
        var a = deg * Math.PI / 180;
        var x = cx + R * Math.cos(a), y = cy + R * Math.sin(a);
        // leaf points upward along the branch: tangent direction (decreasing angle side)
        var tang = deg - 90 - 28;
        var k = i === 6 ? 0.8 : 1;
        s += leaf(+x.toFixed(1), +y.toFixed(1), +tang.toFixed(1), k);
        var xr = cx - R * Math.cos(a);
        s += leaf(+xr.toFixed(1), +y.toFixed(1), +(180 - tang).toFixed(1), k);
      });
      if (c.det) s += '<circle cx="42" cy="75" r="1.7" fill="' + c.S + '"/><circle cx="58" cy="75" r="1.7" fill="' + c.S + '"/>';
      s += '<circle cx="50" cy="79" r="4" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="1.4"/>';
      return s + txt(c, m, 50, 45, fitFs(m, [32, 28, 21]), c.ink, c.inkE, c.det);
    },
    gloveshield: function (c, m) {
      var lace = c.det ? '<path d="M11 29.5h10M11 31.6h10M12.5 29l7 3.2M19.5 29l-7 3.2" stroke="' + c.S + '" stroke-width="0.9" stroke-linecap="round"/>' : "";
      var gl = function (fill) {
        return '<path d="M9 3h9c5 0 9 4 9 9v6c0 3-1.6 5.4-4 6.6V28H9v-3.2C5.6 23.4 3.5 20.4 3.5 17v-4.2L1 14.4C0 12 1 8.8 3.4 7.7l2-1C6.2 4.4 7.4 3 9 3z" fill="' + fill + '" stroke="' + c.metal + '" stroke-width="2.2" stroke-linejoin="round"/>' +
          (c.det ? '<path d="M6.5 8.4c-1.4 1.8-1.5 5-.6 7.2" fill="none" stroke="' + c.S + '" stroke-width="1.4" stroke-linecap="round" opacity="0.8"/>' : "") +
          '<rect x="7" y="28" width="18" height="7.2" rx="1.4" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="1"/>' + lace;
      };
      var riv = function (x, y) { return '<circle cx="' + x + '" cy="' + y + '" r="1.8" fill="' + c.metal + '" stroke="' + c.Sd + '" stroke-width="0.5"/>'; };
      var s = '<g transform="translate(19 28) rotate(-50) scale(1.3) translate(-15 -18)">' + gl(c.body) + "</g>" +
        '<g transform="translate(81 28) rotate(50) scale(1.3) translate(-15 -18)">' + gl(c.body) + "</g>" +
        '<path d="M50 16 89 27v27c0 21-16 35-39 42C27 89 11 75 11 54V27z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="3.4" stroke-linejoin="round"/>' +
        '<path d="M50 22.5 82.8 31.5V54c0 16.8-12.6 28.4-32.8 34.6C29.8 82.4 17.2 70.8 17.2 54V31.5z" fill="none" stroke="' + c.S + '" stroke-width="1.6" opacity="0.8"/>' +
        (c.det ? riv(50, 22) + riv(20, 31) + riv(80, 31) + riv(18, 52) + riv(82, 52) + riv(27, 72) + riv(73, 72) + riv(50, 86) : "") +
        (c.det ? '<path d="M50 27v56" stroke="' + c.S + '" stroke-width="1" opacity="0.35"/>' : "");
      return s + txt(c, m, 50, 54, fitFs(m, [32, 28, 21]), c.ink, c.inkE, c.det);
    },
    ticket: function (c, m) {
      var s = '<g transform="rotate(-10 50 50)">' +
        '<path d="M4 20h92v22a8 8 0 0 0 0 16v22H4V58a8 8 0 0 0 0-16z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="3" stroke-linejoin="round"/>' +
        (c.det ? '<path d="M8 24h84M8 76h84" stroke="' + c.S + '" stroke-width="0.9" stroke-dasharray="1.8 1.8" opacity="0.6"/>' : "") +
        // stub
        '<path d="M25 20v60" stroke="' + c.S + '" stroke-width="1.8" stroke-dasharray="3 2.6"/>' +
        '<path d="M8 32h13v36H8z" fill="' + c.S + '" opacity="0.0"/>' +
        '<g transform="rotate(-90 14.5 50)">' + txt(c, "ADMIT", 14.5, 50, 9, c.ink, c.inkE, false) + '</g>' +
        // header band
        '<path d="M30 25h62v9H30z" fill="' + c.S + '"/>' +
        txt(c, "FIGHT NIGHT", 61, 29.7, 8.5, c.pInk, c.pInkE, false) +
        // barcode lines
        (c.det ? '<path d="M32 68v7M35 68v7M37 68v7M41 68v7M43 68v7M47 68v7M50 68v7M52 68v7M56 68v7M59 68v7M62 68v7M66 68v7M69 68v7M73 68v7M76 68v7M80 68v7M83 68v7M87 68v7" stroke="' + c.S + '" stroke-width="1.1" opacity="0.8"/>' : "") +
        txt(c, m, 61, 51, fitFs(m, [30, 27, 20]), c.ink, c.inkE, c.det) +
        '</g>';
      return s;
    },
    boutcard: function (c, m) {
      var s = '' +
        // back card, tilted
        '<g transform="rotate(8 50 50)"><path d="M12 8h76v84H12z" fill="' + c.Pd + '" stroke="' + c.metal + '" stroke-width="2.4" stroke-linejoin="round"/></g>' +
        // front poster
        '<g transform="rotate(-4 50 50)">' +
        '<path d="M10 6h80v88H10z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="3" stroke-linejoin="round"/>' +
        '<path d="M10 6h80v16H10z" fill="' + c.S + '"/>' +
        txt(c, "MAIN EVENT", 50, 14.3, 11, c.pInk, c.pInkE, false) +
        '<path d="M15 27h70v56H15z" fill="none" stroke="' + c.S + '" stroke-width="1.2" opacity="0.6"/>' +
        // two fighter silhouettes facing off
        '<g opacity="0.55" fill="' + c.S + '">' +
        '<circle cx="25" cy="40" r="4"/><path d="M19 46h12l2 14h-4l-1 22h-6l-1-22h-4z"/>' +
        '<circle cx="75" cy="40" r="4"/><path d="M69 46h12l2 14h-4l-1 22h-6l-1-22h-4z"/>' +
        '</g>' +
        '<path d="M18 87h64" stroke="' + c.S + '" stroke-width="2.2"/>' +
        txt(c, m, 50, 58, fitFs(m, [32, 29, 21]), c.ink, c.inkE, c.det) +
        '</g>';
      return s;
    },
    burst: function (c, m) {
      var pts = [], N = 14;
      for (var k = 0; k < N * 2; k++) { var r = k % 2 ? 35 : 49, a = (Math.PI * k) / N - Math.PI / 2; pts.push((50 + r * Math.cos(a)).toFixed(1) + " " + (50 + r * Math.sin(a)).toFixed(1)); }
      var inner = [], M = 14;
      for (var q = 0; q < M * 2; q++) { var r2 = q % 2 ? 29 : 39, a2 = (Math.PI * q) / M - Math.PI / 2 + 0.1; inner.push((50 + r2 * Math.cos(a2)).toFixed(1) + " " + (50 + r2 * Math.sin(a2)).toFixed(1)); }
      var s = '' +
        // speed lines
        (c.det ? '<path d="M50 50 4 8M50 50 96 8M50 50 4 92M50 50 96 92" stroke="' + c.S + '" stroke-width="0" />' : "") +
        '<path d="M' + pts.join("L") + 'z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="2.4" stroke-linejoin="round"/>' +
        '<g transform="rotate(12 50 50)"><path d="M' + inner.join("L") + 'z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.2" stroke-linejoin="round"/></g>' +
        '<circle cx="50" cy="50" r="26" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.6"/>' +
        '<circle cx="50" cy="50" r="22" fill="none" stroke="' + c.S + '" stroke-width="1.3" opacity="0.75"/>' +
        (c.det ? '<path d="M36 36c-3 3-5 7-5 11" fill="none" stroke="#ffffff" stroke-opacity="0.3" stroke-width="2.2" stroke-linecap="round"/>' : "");
      return s + txt(c, m, 50, 51, fitFs(m, [32, 28, 21]), c.ink, c.inkE, c.det);
    },
    rope: function (c, m) {
      var ropePath = "M26 47C1 42 3 10 27 6c15-2 31-2 46 0 24 4 26 36 1 41";
      var handle = function (d) {
        return '<path d="' + d + '" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="2.2" stroke-linejoin="round"/>';
      };
      var s = '' +
        (c.det ? '<path d="M30 42C9 37 11 14 30 11c13-1.6 27-1.6 40 0 19 3 21 26 0 31" fill="none" stroke="' + c.S + '" stroke-width="1.3" stroke-dasharray="2 3" opacity="0.5"/>' : "") +
        // crossed handles behind everything
        handle("M22 43 30.5 47 64 99 55 99.5z") + handle("M78 43 69.5 47 36 99 45 99.5z") +
        (c.det ? '<path d="M42 78 51 88M45 82 54 92M58 78 49 88M55 82 46 92" stroke="' + c.Sd + '" stroke-width="1.3" opacity="0.85"/>' : "") +
        // rope swoop in front of the handle tips
        '<path d="' + ropePath + '" fill="none" stroke="' + c.metal + '" stroke-width="7" stroke-linecap="round"/>' +
        '<path d="' + ropePath + '" fill="none" stroke="' + c.body + '" stroke-width="3.2" stroke-linecap="round"/>' +
        (c.det ? '<path d="M21 43C5 37 7 13 28 8M79 43c16-6 14-30-7-35" fill="none" stroke="' + c.S + '" stroke-width="1" stroke-dasharray="1.2 2.4" opacity="0.85"/>' : "") +
        // banner for letters across the handles
        '<path d="M13 56h74l-5 8 5 8H13l5-8z" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="1.6" stroke-linejoin="round"/>' +
        '<path d="M13 56 7 52v24l6-4zM87 56l6-4v24l-6-4z" fill="' + c.Sd + '"/>' +
        // handle grip ends crossing below the banner
        '<path d="M40.5 73 55 99.5 64 99 49 72z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="2" stroke-linejoin="round"/>' +
        '<path d="M59.5 73 45 99.5 36 99 51 72z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="2" stroke-linejoin="round"/>' +
        (c.det ? '<path d="M44 80 52 90M47 85 55 94M56 80 48 90M53 85 45 94" stroke="' + c.Sd + '" stroke-width="1.2" opacity="0.85"/>' : "");
      return s + txt(c, m, 50, 64.5, fitFs(m, [26, 24, 18]), c.pInk, c.pInkE, c.det);
    },
    spartan: function (c, m) {
      var s = '' +
        // horsehair crest: rises from the crown and sweeps back to the right, tapering to a tail
        '<path d="M33 36C28 24 30 12 40 5c8-5 20-5 28-1 8 4 16 8 24 9-6 4-12 5-18 5 5 3 9 6 11 10-8-2-15-2-21 0 4 2 6 4 7 7-9-2-18-1-25 3-4 2-7 5-9 8-2-3-3-6-4-10z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="2" stroke-linejoin="round"/>' +
        (c.det ? '<path d="M38 32c-2-8 1-16 7-22M46 30c0-9 4-17 11-22M55 28c3-8 9-14 17-17M64 26c6-4 13-6 20-6" fill="none" stroke="' + c.Sd + '" stroke-width="1.1" opacity="0.8"/>' : "") +
        // crest base ridge
        '<path d="M25 37c4-6 14-9 25-9s21 3 25 9l-4 4c-4-4-12-6-21-6s-17 2-21 6z" fill="' + c.metal + '"/>' +
        // helmet dome + cheek guards + nose
        '<path d="M50 29c16 0 27 11 28 27l1 19-12 5 1-20-7-3v14l-6 2-1-12h-8l-1 12-6-2v-14l-7 3 1 20-12-5 1-20c1-16 12-27 28-27z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.8" stroke-linejoin="round"/>' +
        // brow ridges
        '<path d="M27 45c6-4 14-4 19-1M73 45c-6-4-14-4-19-1" fill="none" stroke="' + c.S + '" stroke-width="3" stroke-linecap="round"/>' +
        // eye slits
        '<path d="M29 49c5-1 11 0 15 2l-3 3c-4-1-8-2-12-1zM71 49c-5-1-11 0-15 2l3 3c4-1 8-2 12-1z" fill="#0c0c11"/>' +
        // nose guard
        '<path d="M50 36v27" stroke="' + c.S + '" stroke-width="3.2" stroke-linecap="round"/>' +
        (c.det ? '<path d="M34 34c4-3 9-4 13-4" fill="none" stroke="#ffffff" stroke-opacity="0.3" stroke-width="2.2" stroke-linecap="round"/>' +
          '<path d="M26 57v14M74 57v14" stroke="' + c.S + '" stroke-width="1" stroke-dasharray="1.6 1.6" opacity="0.6"/>' : "") +
        // letter plate
        '<path d="M16 76h68l-5 21H21z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="1.8" stroke-linejoin="round"/>';
      return s + txt(c, m, 50, 87, fitFs(m, [23, 21, 16]), c.pInk, c.pInkE, c.det);
    },
    lion: function (c, m) {
      var mane = "", N = 18;
      for (var k = 0; k < N; k++) { var a = (Math.PI * 2 * k) / N - Math.PI / 2; var a2 = a + Math.PI / N; mane += "M" + (50 + 30 * Math.cos(a - 0.18)).toFixed(1) + " " + (42 + 30 * Math.sin(a - 0.18)).toFixed(1) + "L" + (50 + 46 * Math.cos(a)).toFixed(1) + " " + (42 + 46 * Math.sin(a)).toFixed(1) + "L" + (50 + 33 * Math.cos(a2)).toFixed(1) + " " + (42 + 33 * Math.sin(a2)).toFixed(1) + "L" + (50 + 41 * Math.cos(a2 + 0.1)).toFixed(1) + " " + (42 + 41 * Math.sin(a2 + 0.1)).toFixed(1) + "L" + (50 + 30 * Math.cos(a + 0.36)).toFixed(1) + " " + (42 + 30 * Math.sin(a + 0.36)).toFixed(1) + "z"; }
      var s = '<path d="' + mane + '" fill="' + c.S + '" stroke="' + c.Sd + '" stroke-width="1" stroke-linejoin="round"/>' +
        '<circle cx="50" cy="42" r="32" fill="' + c.Sd + '"/>' +
        '<circle cx="50" cy="42" r="29" fill="' + c.S + '"/>' +
        (c.det ? '<path d="M24 30c-2 6-2 14 0 20M76 30c2 6 2 14 0 20M36 16c6-3 22-3 28 0M34 68c5 4 27 4 32 0" fill="none" stroke="' + c.Sd + '" stroke-width="1.1" opacity="0.7"/>' : "") +
        // ears
        '<path d="M28 24 23 9l16 9zM72 24l5-15-16 9z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2" stroke-linejoin="round"/>' +
        '<path d="M29 21 27 14l7 4zM71 21l2-7-7 4z" fill="' + c.Sd + '"/>' +
        // face
        '<path d="M50 15c14 0 24 10 24 24 0 6-2 10-4 14-2 8-10 15-20 15s-18-7-20-15c-2-4-4-8-4-14 0-14 10-24 24-24z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.6" stroke-linejoin="round"/>' +
        // heavy fierce brows, angled down to the nose
        '<path d="M32 32c5 0 10 3 13 6M68 32c-5 0-10 3-13 6" stroke="' + c.Pd + '" stroke-width="3.4" stroke-linecap="round"/>' +
        // narrowed glaring eyes
        '<path d="M34.5 40.5c3-1.5 7-.5 9.5 1.8-3 1.6-6.5 1.2-9.5-1.8zM65.5 40.5c-3-1.5-7-.5-9.5 1.8 3 1.6 6.5 1.2 9.5-1.8z" fill="' + c.S + '" stroke="' + c.Pd + '" stroke-width="0.7"/>' +
        '<ellipse cx="40" cy="41.5" rx="1.1" ry="1.5" fill="#0c0c11"/><ellipse cx="60" cy="41.5" rx="1.1" ry="1.5" fill="#0c0c11"/>' +
        // muzzle
        '<path d="M39 52c3-3 19-3 22 0 1 6-4 10-11 10s-12-4-11-10z" fill="' + c.Pl + '" fill-opacity="0.4"/>' +
        '<path d="M44.5 50h11l-5.5 5.5z" fill="' + c.Pd + '"/>' +
        '<path d="M50 55.5v2.5" stroke="' + c.Pd + '" stroke-width="1.4"/>' +
        // roar: open mouth with fangs
        '<path d="M42 59c2 1.5 5 2.2 8 2.2s6-.7 8-2.2c-.5 5-4 8-8 8s-7.5-3-8-8z" fill="#0c0c11" fill-opacity="0.8"/>' +
        '<path d="M43.5 59.6 45 64.5l1.8-4.2zM56.5 59.6 55 64.5l-1.8-4.2z" fill="#ffffff" stroke="' + c.Pd + '" stroke-width="0.5"/>' +
        (c.det ? '<path d="M36 56h-6M36 58.5l-6 1.5M64 56h6M64 58.5l6 1.5" stroke="' + c.S + '" stroke-width="0.8" opacity="0.8"/>' : "") +
        // banner
        '<path d="M14 74h72l-5 23H19z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="1.8" stroke-linejoin="round"/>';
      return s + txt(c, m, 50, 86, fitFs(m, [25, 23, 17]), c.pInk, c.pInkE, c.det);
    },
    wolf: function (c, m) {
      var s = '' +
        // ears, tall and pointed, slightly angled out
        '<path d="M17 30 14 2l24 15zM83 30 86 2 62 17z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.8" stroke-linejoin="round"/>' +
        '<path d="M20 25 18.5 9l13 9zM80 25l1.5-16-13 9z" fill="' + c.S + '"/>' +
        // head with cheek fur spikes
        '<path d="M50 14c12 0 21 5 26 13l10 1-6 6 8 5-8 4 5 7-9 2-2 7-8-1c-3 8-9 13-16 13s-13-5-16-13l-8 1-2-7-9-2 5-7-8-4 8-5-6-6 10-1c5-8 14-13 26-13z" fill="' + c.body + '" stroke="' + c.metal + '" stroke-width="2.8" stroke-linejoin="round"/>' +
        // forehead fur lines
        (c.det ? '<path d="M42 20 45 29M58 20l-3 9M50 18v10" stroke="' + c.Pd + '" stroke-width="1.2" stroke-linecap="round" opacity="0.7"/>' +
          '<path d="M22 40 30 42M20 48l8-1M78 40l-8 2M80 48l-8-1" stroke="' + c.S + '" stroke-width="1" opacity="0.7"/>' : "") +
        // fierce brows, angled down toward the nose
        '<path d="M27 33c6 0 12 3 16 7M73 33c-6 0-12 3-16 7" stroke="' + c.Pd + '" stroke-width="3.2" stroke-linecap="round"/>' +
        // narrow, slanted eyes
        '<path d="M30 41c4-1.5 8-.5 11 2-3.5 1.5-7.5 1-11-2zM70 41c-4-1.5-8-.5-11 2 3.5 1.5 7.5 1 11-2z" fill="' + c.S + '" stroke="' + c.Pd + '" stroke-width="0.7"/>' +
        '<ellipse cx="36.5" cy="42.3" rx="1.1" ry="1.6" fill="#0c0c11"/><ellipse cx="63.5" cy="42.3" rx="1.1" ry="1.6" fill="#0c0c11"/>' +
        // long muzzle
        '<path d="M38 50c3-4 21-4 24 0 2 5 1 12-4 16-2 2-5 3-8 3s-6-1-8-3c-5-4-6-11-4-16z" fill="' + c.Pl + '" fill-opacity="0.32"/>' +
        '<path d="M43 49h14l-7 6.5z" fill="#0c0c11" fill-opacity="0.8"/>' +
        '<path d="M50 55.5v4" stroke="' + c.Pd + '" stroke-width="1.5"/>' +
        // snarl, open mouth with fangs
        '<path d="M40 61c3 3 6 4.5 10 4.5s7-1.5 10-4.5c-1 5-5 8-10 8s-9-3-10-8z" fill="#0c0c11" fill-opacity="0.75"/>' +
        '<path d="M42.5 61.5 44.5 67l2-4.6zM57.5 61.5 55.5 67l-2-4.6z" fill="#ffffff" stroke="' + c.Pd + '" stroke-width="0.5"/>' +
        // banner
        '<path d="M14 74h72l-5 23H19z" fill="' + c.S + '" stroke="' + c.metal + '" stroke-width="1.8" stroke-linejoin="round"/>';
      return s + txt(c, m, 50, 86, fitFs(m, [25, 23, 17]), c.pInk, c.pInkE, c.det);
    },
  };
  function designSvg(L, o) {
    o = o || {};
    var size = o.size || 40, det = !o.mini && size >= 28;
    var mini = !!o.mini || size < 28;
    var ring = contrast(L.p, L.s) >= 1.4 ? L.s : textOn(L.p);
    var ink = inkOn(L.p, L.s), inkE = contrast(ink, "#000000") > contrast(ink, "#ffffff") ? "#000000" : "#ffffff";
    var pInk = contrast(L.s, L.p) >= 3 ? L.p : textOn(L.s), pInkE = contrast(pInk, "#000000") > contrast(pInk, "#ffffff") ? "#000000" : "#ffffff";
    var uid = "dyd" + (++crestSeq);
    var c = { P: L.p, S: L.s, det: det, mini: mini, ink: ink, inkE: inkE, pInk: pInk, pInkE: pInkE, Pd: darken(L.p, 0.35), Pl: lighten(L.p, 0.25), Sd: darken(L.s, 0.35), Sl: lighten(L.s, 0.3),
      body: "url(#" + uid + "b)", metal: "url(#" + uid + "r)" };
    var defs = '<linearGradient id="' + uid + 'b" x1="0" y1="0" x2="0.3" y2="1"><stop offset="0" stop-color="' + lighten(L.p, det ? 0.22 : 0.14) + '"/><stop offset="0.5" stop-color="' + L.p + '"/><stop offset="1" stop-color="' + darken(L.p, 0.3) + '"/></linearGradient>' +
      '<linearGradient id="' + uid + 'r" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="' + lighten(ring, 0.55) + '"/><stop offset="0.35" stop-color="' + ring + '"/><stop offset="0.6" stop-color="' + darken(ring, 0.35) + '"/><stop offset="0.85" stop-color="' + lighten(ring, 0.3) + '"/><stop offset="1" stop-color="' + darken(ring, 0.15) + '"/></linearGradient>';
    return '<svg class="dy-crest dy-crest-design' + (o.cls ? " " + o.cls : "") + '" viewBox="0 0 100 100" width="' + size + '" height="' + size + '" role="img" aria-label="' + xmlEsc(o.title || "Gym logo") + '" focusable="false"><defs>' + defs + "</defs>" +
      DESIGN_ART[L.sh](c, L.m) + "</svg>";
  }
  function crestSvg(look, o) {
    o = o || {};
    var DL = normLook(look);
    if (DL && isCrestDesign(DL.sh)) return designSvg(DL, o);
    var L = normLook(look) || defaultLook("Gym"), d = SHAPE_PATHS[L.sh], fit = SHAPE_FIT[L.sh], ink = inkOn(L.p, L.s), size = o.size || 40;
    var ring = contrast(L.p, L.s) >= 1.4 ? L.s : textOn(L.p);
    var icon = L.i && !o.mini && ICON_ART[L.i] ? L.i : null;
    var n = Math.max(1, Math.min(3, L.m.length)), fs = fit.f[n - 1], ty = fit.y;
    var detail = !o.mini && size >= 30; // fine bevels, gradients' highlight and icon detail lines only when big enough
    var uid = "dyp" + (++crestSeq);
    var defs = '<linearGradient id="' + uid + 'b" x1="0" y1="0" x2="0.35" y2="1"><stop offset="0" stop-color="' + lighten(L.p, detail ? 0.22 : 0.14) + '"/><stop offset="0.5" stop-color="' + L.p + '"/><stop offset="1" stop-color="' + darken(L.p, 0.28) + '"/></linearGradient>' +
      '<linearGradient id="' + uid + 'r" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="' + lighten(ring, 0.55) + '"/><stop offset="0.35" stop-color="' + ring + '"/><stop offset="0.6" stop-color="' + darken(ring, 0.35) + '"/><stop offset="0.85" stop-color="' + lighten(ring, 0.3) + '"/><stop offset="1" stop-color="' + darken(ring, 0.15) + '"/></linearGradient>';
    if (detail) defs += '<linearGradient id="' + uid + 'h" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff" stop-opacity="0.38"/><stop offset="0.45" stop-color="#ffffff" stop-opacity="0.06"/><stop offset="1" stop-color="#ffffff" stop-opacity="0"/></linearGradient>' +
      '<clipPath id="' + uid + 'c"><path d="' + d + '" transform="translate(4 4) scale(0.92)"/></clipPath>';
    var body = '<path d="' + d + '" fill="url(#' + uid + 'b)" stroke="url(#' + uid + 'r)" stroke-width="6" stroke-linejoin="round"/>';
    if (detail) body += '<g clip-path="url(#' + uid + 'c)"><ellipse cx="50" cy="8" rx="46" ry="30" fill="url(#' + uid + 'h)"/></g>' +
      '<path d="' + d + '" fill="none" stroke="#000000" stroke-opacity="0.28" stroke-width="1.6" stroke-linejoin="round" transform="translate(3.2 3.6) scale(0.93)"/>';
    var g = "";
    var inkEdge = contrast(ink, "#000000") > contrast(ink, "#ffffff") ? "#000000" : "#ffffff";
    if (icon) {
      var is = L.sh === "diamond" ? 26 : L.sh === "belt" ? 24 : L.sh === "star" ? 24 : 30, iy = L.sh === "belt" ? 20 : L.sh === "diamond" ? 19 : L.sh === "star" ? 23 : 14;
      var k = is / 24, tx = 50 - is / 2;
      if (detail) g += '<g transform="translate(' + tx + " " + (iy + 1.1) + ") scale(" + k + ')" opacity="0.45">' + artInner(icon, inkEdge, false, null) + "</g>";
      g += '<g transform="translate(' + tx + " " + iy + ") scale(" + k + ')">' + artInner(icon, ink, detail, null) + "</g>";
      fs = Math.round(fs * fit.k * (n === 3 ? 0.92 : 1)); ty = iy + is + fs * 0.42 + 1;
    }
    var tAttr = 'x="50" y="' + ty + '" text-anchor="middle" dominant-baseline="central" font-family="\'Bebas Neue\',Impact,\'Arial Narrow\',sans-serif" font-weight="700" font-size="' + fs + '" letter-spacing="' + (n === 3 ? 0 : 1) + '"';
    if (detail) g += '<text ' + tAttr.replace('y="' + ty + '"', 'y="' + (ty + 1.4) + '"') + ' fill="' + inkEdge + '" opacity="0.5">' + xmlEsc(L.m) + "</text>";
    g += '<text ' + tAttr + ' fill="' + ink + '" stroke="' + inkEdge + '" stroke-opacity="' + (detail ? 0.55 : 0.4) + '" stroke-width="' + (detail ? 1.6 : 2.2) + '" stroke-linejoin="round" paint-order="stroke fill">' + xmlEsc(L.m) + "</text>";
    return '<svg class="dy-crest dy-crest-v3' + (o.cls ? " " + o.cls : "") + '" viewBox="0 0 100 100" width="' + size + '" height="' + size + '" role="img" aria-label="' + xmlEsc(o.title || "Gym logo") + '" focusable="false"><defs>' + defs + "</defs>" +
      body + patternSvg(L, d, ring) + g + "</svg>";
  }
  var crestSeq = 0;
  /** pattern layer inside the crest (Dec 16, 2026). "classic" (or missing) = the original inner trim line, byte-for-byte. */
  function patternSvg(L, d, ring) {
    var s = L.s; // patterns were dropped (Dec 16, 2026): every classic shape uses the original inner trim
    if (true) return '<path d="' + d + '" fill="none" stroke="' + ring + '" stroke-opacity="0.55" stroke-width="2.2" stroke-linejoin="round" transform="translate(9 9) scale(0.82)"/>';
    if (pt === "plain") return "";
    var id = "dyc" + (++crestSeq), inner = "", op = 0.85;
    if (pt === "split") inner = '<rect x="50" y="0" width="50" height="100" fill="' + s + '" fill-opacity="0.9"/>';
    else if (pt === "stripes") inner = '<path d="M0 14h100M0 30h100M0 46h100M0 62h100M0 78h100M0 94h100" stroke="' + s + '" stroke-opacity="0.55" stroke-width="6"/>';
    else if (pt === "sash") inner = '<path d="M-10 78 78 -10" stroke="' + s + '" stroke-opacity="0.9" stroke-width="17"/>';
    else if (pt === "chevron") inner = '<path d="M4 50 50 20 96 50" fill="none" stroke="' + s + '" stroke-opacity="0.9" stroke-width="11" stroke-linejoin="round"/>';
    return '<clipPath id="' + id + '"><path d="' + d + '" transform="translate(5 5) scale(0.9)"/></clipPath><g clip-path="url(#' + id + ')">' + inner + "</g>" +
      '<path d="' + d + '" fill="none" stroke="' + ring + '" stroke-opacity="0.45" stroke-width="2" stroke-linejoin="round" transform="translate(7 7) scale(0.86)"/>';
  }
  function iconSvg(id, size, color) { if (!ICON_ART[id]) { var ic = LOOK_ICONS[id]; if (!ic) return ""; } var z = size || 22; return '<svg viewBox="0 0 24 24" width="' + z + '" height="' + z + '" aria-hidden="true" focusable="false">' + (ICON_ART[id] ? artInner(id, color || "currentColor", true, null) : '<path fill="' + (color || "currentColor") + '" fill-rule="evenodd" d="' + LOOK_ICONS[id][1] + '"/>') + "</svg>"; }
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
    LOOK_PALETTE: LOOK_PALETTE, LOOK_SHAPES: LOOK_SHAPES, LOOK_PATTERNS: LOOK_PATTERNS, CREST_DESIGNS: CREST_DESIGNS, isCrestDesign: isCrestDesign, LOOK_ICONS: LOOK_ICONS, LOOK_ICON_IDS: LOOK_ICON_IDS, MONO_BLOCK: MONO_BLOCK, contrast: contrast, textOn: textOn, inkOn: inkOn, monoOk: monoOk, autoMonogram: autoMonogram, defaultLook: defaultLook, normLook: normLook, crestSvg: crestSvg, iconSvg: iconSvg, shapeSvg: shapeSvg,
    QUEUE_MAX: QUEUE_MAX, queueList: queueList, queueSkip: queueSkip, queuePick: queuePick, autoPickFor: autoPickFor, turnAlertKind: turnAlertKind, draftIcs: draftIcs, googleCalUrl: googleCalUrl, draftLengthMs: draftLengthMs, coachOrder: coachOrder, draftStartPlan: draftStartPlan, draftDue: draftDue, h2hBouts: h2hBouts, applyH2H: applyH2H, MAX_ROSTER: MAX_ROSTER, DRAFT_ROUNDS: DRAFT_ROUNDS, CLOCK_CHOICES: CLOCK_CHOICES, MAX_COACHES: MAX_COACHES, POINTS: POINTS, RULES: RULES,
    pointsFor: pointsFor, pad2: pad2, seatId: seatId, slotId: slotId, snakeTurns: snakeTurns, firstOpenSlot: firstOpenSlot, rosterCount: rosterCount, isLocked: isLocked, isStaleLock: isStaleLock, compareGyms: compareGyms, bestAvailable: bestAvailable,
    TRADE_MAX: TRADE_MAX, TRADE_KEYS: TRADE_KEYS, TRADE_REVIEW_MIN: TRADE_REVIEW_MIN, TRADE_EXPIRE_MIN: TRADE_EXPIRE_MIN, tradeReviewMs: tradeReviewMs, tradeExpireMs: tradeExpireMs, tradeList: tradeList, tradeSides: tradeSides, tradeFields: tradeFields, tradeCounts: tradeCounts, tradeDropsNeeded: tradeDropsNeeded, tradeProblem: tradeProblem, tradeRosterPatch: tradeRosterPatch, tradeState: tradeState, tradeDue: tradeDue, tradeExpiresAt: tradeExpiresAt, tradeEndsAt: tradeEndsAt,
    CHAT_MAX: CHAT_MAX, CHAT_QUOTE_MAX: CHAT_QUOTE_MAX, CHAT_GAP_MS: CHAT_GAP_MS, CHAT_PAGE: CHAT_PAGE, CHAT_MUTE_MS: CHAT_MUTE_MS, CHAT_REACTS: CHAT_REACTS, chatClean: chatClean, chatQuote: chatQuote, chatHtml: chatHtml, chatUnread: chatUnread, chatRoundDone: chatRoundDone,
    AI_GYMS: AI_GYMS, AI_STYLES: AI_STYLES, AI_STYLE_BLURB: AI_STYLE_BLURB, makeAiGyms: makeAiGyms, aiPick: aiPick };
});
