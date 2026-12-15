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
  return { QUEUE_MAX: QUEUE_MAX, queueList: queueList, queueSkip: queueSkip, queuePick: queuePick, autoPickFor: autoPickFor, turnAlertKind: turnAlertKind, draftIcs: draftIcs, googleCalUrl: googleCalUrl, draftLengthMs: draftLengthMs, coachOrder: coachOrder, draftStartPlan: draftStartPlan, draftDue: draftDue, h2hBouts: h2hBouts, applyH2H: applyH2H, MAX_ROSTER: MAX_ROSTER, DRAFT_ROUNDS: DRAFT_ROUNDS, CLOCK_CHOICES: CLOCK_CHOICES, MAX_COACHES: MAX_COACHES, POINTS: POINTS, RULES: RULES,
    pointsFor: pointsFor, pad2: pad2, seatId: seatId, slotId: slotId, snakeTurns: snakeTurns, firstOpenSlot: firstOpenSlot, rosterCount: rosterCount, isLocked: isLocked, bestAvailable: bestAvailable,
    AI_GYMS: AI_GYMS, AI_STYLES: AI_STYLES, AI_STYLE_BLURB: AI_STYLE_BLURB, makeAiGyms: makeAiGyms, aiPick: aiPick };
});
