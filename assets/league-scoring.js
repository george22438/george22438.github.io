/* The Garcia Report — league scoring rules (one copy for the browser AND the box scripts).
 * Browser: window.TGRScoring. Node: require("src/assets/league-scoring.js").
 *
 * A league's settings live at leagues/{CODE}/scoring (absent = Garcia Report standard).
 * Points are computed per league from raw per-fighter stats at fighterStats/{cardKey}/{fighterId}:
 *   { res: "win"|"loss"|"draw"|"nc", m: "ko"|"sub"|"ud"|"md"|"sd"|"dq"|"draw"|"nc",
 *     kd, td, tds (opponent takedown attempts stopped), sig, gc (ground control seconds, official
 *     UFC stats; absent = not tracked), fotn, potn }
 * Older cards that only have fighterPoints/{cardKey}/{fid} = {pts, won} still score (standard rules).
 *
 * SPORTS (Dec 9, 2026): the same engine scores UFC and BOXING leagues. A league's sport is leagues/{code}/meta/sport
 * (absent = "ufc"). Every function below takes an optional trailing `sport` argument ("ufc" default), and
 * sport("boxing") returns the same API bound to boxing (its own FIELDS, no multiplier boost; upset bonus instead).
 * Boxing raw stats at fighterStats/{cardKey}/{fighterId}:
 *   { res: "win"|"loss"|"draw"|"nc", m: "ko"|"ud"|"md"|"sd"|"dq"|"td"|"draw"|"nc", rd (round it ended, KOs),
 *     kd (knockdowns scored, when reported), kdl (knockdowns suffered, when reported), title (1 = world-title bout) }
 * Keep the RTDB rule bounds in pickem-backend/leagues/build-rules.js in sync with FIELDS (both sports). */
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
  // Boxing: only results we can get reliably for free (official result, method, round, title status, and
  // knockdowns from fight reports). No punch stats (CompuBox is paid).
  var BOX_FIELDS = [
    { key: "ko", label: "KO/TKO win", short: "KO/TKO", std: 20, max: 50, step: 0.5, unit: "pts", group: "Win", tip: "Includes stoppages, corner retirements (RTD) and doctor stoppages." },
    { key: "ud", label: "Unanimous decision win", short: "UD", std: 10, max: 50, step: 0.5, unit: "pts", group: "Win", tip: "A DQ or technical decision win also scores this." },
    { key: "md", label: "Majority decision win", short: "MD", std: 8, max: 50, step: 0.5, unit: "pts", group: "Win" },
    { key: "sd", label: "Split decision win", short: "SD", std: 6, max: 50, step: 0.5, unit: "pts", group: "Win" },
    { key: "draw", label: "Draw", short: "Draw", std: 4, max: 50, step: 0.5, unit: "pts", group: "Win" },
    { key: "e13", label: "Early KO bonus (rounds 1\u20133)", short: "KO Rd 1-3", std: 8, max: 50, step: 0.5, unit: "pts", group: "Bonus", tip: "On top of the KO/TKO win." },
    { key: "e46", label: "KO bonus (rounds 4\u20136)", short: "KO Rd 4-6", std: 4, max: 50, step: 0.5, unit: "pts", group: "Bonus", tip: "On top of the KO/TKO win." },
    { key: "title", label: "Title fight win", short: "Title win", std: 8, max: 50, step: 0.5, unit: "pts", group: "Bonus", tip: "Winning a world-title bout (defending or vacant)." },
    { key: "upset", label: "Upset win", short: "Upset", std: 6, max: 50, step: 0.5, unit: "pts", group: "Bonus", tip: "Beating the pre-fight favorite (by the lines locked when your draft started)." },
    { key: "kd", label: "Knockdown scored", short: "KD", std: 4, max: 50, step: 0.5, unit: "each", group: "Stats", tip: "From official results and fight reports." },
    { key: "kdl", label: "Knockdown suffered", short: "KD suffered", std: 2, max: 50, step: 0.5, unit: "each", group: "Penalty", neg: true, tip: "Subtracted." },
    { key: "loss", label: "Loss", short: "Loss", std: 2, max: 50, step: 0.5, unit: "pts", group: "Penalty", neg: true, tip: "Subtracted for any loss." },
  ];
  var DOG = { minLine: 100, firstBandMax: 299, firstBandMult: 1.1, stepStart: 300, stepSize: 200, stepStartMult: 1.5, stepIncrement: 0.5 };

  function r2(n) { return Math.round(n * 100) / 100; }
  var SPORT_DEF = {
    ufc: { id: "ufc", FIELDS: FIELDS, boost: true },
    boxing: { id: "boxing", FIELDS: BOX_FIELDS, boost: false },
  };
  function def(sport) { return SPORT_DEF[sport] || SPORT_DEF.ufc; }
  function standard(sport) {
    var d = def(sport);
    var s = { preset: "standard", dog: d.boost ? "standard" : "off" };
    d.FIELDS.forEach(function (f) { s[f.key] = f.std; });
    return s;
  }
  /** Defaults shown when a commissioner switches to Custom (standard values + ground control on for UFC). */
  function customDefaults(sport) {
    var s = standard(sport);
    s.preset = "custom";
    def(sport).FIELDS.forEach(function (f) { if (f.custom != null) s[f.key] = f.custom; });
    return s;
  }
  /** Any stored value (or null) -> a full, bounded settings object. */
  function normalize(raw, sport) {
    var d = def(sport);
    if (!raw || typeof raw !== "object" || raw.preset !== "custom") return standard(sport);
    var s = { preset: "custom", dog: d.boost ? (DOG_MODES[raw.dog] ? raw.dog : "standard") : "off" };
    d.FIELDS.forEach(function (f) {
      var v = Number(raw[f.key]);
      s[f.key] = isFinite(v) ? Math.max(0, Math.min(f.max, r2(v))) : f.std;
    });
    return s;
  }
  function isStandard(raw, sport) {
    var s = normalize(raw, sport), d = standard(sport), F = def(sport).FIELDS;
    if (s.dog !== d.dog) return false;
    for (var i = 0; i < F.length; i++) if (s[F[i].key] !== d[F[i].key]) return false;
    return true;
  }
  /** Check a user-entered settings object. Returns "" when OK, or an error message. */
  function validate(raw, sport) {
    if (!raw || raw.preset !== "custom") return "";
    var F = def(sport).FIELDS;
    for (var i = 0; i < F.length; i++) {
      var f = F[i], v = raw[f.key];
      if (typeof v !== "number" || !isFinite(v)) return f.label + ": enter a number.";
      if (v < 0 || v > f.max) return f.label + ": use 0 to " + f.max + ".";
    }
    if (def(sport).boost && !DOG_MODES[raw.dog]) return "Pick an underdog boost setting.";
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

  /** UFC: one fighter's points BEFORE the underdog boost, with a category breakdown. */
  function ufcPoints(st, s) {
    var b = {};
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
    return b;
  }
  /** Boxing: win method (+ early-KO bonus by round), title win, upset win (beat the locked favorite),
   *  knockdowns scored/suffered, loss penalty. `line` = this fighter's locked line (draft/lines). */
  function boxPoints(st, s, line) {
    var b = {};
    var res = st && st.res, m = st && st.m, rd = Number(st && st.rd) || 0;
    var win = 0, early = 0;
    if (res === "win") {
      if (m === "ko") { win = s.ko; early = rd >= 1 && rd <= 3 ? s.e13 : rd >= 4 && rd <= 6 ? s.e46 : 0; }
      else win = m === "md" ? s.md : m === "sd" ? s.sd : s.ud; // ud + dq + technical decision
    } else if (res === "draw") win = s.draw;
    b.win = win;
    b.early = early;
    b.title = res === "win" && st && st.title ? s.title : 0;
    var n = lineNum(line);
    b.upset = res === "win" && isFinite(n) && n >= 100 ? s.upset : 0;
    b.kd = (Number(st && st.kd) || 0) * s.kd;
    b.kdl = -((Number(st && st.kdl) || 0) * s.kdl);
    b.loss = res === "loss" ? -s.loss : 0;
    return b;
  }
  /** One fighter's points before any multiplier boost, with a category breakdown. */
  function fighterPoints(st, settings, sportOrLine, sport2) {
    // (st, settings) | (st, settings, sport) | (st, settings, line, sport)
    var sport = sport2 || (sportOrLine === "boxing" || sportOrLine === "ufc" ? sportOrLine : "ufc");
    var line = sport2 ? sportOrLine : null;
    var s = normalize(settings, sport);
    var b = def(sport).boost ? ufcPoints(st, s) : boxPoints(st, s, line);
    var total = 0;
    Object.keys(b).forEach(function (k) { total += b[k]; });
    return { pts: r2(total), won: !!(st && st.res === "win"), breakdown: b };
  }

  function list(v) {
    if (!v) return [];
    return Array.isArray(v) ? v.filter(Boolean) : Object.keys(v).map(function (k) { return v[k]; }).filter(Boolean);
  }
  /** draft = leagues/{code}/draft; stats = fighterStats/{cardKey}; points = fighterPoints/{cardKey} (fallback);
   *  members = leagues/{code}/members; settings = leagues/{code}/scoring; sport = leagues/{code}/meta/sport. */
  function computeStandings(draft, stats, points, members, settings, sport) {
    var d = def(sport);
    var s = normalize(settings, sport);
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
        var fp = fighterPoints(stats[e.fighterId], s, lines[e.fighterId], d.id);
        base = fp.pts; won = fp.won; scored = true; bd = fp.breakdown;
      } else if (!useStats && points[e.fighterId]) {
        base = Number(points[e.fighterId].pts) || 0; won = !!points[e.fighterId].won; scored = true;
      }
      var mult = won && d.boost ? dogMult(lines[e.fighterId], s.dog) : 1;
      var tot = r2(base * mult);
      teams[e.teamId].fighters.push({ id: e.fighterId, base: base, mult: mult, pts: tot, scored: scored, won: won, breakdown: bd });
      teams[e.teamId].pts = r2(teams[e.teamId].pts + tot);
    });
    return Object.keys(teams).map(function (k) { return teams[k]; }).sort(function (a, b) { return b.pts - a.pts; });
  }

  function fmt(n) { return String(r2(n)); }
  /** Short one-line summary, e.g. "KO/TKO 25 · SUB 25 · ... · Ground ctrl 1/min · Underdog boost: mild". */
  function summary(settings, sport) {
    var d = def(sport), s = normalize(settings, sport);
    var parts = d.FIELDS.filter(function (f) { return s[f.key] > 0; }).map(function (f) {
      return f.short + " " + (f.neg ? "\u2212" : "") + fmt(s[f.key]) + (f.unit === "per min" ? "/min" : "");
    });
    var off = d.FIELDS.filter(function (f) { return s[f.key] === 0 && f.std > 0; }).map(function (f) { return f.short; });
    return parts.join(" \u00b7 ") + (off.length ? " \u00b7 Off: " + off.join(", ") : "") +
      (d.boost ? " \u00b7 Underdog boost: " + (s.dog === "standard" ? "standard" : s.dog === "mild" ? "mild" : "off") : "");
  }

  var base = { DOG: DOG, DOG_MODES: DOG_MODES, dogMult: dogMult, list: list, r2: r2, lineNum: lineNum, SPORTS: ["ufc", "boxing"] };
  /** The same API bound to one sport (FIELDS + every function with the sport filled in). */
  function sportApi(sport) {
    var d = def(sport);
    return Object.assign({}, base, {
      id: d.id, boost: d.boost, FIELDS: d.FIELDS,
      standard: function () { return standard(d.id); },
      customDefaults: function () { return customDefaults(d.id); },
      normalize: function (raw) { return normalize(raw, d.id); },
      isStandard: function (raw) { return isStandard(raw, d.id); },
      validate: function (raw) { return validate(raw, d.id); },
      fighterPoints: function (st, settings, line) { return fighterPoints(st, settings, line == null ? null : line, d.id); },
      computeStandings: function (draft, stats, points, members, settings) { return computeStandings(draft, stats, points, members, settings, d.id); },
      summary: function (settings) { return summary(settings, d.id); },
    });
  }
  return Object.assign({}, base, {
    FIELDS: FIELDS, BOX_FIELDS: BOX_FIELDS, standard: standard, customDefaults: customDefaults, normalize: normalize, isStandard: isStandard,
    validate: validate, fighterPoints: fighterPoints, computeStandings: computeStandings, summary: summary, sport: sportApi,
  });
});
