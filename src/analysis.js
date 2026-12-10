// Fan Pulse analysis: pure functions shared by the app and the tests.
// Turns raw camera readings + ESPN play-by-play into "the plays that got you".
'use strict';

// SmartSpectra's pulse model card lists 40-110 bpm as its valid range.
// Below 40 is dropped as noise. Above 110 is kept but capped at 110 and flagged,
// because the model can't vouch for the exact number up there. 220+ is junk.
const PULSE_MIN = 40;
const PULSE_RELIABLE_MAX = 110;
const PULSE_MAX = 220;

function median(values) {
  if (!values.length) return null;
  const s = values.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function mean(values) {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

// samples: [[tMs, pulse|null, pulseConfidence|null, breathing|null], ...]
// Returns evenly spaced buckets with a light centered moving average.
function toSeries(samples, stepMs = 2000, smoothBuckets = 5) {
  const out = { stepMs, t: [], pulse: [], breath: [], over: [] };
  if (!samples || !samples.length) return out;
  const first = Math.floor(samples[0][0] / stepMs);
  const last = Math.floor(samples[samples.length - 1][0] / stepMs);
  const n = last - first + 1;
  const pSum = new Float64Array(n), pCnt = new Uint32Array(n);
  const bSum = new Float64Array(n), bCnt = new Uint32Array(n);
  const over = new Uint8Array(n);
  for (const [t, p, , b] of samples) {
    const i = Math.floor(t / stepMs) - first;
    if (i < 0 || i >= n) continue;
    if (typeof p === 'number' && p >= PULSE_MIN && p <= PULSE_MAX) {
      if (p > PULSE_RELIABLE_MAX) over[i] = 1;
      pSum[i] += Math.min(p, PULSE_RELIABLE_MAX); pCnt[i]++;
    }
    if (typeof b === 'number' && b > 0 && b < 80) { bSum[i] += b; bCnt[i]++; }
  }
  const rawP = [], rawB = [];
  for (let i = 0; i < n; i++) {
    out.t.push((first + i) * stepMs);
    rawP.push(pCnt[i] ? pSum[i] / pCnt[i] : null);
    rawB.push(bCnt[i] ? bSum[i] / bCnt[i] : null);
    out.over.push(over[i] === 1);
  }
  const half = smoothBuckets >> 1;
  const smooth = (arr) => arr.map((v, i) => {
    if (v == null) return null;
    let s = 0, c = 0;
    for (let k = i - half; k <= i + half; k++) if (k >= 0 && k < n && arr[k] != null) { s += arr[k]; c++; }
    return s / c;
  });
  out.pulse = smooth(rawP);
  out.breath = smooth(rawB);
  return out;
}

// Your "resting while watching" level just before moment i: the median of the
// preceding window, skipping the most recent stretch so a spike can't raise its own baseline.
function baselineAt(series, i, windowMs = 180000, skipMs = 20000, minPoints = 20) {
  const tEnd = series.t[i] - skipMs;
  const tStart = series.t[i] - windowMs;
  const vals = [];
  for (let k = i; k >= 0 && series.t[k] >= tStart; k--) {
    if (series.t[k] <= tEnd && series.pulse[k] != null) vals.push(series.pulse[k]);
  }
  return vals.length >= minPoints ? median(vals) : null;
}

function findSpikes(series, { top = 5, minRise = 4, minGapMs = 90000, peakRadiusMs = 15000 } = {}) {
  const n = series.t.length;
  const rise = new Array(n).fill(null);
  const base = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (series.pulse[i] == null) continue;
    const b = baselineAt(series, i);
    if (b == null) continue;
    base[i] = b;
    rise[i] = series.pulse[i] - b;
  }
  const radius = Math.round(peakRadiusMs / series.stepMs);
  const candidates = [];
  for (let i = 0; i < n; i++) {
    if (rise[i] == null || rise[i] < minRise) continue;
    let isPeak = true;
    for (let k = Math.max(0, i - radius); k <= Math.min(n - 1, i + radius); k++) {
      if (k !== i && rise[k] != null && (rise[k] > rise[i] || (rise[k] === rise[i] && k < i))) { isPeak = false; break; }
    }
    if (isPeak) {
      let capped = false;
      for (let k = Math.max(0, i - radius); k <= Math.min(n - 1, i + radius); k++) if (series.over[k]) { capped = true; break; }
      candidates.push({ i, t: series.t[i], pulse: series.pulse[i], baseline: base[i], rise: rise[i], capped });
    }
  }
  candidates.sort((a, b) => b.rise - a.rise);
  const picked = [];
  for (const c of candidates) {
    if (picked.every((p) => Math.abs(p.t - c.t) >= minGapMs)) picked.push(c);
    if (picked.length === top) break;
  }
  return picked;
}

// ---- sports -----------------------------------------------------------------

// Every league Fan Pulse can follow, keyed by ESPN's league slug. `groups`
// narrows college scoreboards to Division I (basketball) and FBS (football).
const SPORTS = {
  'mens-college-basketball': { name: "Men's college basketball", path: 'basketball/mens-college-basketball', kind: 'basketball', groups: '50', college: true },
  'womens-college-basketball': { name: "Women's college basketball", path: 'basketball/womens-college-basketball', kind: 'basketball', groups: '50', college: true },
  nba: { name: 'NBA', path: 'basketball/nba', kind: 'basketball' },
  wnba: { name: 'WNBA', path: 'basketball/wnba', kind: 'basketball' },
  'college-football': { name: 'College football', path: 'football/college-football', kind: 'football', groups: '80', college: true },
  nfl: { name: 'NFL', path: 'football/nfl', kind: 'football' },
  nhl: { name: 'NHL', path: 'hockey/nhl', kind: 'hockey' },
  mlb: { name: 'MLB', path: 'baseball/mlb', kind: 'baseball' },
  'eng.1': { name: 'Premier League', path: 'soccer/eng.1', kind: 'soccer' },
  'usa.1': { name: 'MLS', path: 'soccer/usa.1', kind: 'soccer' },
  'uefa.champions': { name: 'Champions League', path: 'soccer/uefa.champions', kind: 'soccer' },
};
// Sessions recorded before multi-sport support have no sport and were all men's hoops.
const DEFAULT_SPORT = 'mens-college-basketball';
const sportOf = (id) => (Object.prototype.hasOwnProperty.call(SPORTS, id) ? id : DEFAULT_SPORT);

// How each sport's plays are judged when explaining a spike.
// noise / noiseType: filler that never explains a spike (matched on text / play type).
// hot: plays that tend to get a reaction. scoreBonus: weight of a score, higher
// where scores are rare. big: the scores drawn as tall ticks on the charts.
const KINDS = {
  basketball: {
    start: 'Tip-off', feed: 'On the floor', scoreBonus: 1,
    noise: /subbing (in|out)|^end of|timeout$/i,
    feedHide: /subbing (in|out)/i,
    hot: /dunk|block|steal|turnover|foul|alley|tip/i,
    big: (p) => p.value === 3,
  },
  football: {
    start: 'Kickoff', feed: 'On the field', scoreBonus: 2,
    noiseType: /timeout|two-minute warning|end period|end of (half|game)|coin toss/i,
    noise: /timeout|two-minute warning/i,
    hot: /intercept|fumble|sack|touchdown|field goal|blocked|safety|4th|fourth down|onside/i,
    big: (p) => p.value >= 6,
  },
  hockey: {
    start: 'Puck drop', feed: 'On the ice', scoreBonus: 3,
    noiseType: /^(face ?off|stoppage|period start|period end|end of game)$/i,
    hot: /shot|save|hit|penalty|hooking|tripping|slashing|roughing|interference|fight|giveaway|takeaway|blocked/i,
    big: (p) => p.scoring,
  },
  baseball: {
    start: 'First pitch', feed: 'On the field', scoreBonus: 2,
    // ESPN sends every pitch; the at-bat result ("struck out swinging") is the real play.
    noiseType: /^(start|end) (batter\/pitcher|inning)$/i,
    noise: /^pitch \d+ :| relieved | hit for | ran for |^[^,]+ (in|at) (left|center|right) field\.$|^[^,]+ (at|to) (first|second|third) base\.$|^[^,]+ (at|to) (shortstop|catcher|pitcher)\.$/i,
    hot: /homer|home run|grand slam|struck out|double play|triple play|doubled|tripled|error|stole|caught stealing|wild pitch/i,
    big: (p) => /homer|home run|grand slam/i.test(p.text),
  },
  soccer: {
    start: 'Kickoff', feed: 'On the pitch', scoreBonus: 3,
    noiseType: /^(substitution|start delay|end delay)$/i,
    noise: /^lineups|half (extra time )?(begins|ends)|^match ends|delay (in match|over)|^substitution|added time/i,
    hot: /attempt saved|saved|hits the|missed|penalty|var |red card|own goal|yellow card/i,
    big: (p) => p.scoring,
  },
};
const kindOf = (sport) => KINDS[SPORTS[sportOf(sport)].kind];

// ---- play-by-play ---------------------------------------------------------

const clean = (s) => String(s || '').replace(/\s*\n\s*/g, ' ').trim();
const idOf = (team) => (team?.id != null ? String(team.id) : null);

// Basketball, hockey and baseball: ESPN's flat `plays` list.
function rowsFromPlays(summary, kindName) {
  const rows = [];
  for (const p of summary?.plays || []) {
    if (!p.wallclock) continue;
    const wall = Date.parse(p.wallclock);
    if (Number.isNaN(wall)) continue;
    let periodLabel = p.period?.displayValue || '';
    let clock = p.clock?.displayValue || '';
    if (kindName === 'baseball') {
      periodLabel = `${p.period?.type || ''} ${periodLabel.replace(/ Inning$/, '')}`.trim();
      clock = p.outs != null ? `${p.outs} out` : '';
    }
    rows.push({
      id: String(p.id), wall, text: clean(p.text), short: p.shortDescription || p.type?.text || '', type: p.type?.text || '',
      period: p.period?.number ?? null, periodLabel, clock,
      scoring: !!p.scoringPlay, value: p.scoreValue || 0,
      awayScore: p.awayScore, homeScore: p.homeScore, teamId: idOf(p.team), turnover: false,
    });
  }
  return rows;
}

// Football: plays live inside drives and carry no point value, so points and
// the scoring side come from how the score moved.
function rowsFromDrives(summary, homeId, awayId) {
  const drives = [...(summary?.drives?.previous || [])];
  if (summary?.drives?.current) drives.push(summary.drives.current);
  const seen = new Set();
  const rows = [];
  let prevH = 0, prevA = 0;
  // ESPN sometimes posts the new score on the play logged just before the
  // score itself (a timeout ahead of the touchdown), so a score change on a
  // play not flagged as scoring is held and credited to the next flagged one.
  let pending = 0, pendingTeam = null;
  for (const d of drives) {
    for (const p of d.plays || []) {
      if (!p.wallclock || seen.has(String(p.id))) continue;
      const wall = Date.parse(p.wallclock);
      if (Number.isNaN(wall)) continue;
      seen.add(String(p.id));
      const h = typeof p.homeScore === 'number' ? p.homeScore : prevH;
      const a = typeof p.awayScore === 'number' ? p.awayScore : prevA;
      const delta = Math.max(0, (h - prevH) + (a - prevA));
      const deltaTeam = delta > 0 ? (h > prevH ? homeId : awayId) : null;
      const scoring = !!p.scoringPlay;
      let value = 0, teamId = idOf(d.team);
      if (scoring) {
        value = delta + pending;
        teamId = deltaTeam || pendingTeam || teamId;
        pending = 0; pendingTeam = null;
      } else if (delta > 0) {
        pending += delta; pendingTeam = deltaTeam;
      }
      rows.push({
        id: String(p.id), wall, text: clean(p.text), short: p.type?.text || '', type: p.type?.text || '',
        period: p.period?.number ?? null, periodLabel: p.period?.number ? `Q${p.period.number}` : '', clock: p.clock?.displayValue || '',
        scoring, value, awayScore: a, homeScore: h, teamId, turnover: !!p.isTurnover,
      });
      prevH = h; prevA = a;
    }
  }
  return rows;
}

// Soccer: keyEvents (goals, cards, subs) carry real timestamps but are sparse.
// The commentary adds shots, saves and near misses with only the match clock,
// so each line gets timed from its half's kickoff timestamp. Match clock
// seconds track real time inside a half, so this lands within a few seconds.
function rowsFromSoccer(summary, homeId) {
  const keyEvents = summary?.keyEvents || [];
  const byId = new Map(keyEvents.map((e) => [String(e.id), e]));
  // Each half's anchor is its earliest timestamped event (the kickoff or restart).
  const anchors = {};
  for (const e of keyEvents) {
    const n = e.period?.number;
    if (n == null || !e.wallclock) continue;
    const wall = Date.parse(e.wallclock);
    if (!Number.isNaN(wall) && (!anchors[n] || wall < anchors[n].wall)) anchors[n] = { wall, clock: e.clock?.value || 0 };
  }
  const halfLabel = (n) => (n === 1 ? '1st Half' : n === 2 ? '2nd Half' : 'Extra Time');
  const rows = [];
  const used = new Set();
  let period = 0;
  const commentary = (summary?.commentary || []).slice().sort((x, y) => (x.sequence ?? 0) - (y.sequence ?? 0));
  for (const c of commentary) {
    const text = clean(c.text);
    if (/(half|extra time)[^.]*begins/i.test(text)) period++;
    if (period === 0) continue;
    const linked = byId.get(String(c.play?.id ?? ''));
    let wall = null;
    if (linked?.wallclock) {
      wall = Date.parse(linked.wallclock);
      used.add(String(linked.id));
    } else if (/^(goal!|own goal)/i.test(text)) {
      continue; // its keyEvent is added below with the team attached
    } else {
      const a = anchors[period];
      if (!a || c.time?.value == null) continue;
      wall = Math.max(a.wall, a.wall + (c.time.value - a.clock) * 1000);
    }
    if (wall == null || Number.isNaN(wall)) continue;
    rows.push({
      id: linked ? String(linked.id) : `c${c.sequence}`, wall, text, short: linked?.shortText || '', type: linked?.type?.text || '',
      period, periodLabel: halfLabel(period), clock: c.time?.displayValue || '',
      scoring: !!linked?.scoringPlay && !linked.shootout, teamId: idOf(linked?.team), turnover: false,
    });
  }
  for (const e of keyEvents) {
    if (used.has(String(e.id)) || !e.wallclock || !(e.text || e.scoringPlay)) continue;
    const wall = Date.parse(e.wallclock);
    if (Number.isNaN(wall)) continue;
    rows.push({
      id: String(e.id), wall, text: clean(e.text || e.shortText || e.type?.text), short: e.shortText || '', type: e.type?.text || '',
      period: e.period?.number ?? null, periodLabel: halfLabel(e.period?.number), clock: e.clock?.displayValue || '',
      scoring: !!e.scoringPlay && !e.shootout, teamId: idOf(e.team), turnover: false,
    });
  }
  rows.sort((x, y) => x.wall - y.wall);
  let h = 0, a = 0;
  for (const r of rows) {
    if (r.scoring) { if (r.teamId === homeId) h++; else a++; }
    r.homeScore = h; r.awayScore = a; r.value = r.scoring ? 1 : 0;
  }
  return rows;
}

// Normalizes an ESPN summary into plays with a "time you saw it on TV".
// tvDelayMs = how far your screen ran behind ESPN's real-time clock.
function normalizePlays(summary, fanTeamId, tvDelayMs, sport = DEFAULT_SPORT) {
  const kindName = SPORTS[sportOf(sport)].kind;
  const K = KINDS[kindName];
  const comp = summary?.header?.competitions?.[0];
  const home = comp?.competitors?.find((c) => c.homeAway === 'home');
  const away = comp?.competitors?.find((c) => c.homeAway === 'away');
  const homeId = home ? String(home.team?.id ?? home.id) : null;
  const awayId = away ? String(away.team?.id ?? away.id) : null;
  const fanIsHome = homeId != null ? homeId === String(fanTeamId) : true;
  const rows = kindName === 'football' ? rowsFromDrives(summary, homeId, awayId)
    : kindName === 'soccer' ? rowsFromSoccer(summary, homeId)
    : rowsFromPlays(summary, kindName);
  const wp = new Map((summary?.winprobability || []).map((w) => [String(w.playId), w.homeWinPercentage]));
  const plays = [];
  let prevWp = null;
  for (const r of rows) {
    const h = wp.get(r.id);
    const fanWp = h == null ? null : (fanIsHome ? h : 1 - h);
    const swing = fanWp != null && prevWp != null ? fanWp - prevWp : 0;
    if (fanWp != null) prevWp = fanWp;
    const noise = !!((K.noise && K.noise.test(r.text)) || (K.noiseType && K.noiseType.test(r.type)));
    const hot = K.hot.test(r.text);
    const big = r.scoring && K.big(r);
    plays.push({
      ...r,
      tv: r.wall + tvDelayMs,
      forFan: r.teamId != null ? r.teamId === String(fanTeamId) : null,
      fanWp, swing, noise, big,
      hidden: K.feedHide ? K.feedHide.test(r.text) : noise,
      bonus: (r.scoring ? K.scoreBonus + (big ? 0.5 : 0) : 0) + (hot ? 0.4 : 0) + (r.turnover ? 0.6 : 0),
    });
  }
  return { plays, fanIsHome };
}

// The first play of the game (opening tip, kickoff, puck drop, first pitch) on ESPN's clock.
function gameStartWall(summary, sport = DEFAULT_SPORT) {
  const { plays } = normalizePlays(summary, null, 0, sport);
  return plays.length ? plays[0].wall : null;
}

// Tap the sync button when you see the game start; the gap to ESPN's
// timestamp for that moment is your broadcast delay.
function tvDelayFromTipoff(summary, tipoffTapMs, sport = DEFAULT_SPORT) {
  const start = gameStartWall(summary, sport);
  if (start == null || tipoffTapMs == null) return 0;
  return tipoffTapMs - start;
}

function scorePlay(play, momentMs, idealLagMs) {
  if (play.noise) return 0;
  let s = 1 + (play.bonus || 0);
  if (play.swing) s += Math.min(3, Math.abs(play.swing) * 25);
  const lag = momentMs - play.tv;
  const prox = Math.max(0.25, 1 - Math.abs(lag - idealLagMs) / 45000);
  return s * prox;
}

// Which plays explain a moment? Looks back ~50s (your pulse lags what you see
// by several seconds) and a little forward to tolerate sync error.
function playsForMoment(plays, momentMs, { beforeMs = 50000, afterMs = 6000, idealLagMs = 10000, context = 2 } = {}) {
  const inWindow = plays.filter((p) => p.tv >= momentMs - beforeMs && p.tv <= momentMs + afterMs);
  const scored = inWindow.map((p) => ({ p, s: scorePlay(p, momentMs, idealLagMs) })).filter((x) => x.s > 0);
  if (!scored.length) return { headline: null, context: [] };
  scored.sort((a, b) => b.s - a.s);
  const headline = scored[0].p;
  const ctx = scored.slice(1, 1 + context).map((x) => x.p).sort((a, b) => a.tv - b.tv);
  return { headline, context: ctx };
}

function scoreLine(play, fanIsHome) {
  if (play == null || play.homeScore == null) return '';
  const fan = fanIsHome ? play.homeScore : play.awayScore;
  const opp = fanIsHome ? play.awayScore : play.homeScore;
  return `${fan}-${opp}`;
}

// Full post-game breakdown.
function analyze(session, summary, { adjustMs = 0 } = {}) {
  const sport = sportOf(session.game?.sport);
  const series = toSeries(session.samples);
  const tvDelayMs = tvDelayFromTipoff(summary, session.tipoffTapMs, sport) + adjustMs;
  const { plays, fanIsHome } = summary ? normalizePlays(summary, session.game?.fanTeamId, tvDelayMs, sport) : { plays: [], fanIsHome: true };

  const gameFrom = plays.length ? plays[0].tv : null;
  const gameTo = plays.length ? plays[plays.length - 1].tv : null;
  const inGame = [];
  let overRange = false;
  for (let i = 0; i < series.t.length; i++) {
    if (series.pulse[i] == null) continue;
    if (gameFrom == null || (series.t[i] >= gameFrom && series.t[i] <= gameTo)) {
      inGame.push(series.pulse[i]);
      if (series.over[i]) overRange = true;
    }
  }

  const spikes = findSpikes(series).map((sp) => {
    const { headline, context } = playsForMoment(plays, sp.t);
    return { ...sp, headline, context, score: scoreLine(headline, fanIsHome) };
  });

  const marks = (session.marks || []).map((t) => {
    const { headline } = playsForMoment(plays, t, { beforeMs: 40000, afterMs: 3000, idealLagMs: 4000, context: 0 });
    return { t, headline, score: scoreLine(headline, fanIsHome) };
  });

  // Calmest 5 minutes of game time.
  let calm = null;
  const win = Math.round(300000 / series.stepMs);
  for (let i = 0; i + win <= series.t.length; i += 5) {
    if (gameFrom != null && (series.t[i] < gameFrom || series.t[i + win - 1] > gameTo)) continue;
    const vals = series.pulse.slice(i, i + win).filter((v) => v != null);
    if (vals.length < win * 0.7) continue;
    const m = mean(vals);
    if (!calm || m < calm.avg) calm = { from: series.t[i], to: series.t[i + win - 1], avg: m };
  }

  return {
    sport, series, plays, fanIsHome, tvDelayMs, spikes, marks, calm,
    stats: {
      avg: mean(inGame),
      peak: inGame.length ? Math.max(...inGame) : null,
      low: inGame.length ? Math.min(...inGame) : null,
      minutes: inGame.length * series.stepMs / 60000,
      overRange, // true if you went past 110 at some point, so "peak" means 110+
    },
  };
}

module.exports = {
  PULSE_MIN, PULSE_RELIABLE_MAX, PULSE_MAX,
  SPORTS, KINDS, DEFAULT_SPORT, sportOf, kindOf,
  median, mean, toSeries, baselineAt, findSpikes,
  normalizePlays, gameStartWall, tvDelayFromTipoff, scorePlay, playsForMoment, scoreLine, analyze,
};
