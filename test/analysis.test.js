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

// ---- multi-sport: fixtures follow the shapes ESPN returns for each league ----

const header = (homeId, awayId) => ({ competitions: [{ competitors: [
  { homeAway: 'home', team: { id: homeId, abbreviation: 'HOM' } },
  { homeAway: 'away', team: { id: awayId, abbreviation: 'AWY' } },
] }] });
const at = (s) => new Date(T0 + s * 1000).toISOString();

test('sportOf falls back to men\'s college basketball for old or unknown sessions', () => {
  assert.equal(A.sportOf(undefined), 'mens-college-basketball');
  assert.equal(A.sportOf('cricket'), 'mens-college-basketball');
  assert.equal(A.sportOf('__proto__'), 'mens-college-basketball');
  assert.equal(A.sportOf('nfl'), 'nfl');
  assert.equal(A.kindOf('eng.1').start, 'Kickoff');
  for (const s of Object.values(A.SPORTS)) assert.ok(A.KINDS[s.kind], `${s.name} has a kind`);
});

test('an old session with no sport still analyzes as basketball', () => {
  const { samples } = fakeSamples();
  const r = A.analyze({ samples, tipoffTapMs: T0 + DELAY, marks: [], game: { fanTeamId: '8' } }, fakeSummary());
  assert.equal(r.sport, 'mens-college-basketball');
  assert.match(r.spikes[0].headline.text, /Dunk/);
});

function footballSummary() {
  return {
    header: header('1', '2'),
    winprobability: [],
    drives: { previous: [
      { team: { id: '2' }, plays: [
        { id: 'k', text: 'Kickoff 65 yards', type: { text: 'Kickoff' }, wallclock: at(0), period: { number: 1 }, clock: { displayValue: '15:00' }, homeScore: 0, awayScore: 0 },
        { id: 'i', text: 'Pass intercepted by J.Smith', type: { text: 'Pass Interception Return' }, wallclock: at(40), period: { number: 1 }, clock: { displayValue: '14:20' }, homeScore: 0, awayScore: 0, isTurnover: true },
      ] },
      { team: { id: '1' }, plays: [
        // ESPN posted the new score on the timeout logged just before the touchdown.
        { id: 't', text: 'Timeout Home, clock 01:50', type: { text: 'Timeout' }, wallclock: at(100), period: { number: 1 }, clock: { displayValue: '1:50' }, homeScore: 7, awayScore: 0 },
        { id: 'td', text: 'Rush for 9 yards, TOUCHDOWN', type: { text: 'Rushing Touchdown' }, wallclock: at(120), period: { number: 1 }, clock: { displayValue: '1:48' }, homeScore: 7, awayScore: 0, scoringPlay: true },
      ] },
    ] },
  };
}

test('football reads plays out of drives and credits a score to the right play', () => {
  const { plays } = A.normalizePlays(footballSummary(), '1', 0, 'nfl');
  assert.equal(plays.length, 4);
  const timeout = plays.find((p) => p.id === 't');
  const td = plays.find((p) => p.id === 'td');
  assert.equal(timeout.scoring, false);
  assert.equal(timeout.noise, true);
  assert.equal(td.scoring, true);
  assert.equal(td.value, 7);
  assert.equal(td.big, true);
  assert.equal(td.forFan, true);
  assert.equal(plays.find((p) => p.id === 'i').turnover, true);
  assert.equal(A.gameStartWall(footballSummary(), 'nfl'), T0);
});

test('football: the touchdown wins the moment over the timeout before it', () => {
  const { plays } = A.normalizePlays(footballSummary(), '1', 0, 'nfl');
  const { headline } = A.playsForMoment(plays, T0 + 130000);
  assert.equal(headline.id, 'td');
});

function soccerSummary() {
  return {
    header: header('368', '370'),
    keyEvents: [
      { id: 'ko', type: { text: 'Kickoff' }, period: { number: 1 }, clock: { value: 0 }, wallclock: at(0) },
      { id: 'g1', type: { text: 'Goal' }, text: 'Goal! Home 1, Away 0. Barry (Home) shot.', period: { number: 1 }, clock: { value: 1117, displayValue: "19'" }, scoringPlay: true, team: { id: '368' }, wallclock: at(1117) },
      { id: 'g2', type: { text: 'Goal' }, text: 'Goal! Home 1, Away 1. Tete (Away) header.', period: { number: 2 }, clock: { value: 3000, displayValue: "50'" }, scoringPlay: true, team: { id: '370' }, wallclock: at(4000) },
      { id: 'h2', type: { text: 'Start 2nd Half' }, period: { number: 2 }, clock: { value: 2700 }, wallclock: at(3700) },
    ],
    commentary: [
      { sequence: 0, time: { value: 0 }, text: 'Lineups are announced and players are warming up.' },
      { sequence: 1, time: { value: 0 }, text: 'First Half begins.' },
      { sequence: 2, time: { value: 600, displayValue: "10'" }, text: 'Attempt saved. Muniz (Away) right footed shot is saved.' },
      { sequence: 3, time: { value: 1117, displayValue: "19'" }, text: 'Goal! Home 1, Away 0. Barry (Home) shot.', play: { id: 'g1' } },
      { sequence: 4, time: { value: 2800, displayValue: "45'+2'" }, text: 'First Half ends, Home 1, Away 0.' },
      { sequence: 5, time: { value: 2700, displayValue: "45'" }, text: 'Second Half begins Home 1, Away 0.' },
      { sequence: 6, time: { value: 2900, displayValue: "48'" }, text: 'Attempt missed. Larsson (Away) shot misses to the left.' },
      { sequence: 7, time: { value: 3000, displayValue: "50'" }, text: 'Goal! Home 1, Away 1. Tete (Away) header.' }, // not linked: keyEvent g2 carries it
    ],
  };
}

