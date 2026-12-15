/* The Garcia Report — Dynasty League weekly recap + power rankings (browser + Node, pure, no network).
 * Everything is computed from data the league already has: dynasty/{CODE}/ledger/{season}/{cardId}/{tid}/{fid}
 * (written by pickem-backend/dynasty/score-dynasty.js) and scoredCards/{season}/{cardId} = {name, date, sport}.
 * No server step: as soon as a card is scored, the next page load (or live update) shows its recap.
 * Generated text names Gyms and fighters only (never coaches) and never uses emojis. Jake Paul bouts are skipped. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.TGRDynastyRecap = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  var SKIP = /jake\s*paul/i;
  var W_TOTAL = 0.5, W_FORM = 0.3, W_ROSTER = 0.2, FORM_WEEKS = 3;
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  function hash32(s) { var h = 5381; s = String(s || ""); for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h; }
  function pickT(arr, seed) { return arr[hash32(seed) % arr.length]; }
  function fill(t, v) { return t.replace(/\{(\w+)\}/g, function (_, k) { return v[k] == null ? "" : String(v[k]); }); }
  function signed(n) { n = Number(n) || 0; return (n > 0 ? "+" : n < 0 ? "-" : "") + Math.abs(n); }
  function plural(n, w) { return n + " " + w + (n === 1 ? "" : "s"); }
  function ordinal(n) { var s = ["th", "st", "nd", "rd"], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); }
  /** Gym names: capitalize the word "gym" ("Gym", "Gyms", "Gym's") */
  function capGym(s) { return String(s || "").replace(/\bgym(s|'s)?\b/gi, function (m, suf) { return "Gym" + (suf || ""); }); }

  // ---------- dates and weeks (a fight week runs Monday to Sunday, by the card's own date)
  function parseDay(d) { var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || "")); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN; }
  function dayStr(ms) { var d = new Date(ms); return d.getUTCFullYear() + "-" + ("0" + (d.getUTCMonth() + 1)).slice(-2) + "-" + ("0" + d.getUTCDate()).slice(-2); }
  function weekStart(date) { var t = parseDay(date); if (!isFinite(t)) return "0000-00-00"; var dow = new Date(t).getUTCDay(); return dayStr(t - ((dow + 6) % 7) * 86400000); }
  function shortDay(date) { var t = parseDay(date); if (!isFinite(t)) return String(date || ""); var d = new Date(t); return MONTHS[d.getUTCMonth()] + " " + d.getUTCDate(); }
  function rangeLabel(dates) {
    var ds = dates.filter(function (d) { return isFinite(parseDay(d)); }).sort(); if (!ds.length) return "";
    var a = ds[0], b = ds[ds.length - 1]; if (a === b) return shortDay(a);
    var da = new Date(parseDay(a)), db = new Date(parseDay(b));
    return da.getUTCMonth() === db.getUTCMonth() ? shortDay(a) + "\u2013" + db.getUTCDate() : shortDay(a) + " \u2013 " + shortDay(b);
  }

  function methodLabel(row) {
    var m = String(row.m || "").toUpperCase();
    if (row.res === "W") return m === "SUB" ? "submission win" : m === "DEC" ? "decision win" : m ? "KO/TKO win" : "win";
    if (row.res === "L") return m === "SUB" ? "submission loss" : m === "DEC" ? "decision loss" : m ? "KO/TKO loss" : "loss";
    if (row.res === "DRAW") return "draw"; if (row.res === "NC") return "no contest"; if (row.res === "CANCELLED") return "cancelled";
    return String(row.res || "").toLowerCase();
  }
  function methodShort(row) {
    var m = String(row.m || "").toUpperCase();
    if (row.res === "W" || row.res === "L") return (row.res === "W" ? "W" : "L") + " " + (m === "SUB" ? "SUB" : m === "DEC" ? "DEC" : m ? "KO/TKO" : "");
    return row.res === "DRAW" ? "Draw" : row.res === "NC" ? "NC" : row.res === "CANCELLED" ? "Off" : String(row.res || "");
  }

  function rankRows(rows) {
    rows.sort(function (a, b) { return b.pts - a.pts || b.w - a.w || b.fin - a.fin || String(a.gym).localeCompare(String(b.gym)); });
    rows.forEach(function (r, i) { var p = rows[i - 1]; r.rank = p && p.pts === r.pts && p.w === r.w && p.fin === r.fin ? p.rank : i + 1; });
    return rows;
  }
  function norm(vals) {
    var lo = Infinity, hi = -Infinity; vals.forEach(function (v) { if (v < lo) lo = v; if (v > hi) hi = v; });
    return vals.map(function (v) { return hi > lo ? (v - lo) / (hi - lo) : 0.5; });
  }

  /**
   * o = {
   *   ledger: {cardId: {tid: {fid: {p, res, m, b, h2h?, base?}}}}, cards: {cardId: {name, date, sport}},
   *   gyms: [{tid, gym, ai}], name(fid) -> fighter name, rosters: {tid: [fid...]} (current), value(fid) -> draft value,
   *   upcoming(fid) -> true if booked on an announced card, leagueName, season
   * }
   * returns { weeks: [...oldest first], power: [[...preseason], [...after week 1], ...], latest }
   */
  function build(o) {
    var ledger = o.ledger || {}, cards = o.cards || {}, gyms = (o.gyms || []).slice();
    var nameOf = o.name || function (f) { return f; };
    var gymBy = {}; gyms.forEach(function (g) { gymBy[g.tid] = g; });
    var gName = function (t) { return String(gymBy[t] ? gymBy[t].gym : t); }; // coaches' own Gym names are shown as typed
    // every fighter result, Jake Paul skipped, unknown Gyms skipped
    var byWeek = {};
    Object.keys(cards).forEach(function (cid) {
      var c = cards[cid] || {}, ent = ledger[cid] || {};
      var wk = weekStart(c.date);
      var W = byWeek[wk] = byWeek[wk] || { key: wk, cards: [], rows: [] };
      W.cards.push({ id: cid, name: c.name || cid, date: c.date || "", sport: c.sport === "boxing" ? "boxing" : "ufc" });
      Object.keys(ent).forEach(function (tid) {
        if (!gymBy[tid]) return;
        Object.keys(ent[tid] || {}).forEach(function (fid) {
          var x = ent[tid][fid] || {}, nm = nameOf(fid) || fid;
          if (SKIP.test(nm) || SKIP.test(fid.replace(/-/g, " "))) return;
          W.rows.push({ fid: fid, tid: tid, name: nm, gym: gName(tid), p: Number(x.p) || 0, res: String(x.res || ""), m: x.m || null, b: x.b || "", h2h: !!x.h2h, base: x.base != null ? Number(x.base) : null, card: cid, cardName: c.name || cid });
        });
      });
    });
    var weekKeys = Object.keys(byWeek).sort();
    var roster = {}, rosters = o.rosters || {}, val = o.value || function () { return 0; }, up = o.upcoming || function () { return false; };
    gyms.forEach(function (g) {
      var fids = (rosters[g.tid] || []).filter(function (f) { return f && !SKIP.test(nameOf(f) || ""); });
      var vs = fids.map(function (f) { return Number(val(f)) || 0; }).sort(function (a, b) { return b - a; });
      var top = vs.slice(0, 12).reduce(function (a, v) { return a + v; }, 0);
      var booked = fids.filter(function (f) { return up(f); }).length;
      roster[g.tid] = { score: top + booked * 15, n: fids.length, booked: booked, top: top };
    });
    var cum = {}; gyms.forEach(function (g) { cum[g.tid] = { pts: 0, w: 0, l: 0, fin: 0, fights: 0 }; });
    var hist = {}; gyms.forEach(function (g) { hist[g.tid] = []; });
    var prevStand = null;
    var power = []; power.push(powerRank(0, null));
    var weeks = weekKeys.map(function (wk, wi) {
      var W = byWeek[wk];
      W.cards.sort(function (a, b) { return String(a.date).localeCompare(String(b.date)) || String(a.name).localeCompare(String(b.name)); });
      var gw = {}; gyms.forEach(function (g) { gw[g.tid] = { tid: g.tid, gym: gName(g.tid), ai: !!g.ai, pts: 0, w: 0, l: 0, fin: 0, fights: 0, rows: [] }; });
      W.rows.forEach(function (r) {
        var x = gw[r.tid]; x.pts += r.p; x.fights++; x.rows.push(r);
        if (r.res === "W") { x.w++; if (r.m && String(r.m).toUpperCase() !== "DEC") x.fin++; } else if (r.res === "L") x.l++;
      });
      gyms.forEach(function (g) { var c = cum[g.tid], x = gw[g.tid]; c.pts += x.pts; c.w += x.w; c.l += x.l; c.fin += x.fin; c.fights += x.fights; hist[g.tid].push(x.pts); });
      var stand = rankRows(gyms.map(function (g) { var c = cum[g.tid]; return { tid: g.tid, gym: gName(g.tid), ai: !!g.ai, pts: c.pts, w: c.w, l: c.l, fin: c.fin, week: gw[g.tid].pts }; }));
      var prevRank = {}; if (prevStand) prevStand.forEach(function (r) { prevRank[r.tid] = r.rank; });
      stand.forEach(function (r) { r.move = prevStand ? prevRank[r.tid] - r.rank : null; });
      var fought = gyms.map(function (g) { return gw[g.tid]; }).filter(function (x) { return x.fights > 0; });
      var byPts = fought.slice().sort(function (a, b) { return b.pts - a.pts || b.fin - a.fin || b.w - a.w || a.gym.localeCompare(b.gym); });
      var topGym = byPts[0] || null;
      var worstGym = byPts.length > 1 ? byPts[byPts.length - 1] : null;
      if (worstGym && topGym && worstGym.pts === topGym.pts) worstGym = null;
      var rows = W.rows.slice().sort(function (a, b) { return b.p - a.p || a.name.localeCompare(b.name); });
      var topFighter = rows.length && rows[0].p > 0 ? rows[0] : null;
      var worstFighter = rows.length && rows[rows.length - 1].p < 0 ? rows[rows.length - 1] : null;
      var risers = stand.filter(function (r) { return r.move > 0; }).sort(function (a, b) { return b.move - a.move || a.rank - b.rank; }).slice(0, 3);
      var fallers = stand.filter(function (r) { return r.move < 0; }).sort(function (a, b) { return a.move - b.move || a.rank - b.rank; }).slice(0, 3);
      // Gym vs. Gym bouts (both corners rostered by different Gyms, flagged by the scorer)
      var hb = {};
      W.rows.forEach(function (r) { if (!r.h2h) return; var k = r.card + "|" + r.b; (hb[k] = hb[k] || []).push(r); });
      var matchups = Object.keys(hb).map(function (k) {
        var rs = hb[k], win = rs.filter(function (r) { return r.res === "W"; })[0] || null, lose = rs.filter(function (r) { return r.res === "L"; })[0] || null;
        var a = win || rs[0], b = lose || rs.filter(function (r) { return r !== a; })[0] || null;
        return { key: k, card: a.cardName, a: a, b: b, decided: !!(win && lose), doubled: rs.filter(function (r) { return r.base != null && r.base < 0; }).map(function (r) { return { row: r, base: r.base, p: r.p, extra: r.p - r.base }; }) };
      }).sort(function (x, y) { return (y.doubled.length ? 1 : 0) - (x.doubled.length ? 1 : 0) || x.card.localeCompare(y.card); });
      var doubledTotal = matchups.reduce(function (a, m) { return a + m.doubled.reduce(function (s, d) { return s + d.extra; }, 0); }, 0);
      var wkObj = {
        key: wk, index: wi + 1, label: "Week " + (wi + 1), range: rangeLabel(W.cards.map(function (c) { return c.date; })),
        cards: W.cards, rows: rows, gyms: gw, topGym: topGym, worstGym: worstGym, topFighter: topFighter, worstFighter: worstFighter,
        risers: risers, fallers: fallers, standings: stand, matchups: matchups, doubledTotal: doubledTotal, first: !prevStand
      };
      wkObj.summary = summary(wkObj, o);
      prevStand = stand;
      power.push(powerRank(wi + 1, stand));
      wkObj.power = power[power.length - 1];
      return wkObj;
    });

    function powerRank(k, stand) {
      var rows = gyms.map(function (g) {
        var h = hist[g.tid] || [], c = cum[g.tid] || { pts: 0, w: 0, fin: 0 };
        var form = h.slice(Math.max(0, h.length - FORM_WEEKS)).reduce(function (a, v) { return a + v; }, 0);
        return { tid: g.tid, gym: gName(g.tid), ai: !!g.ai, total: c.pts, w: c.w, fin: c.fin, form: form, last: h.length ? h[h.length - 1] : null, roster: roster[g.tid] || { score: 0, n: 0, booked: 0 } };
      });
      var nT = norm(rows.map(function (r) { return r.total; })), nF = norm(rows.map(function (r) { return r.form; })), nR = norm(rows.map(function (r) { return r.roster.score; }));
      rows.forEach(function (r, i) { r.score = k === 0 ? nR[i] : W_TOTAL * nT[i] + W_FORM * nF[i] + W_ROSTER * nR[i]; r.score = Math.round(r.score * 1000) / 10; });
      rows.sort(function (a, b) { return b.score - a.score || b.total - a.total || b.roster.score - a.roster.score || a.gym.localeCompare(b.gym); });
      rows.forEach(function (r, i) { r.rank = i + 1; });
      var prev = power[k - 1], pr = {};
      if (prev) prev.forEach(function (r) { pr[r.tid] = r.rank; });
      var formTop = rows.slice().sort(function (a, b) { return b.form - a.form; })[0], rosterTop = rows.slice().sort(function (a, b) { return b.roster.score - a.roster.score; })[0];
      rows.forEach(function (r) { r.move = prev ? pr[r.tid] - r.rank : null; r.blurb = blurb(r, k, rows.length, r === formTop && k > 0 && r.form > 0, r === rosterTop, o); });
      return rows;
    }
    return { weeks: weeks, power: power, latest: weeks.length ? weeks[weeks.length - 1] : null, weights: { total: W_TOTAL, form: W_FORM, roster: W_ROSTER, formWeeks: FORM_WEEKS } };
  }

  // ---------- auto-written text (punchy, no emojis, Gyms and fighters only)
  var T_OPEN = [
    "{top} owned {wk}, banking {topPts} behind {tf}.",
    "{wk} belonged to {top}. {topPts} on the board, led by {tf}.",
    "{top} came out swinging in {wk} and walked off with {topPts}, with {tf} doing the heavy lifting.",
    "Nobody hit harder than {top} in {wk}: {topPts}, sparked by {tf}."
  ];
  var T_OPEN_NOF = ["{top} took {wk} with {topPts}.", "{wk} went to {top}, who scraped together {topPts}."];
  var T_LOSE = [
    "On the other end, {worst} ate {worstPts}, and {wf} was the gut punch.",
    "{worst} had a night to forget at {worstPts}, with {wf} the costliest result.",
    "It got ugly for {worst}: {worstPts}, and {wf} did the most damage."
  ];
  var T_LOSE_NOF = ["{worst} brought up the rear at {worstPts}.", "{worst} limped out of the week at {worstPts}."];
  var T_H2H = [
    "Gym vs. Gym fights cost {nD} an extra {extra} points on the doubled penalty.",
    "The doubled penalty bit hard: an extra {extra} points gone in Gym vs. Gym bouts.",
    "Gym vs. Gym bouts drew blood, with the 2x penalty stripping an extra {extra} points."
  ];
  var T_RISE = ["{riser} made the biggest jump, climbing {n} to {rank}.", "{riser} surged {n} spots to {rank}.", "{riser} is moving, up {n} to {rank}."];
  var T_FALL = ["{faller} slid {n} to {rank}.", "{faller} dropped {n} spots to {rank}.", "{faller} took a tumble, down {n} to {rank}."];
  var T_LEAD = ["{leader} sits on top at {lpts}.", "{leader} holds first with {lpts}.", "{leader} owns the top spot at {lpts}."];
  var T_LEAD_TIE = ["It's a dead heat at the top at {lpts}.", "First place is shared at {lpts}."];
  var T_FIRST = ["The first standings of the season are in.", "The season is officially on the board."];

  function fRef(r) { return r ? r.name + " (" + r.gym + ", " + methodLabel(r) + ", " + signed(r.p) + ")" : ""; }
  function summary(w, o) {
    var seed = (o.leagueName || "") + w.key, out = [];
    if (w.topGym) {
      var v = { wk: w.label, top: w.topGym.gym, topPts: signed(w.topGym.pts) + " points", tf: w.topFighter && w.topFighter.tid === w.topGym.tid ? w.topFighter.name + "'s " + methodLabel(w.topFighter) : bestOf(w.topGym) };
      out.push(fill(v.tf ? pickT(T_OPEN, seed + "o") : pickT(T_OPEN_NOF, seed + "o"), v));
    } else out.push(w.label + " came and went without a rostered fighter on the scorecards.");
    if (w.worstGym && w.worstGym.pts < (w.topGym ? w.topGym.pts : 0)) {
      var wr = worstOf(w.worstGym);
      var vv = { worst: w.worstGym.gym, worstPts: signed(w.worstGym.pts), wf: wr ? wr.name + "'s " + methodLabel(wr) : "" };
      out.push(fill(wr && wr.p < 0 ? pickT(T_LOSE, seed + "l") : pickT(T_LOSE_NOF, seed + "l"), vv));
    }
    if (w.doubledTotal < 0) out.push(fill(pickT(T_H2H, seed + "h"), { nD: w.matchups.filter(function (m) { return m.doubled.length; }).length === 1 ? "one Gym" : "the losing Gyms", extra: Math.abs(w.doubledTotal) }));
    if (!w.first) {
      if (w.risers[0]) out.push(fill(pickT(T_RISE, seed + "r"), { riser: w.risers[0].gym, n: w.risers[0].move === 1 ? "one" : w.risers[0].move, rank: ordinal(w.risers[0].rank) }));
      if (w.fallers[0]) out.push(fill(pickT(T_FALL, seed + "f"), { faller: w.fallers[0].gym, n: -w.fallers[0].move === 1 ? "one" : -w.fallers[0].move, rank: ordinal(w.fallers[0].rank) }));
    } else out.push(pickT(T_FIRST, seed + "1"));
    var st = w.standings, ld = st[0];
    if (ld) { var tie = st[1] && st[1].rank === ld.rank; out.push(fill(tie ? pickT(T_LEAD_TIE, seed + "t") : pickT(T_LEAD, seed + "t"), { leader: ld.gym, lpts: signed(ld.pts) + " points" })); }
    return out.join(" ");
  }
  function bestOf(g) { var r = g.rows.slice().sort(function (a, b) { return b.p - a.p; })[0]; return r && r.p > 0 ? r.name + "'s " + methodLabel(r) : ""; }
  function worstOf(g) { var r = g.rows.slice().sort(function (a, b) { return a.p - b.p; })[0]; return r || null; }

  var B_TOP = ["The Gym to beat. Total points and form both say so.", "Sitting on the throne, and nobody has knocked them off yet.", "Top of the pile and fighting like it."];
  var B_RISE = ["Climbing fast after a big week.", "Hot hands, rising stock.", "Up {n} spots and not done yet."];
  var B_FALL = ["Slipping. Needs a bounce-back card.", "Down {n} after a rough stretch.", "Took some shots this week and it shows."];
  var B_FORM = ["Best form in the league over the last few cards.", "Nobody is hotter right now."];
  var B_COLD = ["Cold streak. The last few cards have hurt.", "Bleeding points lately. Time to work the wire."];
  var B_DEEP = ["Deepest roster on paper.", "Loaded roster. The points should follow."];
  var B_BOOKED = ["{b} booked on upcoming cards.", "{b} with fights on the way."];
  var B_NEWTOP = ["Took over the top spot. Now hold it.", "New No. 1. Up {n} and sitting on the throne."];
  var B_MID = ["Hanging around the middle, one big card from a jump.", "Steady, not spectacular.", "In the mix and waiting on a breakout night."];
  var B_LAST = ["Bottom of the rankings. Nowhere to go but up.", "Rock bottom for now. Free agency is calling."];
  var B_PRE = ["Preseason pick based on roster strength.", "Ranked on paper until the first card."];
  function blurb(r, k, n, hotForm, deep, o) {
    var seed = (o.leagueName || "") + r.tid + k;
    var bk = r.roster.booked ? " " + fill(pickT(B_BOOKED, seed + "b"), { b: r.roster.booked === 1 ? "One fighter" : r.roster.booked + " fighters" }) : "";
    if (k === 0) return (r.rank === 1 ? "Preseason favorite on roster strength." : deep ? pickT(B_DEEP, seed) : pickT(B_PRE, seed)) + bk;
    if (r.rank === 1 && r.move > 0) return fill(pickT(B_NEWTOP, seed), { n: r.move }) + bk;
    if (r.rank === 1) return pickT(B_TOP, seed) + bk;
    if (r.move >= 2) return fill(pickT(B_RISE, seed), { n: r.move }) + bk;
    if (r.move <= -2) return fill(pickT(B_FALL, seed), { n: -r.move }) + bk;
    if (hotForm) return pickT(B_FORM, seed) + bk;
    if (r.form < 0) return pickT(B_COLD, seed) + bk;
    if (r.rank === n && n > 2) return pickT(B_LAST, seed) + bk;
    if (deep) return pickT(B_DEEP, seed) + bk;
    return pickT(B_MID, seed) + bk;
  }

  /** plain text for the group chat (no emojis) */
  function shareText(w, o) {
    o = o || {};
    var L = [];
    L.push((o.leagueName ? o.leagueName + " " : "") + "Dynasty League \u00b7 " + w.label + " Recap" + (w.range ? " (" + w.range + ")" : ""));
    L.push(w.cards.map(function (c) { return c.name; }).join(" + "));
    L.push("");
    if (w.topGym) L.push("Top Gym: " + w.topGym.gym + " " + signed(w.topGym.pts));
    if (w.topFighter) L.push("Top fighter: " + w.topFighter.name + " " + signed(w.topFighter.p) + " (" + methodLabel(w.topFighter) + ", " + w.topFighter.gym + ")");
    if (w.worstGym) L.push("Biggest loser: " + w.worstGym.gym + " " + signed(w.worstGym.pts));
    if (w.worstFighter) L.push("Worst fighter: " + w.worstFighter.name + " " + signed(w.worstFighter.p) + " (" + methodLabel(w.worstFighter) + ", " + w.worstFighter.gym + ")");
    w.matchups.forEach(function (m) {
      if (m.decided) L.push("Gym vs. Gym: " + m.a.name + " (" + m.a.gym + ") beat " + m.b.name + " (" + m.b.gym + ")" + (m.doubled.length ? ", " + m.doubled.map(function (d) { return d.row.gym + " " + signed(d.base) + " doubled to " + signed(d.p); }).join(", ") : ""));
      else L.push("Gym vs. Gym: " + m.a.name + " vs. " + (m.b ? m.b.name : "") + " (" + methodLabel(m.a) + ")");
    });
    L.push("");
    L.push("Standings:");
    w.standings.forEach(function (r) { L.push(r.rank + ". " + r.gym + " " + signed(r.pts) + (r.move ? " (" + (r.move > 0 ? "up " : "down ") + Math.abs(r.move) + ")" : "")); });
    if (w.power && w.power.length) { L.push(""); L.push("Power Rankings:"); w.power.forEach(function (r) { L.push(r.rank + ". " + r.gym + (r.move ? " (" + (r.move > 0 ? "up " : "down ") + Math.abs(r.move) + ")" : "")); }); }
    L.push(""); L.push(w.summary);
    if (o.url) { L.push(""); L.push("Full recap: " + o.url); }
    return L.join("\n").replace(/\n{3,}/g, "\n\n");
  }

  return { build: build, shareText: shareText, weekStart: weekStart, methodLabel: methodLabel, methodShort: methodShort, capGym: capGym, signed: signed, plural: plural, ordinal: ordinal, SKIP: SKIP, WEIGHTS: { total: W_TOTAL, form: W_FORM, roster: W_ROSTER, formWeeks: FORM_WEEKS } };
});
