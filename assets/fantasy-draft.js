/**
 * The Garcia Report — Live fantasy draft client (current event: UFC 332)
 * Firebase Realtime Database under drafts/ufc332 (path comes from the page seed
 * / fantasy-firebase-config.js). Archived event: drafts/vegas121 (read-only now).
 *
 * UFC 332 rules: snake draft, 5 fighters per coach, 90s pick clock with
 * auto-pick, and NO same-bout rule — any undrafted fighter is a legal pick
 * (manual or auto). Draft order = SEED.draftOrder (single config array in
 * content/fantasy-ufc-332.json → "draftOrder"); it is re-applied from the
 * config while the room is still in the lobby and frozen at Start.
 * When __TGR_FIREBASE_READY__ is false, runs a local preview (localStorage)
 * so the UX can be tested; live multi-device sync starts once config is filled.
 */
(function () {
  "use strict";

  var ROOM_DEFAULT = "GARCIA332";
  var DRAFT_PATH = "drafts/ufc332";
  // Team count comes from SEED.draftOrder (UFC 332: 4 coaches). TOTAL_PICKS =
  // coaches × SLOTS and is recomputed below once the seed is parsed.
  var TOTAL_PICKS = 20;
  var SLOTS = 5;
  var PICK_SECONDS = 90;
  var ORDER_FALLBACK = ["open1", "open3", "tgr", "open2"];

  var seedEl = document.getElementById("fd-seed");
  var appEl = document.getElementById("fd-app");
  if (!seedEl || !appEl) return;

  var SEED;
  try {
    SEED = JSON.parse(seedEl.textContent);
  } catch (e) {
    appEl.innerHTML = '<p class="fd-error">Draft seed data failed to load.</p>';
    return;
  }

  // Self-serve league mode (fantasy-leagues.js mounts this script with SEED.league):
  // the draft lives at leagues/<CODE>/draft, seats are pre-claimed by league
  // membership, and the signed-in member is put straight into their own seat.
  var LEAGUE = SEED.league || null;
  // Exactly one human (everyone else is an AI team): no pick clock, never auto-pick for the human.
  var NO_CLOCK = !!(LEAGUE && Number(LEAGUE.humanCount) === 1);
  var COUNTDOWN_MS = 90 * 1000;
  var serverOffset = 0; // RTDB .info/serverTimeOffset, so every client agrees on the countdown
  var ROOM_CODE = (SEED.roomCode || window.__TGR_DRAFT_ROOM_CODE__ || ROOM_DEFAULT).toUpperCase();
  DRAFT_PATH = SEED.draftPath || window.__TGR_DRAFT_PATH__ || DRAFT_PATH;
  var EVENT_KEY = SEED.eventKey || DRAFT_PATH.split("/").pop() || "event";
  // Per-event storage so a Vegas 121 seat/session never leaks into UFC 332.
  var LS_KEY = "tgr-draft-" + EVENT_KEY + "-v1";
  var LS_SESSION = "tgr-draft-session-" + EVENT_KEY + "-v1";
  var CONFIG_ORDER =
    Array.isArray(SEED.draftOrder) && SEED.draftOrder.length >= 2
      ? SEED.draftOrder.slice()
      : ORDER_FALLBACK.slice();
  if (SEED.format && Number(SEED.format.fightersPerTeam) > 0) {
    SLOTS = Number(SEED.format.fightersPerTeam);
  }
  var NUM_TEAMS = CONFIG_ORDER.length;
  TOTAL_PICKS = NUM_TEAMS * SLOTS;
  // Default seat labels [team name, coach] from the page seed (content JSON teams).
  var SEAT_LABELS = {
    tgr: ["The Garcia Report", "TheGarciaReport"],
    open1: ["Ferm20", "Ferm20"],
    open2: ["Rajmamba24", "Rajmamba24"],
    open3: ["BigFermPussyLips7", "BigFermPussyLips7"],
  };
  (SEED.teams || []).forEach(function (t) {
    if (t && t.id) SEAT_LABELS[t.id] = [t.name || t.id, t.coach || t.manager || t.name || ""];
  });
  var FIREBASE_READY = !!window.__TGR_FIREBASE_READY__;
  var CONFIG = window.__TGR_FIREBASE_CONFIG__ || {};
  if (SEED.format && Number(SEED.format.pickSeconds) > 0) {
    PICK_SECONDS = Number(SEED.format.pickSeconds);
  }

  var state = {
    mode: "join", // join | lobby | drafting | complete
    draft: null,
    session: loadSession(),
    pendingFighter: null,
    busy: false,
    expireBusy: false,
    error: "",
    spectator: false,
    clientId: null,
  };
  var timerUiInterval = null;

  state.clientId = state.session.clientId || makeId("c");
  state.session.clientId = state.clientId;
  saveSession();

  /* ---------- helpers ---------- */
  function makeId(prefix) {
    return (
      (prefix || "id") +
      "-" +
      Math.random().toString(36).slice(2, 10) +
      Date.now().toString(36).slice(-4)
    );
  }

  function now() {
    return Date.now() + serverOffset;
  }
  // Milliseconds until pick 1 goes on the clock (0 = no pre-draft countdown running).
  function countdownLeft(d) {
    var st = d && d.meta && Number(d.meta.startsAt);
    if (!st || d.meta.status !== "drafting" || Number(d.meta.pickIndex) !== 0) return 0;
    return Math.max(0, st + COUNTDOWN_MS - now());
  }
  function inCountdown(d) { return countdownLeft(d) > 0; }
  var countdownEndedFor = null;
  function endCountdown(d) {
    // Countdown is over: arm pick 1's clock from the countdown's end (server time), so the first pick gets a full clock.
    var key = d.meta.startsAt;
    if (countdownEndedFor === key) return;
    countdownEndedFor = key;
    render();
    if (!adapter || state.spectator || !state.session.teamId || NO_CLOCK) return;
    adapter.transaction(function (cur) {
      if (!cur || !cur.meta || cur.meta.status !== "drafting" || Number(cur.meta.pickIndex) !== 0) return;
      if (!cur.meta.startsAt || cur.meta.pickDeadlineMs) return;
      var begin = Number(cur.meta.startsAt) + COUNTDOWN_MS;
      cur.meta.pickSeconds = PICK_SECONDS;
      cur.meta.pickStartedAt = begin;
      cur.meta.pickDeadlineMs = begin + PICK_SECONDS * 1000;
      return cur;
    }).catch(function () {});
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /* ---------- Crowned team display (display only — Firebase/JSON names untouched) ----------
   * Mirrors makeCrown() in build.js. Keyed on team id: SEED.crowned (content JSON
   * "crowned": ["open1"]), falling back to open1 (last event's King of The Ring).
   * displayTeamName(id, name)            → "Ferm20" (escaped HTML, no inline crowns)
   * displayTeamName(id, name, {top:true}) → name + the single glowing crown centered above
   * crownText(str)                        → escaped prose; stray 👑 around crowned names stripped
   * Exactly one crown per name display: only the {top:true} crown above the name. */
  var CROWN = "\uD83D\uDC51";
  var CROWNED_IDS =
    SEED && Array.isArray(SEED.crowned) ? SEED.crowned.map(String) : ["open1"];
  var crownRe = null;

  function stripCrowns(name) {
    return String(name == null ? "" : name).replace(
      /^(?:\s|\uD83D\uDC51)+|(?:\s|\uD83D\uDC51)+$/g,
      ""
    );
  }

  function isCrowned(id) {
    return id != null && CROWNED_IDS.indexOf(String(id)) !== -1;
  }

  function reEsc(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function setCrownNames(teamList) {
    var names = [];
    (teamList || []).forEach(function (t) {
      if (!t || !isCrowned(t.id)) return;
      [t.name, t.owner, t.coach, t.manager].forEach(function (n) {
        var c = stripCrowns(n);
        if (c && names.indexOf(c) === -1) names.push(c);
      });
    });
    names.sort(function (a, b) {
      return b.length - a.length;
    });
    crownRe = names.length
      ? new RegExp(
          "(^|[^A-Za-z0-9_])(?:" + CROWN + "\\s*)?(" +
            names.map(function (n) { return reEsc(esc(n)); }).join("|") +
            ")(?![A-Za-z0-9_])(?:\\s*" + CROWN + ")?",
          "g"
        )
      : null;
  }

  // AI teams (league mode): SEED.teams[].ai. Every display of the team name carries an AI badge.
  var AI_IDS = {};
  var AI_STRATEGY = {};
  (SEED.teams || []).forEach(function (t) {
    if (t && t.ai) { AI_IDS[t.id] = true; AI_STRATEGY[t.id] = t.strategy || "balanced"; }
  });
  var AI_BADGE = ' <span class="fd-ai" title="AI-controlled team">AI</span>';

  function displayTeamName(teamId, name, opts) {
    var out = displayTeamNameBase(teamId, name, opts);
    return AI_IDS[teamId] ? out + AI_BADGE : out;
  }

  function displayTeamNameBase(teamId, name, opts) {
    var n = stripCrowns(name);
    if (!isCrowned(teamId) || !n) return esc(name);
    if (opts && opts.top) {
      return (
        '<span class="fx-crowned fx-crowned-top">' +
        '<span class="fx-crown-top" aria-hidden="true">' + CROWN + "</span>" +
        '<span class="fx-crowned-line">' + esc(n) + "</span>" +
        "</span>"
      );
    }
    return esc(n);
  }

  function displayTeamNamePlain(teamId, name) {
    var n = stripCrowns(name);
    return isCrowned(teamId) && n ? n : String(name == null ? "" : name);
  }

  function crownText(str) {
    var out = esc(str);
    return crownRe
      ? out.replace(crownRe, function (m, pre, n) {
          return pre + n;
        })
      : out;
  }

  setCrownNames(SEED.teams || []);

  function refreshCrownNames(d) {
    var list = [];
    var teams = (d && d.teams) || {};
    Object.keys(teams).forEach(function (id) {
      var t = teams[id];
      if (t) list.push({ id: t.id || id, name: t.name, owner: t.owner });
    });
    setCrownNames(list.concat(SEED.teams || []));
  }

  function loadSession() {
    try {
      return JSON.parse(localStorage.getItem(LS_SESSION) || "{}") || {};
    } catch (e) {
      return {};
    }
  }

  function saveSession() {
    try {
      localStorage.setItem(LS_SESSION, JSON.stringify(state.session));
    } catch (e) {}
  }

  function initials(name, fallback) {
    if (fallback) return String(fallback);
    var parts = String(name || "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (!parts.length) return "?";
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  /** Total picks for this room: coaches in the (frozen) snake order × roster slots. */
  function totalPicks(d) {
    var order = (d && d.meta && d.meta.snakeOrder) || CONFIG_ORDER;
    return (order.length || NUM_TEAMS) * SLOTS + ((d && d.meta && Number(d.meta.meCount)) || 0);
  }
  /* Boxing Main Event round (draft.me, draft.meta.meCount): the first meCount picks each take ONE exclusive combo of
   * (fighter x method/round window | shared Draw) instead of a fighter. Rules enforce one open combo per pick and one pick per team. */
  function ME(d) { return d && d.me && d.me.combos ? d.me : null; }
  function isMeTurn(d) { return !!(ME(d) && d.meta && Number(d.meta.meCount) > 0 && d.meta.pickIndex < d.meta.meCount); }
  function meOrdered(me) {
    return Object.keys(me.combos).sort(function (a, b) { return me.combos[a].ord - me.combos[b].ord; });
  }
  function meOwner(d, cid) {
    var p = (d.me && d.me.picks) || {};
    var ids = Object.keys(p);
    for (var i = 0; i < ids.length; i++) if (p[ids[i]] === cid) return ids[i];
    var log = d.log || [];
    for (var j = 0; j < log.length; j++) if (log[j] && log[j].comboId === cid) return log[j].teamId;
    return null;
  }
  function meCtxFor(d) {
    var kor = {};
    Object.keys(FMETA).forEach(function (id) { kor[id] = FMETA[id].kor; });
    return window.TGRScoring.meCtx(d.me, d.lines || {}, kor);
  }
  function meSettings() { return (LEAGUE && LEAGUE.scoring) || null; }

  function teamForPick(snakeOrder, pickIndex) {
    var order = snakeOrder || [];
    var n = order.length;
    if (!n) return null;
    var round = Math.floor(pickIndex / n);
    var pos = pickIndex % n;
    var idx = round % 2 === 0 ? pos : n - 1 - pos;
    return order[idx];
  }

  function buildPoolFromSeed() {
    var pool = {};
    (SEED.bouts || []).forEach(function (bout) {
      ["fighterA", "fighterB"].forEach(function (side) {
        var f = bout[side];
        if (!f || !f.id) return;
        var opp = bout[side === "fighterA" ? "fighterB" : "fighterA"];
        pool[f.id] = {
          id: f.id,
          name: f.name,
          initials: f.initials || null,
          rank: f.rank == null ? null : f.rank,
          boutId: bout.id,
          opponentId: opp ? opp.id : null,
          weight: bout.weightClass || "",
          card: bout.card || "prelims",
          available: true,
        };
      });
    });
    return pool;
  }

  // BetOnline moneylines from content/fantasy-ufc-332.json (bouts[].fighterX.odds),
  // read from the page seed by fighter id so live RTDB pool data stays untouched.
  var ODDS = {};
  (SEED.bouts || []).forEach(function (bout) {
    ["fighterA", "fighterB"].forEach(function (side) {
      var f = bout[side];
      if (f && f.id && f.odds && f.odds.moneyline) ODDS[f.id] = f.odds;
    });
  });

  // Record + age (age computed from verified DOB at build time) from the page seed.
  var FMETA = {}, BOUT_INFO = {};
  (SEED.bouts || []).forEach(function (bout) {
    BOUT_INFO[bout.id] = { title: !!bout.title, rounds: bout.rounds || null };
    ["fighterA", "fighterB"].forEach(function (side) {
      var f = bout[side];
      if (f && f.id) FMETA[f.id] = { record: f.record || "", age: f.age != null ? f.age : null, fin: f.fin == null ? null : Number(f.fin), sig: f.sig == null ? null : Number(f.sig),
        kd: f.avgKD == null ? null : Number(f.avgKD), td: f.avgTD == null ? null : Number(f.avgTD), tds: f.avgTDS == null ? null : Number(f.avgTDS), gc: f.avgGC == null ? null : Number(f.avgGC),
        kor: f.kor == null ? null : Number(f.kor), subr: f.subr == null ? null : Number(f.subr), grap: !!f.grap };
    });
  });

  function fighterMetaHtml(fighterId) {
    var m = FMETA[fighterId];
    if (!m || (!m.record && m.age == null)) return "";
    return (
      '<span class="fd-fighter-meta">' +
      (m.record ? '<span class="fd-rec">' + esc(m.record) + "</span>" : "") +
      (m.age != null ? '<span class="fd-age">Age ' + esc(String(m.age)) + "</span>" : "") +
      "</span>"
    );
  }

  // "Last pick: Kai Kamaka III → Ferm20" — newest non-skipped log entry (live from RTDB).
  function lastPickHtml(d, extraCls) {
    var log = (d && d.log) || [];
    if (!Array.isArray(log)) log = Object.keys(log).map(function (k) { return log[k]; });
    var e = null;
    for (var i = log.length - 1; i >= 0; i--) {
      if (log[i] && (log[i].fighterId || log[i].comboId) && !log[i].skipped) { e = log[i]; break; }
    }
    var cls = "fd-lastpick" + (extraCls ? " " + extraCls : "");
    if (!e) return '<span class="' + cls + ' none">Last pick: —</span>';
    if (e.comboId) {
      var tm = d.teams && d.teams[e.teamId];
      return '<span class="' + cls + '"><span class="fd-lastpick-label">Last pick' + (e.pickNumber ? " #" + esc(String(e.pickNumber)) : "") + ':</span> <strong>' +
        esc(window.TGRScoring.meLabel(d.me, e.comboId)) + '</strong> <span class="fd-lastpick-to"><span class="fd-lastpick-arrow">\u2192</span> <strong>' +
        displayTeamName(e.teamId, (tm && (tm.name || tm.owner)) || e.teamId) + "</strong>" + (e.auto ? ' <em class="fd-lastpick-auto">auto</em>' : "") + "</span></span>";
    }
    var f = d.pool && d.pool[e.fighterId];
    var t = d.teams && d.teams[e.teamId];
    return (
      '<span class="' + cls + '"><span class="fd-lastpick-label">Last pick' +
      (e.pickNumber ? " #" + esc(String(e.pickNumber)) : "") +
      ':</span> <strong>' +
      esc((f && f.name) || e.fighterId) +
      "</strong> " +
      oddsPill(e.fighterId) +
      ' <span class="fd-lastpick-to"><span class="fd-lastpick-arrow">\u2192</span> <strong>' +
      displayTeamName(e.teamId, (t && (t.name || t.owner)) || e.teamId) +
      "</strong>" +
      (e.auto ? ' <em class="fd-lastpick-auto">auto</em>' : "") +
      "</span></span>"
    );
  }

  // Underdog win boost tag (Vegas 122+): odds.underdogMult from the locked lines in content JSON.
  function dogRuleHtml() {
    var ub = SEED.scoring && SEED.scoring.underdogBoost;
    if (!ub || !ub.summary) return "";
    return '<p class="fd-muted fx-dog-note"><strong>\uD83D\uDC36 Underdog win boost:</strong> ' + esc(ub.summary) + "</p>";
  }

  // League custom scoring (fantasy-leagues.js passes SEED.league.scoring; shared rules in league-scoring.js).
  // Sport (Dec 9, 2026): LEAGUE.sport is "boxing" or "ufc" (absent = ufc); boxing has its own fields and no boost.
  var SPORT = LEAGUE && LEAGUE.sport === "boxing" ? "boxing" : "ufc";
  var SC = (LEAGUE && window.TGRScoring) ? window.TGRScoring.sport(SPORT).normalize(LEAGUE.scoring || null) : null;
  // Banded formula from SEED.scoring.underdogBoost.formula (mirrors the scoring script).
  function underdogMult(line) {
    if (SC) return SPORT === "boxing" ? 1 : window.TGRScoring.dogMult(line, SC.dog);
    var F = SEED.scoring && SEED.scoring.underdogBoost && SEED.scoring.underdogBoost.formula;
    if (!F || line == null) return 1;
    var n = Number(String(line).replace(/\u2212/g, "-").replace(/[^0-9+\-.]/g, ""));
    if (!isFinite(n) || n < F.minLine) return 1;
    if (n <= F.firstBandMax) return F.firstBandMult;
    return Math.round((F.stepStartMult + F.stepIncrement * Math.floor((n - F.stepStart) / F.stepSize)) * 100) / 100;
  }

  function dogTag(fighterId) {
    var o = ODDS[fighterId];
    var m = o ? underdogMult(o.moneyline) : 1;
    if (!m || m <= 1) return "";
    return (
      '<span class="fd-dog" title="Underdog win boost: ' +
      esc(String(m)) +
      'x fight points if this fighter wins">\uD83D\uDC36 ' +
      esc(String(m)) +
      "x if win</span>"
    );
  }

  function oddsPill(fighterId) {
    var o = ODDS[fighterId];
    if (!o) return "";
    var line = String(o.moneyline);
    var fav = o.role ? o.role === "favorite" : /^-/.test(line);
    return (
      '<span class="fd-ml ' +
      (fav ? "fav" : "dog") +
      '" title="BetOnline moneyline">' +
      esc(line.replace(/^-/, "\u2212")) +
      "</span>"
    );
  }

  function draftedByTeam(d, fighterId) {
    var ids = Object.keys((d && d.teams) || {});
    for (var i = 0; i < ids.length; i++) {
      var t = d.teams[ids[i]];
      if (t && (t.roster || []).indexOf(fighterId) !== -1) return ids[i];
    }
    var log = (d && d.log) || [];
    for (var j = 0; j < log.length; j++) {
      if (log[j].fighterId === fighterId) return log[j].teamId;
    }
    return null;
  }

  function emptyRoster() {
    var r = [];
    for (var i = 0; i < SLOTS; i++) r.push(null);
    return r;
  }

  function emptyTeam(id, name, owner, claimed) {
    return {
      id: id,
      name: name,
      owner: owner || "",
      claimed: !!claimed,
      roster: emptyRoster(),
      picks: [],
    };
  }

  /** Roster rebuilt from picks[] (pickNumber order). Firebase RTDB strips null
   *  array slots, so a stored roster comes back short (e.g. ["a"]); picks[] is
   *  the dense source of truth. */
  function rosterFromPicks(picks) {
    var r = emptyRoster();
    (picks || [])
      .filter(function (p) {
        return p && p.fighterId;
      })
      .slice()
      .sort(function (a, b) {
        return (a.pickNumber || 0) - (b.pickNumber || 0);
      })
      .forEach(function (p, i) {
        if (i < SLOTS) r[i] = p.fighterId;
      });
    return r;
  }


  function ensureTeamShape(id, t) {
    var L = SEAT_LABELS[id] || [id, ""];
    if (!t) return emptyTeam(id, L[0], L[1], false);
    t.id = t.id || id;
    if (!t.name) t.name = L[0];
    if (t.owner == null) t.owner = L[1];
    // Old room data can carry the site owner's personal name; show the username instead.
    if (typeof t.owner === "string" && /^george( garcia)?$/i.test(t.owner.trim())) t.owner = "TheGarciaReport";
    if (typeof t.claimed !== "boolean") t.claimed = false;
    if (!Array.isArray(t.picks)) t.picks = [];
    if (!Array.isArray(t.roster) || t.roster.length !== SLOTS) {
      // Short/missing roster (RTDB dropped null slots): rebuild from picks
      // instead of wiping it, so earlier picks are never lost.
      t.roster = rosterFromPicks(t.picks);
    }
    return t;
  }

  function normalizeDraft(d) {
    if (!d || typeof d !== "object") return createInitialDraft();
    if (!d.meta || typeof d.meta !== "object") d.meta = {};
    if (!d.meta.leagueName) {
      d.meta.leagueName = SEED.leagueName || "Garcia Report Fantasy — UFC 332";
    }
    if (!d.meta.status) d.meta.status = "lobby";
    if (d.meta.round == null) d.meta.round = 1;
    if (d.meta.pickIndex == null) d.meta.pickIndex = 0;
    if (d.meta.version == null) d.meta.version = 0;
    if (d.meta.pickSeconds == null) d.meta.pickSeconds = PICK_SECONDS;
    if (!d.meta.draftLockAt && SEED.draftLock) d.meta.draftLockAt = SEED.draftLock;
    // While in the lobby the config array is authoritative (flip it in
    // content/fantasy-ufc-332.json → draftOrder, rebuild). Frozen at Start.
    if (
      d.meta.status === "lobby" ||
      !Array.isArray(d.meta.snakeOrder) ||
      !d.meta.snakeOrder.length
    ) {
      d.meta.snakeOrder = CONFIG_ORDER.slice();
    }
    if (!d.teams || typeof d.teams !== "object") d.teams = {};
    seatIds().forEach(function (id) {
      d.teams[id] = ensureTeamShape(id, d.teams[id]);
    });
    // Keep TGR display name stable until claimed.
    if (d.teams.tgr && !d.teams.tgr.claimed) {
      d.teams.tgr.name = "The Garcia Report";
      if (!d.teams.tgr.owner) d.teams.tgr.owner = "TheGarciaReport";
    }
    if (!Array.isArray(d.log)) d.log = [];
    if (!d.pool) d.pool = buildPoolFromSeed();
    return d;
  }

  function createInitialDraft() {
    var order = CONFIG_ORDER.slice();
    var teams = {};
    (SEED.teams || []).forEach(function (t) {
      teams[t.id] = emptyTeam(
        t.id,
        t.name,
        t.coach || t.manager || "",
        t.id === "tgr" ? false : false
      );
      // Pilot: TGR pretends reserved but must still be claimed at join (no password).
      if (t.id === "tgr") {
        teams[t.id].name = "The Garcia Report";
        teams[t.id].owner = "TheGarciaReport";
        teams[t.id].claimed = false;
      }
    });
    seatIds().forEach(function (id) {
      if (!teams[id]) {
        var L = SEAT_LABELS[id] || [id, ""];
        teams[id] = emptyTeam(id, L[0], L[1], false);
      }
    });
    return {
      meta: {
        leagueName: SEED.leagueName || "Garcia Report Fantasy — UFC 332",
        updatedAt: now(),
        status: "lobby",
        draftLockAt: SEED.draftLock || "",
        snakeOrder: order,
        round: 1,
        pickIndex: 0,
        pickSeconds: PICK_SECONDS,
        pickDeadlineMs: null,
        version: 1,
      },
      teams: teams,
      pool: buildPoolFromSeed(),
      log: [],
      presence: {},
    };
  }

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  /* ---------- storage adapters ---------- */
  var adapter = null;

  function LocalAdapter() {
    this._listeners = [];
    this._bc = null;
    try {
      if (typeof BroadcastChannel !== "undefined") {
        this._bc = new BroadcastChannel("tgr-draft-" + EVENT_KEY);
        var self = this;
        this._bc.onmessage = function (ev) {
          if (ev && ev.data === "refresh") self._emit(self._read());
        };
      }
    } catch (e) {}
  }

  LocalAdapter.prototype._read = function () {
    try {
      var raw = localStorage.getItem(LS_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) {}
    var d = createInitialDraft();
    this._write(d);
    return d;
  };

  LocalAdapter.prototype._write = function (data) {
    localStorage.setItem(LS_KEY, JSON.stringify(data));
    try {
      if (this._bc) this._bc.postMessage("refresh");
    } catch (e) {}
  };

  LocalAdapter.prototype._emit = function (data) {
    this._listeners.forEach(function (fn) {
      try {
        fn(data);
      } catch (e) {}
    });
  };

  LocalAdapter.prototype.onValue = function (cb) {
    this._listeners.push(cb);
    cb(this._read());
  };

  LocalAdapter.prototype.transaction = function (updater) {
    var cur = this._read();
    var next = updater(cur);
    if (next === undefined) return Promise.resolve({ committed: false, snapshot: cur });
    this._write(next);
    this._emit(next);
    return Promise.resolve({ committed: true, snapshot: next });
  };

  LocalAdapter.prototype.setPresence = function (clientId, payload) {
    var self = this;
    return this.transaction(function (d) {
      if (!d) d = createInitialDraft();
      if (!d.presence) d.presence = {};
      d.presence[clientId] = payload;
      d.meta.updatedAt = now();
      return d;
    });
  };

  LocalAdapter.prototype.clearPresence = function (clientId) {
    return this.transaction(function (d) {
      if (!d || !d.presence) return d;
      delete d.presence[clientId];
      return d;
    });
  };

  function FirebaseAdapter(db, path) {
    this.ref = db.ref(path);
    this._db = db;
  }

  FirebaseAdapter.prototype.onValue = function (cb) {
    var self = this;
    this.ref.on(
      "value",
      function (snap) {
        var val = snap.val();
        if (!val && LEAGUE) {
          // League drafts are created by the commissioner's Start; never seed one here.
          return;
        }
        if (!val) {
          var init = createInitialDraft();
          self.ref
            .transaction(function (current) {
              if (current === null) return init;
              return;
            })
            .then(function () {})
            .catch(function () {});
          cb(init);
          return;
        }
        cb(normalizeDraft(val));
      },
      function (err) {
        state.error = (err && err.message) || "Firebase connection error";
        render();
      }
    );
  };

  FirebaseAdapter.prototype.transaction = function (updater) {
    return this.ref.transaction(function (current) {
      current = normalizeDraft(current);
      return updater(current);
    });
  };

  FirebaseAdapter.prototype.setPresence = function (clientId, payload) {
    return this.ref.child("presence").child(clientId).set(payload);
  };

  FirebaseAdapter.prototype.clearPresence = function (clientId) {
    return this.ref.child("presence").child(clientId).remove();
  };

  function initAdapter() {
    if (FIREBASE_READY && typeof firebase !== "undefined" && CONFIG.apiKey && CONFIG.databaseURL) {
      try {
        if (!firebase.apps.length) firebase.initializeApp(CONFIG);
        var db = firebase.database();
        db.ref(".info/serverTimeOffset").on("value", function (sn) { serverOffset = Number(sn.val()) || 0; });
        adapter = new FirebaseAdapter(db, DRAFT_PATH);
        // League gyms handed to the A.I. after the draft started (leagues/<code>/handoffs/<seat>): treat them as A.I.
        // teams live, so the remaining players' draft rooms pick for them.
        if (LEAGUE && LEAGUE.code && /^leagues\//.test(DRAFT_PATH)) {
          db.ref("leagues/" + LEAGUE.code + "/handoffs").on("value", function (sn) {
            var ho = sn.val() || {}, changed = false;
            Object.keys(ho).forEach(function (st) {
              if (ho[st] && !AI_IDS[st]) { AI_IDS[st] = true; AI_STRATEGY[st] = ho[st].strategy || "balanced"; changed = true; }
            });
            if (changed) { try { render(); } catch (e) {} try { maybeDriveBot(); } catch (e) {} }
          });
        }
        return "firebase";
      } catch (e) {
        console.warn("Firebase init failed, falling back to local preview", e);
      }
    }
    adapter = new LocalAdapter();
    return "local";
  }

  var adapterKind = initAdapter();

  /* ---------- draft mutations ---------- */
  function applyClaim(d, teamId, displayName) {
    if (!d || !d.teams || !d.teams[teamId]) return { ok: false, error: "Unknown team" };
    if (d.meta.status !== "lobby") return { ok: false, error: "Draft already started" };
    var team = d.teams[teamId];
    if (team.claimed) return { ok: false, error: "That seat is already taken" };
    team.claimed = true;
    team.owner = displayName;
    if (teamId !== "tgr") {
      team.name = displayName;
    }
    d.meta.updatedAt = now();
    d.meta.version = (d.meta.version || 0) + 1;
    return { ok: true };
  }

  /** Every coach seat, in draft order (SEED.draftOrder — 4 for UFC 332). */
  function seatIds() {
    return CONFIG_ORDER.slice();
  }

  function unclaimedSeats(d) {
    var teams = (d && d.teams) || {};
    return seatIds().filter(function (id) {
      return !teams[id] || !teams[id].claimed;
    });
  }

  function seatLabel(d, id) {
    var t = d && d.teams && d.teams[id];
    return (t && (t.name || t.owner)) || id;
  }

  function applyStart(d) {
    if (!d || d.meta.status !== "lobby") return { ok: false, error: "Not in lobby" };
    var missing = unclaimedSeats(d);
    if (missing.length) {
      return {
        ok: false,
        error:
          "Need all " +
          NUM_TEAMS +
          " seats claimed before starting (waiting on " +
          missing.map(function (id) {
            return seatLabel(d, id);
          }).join(", ") +
          "). Snake stalls on empty seats.",
      };
    }
    d.meta.status = "drafting";
    d.meta.snakeOrder = CONFIG_ORDER.slice();
    d.meta.round = 1;
    d.meta.pickIndex = 0;
    d.meta.pickSeconds = PICK_SECONDS;
    d.meta.pickStartedAt = now();
    d.meta.pickDeadlineMs = now() + PICK_SECONDS * 1000;
    d.meta.updatedAt = now();
    d.meta.version = (d.meta.version || 0) + 1;
    return { ok: true };
  }

  /**
   * UFC 332: no same-bout rule. Any undrafted fighter is legal for any coach,
   * including the opponent of someone already on that roster. Auto-pick uses
   * this same function, so manual and auto picks follow identical rules.
   */
  function legalFightersForTeam(d, teamId) {
    var team = d.teams[teamId];
    if (!team) return [];
    var list = [];
    Object.keys(d.pool || {}).forEach(function (fid) {
      var f = d.pool[fid];
      if (!f || !f.available) return;
      list.push(f);
    });
    return list;
  }

  function chooseAutoPick(d, teamId) {
    var legal = legalFightersForTeam(d, teamId);
    if (!legal.length) return null;
    // Sort + seeded index so Firebase transaction retries stay idempotent
    // for the same pickIndex/version (still varies across picks).
    legal.sort(function (a, b) {
      if (a.id < b.id) return -1;
      if (a.id > b.id) return 1;
      return 0;
    });
    var seed =
      ((d.meta && d.meta.pickIndex) || 0) * 31 +
      ((d.meta && d.meta.version) || 0) * 17 +
      String(teamId || "").length * 13;
    var idx = Math.abs(seed) % legal.length;
    return legal[idx].id;
  }

  /* ---------- AI teams (league mode) ----------
   * Bots are just seats whose picks any league member's client may make (the RTDB rules allow
   * that for seats listed in leagues/<code>/bots, and nothing else). A bot "thinks" for 2-4 s,
   * then makes a normal pick through the same transaction + applyPick() as a human, so every
   * rule (turn order, no duplicates, roster size) applies. Several open tabs just race; the
   * first transaction wins and the rest see "Pick already taken". Bots add no connections. */
  var BOT_MIN_MS = 2000;
  var BOT_MAX_MS = 4000;
  var botTimer = null;
  var botIdx = -1;
  var botFails = 0;

  function impliedProb(line) {
    if (line == null) return null;
    var n = Number(String(line).replace(/\u2212/g, "-").replace(/[^0-9+\-.]/g, ""));
    if (!isFinite(n) || n === 0) return null;
    return n < 0 ? -n / (-n + 100) : 100 / (n + 100);
  }

  /** Win probability with the sportsbook margin removed (uses the opponent's line when known). */
  function winProb(f) {
    var o = ODDS[f.id];
    var p = o ? impliedProb(o.moneyline) : null;
    if (p == null) return 0.5;
    var opp = f.opponentId && ODDS[f.opponentId] ? impliedProb(ODDS[f.opponentId].moneyline) : null;
    return opp != null ? p / (p + opp) : p;
  }

  /* Each bot estimates a fighter's points under THIS league's scoring (custom or standard) from the
   * data on the site: win chance from the locked lines, finish rate, and per-fight averages of
   * knockdowns, sig. strikes, takedowns, takedowns stopped and official ground control time.
   * Then its style decides what it weighs most. A little randomness keeps drafts different. */
  function poolAvg(key, fallback) {
    var xs = [];
    Object.keys(FMETA).forEach(function (id) { var v = FMETA[id][key]; if (v != null && isFinite(v)) xs.push(v); });
    return xs.length ? xs.reduce(function (a, b) { return a + b; }, 0) / xs.length : fallback;
  }
  var BOT_AVG = null;
  /* Boxing: win chance from the locked lines; KO share of wins from the record; title and upset bonuses;
   * knockdowns expected roughly with KO power. Strategies: favorites, underdogs (upset hunter),
   * finisher (KO hunter), balanced. */
  function boxParts(f, sc) {
    var m = FMETA[f.id] || {};
    var p = winProb(f);
    var line = ODDS[f.id] ? ODDS[f.id].moneyline : null;
    var ln = line == null ? null : Number(String(line).replace(/\u2212/g, "-").replace(/[^0-9+\-.]/g, ""));
    var dog = ln != null && isFinite(ln) && ln >= 100;
    var kor = m.kor != null && isFinite(m.kor) ? m.kor : 0.5;
    var bi = BOUT_INFO[f.boutId] || {};
    var koPts = sc.ko + 0.35 * sc.e13 + 0.3 * sc.e46;
    var winPts = kor * koPts + (1 - kor) * (0.75 * sc.ud + 0.1 * sc.md + 0.15 * sc.sd) + (bi.title ? sc.title : 0);
    var kdF = 0.3 + 0.9 * kor;
    var ev = p * winPts + kdF * sc.kd - (1 - p) * (sc.loss + 0.5 * sc.kdl);
    var evDog = ev + (dog ? p * sc.upset : 0);
    return { p: p, mult: dog ? 1.5 : 1, ev: evDog, evDog: evDog, finish: p * kor * koPts + kdF * sc.kd, grapple: 0 };
  }
  function botParts(f, sc) {
    if (SPORT === "boxing") return boxParts(f, sc);
    if (!BOT_AVG) BOT_AVG = { fin: poolAvg("fin", 0.5), sig: poolAvg("sig", 30), kd: poolAvg("kd", 0.2), td: poolAvg("td", 0.8), tds: poolAvg("tds", 0.8), gc: poolAvg("gc", 90) };
    var m = FMETA[f.id] || {};
    function v(k) { return m[k] == null || !isFinite(m[k]) ? BOT_AVG[k] : m[k]; }
    // No grappling history on our cards yet: lean on the fighter's listed style (wrestler / BJJ) instead.
    function g(k) { return m[k] == null || !isFinite(m[k]) ? BOT_AVG[k] * (m.grap ? 1.8 : 0.6) : m[k]; }
    var p = winProb(f);
    var line = ODDS[f.id] ? ODDS[f.id].moneyline : null;
    var mult = line ? underdogMult(line) : 1;
    var fin = v("fin");
    var kor = m.kor != null && isFinite(m.kor) ? m.kor : fin / 2, subr = m.subr != null && isFinite(m.subr) ? m.subr : fin / 2;
    var finishPts = kor * sc.ko + subr * sc.sub;
    var winPts = finishPts + (1 - fin) * (0.7 * sc.ud + 0.15 * sc.md + 0.15 * sc.sd);
    var strike = v("kd") * sc.kd + v("sig") * sc.sig;
    var grapple = g("td") * sc.td + v("tds") * sc.tdd + (g("gc") / 60) * sc.gc;
    var ev = p * winPts + strike + grapple;
    return {
      p: p, mult: mult, ev: ev,
      evDog: p * (winPts + strike + grapple) * mult + (1 - p) * (strike + grapple),
      finish: p * finishPts + strike,
      grapple: grapple + p * subr * sc.sub,
    };
  }
  function botChoose(d, teamId) {
    var legal = legalFightersForTeam(d, teamId);
    if (!legal.length) return null;
    var strat = AI_STRATEGY[teamId] || (d.teams[teamId] && d.teams[teamId].strategy) || "balanced";
    var sc = SC || (SPORT === "boxing" ? { ko: 20, ud: 10, md: 8, sd: 6, draw: 4, e13: 8, e46: 4, title: 8, upset: 6, kd: 4, kdl: 2, loss: 2 } : { ko: 25, sub: 25, ud: 10, md: 8, sd: 6, kd: 5, td: 3, tdd: 3, sig: 0.25, gc: 0 });
    if (SPORT === "boxing" && strat === "grappler") strat = "balanced";
    var parts = legal.map(function (f) { return { id: f.id, x: botParts(f, sc) }; });
    var max = { ev: 0, evDog: 0, finish: 0, grapple: 0 };
    parts.forEach(function (o) { Object.keys(max).forEach(function (k) { if (o.x[k] > max[k]) max[k] = o.x[k]; }); });
    function n(o, k) { return max[k] > 0 ? o.x[k] / max[k] : 0; }
    var ranked = parts.map(function (o) {
      var x = o.x, sc2;
      if (strat === "favorites") sc2 = 0.7 * x.p + 0.3 * n(o, "ev");
      else if (strat === "underdogs") sc2 = x.mult > 1 ? 0.6 + 0.4 * n(o, "evDog") : 0.3 * n(o, "ev");
      else if (strat === "finisher") sc2 = 0.7 * n(o, "finish") + 0.3 * x.p;
      else if (strat === "grappler") sc2 = 0.6 * n(o, "grapple") + 0.4 * n(o, "ev");
      else sc2 = n(o, "evDog");
      return { id: o.id, s: sc2 + Math.random() * 0.1 };
    }).sort(function (a, b) { return b.s - a.s; });
    // Usually the top choice, sometimes the runner-up, so two drafts never look the same.
    var i = ranked.length > 1 && Math.random() < 0.3 ? 1 : 0;
    return ranked[i].id;
  }

  function isAiTeam(id) {
    return !!AI_IDS[id];
  }

  function clearBot() {
    if (botTimer) clearTimeout(botTimer);
    botTimer = null;
    botIdx = -1;
  }

  function maybeDriveBot() {
    if (!LEAGUE || state.spectator || !adapter) return;
    var d = state.draft;
    if (inCountdown(d)) { clearBot(); return; }
    if (!d || !d.meta || d.meta.status !== "drafting") {
      clearBot();
      return;
    }
    var idx = d.meta.pickIndex;
    var onClock = teamForPick(d.meta.snakeOrder, idx);
    if (!isAiTeam(onClock)) {
      clearBot();
      return;
    }
    if (botIdx === idx) return;
    clearBot();
    botIdx = idx;
    var delay = BOT_MIN_MS + Math.random() * (BOT_MAX_MS - BOT_MIN_MS);
    botTimer = setTimeout(function () {
      botTimer = null;
      runBot(idx, onClock);
    }, delay);
  }

  function runBot(idx, teamId) {
    var d = state.draft;
    if (!d || !d.meta || d.meta.status !== "drafting" || d.meta.pickIndex !== idx) return;
    var meT = isMeTurn(d);
    var fid = meT ? window.TGRScoring.meAuto(d.me, meCtxFor(d), meSettings(), AI_STRATEGY[teamId] || (d.teams[teamId] && d.teams[teamId].strategy) || "balanced", Math.random) : botChoose(d, teamId);
    if (!fid) return;
    adapter
      .transaction(function (cur) {
        var res = meT ? applyMePick(cur, teamId, fid, idx, { auto: false }) : applyPick(cur, teamId, fid, idx, { auto: false });
        if (!res.ok) return;
        return cur;
      })
      .then(function (result) {
        if (result && result.committed) botFails = 0;
        retryBotIfStuck(idx);
      })
      .catch(function () {
        retryBotIfStuck(idx);
      });
  }

  // If our pick didn't land (conflict or a dropped connection) and the board is still on the same
  // pick, try again a few times.
  function retryBotIfStuck(idx) {
    setTimeout(function () {
      var d = state.draft;
      if (d && d.meta && d.meta.status === "drafting" && d.meta.pickIndex === idx && botFails < 6) {
        botFails++;
        botIdx = -1;
        maybeDriveBot();
      }
    }, 2500);
  }

  function armPickClock(d, ts) {
    ts = ts || now();
    if (NO_CLOCK) {
      d.meta.pickStartedAt = null;
      d.meta.pickDeadlineMs = null;
      return;
    }
    d.meta.pickSeconds = PICK_SECONDS;
    d.meta.pickStartedAt = ts;
    d.meta.pickDeadlineMs = ts + PICK_SECONDS * 1000;
  }

  function advanceAfterPick(d, ts) {
    d.meta.pickIndex += 1;
    d.meta.round = Math.min(SLOTS + (Number(d.meta.meCount) ? 1 : 0), Math.floor(d.meta.pickIndex / d.meta.snakeOrder.length) + 1);
    d.meta.updatedAt = ts;
    d.meta.version = (d.meta.version || 0) + 1;
    if (d.meta.pickIndex >= totalPicks(d)) {
      d.meta.status = "complete";
      d.meta.pickDeadlineMs = null;
      d.meta.pickStartedAt = null;
    } else {
      armPickClock(d, ts);
    }
  }

  function applyPick(d, teamId, fighterId, expectedPickIndex, opts) {
    opts = opts || {};
    if (!d) return { ok: false, error: "No draft" };
    if (d.meta.status !== "drafting") return { ok: false, error: "Draft not in progress" };
    if (typeof expectedPickIndex === "number" && d.meta.pickIndex !== expectedPickIndex) {
      return { ok: false, error: "Pick already taken — refresh" };
    }
    var onClock = teamForPick(d.meta.snakeOrder, d.meta.pickIndex);
    if (onClock !== teamId) return { ok: false, error: "Not your turn" };
    var team = d.teams[teamId];
    if (!team || !team.claimed) return { ok: false, error: "Team not claimed" };
    if (isMeTurn(d)) return { ok: false, error: "Pick your Main Event combo first" };
    var fighter = d.pool[fighterId];
    if (!fighter || !fighter.available) return { ok: false, error: "Fighter unavailable" };
    // No same-bout rule for UFC 332: drafting both fighters from one bout is allowed.

    if ((team.picks || []).length >= SLOTS) return { ok: false, error: "Roster full" };
    team.roster = rosterFromPicks(team.picks);
    var slot = team.roster.indexOf(null);
    if (slot < 0) return { ok: false, error: "Roster full" };

    var pickNumber = d.meta.pickIndex + 1;
    var ts = now();
    team.roster[slot] = fighterId;
    if (!team.picks) team.picks = [];
    team.picks.push({
      fighterId: fighterId,
      pickNumber: pickNumber,
      ts: ts,
      auto: !!opts.auto,
    });
    fighter.available = false;
    if (!d.log) d.log = [];
    d.log.push({
      pickNumber: pickNumber,
      teamId: teamId,
      fighterId: fighterId,
      ts: ts,
      auto: !!opts.auto,
    });

    advanceAfterPick(d, ts);
    return { ok: true };
  }

  /** Main Event round: take one open combo for the team on the clock. */
  function applyMePick(d, teamId, comboId, expectedPickIndex, opts) {
    opts = opts || {};
    if (!d || !ME(d)) return { ok: false, error: "No main event board" };
    if (d.meta.status !== "drafting") return { ok: false, error: "Draft not in progress" };
    if (typeof expectedPickIndex === "number" && d.meta.pickIndex !== expectedPickIndex) return { ok: false, error: "Pick already taken \u2014 refresh" };
    if (!isMeTurn(d)) return { ok: false, error: "The Main Event round is over" };
    if (teamForPick(d.meta.snakeOrder, d.meta.pickIndex) !== teamId) return { ok: false, error: "Not your turn" };
    var team = d.teams[teamId];
    if (!team || !team.claimed) return { ok: false, error: "Team not claimed" };
    var c = d.me.combos[comboId];
    if (!c || c.available === false) return { ok: false, error: "That combo was just taken \u2014 pick another" };
    if (d.me.picks && d.me.picks[teamId]) return { ok: false, error: "You already made your Main Event pick" };
    var ts = now();
    c.available = false;
    if (!d.me.picks) d.me.picks = {};
    d.me.picks[teamId] = comboId;
    if (!d.log) d.log = [];
    d.log.push({ pickNumber: d.meta.pickIndex + 1, teamId: teamId, comboId: comboId, ts: ts, auto: !!opts.auto });
    advanceAfterPick(d, ts);
    return { ok: true };
  }

  /** Skip / pass current pick (no legal fighter). Advances snake + resets clock. */
  function applySkip(d, teamId, expectedPickIndex, opts) {
    opts = opts || {};
    if (!d) return { ok: false, error: "No draft" };
    if (d.meta.status !== "drafting") return { ok: false, error: "Draft not in progress" };
    if (typeof expectedPickIndex === "number" && d.meta.pickIndex !== expectedPickIndex) {
      return { ok: false, error: "Pick already taken — refresh" };
    }
    var onClock = teamForPick(d.meta.snakeOrder, d.meta.pickIndex);
    if (onClock !== teamId) return { ok: false, error: "Not your turn" };
    var team = d.teams[teamId];
    if (!team) return { ok: false, error: "Team missing" };

    var pickNumber = d.meta.pickIndex + 1;
    var ts = now();
    if (!d.log) d.log = [];
    d.log.push({
      pickNumber: pickNumber,
      teamId: teamId,
      fighterId: null,
      skipped: true,
      auto: !!opts.auto,
      ts: ts,
      note: "Auto-skip — no undrafted fighter left (pool empty)",
    });
    advanceAfterPick(d, ts);
    return { ok: true };
  }

  /**
   * Commit auto-pick or skip when pickDeadlineMs has passed.
   * Safe inside Firebase transactions — only one client wins.
   */
  function applyDeadlineExpiry(d) {
    if (!d || !d.meta || d.meta.status !== "drafting") {
      return { ok: false, error: "Not drafting" };
    }
    if (NO_CLOCK) return { ok: false, error: "No pick clock" };
    var deadline = Number(d.meta.pickDeadlineMs);
    if (!deadline || !Number.isFinite(deadline)) {
      // Legacy draft without a clock — arm one and wait.
      armPickClock(d, now());
      d.meta.updatedAt = now();
      d.meta.version = (d.meta.version || 0) + 1;
      return { ok: true, armed: true };
    }
    if (now() < deadline) return { ok: false, error: "Clock still running" };

    var teamId = teamForPick(d.meta.snakeOrder, d.meta.pickIndex);
    if (!teamId) return { ok: false, error: "No team on clock" };
    var expected = d.meta.pickIndex;
    if (isMeTurn(d)) {
      var cid = window.TGRScoring.meAuto(d.me, meCtxFor(d), meSettings(), "balanced", null);
      return cid ? applyMePick(d, teamId, cid, expected, { auto: true }) : { ok: false, error: "No open combo" };
    }
    var fighterId = chooseAutoPick(d, teamId);
    if (fighterId) {
      return applyPick(d, teamId, fighterId, expected, { auto: true });
    }
    return applySkip(d, teamId, expected, { auto: true });
  }

  /* ---------- UI actions ---------- */
  function pulsePresence() {
    if (!adapter || !state.session.displayName) return;
    var payload = {
      teamId: state.session.teamId || null,
      name: state.session.displayName,
      spectator: !!state.spectator,
      ts: now(),
    };
    adapter.setPresence(state.clientId, payload).catch(function () {});
  }

  var expireCooldownUntil = 0;
  function tryAutoExpire() {
    var d = state.draft;
    if (NO_CLOCK) return;
    if (inCountdown(d)) return;
    if (!adapter || !d || !d.meta || d.meta.status !== "drafting") return;
    // League mode: only members can write. Spectators don't try, and any failed attempt
    // (offline, rules) backs off for 5 s instead of retrying every tick.
    if (LEAGUE && (state.spectator || !state.session.teamId)) return;
    if (LEAGUE && now() < expireCooldownUntil) return;
    var deadline = Number(d.meta.pickDeadlineMs);
    if (!deadline || !Number.isFinite(deadline)) {
      // Arm missing clock via transaction (legacy rooms).
      if (state.expireBusy) return;
      state.expireBusy = true;
      adapter
        .transaction(function (cur) {
          if (!cur) return;
          var res = applyDeadlineExpiry(cur);
          if (!res.ok && !res.armed) return;
          return cur;
        })
        .then(function () {
          state.expireBusy = false;
        })
        .catch(function () {
          state.expireBusy = false;
        });
      return;
    }
    if (now() < deadline) return;
    if (state.expireBusy) return;
    state.expireBusy = true;
    var expected = d.meta.pickIndex;
    adapter
      .transaction(function (cur) {
        if (!cur) return;
        // Only commit if still on the same pick and past deadline.
        if (!cur.meta || cur.meta.status !== "drafting") return;
        if (cur.meta.pickIndex !== expected) return;
        var res = applyDeadlineExpiry(cur);
        if (!res.ok) return;
        return cur;
      })
      .then(function (result) {
        state.expireBusy = false;
        if (LEAGUE && result && !result.committed) expireCooldownUntil = now() + 1500;
      })
      .catch(function () {
        state.expireBusy = false;
        expireCooldownUntil = now() + 5000;
      });
  }

  function remainingPickMs(d) {
    if (NO_CLOCK) return null;
    if (!d || !d.meta || d.meta.status !== "drafting") return null;
    var deadline = Number(d.meta.pickDeadlineMs);
    if (!deadline || !Number.isFinite(deadline)) return PICK_SECONDS * 1000;
    return Math.max(0, deadline - now());
  }

  function formatClock(ms) {
    var sec = Math.ceil(ms / 1000);
    if (sec < 0) sec = 0;
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return m + ":" + (s < 10 ? "0" : "") + s;
  }

  function updateTimerDom() {
    var el = document.getElementById("fd-pick-timer");
    var pin = document.getElementById("fd-pin");
    var pinEl = document.getElementById("fd-pin-timer");
    var d = state.draft;
    if (!d || !d.meta || d.meta.status !== "drafting") {
      if (pin) pin.classList.remove("show");
      return;
    }
    if (d.meta.startsAt && Number(d.meta.pickIndex) === 0) {
      var cd = countdownLeft(d);
      if (cd > 0) {
        var ct = formatClock(cd);
        ["fd-countdown", "fd-countdown-banner", "fd-pin-timer"].forEach(function (id) {
          var n = document.getElementById(id);
          if (n && n.textContent !== ct) n.textContent = ct;
        });
        updatePinVisibility();
        return;
      }
      if (!d.meta.pickDeadlineMs) endCountdown(d);
    }
    var left = remainingPickMs(d);
    if (left == null) return;
    var txt = formatClock(left);
    [el, pinEl].forEach(function (node) {
      if (!node) return;
      if (node.textContent !== txt) node.textContent = txt;
      node.classList.toggle("urgent", left <= 15000);
      node.classList.toggle("expired", left <= 0);
    });
    if (pin) {
      pin.classList.toggle("urgent", left <= 15000);
      pin.classList.toggle("expired", left <= 0);
    }
    updatePinVisibility();
    if (left <= 0) tryAutoExpire();
  }

  /* ---- Pinned pick clock: stays on screen while scrolling during a live draft ---- */
  function headerBottomPx() {
    var h = document.querySelector("header.site-header");
    if (!h) return 0;
    var r = h.getBoundingClientRect();
    return Math.max(0, Math.round(r.bottom));
  }

  function updatePinVisibility() {
    var pin = document.getElementById("fd-pin");
    if (!pin) return;
    var drafting =
      state.mode === "drafting" &&
      state.draft &&
      state.draft.meta &&
      state.draft.meta.status === "drafting";
    var wrap = document.querySelector(".fd-timer-wrap");
    var top = headerBottomPx();
    document.documentElement.style.setProperty("--fd-pin-top", top + "px");
    // Show only once the in-page clock has scrolled up behind the header.
    var show = !!(drafting && wrap && wrap.getBoundingClientRect().bottom < top + 4);
    if (pin.classList.contains("show") !== show) {
      pin.classList.toggle("show", show);
      pin.setAttribute("aria-hidden", show ? "false" : "true");
    }
  }

  var pinScrollQueued = false;
  function onPinScroll() {
    if (pinScrollQueued) return;
    pinScrollQueued = true;
    (window.requestAnimationFrame || setTimeout)(function () {
      pinScrollQueued = false;
      updatePinVisibility();
    });
  }
  window.addEventListener("scroll", onPinScroll, { passive: true });
  window.addEventListener("resize", onPinScroll);

  function ensureTimerLoop() {
    if (timerUiInterval) return;
    timerUiInterval = setInterval(updateTimerDom, 250);
  }

  function onDraftUpdate(draft) {
    state.draft = draft;
    if (!draft) {
      render();
      return;
    }
    var st = draft.meta && draft.meta.status;
    if (state.spectator) {
      if (st === "complete") state.mode = "complete";
      else if (st === "drafting") state.mode = "drafting";
      else state.mode = "lobby";
    } else if (state.session.teamId) {
      if (st === "complete") state.mode = "complete";
      else if (st === "drafting") state.mode = "drafting";
      else state.mode = "lobby";
    } else {
      state.mode = "join";
    }
    if (st === "drafting") {
      ensureTimerLoop();
      // If deadline already passed when we learn about this pick, race to commit.
      tryAutoExpire();
      maybeDriveBot();
    }
    render();
  }

  function joinAs(teamId, displayName, roomCode, asSpectator) {
    state.error = "";
    var code = String(roomCode || "").trim().toUpperCase();
    if (code !== ROOM_CODE) {
      state.error = 'Wrong room code. Use "' + ROOM_CODE + '".';
      render();
      return;
    }
    displayName = String(displayName || "").trim();
    if (!asSpectator && (!displayName || displayName.length < 2)) {
      state.error = "Enter a display name (2+ characters).";
      render();
      return;
    }
    if (asSpectator) {
      state.spectator = true;
      state.session.displayName = displayName || "Spectator";
      state.session.teamId = null;
      state.session.spectator = true;
      state.session.roomCode = code;
      saveSession();
      pulsePresence();
      var st = state.draft && state.draft.meta && state.draft.meta.status;
      state.mode = st === "complete" ? "complete" : st === "drafting" ? "drafting" : "lobby";
      render();
      return;
    }
    // Pilot: claimed seats can be rejoined (no password). Back / new device
    // used to trap coaches on the join screen with only "Watch as spectator".
    var existing = state.draft && state.draft.teams && state.draft.teams[teamId];
    if (existing && existing.claimed) {
      state.spectator = false;
      state.session.displayName = displayName || existing.owner || existing.name || teamId;
      state.session.teamId = teamId;
      state.session.spectator = false;
      state.session.roomCode = code;
      saveSession();
      pulsePresence();
      var stRe = state.draft && state.draft.meta && state.draft.meta.status;
      state.mode =
        stRe === "complete" ? "complete" : stRe === "drafting" ? "drafting" : "lobby";
      render();
      return;
    }

    state.busy = true;
    render();
    adapter
      .transaction(function (d) {
        if (!d) d = createInitialDraft();
        var res = applyClaim(d, teamId, displayName);
        if (!res.ok) {
          state.error = res.error;
          return;
        }
        return d;
      })
      .then(function (result) {
        state.busy = false;
        if (!result.committed) {
          if (!state.error) state.error = "Could not claim that seat — try another.";
          render();
          return;
        }
        state.spectator = false;
        state.session.displayName = displayName;
        state.session.teamId = teamId;
        state.session.spectator = false;
        state.session.roomCode = code;
        saveSession();
        pulsePresence();
        state.mode = "lobby";
        render();
      })
      .catch(function (err) {
        state.busy = false;
        state.error = (err && err.message) || "Claim failed";
        render();
      });
  }

  function startDraft() {
    state.error = "";
    state.busy = true;
    render();
    adapter
      .transaction(function (d) {
        var res = applyStart(d);
        if (!res.ok) {
          state.error = res.error;
          return;
        }
        return d;
      })
      .then(function (result) {
        state.busy = false;
        if (!result.committed && !state.error) state.error = "Could not start draft";
        render();
      })
      .catch(function (err) {
        state.busy = false;
        state.error = (err && err.message) || "Start failed";
        render();
      });
  }

  function confirmPick(fighterId) {
    if (!state.session.teamId || state.busy) return;
    var d = state.draft;
    if (!d) return;
    if (inCountdown(d)) return;
    var expected = d.meta.pickIndex;
    state.busy = true;
    state.pendingFighter = null;
    state.error = "";
    render();
    adapter
      .transaction(function (cur) {
        var res = applyPick(cur, state.session.teamId, fighterId, expected);
        if (!res.ok) {
          state.error = res.error;
          return;
        }
        return cur;
      })
      .then(function (result) {
        state.busy = false;
        if (!result.committed && !state.error) {
          state.error = "Pick conflict — someone else grabbed this slot.";
        }
        render();
      })
      .catch(function (err) {
        state.busy = false;
        state.error = (err && err.message) || "Pick failed";
        render();
      });
  }

  function confirmMe(comboId) {
    if (!state.session.teamId || state.busy) return;
    var d = state.draft;
    if (!d || inCountdown(d)) return;
    var expected = d.meta.pickIndex;
    state.busy = true;
    state.pendingCombo = null;
    state.error = "";
    render();
    adapter
      .transaction(function (cur) {
        var res = applyMePick(cur, state.session.teamId, comboId, expected);
        if (!res.ok) { state.error = res.error; return; }
        return cur;
      })
      .then(function (result) {
        state.busy = false;
        if (!result.committed && !state.error) state.error = "That combo was just taken or the turn moved on \u2014 pick another.";
        render();
      })
      .catch(function (err) {
        state.busy = false;
        state.error = (err && err.message) || "Pick failed";
        render();
      });
  }

  function leaveSeat() {
    state.session.teamId = null;
    state.spectator = false;
    saveSession();
    state.mode = "join";
    render();
  }

  /* ---------- render ---------- */
  function statusBanner() {
    var live = adapterKind === "firebase";
    if (live && LEAGUE) {
      return (
        '<div class="fd-status live" role="status">' +
        '<span class="fd-dot"></span> Live draft connected · League <code>' +
        esc(ROOM_CODE) +
        "</code>" +
        (state.spectator ? " · Spectating" : "") +
        "</div>"
      );
    }
    if (live) {
      return (
        '<div class="fd-status live" role="status">' +
        '<span class="fd-dot"></span> Live draft connected · Room <code>' +
        esc(ROOM_CODE) +
        "</code></div>"
      );
    }
    return (
      '<div class="fd-status setup" role="status">' +
      "<strong>Connecting live draft…</strong> Live sync setup is still in progress. " +
      "Full draft logic is ready — fill <code>fantasy-firebase-config.js</code> to go live. " +
      "Meanwhile this page runs a <em>local preview</em> (this device only). Room code <code>" +
      esc(ROOM_CODE) +
      "</code>.</div>"
    );
  }

  function teamName(d, id) {
    var t = d && d.teams && d.teams[id];
    if (t && t.name) return t.name;
    var st = (SEED.teams || []).filter(function (x) {
      return x.id === id;
    })[0];
    return (st && st.name) || id;
  }

  /** Draft order + why (final Vegas 121 standings), shown in join/lobby/board. */
  function renderOrderPanel(d) {
    var order = (d && d.meta && d.meta.snakeOrder) || CONFIG_ORDER;
    var basis = SEED.draftOrderBasis || null;
    var prevPts = (basis && basis.previousPoints) || {};
    var items = order
      .map(function (id, i) {
        var pts =
          prevPts[id] != null
            ? ' <span class="fd-order-pts">' + esc(Number(prevPts[id]).toFixed(1)) + " pts last event</span>"
            : basis
              ? ' <span class="fd-order-pts">New coach</span>'
              : "";
        return (
          '<li data-team="' +
          esc(id) +
          '"><span class="fx-pick-num">' +
          (i + 1) +
          "</span> <strong>" +
          displayTeamName(id, teamName(d, id)) +
          "</strong>" +
          pts +
          "</li>"
        );
      })
      .join("");
    var n = order.length;
    var rounds = [];
    var meOff = ME(d) ? 1 : 0;
    for (var r = 0; r < SLOTS + meOff && n; r++) {
      var ids = r % 2 === 0 ? order.slice() : order.slice().reverse();
      rounds.push(
        "<li><strong>" + (meOff && r === 0 ? "Main Event" : "R" + (r + 1 - meOff)) +
          "</strong> " +
          esc(
            ids
              .map(function (id, j) {
                return "#" + (r * n + j + 1) + " " + displayTeamNamePlain(id, teamName(d, id));
              })
              .join(" → ")
          ) +
          "</li>"
      );
    }
    return (
      '<div class="fd-order-panel" id="fd-order">' +
      "<h3>Draft <em>order</em></h3>" +
      (basis
        ? '<p class="fd-muted"><strong>Why:</strong> ' +
          crownText(basis.reason || "") +
          (basis.previousEventUrl
            ? ' <a href="' + esc(basis.previousEventUrl) + '">Final ' + esc(basis.label || "standings") + "</a>."
            : "") +
          "</p>"
        : "") +
      '<ol class="fd-order-list">' +
      items +
      "</ol>" +
      '<details class="fd-snake"><summary>Full snake (' + totalPicks(d) + " picks)</summary><ul>" +
      rounds.join("") +
      "</ul></details>" +
      dogRuleHtml() +
      "</div>"
    );
  }

  function renderJoin() {
    var d = state.draft || createInitialDraft();
    var teams = d.teams || {};
    var cards = seatIds()
      .map(function (id) {
        var t = teams[id];
        if (!t) return "";
        var taken = !!t.claimed;
        return (
          '<button type="button" class="fd-seat' +
          (taken ? " taken" : "") +
          (id === "tgr" ? " tgr" : "") +
          '" data-claim="' +
          esc(id) +
          '" ' +
          (state.busy ? "disabled" : "") +
          ">" +
          "<strong>" +
          displayTeamName(id, t.name, { top: true }) +
          "</strong>" +
          '<span class="fd-seat-meta">' +
          (taken
            ? "Claimed by " +
              displayTeamName(id, t.owner || "—") +
              " — tap to rejoin this seat"
            : id === "tgr"
              ? "Claim as TheGarciaReport"
              : "Open — your name becomes the team name") +
          "</span></button>"
        );
      })
      .join("");

    return (
      '<section class="fd-panel fd-join">' +
      "<h2>Join the <em>draft</em></h2>" +
      '<p class="fd-muted">' +
      NUM_TEAMS +
      " coaches · " +
      SLOTS +
      " fighters · snake · " +
      PICK_SECONDS +
      's pick clock · both fighters from one bout allowed. Room code <code>' +
      esc(ROOM_CODE) +
      "</code>. Already claimed a seat? Tap it again to rejoin the lobby (Start lives there).</p>" +
      (state.error ? '<p class="fd-error" role="alert">' + crownText(state.error) + "</p>" : "") +
      '<label class="fd-field"><span>Display name</span>' +
      '<input id="fd-name" type="text" maxlength="40" autocomplete="nickname" placeholder="Your name" value="' +
      esc(state.session.displayName || "") +
      '" /></label>' +
      '<label class="fd-field"><span>Room code</span>' +
      '<input id="fd-code" type="text" maxlength="24" autocomplete="off" value="' +
      esc(state.session.roomCode || ROOM_CODE) +
      '" /></label>' +
      '<div class="fd-seats" role="group" aria-label="Claim a team">' +
      cards +
      "</div>" +
      '<div class="fd-join-actions">' +
      '<button type="button" class="fd-btn ghost" id="fd-spectate">Watch as spectator</button>' +
      "</div>" +
      renderOrderPanel(d) +
      "</section>"
    );
  }

  function renderLobby() {
    var d = state.draft;
    var teams = d.teams || {};
    var missing = unclaimedSeats(d);
    var canStart = missing.length === 0;
    var rows = seatIds()
      .map(function (id) {
        var t = teams[id];
        var you = state.session.teamId === id ? ' <span class="fd-you">YOU</span>' : "";
        return (
          '<li class="' +
          (t.claimed ? "claimed" : "") +
          (isCrowned(id) ? " fd-crowned-seat" : "") +
          '"><strong>' +
          displayTeamName(id, t.name, { top: true }) +
          "</strong>" +
          you +
          '<span>' +
          (t.claimed ? displayTeamName(id, t.owner || "Claimed") : "Waiting…") +
          "</span></li>"
        );
      })
      .join("");

    var waitMsg = "";
    if (state.spectator) {
      waitMsg =
        '<p class="fd-muted" role="status">You are spectating — Start is only for coaches. Use <strong>Back</strong>, then tap your claimed seat to <strong>rejoin</strong>.</p>';
    } else if (!canStart) {
      waitMsg =
        '<p class="fd-muted" role="status">Start unlocks when all ' +
        NUM_TEAMS +
        " seats are claimed. Still waiting on <strong>" +
        missing
          .map(function (id) {
            return displayTeamName(id, seatLabel(d, id));
          })
          .join(", ") +
        "</strong> (" +
        missing.length +
        " open). Snake draft stalls if you start with empty seats.</p>";
    } else {
      waitMsg =
        '<p class="fd-muted">All seats claimed. Snake order: ' +
        (d.meta.snakeOrder || [])
          .map(function (id) {
            return displayTeamName(id, (teams[id] && teams[id].name) || id);
          })
          .join(" → ") +
        ".</p>";
    }

    var startBtn = "";
    if (state.spectator) {
      startBtn = "";
    } else {
      startBtn =
        '<button type="button" class="fd-btn primary" id="fd-start"' +
        (state.busy || !canStart ? " disabled" : "") +
        (canStart
          ? ">Start draft</button>"
          : ">Start draft (waiting for " + missing.length + " seat" + (missing.length === 1 ? "" : "s") + ")</button>");
    }

    return (
      '<section class="fd-panel fd-lobby">' +
      "<h2>Draft <em>lobby</em></h2>" +
      (state.error ? '<p class="fd-error" role="alert">' + crownText(state.error) + "</p>" : "") +
      '<ul class="fd-lobby-teams">' +
      rows +
      "</ul>" +
      waitMsg +
      '<div class="fd-join-actions">' +
      startBtn +
      '<button type="button" class="fd-btn ghost" id="fd-leave">Back</button>' +
      "</div>" +
      renderOrderPanel(d) +
      "</section>"
    );
  }

  function renderRosters(d, highlightTeam) {
    return (
      '<div class="fd-rosters">' +
      seatIds()
        .map(function (id) {
          var t = d.teams[id];
          if (!t) return "";
          var mine = highlightTeam === id;
          var slots = (t.roster || [])
            .map(function (fid, i) {
              var f = fid && d.pool[fid];
              if (!f) {
                return (
                  '<li><span class="fx-round">R' +
                  (i + 1) +
                  '</span><span class="fx-empty">—</span></li>'
                );
              }
              return (
                "<li><span class=\"fx-round\">R" +
                (i + 1) +
                '</span><span class="fx-avatar sm">' +
                esc(initials(f.name, f.initials)) +
                "</span><span>" +
                esc(f.name) +
                "</span>" +
                dogTag(fid) +
                oddsPill(fid) +
                "</li>"
              );
            })
            .join("");
          var mePick = ME(d) && d.me.picks && d.me.picks[id]
            ? '<li class="fd-me-line"><span class="fx-round">ME</span><span>' + esc(window.TGRScoring.meLabel(d.me, d.me.picks[id])) + "</span></li>"
            : ME(d) ? '<li class="fd-me-line"><span class="fx-round">ME</span><span class="fx-empty">\u2014</span></li>' : "";
          return (
            '<article class="fx-team-card fd-roster-card' +
            (mine ? " mine" : "") +
            (t.claimed ? "" : " placeholder") +
            (isCrowned(id) ? " fx-crowned-card" : "") +
            '"><header><h3>' +
            displayTeamName(id, t.name, { top: true }) +
            "</h3><p class=\"fx-mgr\">Coach · " +
            (AI_IDS[id] ? "AI-controlled" : t.owner ? displayTeamName(id, t.owner) : "Unclaimed") +
            (mine ? " · you" : "") +
            "</p></header><ul class=\"fx-roster\">" +
            mePick +
            slots +
            "</ul></article>"
          );
        })
        .join("") +
      "</div>"
    );
  }

  function renderPool(d, canPick) {
    var bouts = (SEED.bouts || []).filter(function (b) {
      // Boxing: the main-event boxers are taken through the Main Event board, not the regular pool.
      return !(ME(d) && b.fighterA && b.fighterB && d.me.fighters.some(function (x) { return x.id === b.fighterA.id; }) && d.me.fighters.some(function (x) { return x.id === b.fighterB.id; }));
    });
    var main = bouts.filter(function (b) {
      return b.card === "main";
    });
    var prelims = bouts.filter(function (b) {
      return b.card === "prelims" || (b.card !== "main" && b.card !== "early");
    });
    var early = bouts.filter(function (b) {
      return b.card === "early";
    });
    var myTeam = state.session.teamId && d.teams[state.session.teamId];

    function boutBlock(bout) {
      function sideBtn(f) {
        if (!f) return "";
        var p = d.pool[f.id];
        var avail = p && p.available;
        // No same-bout block: the only reasons a button is disabled are
        // not your turn, already drafted, or a pick in flight.
        var oppOnMyRoster = false;
        if (myTeam && p && p.opponentId) {
          oppOnMyRoster = (myTeam.roster || []).indexOf(p.opponentId) !== -1;
        }
        var canDraft = !!(canPick && avail && !state.busy);
        var byId = !avail ? draftedByTeam(d, f.id) : null;
        var byTeam = byId && d.teams[byId];
        var byName = byTeam
          ? displayTeamName(byId, byTeam.name || byTeam.owner || byId)
          : "";
        var pending = state.pendingFighter === f.id && canDraft;
        var cls =
          "fd-fighter-btn" +
          (avail ? " avail" : " taken") +
          (avail && canPick ? " pickable" : "") +
          (pending ? " pending" : "");
        // The Draft button only exists on available fighters while it is your turn.
        // Tap Draft -> the same spot shows Confirm / Cancel (light confirm, right under your thumb).
        var action = "";
        if (avail && canPick) {
          action = pending
            ? '<span class="fd-fighter-act">' +
              '<button type="button" class="fd-draft-btn confirm" id="fd-confirm-yes" aria-label="Confirm drafting ' + esc(f.name) + '">Confirm</button>' +
              '<button type="button" class="fd-draft-cancel" id="fd-confirm-no" aria-label="Cancel">\u2715</button></span>'
            : '<span class="fd-fighter-act"><button type="button" class="fd-draft-btn" data-pick="' + esc(f.id) + '"' + (state.busy ? " disabled" : "") +
              ' aria-label="Draft ' + esc(f.name) + '">Draft</button></span>';
        }
        return (
          '<div class="' +
          cls +
          '" data-fighter="' + esc(f.id) + '">' +
          '<span class="fx-avatar">' +
          esc(initials(f.name, f.initials)) +
          "</span>" +
          '<span class="fd-fighter-main"><span class="fd-fighter-name"><strong>' +
          esc(f.name) +
          "</strong>" +
          oddsPill(f.id) +
          "</span>" +
          (f.rank != null ? '<span class="fx-rank">#' + esc(String(f.rank)) + "</span>" : "") +
          fighterMetaHtml(f.id) +
          dogTag(f.id) +
          '<span class="fd-fighter-sub">' +
          (!avail
            ? "Drafted" + (byName ? " · " + byName : "")
            : (pending ? "Confirm this pick?" : canPick ? "Your pick" : "Available") + (oppOnMyRoster ? " · opponent on your roster" : "")) +
          "</span></span>" + action + "</div>"
        );
      }
      return (
        '<article class="fd-bout">' +
        '<div class="fx-bout-meta"><span class="fx-wc">' +
        esc(bout.weightClass) +
        '</span><span class="fx-card-tag">' +
        (bout.card === "main" ? "Main" : bout.card === "early" ? "Early prelims" : "Prelims") +
        "</span></div>" +
        '<div class="fd-bout-row">' +
        sideBtn(bout.fighterA) +
        '<span class="fx-vs">VS</span>' +
        sideBtn(bout.fighterB) +
        "</div></article>"
      );
    }

    return (
      '<div class="fd-pool">' +
      '<h3 class="fx-group">Main Card</h3>' +
      '<div class="fd-bout-grid">' +
      main.map(boutBlock).join("") +
      "</div>" +
      '<h3 class="fx-group">Prelims</h3>' +
      '<div class="fd-bout-grid">' +
      prelims.map(boutBlock).join("") +
      "</div>" +
      (early.length
        ? '<h3 class="fx-group">Early Prelims</h3>' +
          '<div class="fd-bout-grid">' +
          early.map(boutBlock).join("") +
          "</div>"
        : "") +
      "</div>"
    );
  }

  function renderLog(d) {
    var log = (d.log || []).slice().reverse();
    if (!log.length) return '<p class="fd-muted">No picks yet.</p>';
    return (
      '<ol class="fd-log">' +
      log
        .map(function (entry) {
          var t = d.teams[entry.teamId];
          var teamName = displayTeamName(entry.teamId, (t && t.name) || entry.teamId);
          var num =
            '<span class="fd-log-num">#' +
            esc(String(entry.pickNumber)) +
            "</span> ";
          if (entry.skipped) {
            return (
              "<li>" +
              num +
              "<strong>" +
              teamName +
              "</strong> <em>auto-skip</em> — no legal fighter" +
              "</li>"
            );
          }
          if (entry.comboId) {
            return "<li>" + num + "<strong>" + teamName + "</strong> " + (entry.auto ? "auto-picks" : "selects") + " <em>" + esc(window.TGRScoring.meLabel(d.me, entry.comboId)) + '</em> <span class="fd-me-tag">Main Event</span></li>';
          }
          var f = entry.fighterId ? d.pool[entry.fighterId] : null;
          return (
            "<li>" +
            num +
            "<strong>" +
            teamName +
            "</strong> " +
            (entry.auto ? "auto-picks" : "selects") +
            " <em>" +
            esc((f && f.name) || entry.fighterId) +
            "</em>" +
            (entry.fighterId ? " " + oddsPill(entry.fighterId) : "") +
            "</li>"
          );
        })
        .join("") +
      "</ol>"
    );
  }

  /** The Main Event board: a grid of fighter x method buttons (+ one shared Draw). Taken combos grey out with the owner's name. */
  function renderMeBoard(d, canPick) {
    var me = ME(d), SCR = window.TGRScoring, sc = SC || SCR.sport("boxing").standard();
    var cells = function (fid) {
      return meOrdered(me).filter(function (id) { return me.combos[id].fid === fid; }).map(function (id) { return cell(id); }).join("");
    };
    function pts(c) { return c.m === "ko" ? SCR.r2(sc.mex * SCR.meKoMult(me.size)) : sc.mex; }
    function cell(id) {
      var c = me.combos[id], owner = meOwner(d, id), taken = c.available === false || !!owner;
      var pending = state.pendingCombo === id && canPick && !taken;
      var t = owner && d.teams[owner];
      var cls = "fd-me-cell" + (taken ? " taken" : " avail") + (!taken && canPick ? " pickable" : "") + (pending ? " pending" : "") + (c.m === "draw" ? " draw" : "");
      var sub = taken ? "Taken" + (t ? " \u00b7 " + displayTeamName(owner, t.name || t.owner || owner) : "") : pending ? "Confirm this pick?" : esc(String(pts(c))) + " pts if exact";
      var act = "";
      if (!taken && canPick) {
        act = pending
          ? '<span class="fd-me-act"><button type="button" class="fd-draft-btn confirm" id="fd-me-yes" aria-label="Confirm ' + esc(SCR.meLabel(me, id)) + '">Confirm</button><button type="button" class="fd-draft-cancel" id="fd-me-no" aria-label="Cancel">\u2715</button></span>'
          : '<span class="fd-me-act"><button type="button" class="fd-draft-btn" data-mepick="' + esc(id) + '"' + (state.busy ? " disabled" : "") + ' aria-label="Draft ' + esc(SCR.meLabel(me, id)) + '">Draft</button></span>';
      }
      return '<div class="' + cls + '" data-combo="' + esc(id) + '"><span class="fd-me-txt"><strong>' + esc(c.label) + '</strong><small>' + sub + "</small></span>" + act + "</div>";
    }
    function colHead(f) {
      return '<div class="fd-me-col-h"><strong>' + esc(f.name) + "</strong> " + oddsPill(f.id) + "</div>";
    }
    var f0 = me.fighters[0], f1 = me.fighters[1];
    var wins = [];
    for (var lo = 1; lo <= me.rounds; lo += me.size) wins.push(me.size === 1 ? String(lo) : lo + "\u2013" + (lo + me.size - 1));
    var info = esc(me.rounds + " rounds") + " \u00b7 KO/TKO windows: " + esc(wins.join(" \u00b7 ")) + " (" + me.size + " round" + (me.size === 1 ? "" : "s") + " each; " + Object.keys(me.combos).length + " combos)";
    var draw = Object.keys(me.combos).filter(function (id) { return me.combos[id].m === "draw"; })[0];
    var open = isMeTurn(d);
    var inner =
      '<p class="fd-muted">' + info + '. Everyone picks a fighter <em>and</em> a method; each combo can be taken once. ' +
      "Scoring: <strong>" + esc(String(sc.mex)) + "</strong> exact method/round window (KO windows under 4 rounds pay more), <strong>" + esc(String(sc.mef)) + "</strong> right method family, <strong>" + esc(String(sc.mew)) + "</strong> right fighter only, <strong>" +
      esc(String(sc.mdr)) + "</strong> for a called draw.</p>" +
      '<div class="fd-me-grid"><div class="fd-me-col">' + colHead(f0) + cells(f0.id) + '</div><div class="fd-me-col">' + colHead(f1) + cells(f1.id) + "</div></div>" +
      (draw ? '<div class="fd-me-drawrow">' + cell(draw) + "</div>" : "");
    if (open) return '<section class="fd-me fd-me-open"><h2>Main Event <em>pick</em></h2>' + inner + "</section>";
    return '<details class="fd-me fd-me-done"><summary>Main Event board \u00b7 ' + esc(f0.name) + " vs. " + esc(f1.name) + "</summary>" + inner + "</details>";
  }

  function renderDrafting() {
    var d = state.draft;
    var pickIndex = d.meta.pickIndex;
    var onClockId = teamForPick(d.meta.snakeOrder, pickIndex);
    var onClock = d.teams[onClockId];
    var cdLeft = countdownLeft(d);
    var myTurn = !state.spectator && state.session.teamId === onClockId && !cdLeft;
    var round =
      d.meta.round || Math.floor(pickIndex / ((d.meta.snakeOrder || CONFIG_ORDER).length || NUM_TEAMS)) + 1;
    var meTurnNow = isMeTurn(d);
    if (ME(d)) round = meTurnNow ? "Main Event" : round - 1;

    if (state.pendingCombo && (!myTurn || !meTurnNow || !ME(d) || d.me.combos[state.pendingCombo].available === false)) state.pendingCombo = null;
    if (state.pendingFighter && (!myTurn || !d.pool[state.pendingFighter] || !d.pool[state.pendingFighter].available)) state.pendingFighter = null;
    var confirm = "";

    var leftMs = remainingPickMs(d);
    var clockHtml = cdLeft
      ? '<div class="fd-timer-wrap fd-countdown" aria-live="polite"><span class="fd-timer-label">Draft starts in</span>' +
        '<span id="fd-countdown" class="fd-timer">' + esc(formatClock(cdLeft)) + "</span>" +
        '<span class="fd-timer-sub">Last chance to scout the card. Pick #1 goes on the clock when this hits 0:00, then the normal ' + esc(String(d.meta.pickSeconds || PICK_SECONDS)) + ' s pick clock starts.</span></div>'
      : NO_CLOCK
      ? '<div class="fd-timer-wrap fd-noclock" aria-live="polite"><span class="fd-timer-label">No pick clock</span>' +
        '<span class="fd-timer-sub">You\u2019re the only human, so take all the time you want. Nothing auto-picks for you.</span>' +
        lastPickHtml(d) + "</div>"
      :
      '<div class="fd-timer-wrap" aria-live="polite">' +
      '<span class="fd-timer-label">Pick clock</span>' +
      '<span id="fd-pick-timer" class="fd-timer' +
      (leftMs != null && leftMs <= 15000 ? " urgent" : "") +
      (leftMs != null && leftMs <= 0 ? " expired" : "") +
      '">' +
      esc(formatClock(leftMs != null ? leftMs : PICK_SECONDS * 1000)) +
      "</span>" +
      '<span class="fd-timer-sub">' +
      esc(String(d.meta.pickSeconds || PICK_SECONDS)) +
      "s per pick · auto-picks if time runs out</span>" +
      lastPickHtml(d) +
      "</div>";

    var urgentCls =
      (leftMs != null && leftMs <= 15000 ? " urgent" : "") +
      (leftMs != null && leftMs <= 0 ? " expired" : "");
    var pinHtml =
      '<div id="fd-pin" class="fd-pin' +
      (myTurn ? " mine" : "") +
      urgentCls +
      '" aria-hidden="true">' +
      '<div class="fd-pin-inner">' +
      '<span class="fd-pin-who">' +
      (cdLeft
        ? "<strong>Draft starts in</strong>"
        : myTurn
        ? "<strong>Your pick</strong>"
        : '<span class="fd-pin-label">On the clock</span> <strong>' +
          displayTeamName(onClockId, (onClock && onClock.name) || onClockId) +
          "</strong>") +
      '<span class="fd-pin-meta">' + (meTurnNow ? "" : "Rd ") +
      esc(String(round)) +
      " · #" +
      esc(String(pickIndex + 1)) +
      "/" +
      totalPicks(d) +
      "</span></span>" +
      (NO_CLOCK
        ? ""
        : '<span id="fd-pin-timer" class="fd-pin-timer' +
          urgentCls +
          '">' +
          esc(cdLeft ? formatClock(cdLeft) : formatClock(leftMs != null ? leftMs : PICK_SECONDS * 1000)) +
          "</span>") +
      "</div>" +
      '<div class="fd-pin-last">' + lastPickHtml(d, "pin") + "</div>" +
      "</div>";

    return (
      pinHtml +
      '<section class="fd-panel fd-board">' +
      '<div class="fd-turn-banner' +
      (myTurn ? " mine" : "") +
      '" role="status">' +
      (cdLeft
        ? "Draft starts in <strong id=\"fd-countdown-banner\">" + esc(formatClock(cdLeft)) + "</strong> · get ready"
        : myTurn
        ? "<strong>Your pick</strong> · " + (meTurnNow ? "" : "Round ") +
          esc(String(round)) +
          " · Overall #" +
          esc(String(pickIndex + 1))
        : "On the clock: <strong>" +
          displayTeamName(onClockId, (onClock && onClock.name) || onClockId) +
          "</strong> · " + (meTurnNow ? "" : "Round ") +
          esc(String(round)) +
          " · Pick #" +
          esc(String(pickIndex + 1)) +
          " of " +
          totalPicks(d) +
          (state.spectator ? " · Spectating" : "")) +
      "</div>" +
      clockHtml +
      (state.error ? '<p class="fd-error" role="alert">' + crownText(state.error) + "</p>" : "") +
      confirm +
      (ME(d) ? renderMeBoard(d, myTurn && meTurnNow) : "") +
      "<h2>Available <em>fighters</em></h2>" +
      '<p class="fd-muted">Grouped by bout. No same-bout rule this week — you can draft both fighters from the same fight.' +
        (SEED.scoring && SEED.scoring.underdogBoost ? " \uD83D\uDC36 tags = winning-underdog multiplier on that fighter\u2019s points." : "") +
        "</p>" +
      renderPool(d, myTurn && !meTurnNow) +
      "<h2>Rosters</h2>" +
      renderRosters(d, state.session.teamId) +
      "<h2>Pick <em>history</em></h2>" +
      renderLog(d) +
      renderOrderPanel(d) +
      "</section>"
    );
  }

  function renderComplete() {
    var d = state.draft;
    return (
      '<section class="fd-panel fd-complete">' +
      "<h2>Draft <em>complete</em></h2>" +
      '<p class="fd-muted">All ' +
      totalPicks(d) +
      (LEAGUE ? " picks are in. Points post automatically after the card is scored." : " picks are in. Score Saturday night only — then check standings.") + "</p>" +
      renderRosters(d, state.session.teamId) +
      "<h3>Pick history</h3>" +
      renderLog(d) +
      '<div class="fd-join-actions">' +
      (LEAGUE
        ? '<a class="fd-btn primary" href="#lg-standings">See league standings</a>'
        : '<a class="fd-btn primary" href="/fantasy/vegas-122/">Back to fantasy standings</a>') +
      "</div></section>"
    );
  }

  function render() {
    refreshCrownNames(state.draft);
    var html = statusBanner();
    html +=
      '<div class="fd-hero">' +
      '<span class="badge">Live draft</span>' +
      "<h1>" +
      esc(SEED.draftTitle || "Fantasy Draft · " + ((SEED.event && SEED.event.aka) || "UFC 332")) +
      "</h1>" +
      '<p class="lead">' +
      crownText(SEED.subtitle || "") +
      "</p></div>";

    if (!state.draft && adapterKind === "firebase") {
      html += '<p class="fd-loading">Connecting live draft…</p>';
      appEl.innerHTML = html;
      return;
    }

    if (state.mode === "join") html += renderJoin();
    else if (state.mode === "lobby") html += renderLobby();
    else if (state.mode === "drafting") html += renderDrafting();
    else if (state.mode === "complete") html += renderComplete();

    appEl.innerHTML = html;
    bind();
    if (state.mode === "drafting") {
      ensureTimerLoop();
      updateTimerDom();
    }
    updatePinVisibility();
  }

  function bind() {
    var nameInput = document.getElementById("fd-name");
    var codeInput = document.getElementById("fd-code");

    appEl.querySelectorAll("[data-claim]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var name = nameInput ? nameInput.value : "";
        var code = codeInput ? codeInput.value : ROOM_CODE;
        joinAs(btn.getAttribute("data-claim"), name, code, false);
      });
    });

    var spec = document.getElementById("fd-spectate");
    if (spec) {
      spec.addEventListener("click", function () {
        var name = nameInput ? nameInput.value : "Spectator";
        var code = codeInput ? codeInput.value : ROOM_CODE;
        joinAs(null, name, code, true);
      });
    }

    var start = document.getElementById("fd-start");
    if (start) start.addEventListener("click", startDraft);

    var leave = document.getElementById("fd-leave");
    if (leave) leave.addEventListener("click", leaveSeat);

    appEl.querySelectorAll("[data-pick]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.pendingFighter = btn.getAttribute("data-pick");
        state.error = "";
        render();
      });
    });

    appEl.querySelectorAll("[data-mepick]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.pendingCombo = btn.getAttribute("data-mepick");
        state.error = "";
        render();
      });
    });
    var meYes = document.getElementById("fd-me-yes");
    if (meYes) meYes.addEventListener("click", function () { if (state.pendingCombo) confirmMe(state.pendingCombo); });
    var meNo = document.getElementById("fd-me-no");
    if (meNo) meNo.addEventListener("click", function () { state.pendingCombo = null; render(); });

    var yes = document.getElementById("fd-confirm-yes");
    if (yes) {
      yes.addEventListener("click", function () {
        if (state.pendingFighter) confirmPick(state.pendingFighter);
      });
    }
    var no = document.getElementById("fd-confirm-no");
    if (no) {
      no.addEventListener("click", function () {
        state.pendingFighter = null;
        render();
      });
    }
  }

  // Resume session into lobby/draft if we already claimed
  if (state.session.teamId || state.session.spectator) {
    state.spectator = !!state.session.spectator && !state.session.teamId;
  }
  if (LEAGUE) {
    // Your seat comes from your league membership (signed-in account), not a claim.
    state.session.teamId = LEAGUE.myTeamId || null;
    state.session.displayName = LEAGUE.myName || "Spectator";
    state.session.spectator = !LEAGUE.myTeamId;
    state.session.roomCode = ROOM_CODE;
    state.spectator = !LEAGUE.myTeamId;
    saveSession();
  }

  adapter.onValue(onDraftUpdate);
  setInterval(pulsePresence, 20000);
  window.addEventListener("beforeunload", function () {
    try {
      adapter.clearPresence(state.clientId);
    } catch (e) {}
  });

  // Expose tiny debug hook
  window.__TGR_DRAFT__ = {
    getState: function () {
      return { mode: state.mode, adapter: adapterKind, ready: FIREBASE_READY };
    },
    resetLocal: function () {
      try {
        localStorage.removeItem(LS_KEY);
      } catch (e) {}
      location.reload();
    },
  };
})();