test('soccer times commentary from each half\'s kickoff and keeps goals once', () => {
  const { plays } = A.normalizePlays(soccerSummary(), '368', 0, 'eng.1');
  const save = plays.find((p) => /Attempt saved/.test(p.text));
  assert.equal(save.wall, T0 + 600000, 'first half: kickoff time + match clock');
  const miss = plays.find((p) => /Attempt missed/.test(p.text));
  assert.equal(miss.wall, T0 + 3700000 + 200000, 'second half: restart time + clock past 45:00');
  assert.equal(plays.filter((p) => /^Goal!/.test(p.text)).length, 2, 'no duplicate goals');
  const g2 = plays.find((p) => p.id === 'g2');
  assert.equal(g2.forFan, false);
  assert.equal(g2.homeScore, 1);
  assert.equal(g2.awayScore, 1);
  assert.equal(A.scoreLine(g2, true), '1-1');
  assert.ok(plays.find((p) => /Lineups/.test(p.text)) == null, 'pre-match lines dropped');
  assert.equal(A.gameStartWall(soccerSummary(), 'eng.1'), T0);
});

test('soccer: a goal outranks a save in the same window', () => {
  const { plays } = A.normalizePlays(soccerSummary(), '368', 0, 'eng.1');
  const { headline } = A.playsForMoment(plays, T0 + 1127000, { beforeMs: 600000 });
  assert.equal(headline.id, 'g1');
});

function baseballSummary() {
  const p = (id, s, type, text, extra = {}) => ({ id, wallclock: at(s), type: { text: type }, text, period: { type: 'Bottom', number: 9, displayValue: '9th Inning' }, outs: 2, homeScore: 1, awayScore: 1, team: { id: '30' }, ...extra });
  return {
    header: header('30', '8'),
    plays: [
      p('a', 0, 'Start Inning', 'Bottom of the 9th inning'),
      p('b', 10, 'Start Batter/Pitcher', 'Megill pitches to Simpson'),
      p('c', 20, 'Ball', 'Pitch 1 : Ball 1'),
      p('d', 40, 'Home Run', 'Pitch 2 : Ball In Play'),
      p('e', 41, 'Play Result', 'Simpson homered to left (402 feet).', { scoringPlay: true, scoreValue: 1, homeScore: 2 }),
      p('f', 60, 'Play Result', 'Uribe relieved Romero'),
    ],
  };
}

test('baseball skips pitch-by-pitch filler and keeps the at-bat result', () => {
  const { plays } = A.normalizePlays(baseballSummary(), '30', 0, 'mlb');
  const byId = Object.fromEntries(plays.map((p) => [p.id, p]));
  for (const id of ['a', 'b', 'c', 'd', 'f']) assert.equal(byId[id].noise, true, `${id} is filler`);
  assert.equal(byId.e.noise, false);
  assert.equal(byId.e.big, true, 'a homer is a big score');
  assert.equal(byId.e.periodLabel, 'Bottom 9th');
  assert.equal(byId.e.clock, '2 out');
  const { headline } = A.playsForMoment(plays, T0 + 50000);
  assert.equal(headline.id, 'e');
});

test('hockey ignores faceoffs and ranks a goal over a shot', () => {
  const p = (id, s, type, text, extra = {}) => ({ id, wallclock: at(s), type: { text: type }, text, period: { number: 1, displayValue: '1st' }, clock: { displayValue: '10:00' }, homeScore: 0, awayScore: 0, team: { id: '11' }, ...extra });
  const summary = { header: header('11', '5'), plays: [
    p('f', 0, 'Face Off', 'Copp faceoff won against Hischier'),
    p('s', 15, 'Shot', 'Gritsyuk shot saved by Talbot'),
    p('g', 30, 'Goal', 'Hischier Goal (15) Slap Shot', { scoringPlay: true, scoreValue: 1, homeScore: 1 }),
  ] };
  const { plays } = A.normalizePlays(summary, '11', 0, 'nhl');
  assert.equal(plays[0].noise, true);
  assert.equal(plays[2].big, true);
  assert.equal(A.playsForMoment(plays, T0 + 40000).headline.id, 'g');
});
