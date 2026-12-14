/* The Garcia Report — Dynasty League shared rules (browser + Node). One file so the site and the
 * scoring script (pickem-backend/dynasty/score-dynasty.js) can't drift apart. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.TGRDynasty = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  var MAX_ROSTER = 40;
  var ROUND_CHOICES = [10, 20, 30, 40];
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
  return { MAX_ROSTER: MAX_ROSTER, ROUND_CHOICES: ROUND_CHOICES, CLOCK_CHOICES: CLOCK_CHOICES, MAX_COACHES: MAX_COACHES, POINTS: POINTS, RULES: RULES,
    pointsFor: pointsFor, pad2: pad2, seatId: seatId, slotId: slotId, snakeTurns: snakeTurns, firstOpenSlot: firstOpenSlot, rosterCount: rosterCount, isLocked: isLocked, bestAvailable: bestAvailable };
});
