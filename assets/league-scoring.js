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
    // Main Event pick (boxing): every team picks one fighter + one method/round window; each combo is exclusive.
    { key: "mex", label: "Main event: exact method (and round window)", short: "ME exact", std: 40, max: 100, step: 1, unit: "pts", group: "Main event", tip: "Right fighter and the exact method: the same KO/TKO round window, or the same decision type. KO windows narrower than 4 rounds pay more (x1.25 for 3 rounds, x1.5 for 2, x2 for 1)." },
    { key: "mef", label: "Main event: right method family", short: "ME family", std: 20, max: 100, step: 1, unit: "pts", group: "Main event", tip: "Right fighter, KO/TKO but a different round window (or a decision of a different type)." },
    { key: "mew", label: "Main event: right fighter, wrong method", short: "ME fighter", std: 10, max: 100, step: 1, unit: "pts", group: "Main event", tip: "Right fighter, but the fight ended KO/TKO when you picked a decision (or the other way around)." },
    { key: "mdr", label: "Main event: draw called", short: "ME draw", std: 40, max: 100, step: 1, unit: "pts", group: "Main event", tip: "You took the shared Draw combo and the fight was a draw. A wrong fighter scores 0." },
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

  // ---------- Boxing Main Event board (Dec 9, 2026) ----------
  // Combos per fighter: K KO/TKO round windows + UD + MD + SD, plus ONE shared Draw => 2*(K+3)+1 combos.
  // K comes from the scheduled rounds (even divisors only) and the FINAL team count (humans + A.I.), so a bigger
  // table gets finer windows: the coarsest split with at least ME_RATIO x teams combos.
  var ME_RATIO = 2;
  function meCombosFor(k) { return 2 * (k + 3) + 1; }
  function meWindows(rounds, teams) {
    var R = Math.max(1, Math.round(Number(rounds)) || 12), n = Math.max(2, Math.round(Number(teams)) || 2);
    var divs = [];
    for (var d = 1; d <= R; d++) if (R % d === 0) divs.push(d);
    var minK = R >= 12 ? (divs.filter(function (x) { return x >= 3; })[0] || R) : (divs.filter(function (x) { return x >= 2; })[0] || R);
    var cands = divs.filter(function (x) { return x >= minK; });
    if (!cands.length) cands = [R];
    var k = cands[cands.length - 1];
    for (var i = 0; i < cands.length; i++) if (meCombosFor(cands[i]) >= Math.ceil(ME_RATIO * n)) { k = cands[i]; break; }
    var size = R / k, wins = [];
    for (var j = 0; j < k; j++) wins.push({ lo: j * size + 1, hi: (j + 1) * size });
    return { rounds: R, k: k, size: size, windows: wins, combos: meCombosFor(k) };
  }
  function winLabel(w) { return w.lo === w.hi ? "Rd " + w.lo : "Rds " + w.lo + "\u2013" + w.hi; }
  /** The exclusive combo board: fighters = [{id,name},{id,name}] -> {rounds,size,k,fighters,combos:{id:{fid,m,lo,hi,label,ord,available:true}}}. */
  function meBoard(fighters, rounds, teams) {
    var W = meWindows(rounds, teams), combos = {}, ord = 0;
    fighters.forEach(function (f) {
      W.windows.forEach(function (w) { combos[f.id + "__ko" + w.lo + "-" + w.hi] = { fid: f.id, m: "ko", lo: w.lo, hi: w.hi, label: "KO/TKO " + winLabel(w), ord: ord++, available: true }; });
      [["ud", "Unanimous decision"], ["md", "Majority decision"], ["sd", "Split decision"]].forEach(function (x) { combos[f.id + "__" + x[0]] = { fid: f.id, m: x[0], label: x[1], ord: ord++, available: true }; });
    });
    combos.draw = { fid: "draw", m: "draw", label: "Draw", ord: ord++, available: true };
    return { rounds: W.rounds, size: W.size, k: W.k, fighters: fighters, combos: combos };
  }
  /** Widths: KO windows narrower than 4 rounds pay more for an exact hit (they are harder to land). */
  function meKoMult(size) { return size >= 4 ? 1 : size === 3 ? 1.25 : size === 2 ? 1.5 : 2; }
  /** How the main event ended, from the two fighters' fighterStats. null = not scored yet.
   *  DQ win with a round = KO/TKO in that round's window (the fight ended early); DQ without a round, technical
   *  decision (TD) and any unspecified decision = unanimous decision. A KO with no round only earns the family points. */
  function meOutcome(me, stats) {
    if (!me || !me.fighters || me.fighters.length < 2 || !stats) return null;
    var a = me.fighters[0].id, b = me.fighters[1].id, sa = stats[a], sb = stats[b];
    if (!sa && !sb) return null;
    var w = sa && sa.res === "win" ? a : sb && sb.res === "win" ? b : null, st = w === a ? sa : sb;
    if (!w) return { kind: (sa && sa.res === "draw") || (sb && sb.res === "draw") ? "draw" : "void" };
    var m = st.m, rd = Number(st.rd) || 0;
    if (m === "dq") m = rd ? "ko" : "ud";
    if (m === "td" || (m !== "ko" && m !== "md" && m !== "sd")) m = m === "ko" ? "ko" : m === "md" || m === "sd" ? m : "ud";
    return { kind: "win", fid: w, m: m, rd: m === "ko" ? rd : 0 };
  }
  /** One team's main-event points: {pts, tier, label, scored}. tier: exact|family|fighter|miss|draw. */
  function mePoints(comboId, me, stats, settings) {
    var s = normalize(settings, "boxing"), c = me && me.combos && me.combos[comboId];
    if (!c) return null;
    var o = meOutcome(me, stats);
    var out = { combo: comboId, label: meLabel(me, comboId), scored: !!o, pts: 0, tier: null };
    if (!o) return out;
    if (o.kind === "void") { out.tier = "void"; return out; }
    if (o.kind === "draw") { if (c.m === "draw") { out.pts = s.mdr; out.tier = "draw"; } else out.tier = "miss"; return out; }
    if (c.m === "draw" || c.fid !== o.fid) { out.tier = "miss"; return out; }
    if (o.m === "ko") {
      if (c.m === "ko") {
        if (o.rd && o.rd >= c.lo && o.rd <= c.hi) { out.pts = r2(s.mex * meKoMult(me.size || (c.hi - c.lo + 1))); out.tier = "exact"; }
        else { out.pts = s.mef; out.tier = "family"; }
      } else { out.pts = s.mew; out.tier = "fighter"; }
    } else if (c.m === "ko") { out.pts = s.mew; out.tier = "fighter"; }
    else if (c.m === o.m) { out.pts = s.mex; out.tier = "exact"; }
    else { out.pts = s.mef; out.tier = "family"; }
    return out;
  }
  function impliedP(line) {
    var n = lineNum(line);
    if (!isFinite(n) || n === 0) return null;
    return n < 0 ? -n / (-n + 100) : 100 / (n + 100);
  }
  /** Win probabilities (locked lines, vig removed; 50/50 when missing) and KO rates for the two main-event fighters. */
  function meCtx(me, lines, kor) {
    var a = me.fighters[0].id, b = me.fighters[1].id, pa = impliedP(lines && lines[a]), pb = impliedP(lines && lines[b]);
    if (pa == null && pb == null) { pa = 0.5; pb = 0.5; } else if (pa == null) pa = 1 - pb; else if (pb == null) pb = 1 - pa;
    var t = pa + pb, p = {};
    p[a] = pa / t; p[b] = pb / t;
    var k = {};
    [a, b].forEach(function (id) { var v = kor && kor[id]; k[id] = v != null && isFinite(v) ? Math.max(0.05, Math.min(0.95, Number(v))) : 0.5; });
    return { p: p, kor: k };
  }
  var ME_DEC = { ud: 0.75, md: 0.10, sd: 0.15 }, ME_DRAW = 0.04;
  /** Expected points of one open combo (a model, used only by the A.I. and auto-pick). */
  function meEV(me, cid, ctx, s) {
    var c = me.combos[cid];
    if (c.m === "draw") return ME_DRAW * s.mdr;
    var pw = ctx.p[c.fid] * (1 - ME_DRAW), kr = ctx.kor[c.fid], pko = pw * kr, pdec = pw * (1 - kr);
    if (c.m === "ko") {
      var pwin = pko * ((c.hi - c.lo + 1) / me.rounds);
      return pwin * s.mex * meKoMult(me.size) + (pko - pwin) * s.mef + pdec * s.mew;
    }
    var share = ME_DEC[c.m] || 0.1;
    return pdec * share * s.mex + pdec * (1 - share) * s.mef + pko * s.mew;
  }
  /** The A.I. / auto-pick choice among open combos. strategy: favorites | underdogs | finisher | balanced (default).
   *  rnd (optional, () => 0..1) adds variety; without it the choice is deterministic (auto-pick for timed-out humans). */
  function meAuto(me, ctx, settings, strategy, rnd) {
    var s = normalize(settings, "boxing");
    var open = Object.keys(me.combos).filter(function (id) { return me.combos[id].available !== false; });
    if (!open.length) return null;
    var f0 = me.fighters[0].id, f1 = me.fighters[1].id;
    var fav = ctx.p[f0] >= ctx.p[f1] ? f0 : f1, dog = fav === f0 ? f1 : f0;
    var finf = ctx.p[f0] * ctx.kor[f0] >= ctx.p[f1] * ctx.kor[f1] ? f0 : f1;
    function best(ids) {
      var sc = ids.map(function (id) { return { id: id, v: meEV(me, id, ctx, s) * (rnd ? 1 + (rnd() - 0.5) * 0.25 : 1) - me.combos[id].ord * 1e-6 }; }).sort(function (a, b) { return b.v - a.v; });
      return sc.length ? sc[0].id : null;
    }
    function of(fid, fn) { return open.filter(function (id) { return me.combos[id].fid === fid && (!fn || fn(me.combos[id])); }); }
    var pick = null;
    if (strategy === "favorites") pick = best(of(fav, function (c) { return c.m !== "ko"; })) || best(of(fav));
    else if (strategy === "underdogs") pick = best(of(dog));
    else if (strategy === "finisher") {
      [finf, finf === f0 ? f1 : f0].forEach(function (fid) {
        if (pick) return;
        var kos = of(fid, function (c) { return c.m === "ko"; }).sort(function (a, b) { return me.combos[a].lo - me.combos[b].lo; });
        if (kos.length) pick = kos[rnd && kos.length > 1 && rnd() < 0.25 ? 1 : 0];
      });
    }
    return pick || best(open);
  }
  function meLabel(me, comboId) {
    var c = me && me.combos && me.combos[comboId];
    if (!c) return "";
    if (c.m === "draw") return "Draw";
    var f = (me.fighters || []).filter(function (x) { return x.id === c.fid; })[0];
    return (f ? f.name : c.fid) + " \u00b7 " + c.label;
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
    var me = d.id === "boxing" && draft && draft.me && draft.me.combos ? draft.me : null;
    if (me) {
      var mp = me.picks || {};
      list(draft.log).forEach(function (e) { if (e.comboId && e.teamId && !mp[e.teamId]) mp = Object.assign({}, mp, (function () { var o = {}; o[e.teamId] = e.comboId; return o; })()); });
      Object.keys(mp).forEach(function (tid) {
        if (!teams[tid]) return;
        var x = mePoints(mp[tid], me, stats, settings);
        if (!x) return;
        teams[tid].me = x;
        teams[tid].pts = r2(teams[tid].pts + x.pts);
      });
    }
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
    meWindows: meWindows, meBoard: meBoard, meOutcome: meOutcome, mePoints: mePoints, meLabel: meLabel, meCtx: meCtx, meEV: meEV, meAuto: meAuto, meKoMult: meKoMult, ME_RATIO: ME_RATIO,
  });
});
