'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../src/analysis.js');

const T0 = Date.parse('2026-12-19T03:00:00Z'); // ESPN tip time
const DELAY = 40000; // viewer's TV is 40s behind

// Synthetic game: one play every 20s, a home dunk with a big swing at minute 30.
function fakeSummary() {
  const plays = [];
  const wp = [];
  let h = 0.6;
  for (let i = 0; i < 300; i++) {
    const id = String(1000 + i);
    const wall = new Date(T0 + i * 20000).toISOString();
    let p = { id, text: `Filler play ${i}`, wallclock: wall, period: { number: i < 150 ? 1 : 2 }, clock: { displayValue: '10:00' },
      scoringPlay: false, scoreValue: 0, homeScore: 40, awayScore: 38, team: { id: '8' } };
    if (i === 0) p.text = 'Start game';
    if (i === 89) p = { ...p, text: 'Player A subbing in for Arkansas' };
    if (i === 90) { p = { ...p, text: 'Player B made Dunk.', scoringPlay: true, scoreValue: 2, homeScore: 42 }; h = 0.75; }
    plays.push(p);
    wp.push({ playId: id, homeWinPercentage: h });
  }
  return {
    header: { competitions: [{ competitors: [
      { homeAway: 'home', team: { id: '8', abbreviation: 'ARK' } },
      { homeAway: 'away', team: { id: '12', abbreviation: 'ARIZ' } },
    ] }] },
    plays, winprobability: wp,
  };
}

// Pulse sits near 72 with a little wobble, then jumps ~18 bpm about 12s after
// the viewer sees the dunk (dunk on TV at T0 + 90*20s + DELAY).
function fakeSamples() {
  const dunkTv = T0 + 90 * 20000 + DELAY;
  const out = [];
  for (let t = T0 - 120000; t < T0 + 300 * 20000; t += 1000) {
    let p = 72 + Math.sin(t / 7000) * 1.5;
    const dt = t - (dunkTv + 12000);
    if (Math.abs(dt) < 20000) p += 18 * (1 - Math.abs(dt) / 20000);
    out.push([t, p, 0.9, 14]);
  }
  return { dunkTv, samples: out };
}

test('median and mean', () => {
  assert.equal(A.median([3, 1, 2]), 2);
  assert.equal(A.median([4, 1, 3, 2]), 2.5);
  assert.equal(A.median([]), null);
  assert.equal(A.mean([2, 4]), 3);
});

test('toSeries buckets readings and drops impossible values', () => {
  const s = A.toSeries([[0, 70, 1, 12], [500, 74, 1, 12], [2000, 400, 1, 12], [4000, 80, 1, 12], [6000, 38, 1, 12]], 2000, 1);
  assert.deepEqual(s.t, [0, 2000, 4000, 6000]);
  assert.deepEqual(s.pulse, [72, null, 80, null], 'over 220 and under 40 are dropped');
  assert.deepEqual(s.breath, [12, 12, 12, 12]);
});

test('readings over 110 are capped and flagged, not trusted', () => {
  const s = A.toSeries([[0, 100, 1, null], [2000, 128, 1, null]], 2000, 1);
  assert.deepEqual(s.pulse, [100, 110]);
  assert.deepEqual(s.over, [false, true]);
});

test('a spike that ran past 110 is marked capped', () => {
  const samples = [];
  for (let t = 0; t < 600000; t += 1000) samples.push([t, Math.abs(t - 400000) < 10000 ? 125 : 80, 1, null]);
  const r = A.analyze({ samples, marks: [], game: {} }, null);
  assert.equal(r.spikes.length, 1);
  assert.equal(r.spikes[0].capped, true);
  assert.equal(r.spikes[0].pulse, 110);
  assert.equal(r.stats.overRange, true);
  assert.equal(r.stats.peak, 110);
});

test('tvDelayFromTipoff measures broadcast delay from the opening tip', () => {
  assert.equal(A.tvDelayFromTipoff(fakeSummary(), T0 + DELAY), DELAY);
  assert.equal(A.tvDelayFromTipoff(fakeSummary(), null), 0);
});

test('findSpikes finds the injected jump and ignores the wobble', () => {
  const { dunkTv, samples } = fakeSamples();
  const spikes = A.findSpikes(A.toSeries(samples));
  assert.equal(spikes.length, 1);
  assert.ok(Math.abs(spikes[0].t - (dunkTv + 12000)) <= 4000, 'peak lands near the jump');
  assert.ok(spikes[0].rise > 12);
});

test('findSpikes keeps separate spikes apart by minGap', () => {
  const samples = [];
  for (let t = 0; t < 900000; t += 1000) {
    let p = 70;
    for (const c of [400000, 430000, 700000]) if (Math.abs(t - c) < 8000) p += 15;
    samples.push([t, p, 1, 12]);
  }
  const spikes = A.findSpikes(A.toSeries(samples), { minGapMs: 90000 });
  assert.equal(spikes.length, 2, '400s and 430s merge into one moment');
});

test('playsForMoment prefers the swing-changing dunk over a substitution', () => {
  const { plays } = A.normalizePlays(fakeSummary(), '8', DELAY);
  const dunk = plays.find((p) => /Dunk/.test(p.text));
  assert.ok(dunk.swing > 0.1);
  const { headline } = A.playsForMoment(plays, dunk.tv + 12000);
  assert.equal(headline.id, dunk.id);
});

test('win probability flips to the fan side when the fan team is away', () => {
  const { plays, fanIsHome } = A.normalizePlays(fakeSummary(), '12', 0);
  assert.equal(fanIsHome, false);
  assert.ok(Math.abs(plays[0].fanWp - 0.4) < 1e-9);
  assert.equal(plays[90].forFan, false);
});

test('analyze ties the biggest spike to the dunk end to end', () => {
  const { samples } = fakeSamples();
  const session = { samples, tipoffTapMs: T0 + DELAY, marks: [T0 + 90 * 20000 + DELAY + 3000], game: { fanTeamId: '8' } };
  const r = A.analyze(session, fakeSummary());
  assert.equal(r.tvDelayMs, DELAY);
  assert.equal(r.spikes.length, 1);
  assert.match(r.spikes[0].headline.text, /Dunk/);
  assert.equal(r.spikes[0].score, '42-38');
  assert.match(r.marks[0].headline.text, /Dunk/);
  assert.ok(r.stats.avg > 70 && r.stats.avg < 75);
  assert.ok(r.calm && r.calm.avg < 74);
  assert.equal(r.spikes[0].capped, false);
  assert.equal(r.stats.overRange, false);
});

test('analyze still works with no play-by-play (vitals only)', () => {
  const { samples } = fakeSamples();
  const r = A.analyze({ samples, marks: [], game: {} }, null);
  assert.equal(r.plays.length, 0);
  assert.equal(r.spikes[0].headline, null);
});
