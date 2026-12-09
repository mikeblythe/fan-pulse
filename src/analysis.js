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

// ---- play-by-play ---------------------------------------------------------

// Normalizes an ESPN summary into plays with a "time you saw it on TV".
// tvDelayMs = how far your screen ran behind ESPN's real-time clock.
function normalizePlays(summary, fanTeamId, tvDelayMs) {
  const comp = summary?.header?.competitions?.[0];
  const home = comp?.competitors?.find((c) => c.homeAway === 'home');
  const fanIsHome = home ? String(home.team?.id ?? home.id) === String(fanTeamId) : true;
  const wp = new Map((summary?.winprobability || []).map((w) => [String(w.playId), w.homeWinPercentage]));
  const plays = [];
  let prevWp = null;
  for (const p of summary?.plays || []) {
    if (!p.wallclock) continue;
    const wall = Date.parse(p.wallclock);
    if (Number.isNaN(wall)) continue;
    const h = wp.get(String(p.id));
    const fanWp = h == null ? null : (fanIsHome ? h : 1 - h);
    const swing = fanWp != null && prevWp != null ? fanWp - prevWp : 0;
    if (fanWp != null) prevWp = fanWp;
    plays.push({
      id: String(p.id),
      wall,
      tv: wall + tvDelayMs,
      text: (p.text || '').replace(/\s*\n\s*/g, ' '),
      short: p.shortDescription || p.type?.text || '',
      period: p.period?.number ?? null,
      periodLabel: p.period?.displayValue || '',
      clock: p.clock?.displayValue || '',
      scoring: !!p.scoringPlay,
      value: p.scoreValue || 0,
      awayScore: p.awayScore, homeScore: p.homeScore,
      teamId: p.team?.id != null ? String(p.team.id) : null,
      forFan: p.team?.id != null ? String(p.team.id) === String(fanTeamId) : null,
      fanWp, swing,
    });
  }
  return { plays, fanIsHome };
}

// The first play of the game (the opening tip) on ESPN's clock.
function gameStartWall(summary) {
  for (const p of summary?.plays || []) {
    if (p.wallclock && (p.period?.number ?? 1) === 1) return Date.parse(p.wallclock);
  }
  return null;
}

// Tap the sync button when you see the opening tip; the gap to ESPN's
// timestamp for that tip is your broadcast delay.
function tvDelayFromTipoff(summary, tipoffTapMs) {
  const start = gameStartWall(summary);
  if (start == null || tipoffTapMs == null) return 0;
  return tipoffTapMs - start;
}

const NOISE = /subbing (in|out)|^end of|timeout$/i;

function scorePlay(play, momentMs, idealLagMs) {
  if (NOISE.test(play.text)) return 0;
  let s = 1;
  if (play.scoring) s += 1 + (play.value === 3 ? 0.5 : 0);
  if (play.swing) s += Math.min(3, Math.abs(play.swing) * 25);
  if (/dunk|block|steal|turnover|foul|alley|tip/i.test(play.text)) s += 0.4;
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
  const series = toSeries(session.samples);
  const tvDelayMs = tvDelayFromTipoff(summary, session.tipoffTapMs) + adjustMs;
  const { plays, fanIsHome } = summary ? normalizePlays(summary, session.game?.fanTeamId, tvDelayMs) : { plays: [], fanIsHome: true };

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
    series, plays, fanIsHome, tvDelayMs, spikes, marks, calm,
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
  median, mean, toSeries, baselineAt, findSpikes,
  normalizePlays, gameStartWall, tvDelayFromTipoff, scorePlay, playsForMoment, scoreLine, analyze,
};
