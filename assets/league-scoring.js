/* The Garcia Report — league scoring rules (one copy for the browser AND the box scripts).
 * Browser: window.TGRScoring. Node: require("src/assets/league-scoring.js").
 *
 * A league's settings live at leagues/{CODE}/scoring (absent = Garcia Report standard).
 * Points are computed per league from raw per-fighter stats at fighterStats/{cardKey}/{fighterId}:
 *   { res: "win"|"loss"|"draw"|"nc", m: "ko"|"sub"|"ud"|"md"|"sd"|"dq"|"draw"|"nc",
 *     kd, td, tds (opponent takedown attempts stopped), sig, gc (ground control seconds, official
 *     UFC stats; absent = not tracked), fotn, potn }
 * Older cards that only have fighterPoints/{cardKey}/{fid} = {pts, won} still score (standard rules).
 * Keep the RTDB rule bounds in pickem-backend/leagues/build-rules.js in sync with FIELDS. */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.TGRScoring = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  // key, label, short label, standard value, custom-form default, bounds, step, unit text
  var FIELDS = [
    { key: "ko", label: "KO/TKO win", short: "KO/TKO", std: 25, max: 50, step: 0.5, unit: "pts", group: "Win" },
    { key: "sub", label: "Submission win", short: "SUB", std: 25, max: 50, step: 0.5, unit: "pts", group: "Win" },
    { key: "ud", label: "Unanimous decision win", short: "UD", std: 10, max: 50, step: 0.5, unit: "pts", group: "Win", tip: "A DQ win also scores this." },
    { key: "md", label: "Majority decision win", short: "MD", std: 8, max: 50, step: 0.5, unit: "pts", group: "Win" },
    { key: "sd", label: "Split decision win", short: "SD", std: 6, max: 50, step: 0.5, unit: "pts", group: "Win" },
    { key: "draw", label: "Draw", short: "Draw", std: 5, max: 50, step: 0.5, unit: "pts", group: "Win" },
    { key: "kd", label: "Knockdown", short: "KD", std: 5, max: 50, step: 0.5, unit: "each", group: "Stats" },
    { key: "td", label: "Takedown landed", short: "TD", std: 3, max: 50, step: 0.5, unit: "each", group: "Stats" },
    { key: "tdd", label: "Takedown stopped", short: "TD stopped", std: 3, max: 50, step: 0.5, unit: "each", group: "Stats", tip: "Each opponent takedown attempt that didn't land." },
    { key: "sig", label: "Significant strike", short: "Sig str", std: 0.25, max: 5, step: 0.05, unit: "each", group: "Stats" },
    { key: "gc", label: "Ground control", short: "Ground ctrl", std: 0, custom: 1, max: 20, step: 0.1, unit: "per min", group: "Stats",
      tip: "Each minute on top controlling an opponent on the ground (official UFC stats; clinch and cage control don't count). Prorated by the second." },
    { key: "fotn", label: "Fight of the Night", short: "FOTN", std: 5, max: 50, step: 0.5, unit: "pts", group: "Bonus" },
    { key: "potn", label: "Performance of the Night", short: "POTN", std: 5, max: 50, step: 0.5, unit: "pts", group: "Bonus" },
  ];
  var DOG_MODES = { standard: "Standard", mild: "Mild (half the boost)", off: "Off" };
  var DOG = { minLine: 100, firstBandMax: 299, firstBandMult: 1.1, stepStart: 300, stepSize: 200, stepStartMult: 1.5, stepIncrement: 0.5 };

  function r2(n) { return Math.round(n * 100) / 100; }
  function standard() {
    var s = { preset: "standard", dog: "standard" };
    FIELDS.forEach(function (f) { s[f.key] = f.std; });
    return s;
  }
  /** Defaults shown when a commissioner switches to Custom (standard values + ground control on). */
  function customDefaults() {
    var s = standard();
    s.preset = "custom";
    FIELDS.forEach(function (f) { if (f.custom != null) s[f.key] = f.custom; });
    return s;
  }
  /** Any stored value (or null) -> a full, bounded settings object. */
  function normalize(raw) {
    if (!raw || typeof raw !== "object" || raw.preset !== "custom") return standard();
    var s = { preset: "custom", dog: DOG_MODES[raw.dog] ? raw.dog : "standard" };
    FIELDS.forEach(function (f) {
      var v = Number(raw[f.key]);
      s[f.key] = isFinite(v) ? Math.max(0, Math.min(f.max, r2(v))) : f.std;
    });
    return s;
  }
  function isStandard(raw) {
    var s = normalize(raw), d = standard();
    if (s.dog !== d.dog) return false;
    for (var i = 0; i < FIELDS.length; i++) if (s[FIELDS[i].key] !== d[FIELDS[i].key]) return false;
    return true;
  }
  /** Check a user-entered settings object. Returns "" when OK, or an error message. */
  function validate(raw) {
    if (!raw || raw.preset !== "custom") return "";
    for (var i = 0; i < FIELDS.length; i++) {
      var f = FIELDS[i], v = raw[f.key];
      if (typeof v !== "number" || !isFinite(v)) return f.label + ": enter a number.";
      if (v < 0 || v > f.max) return f.label + ": use 0 to " + f.max + ".";
    }
    if (!DOG_MODES[raw.dog]) return "Pick an underdog boost setting.";
    return "";
  }

  function lineNum(line) {
    if (line == null) return NaN;
    return Number(String(line).replace(/\u2212/g, "-").replace(/[^0-9+\-.]/g, ""));
  }
  /** Underdog win multiplier for a locked BetOnline line. mode: standard | mild (half the extra) | off. */
  function dogMult(line, mode) {
    if (mode === "off") return 1;
    var n = lineNum(line);
    if (!isFinite(n) || n < DOG.minLine) return 1;
    var m = n <= DOG.firstBandMax ? DOG.firstBandMult : r2(DOG.stepStartMult + DOG.stepIncrement * Math.floor((n - DOG.stepStart) / DOG.stepSize));
    return mode === "mild" ? r2(1 + (m - 1) / 2) : m;
  }

  /** One fighter's points BEFORE the underdog boost, with a category breakdown. */
  function fighterPoints(st, settings) {
    var s = normalize(settings), b = {};
    var res = st && st.res, m = st && st.m;
    var win = 0;
    if (res === "win") win = m === "ko" ? s.ko : m === "sub" ? s.sub : m === "md" ? s.md : m === "sd" ? s.sd : s.ud; // ud + dq
    else if (res === "draw") win = s.draw;
    b.win = win;
    b.kd = (Number(st && st.kd) || 0) * s.kd;
    b.td = (Number(st && st.td) || 0) * s.td;
    b.tdd = (Number(st && st.tds) || 0) * s.tdd;
    b.sig = r2((Number(st && st.sig) || 0) * s.sig);
    b.gc = r2(((Number(st && st.gc) || 0) / 60) * s.gc);
    b.bonus = (st && st.fotn ? s.fotn : 0) + (st && st.potn ? s.potn : 0);
    var total = 0;
    Object.keys(b).forEach(function (k) { total += b[k]; });
    return { pts: r2(total), won: res === "win", breakdown: b };
  }

  function list(v) {
    if (!v) return [];
    return Array.isArray(v) ? v.filter(Boolean) : Object.keys(v).map(function (k) { return v[k]; }).filter(Boolean);
  }
  /** draft = leagues/{code}/draft; stats = fighterStats/{cardKey}; points = fighterPoints/{cardKey} (fallback);
   *  members = leagues/{code}/members; settings = leagues/{code}/scoring. */
  function computeStandings(draft, stats, points, members, settings) {
    var s = normalize(settings);
    stats = stats || {}; points = points || {};
    var useStats = Object.keys(stats).length > 0;
    var bySeat = {};
    Object.keys(members || {}).forEach(function (uid) { var m = members[uid]; if (m && m.seat) bySeat[m.seat] = m; });
    var teams = {};
    var order = (draft && draft.meta && draft.meta.snakeOrder) || [];
    order.forEach(function (seat) {
      var t = (draft.teams && draft.teams[seat]) || {};
      var m = bySeat[seat] || {};
      var ai = !m.name && !!t.ai; // AI teams have no member; they're flagged in draft/teams
      teams[seat] = { seat: seat, team: m.team || t.name || seat, owner: m.name || (ai ? "AI" : t.owner || ""), ai: ai, pts: 0, fighters: [] };
    });
    var lines = (draft && draft.lines) || {};
    list(draft && draft.log).forEach(function (e) {
      if (!e.fighterId || !teams[e.teamId]) return;
      var base = 0, won = false, scored = false, bd = null;
      if (useStats && stats[e.fighterId]) {
        var fp = fighterPoints(stats[e.fighterId], s);
        base = fp.pts; won = fp.won; scored = true; bd = fp.breakdown;
      } else if (!useStats && points[e.fighterId]) {
        base = Number(points[e.fighterId].pts) || 0; won = !!points[e.fighterId].won; scored = true;
      }
      var mult = won ? dogMult(lines[e.fighterId], s.dog) : 1;
      var tot = r2(base * mult);
      teams[e.teamId].fighters.push({ id: e.fighterId, base: base, mult: mult, pts: tot, scored: scored, won: won, breakdown: bd });
      teams[e.teamId].pts = r2(teams[e.teamId].pts + tot);
    });
    return Object.keys(teams).map(function (k) { return teams[k]; }).sort(function (a, b) { return b.pts - a.pts; });
  }

  function fmt(n) { return String(r2(n)); }
  /** Short one-line summary, e.g. "KO/TKO 25 · SUB 25 · ... · Ground ctrl 1/min · Underdog boost: mild". */
  function summary(settings) {
    var s = normalize(settings);
    var parts = FIELDS.filter(function (f) { return s[f.key] > 0; }).map(function (f) {
      return f.short + " " + fmt(s[f.key]) + (f.unit === "per min" ? "/min" : "");
    });
    var off = FIELDS.filter(function (f) { return s[f.key] === 0 && f.std > 0; }).map(function (f) { return f.short; });
    return parts.join(" \u00b7 ") + (off.length ? " \u00b7 Off: " + off.join(", ") : "") + " \u00b7 Underdog boost: " + (s.dog === "standard" ? "standard" : s.dog === "mild" ? "mild" : "off");
  }

  return { FIELDS: FIELDS, DOG: DOG, DOG_MODES: DOG_MODES, standard: standard, customDefaults: customDefaults, normalize: normalize, isStandard: isStandard,
    validate: validate, dogMult: dogMult, fighterPoints: fighterPoints, computeStandings: computeStandings, summary: summary, list: list, r2: r2 };
});
