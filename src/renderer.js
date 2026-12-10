// Fan Pulse renderer: live readout, game sync, and the post-game breakdown.
'use strict';

const {
  SmartSpectraSDK, ProcessingStatus, ValidationCode, breathingMetrics, cardioMetrics,
} = require('@smartspectra/node-sdk/renderer');
const { decodeMetrics } = require('@smartspectra/node-sdk/messages');
const { Chart } = require('chart.js/auto');
const A = require('./analysis.js');
const { drawCard } = require('./card.js');

const ARKANSAS = '8';
const fp = window.fanPulse;
const $ = (id) => document.getElementById(id);
const invert = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [v, k]));
const STATUS = invert(ProcessingStatus);
const VALIDATION = invert(ValidationCode);

const state = {
  config: null,
  sport: A.sportOf(localStorage.getItem('fp.sport')),
  games: new Map(),        // eventId -> { id, sport, label, home, away, date, state }
  gameId: '',
  fanTeamId: ARKANSAS,
  summary: null,
  sdk: null,
  hostStream: null,        // a camera we opened ourselves (picked from the list)
  session: null,           // the game being recorded
  tsOffsetMs: null,        // SDK microsecond clock -> wall clock
  lastPulse: null,
  lastPulseAt: 0,
  timers: [],
  replay: { session: null, summary: null, result: null, adjustMs: 0 },
  summaryCache: new Map(),
};

// ---------------------------------------------------------------- helpers
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
const hms = (d) => `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
const fmtDur = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`; };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const shortPeriod = (s) => String(s || '').replace(/ Half$/, 'H').replace(/ Quarter$/, 'Q').replace(/ Period$/, 'P');
const tsToNumber = (ts) => (ts == null ? 0 : typeof ts === 'number' ? ts : typeof ts === 'bigint' ? Number(ts) : typeof ts.toNumber === 'function' ? ts.toNumber() : Number(ts));

function showError(msg) {
  const el = $('error');
  el.textContent = msg || '';
  el.hidden = !msg;
}

// ---------------------------------------------------------------- tabs
for (const tab of document.querySelectorAll('.tabs button')) {
  tab.addEventListener('click', () => switchView(tab.dataset.view));
}
function switchView(view) {
  for (const tab of document.querySelectorAll('.tabs button')) tab.setAttribute('aria-selected', String(tab.dataset.view === view));
  $('view-live').hidden = view !== 'live';
  $('view-replay').hidden = view !== 'replay';
  if (view === 'replay') refreshSessions();
}

// ---------------------------------------------------------------- sport
function loadSports() {
  const sel = $('sport-select');
  sel.innerHTML = Object.entries(A.SPORTS).map(([id, s]) => `<option value="${esc(id)}">${esc(s.name)}</option>`).join('');
  sel.value = state.sport;
}

// Labels that change with the sport: the sync button, the feed heading.
function applySportLabels() {
  const K = A.kindOf(state.sport);
  $('feed-label').textContent = K.feed;
  if (!state.session) $('btn-tip').innerHTML = `${esc(K.start)}! <kbd>T</kbd>`;
}

$('sport-select').addEventListener('change', (e) => {
  state.sport = A.sportOf(e.target.value);
  localStorage.setItem('fp.sport', state.sport);
  applySportLabels();
  loadGames();
});

// ---------------------------------------------------------------- games
function teamsOf(event) {
  const comp = event.competitions?.[0];
  const pick = (side) => {
    const c = comp?.competitors?.find((x) => x.homeAway === side);
    return c ? { id: String(c.team?.id ?? c.id), abbr: c.team?.abbreviation || '?', name: c.team?.shortDisplayName || c.team?.displayName || '' } : null;
  };
  return { home: pick('home'), away: pick('away'), state: comp?.status?.type?.state || event.status?.type?.state || 'pre' };
}

function addGame(event, sport) {
  const { home, away, state: st } = teamsOf(event);
  if (!home || !away) return null;
  const g = { id: String(event.id), sport, home, away, date: event.date, state: st, label: `${away.abbr} @ ${home.abbr}` };
  state.games.set(g.id, g);
  return g;
}

function gameOption(g) {
  const d = new Date(g.date);
  const when = g.state === 'in' ? 'LIVE NOW' : g.state === 'post' ? `Final, ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}`
    : d.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return `<option value="${g.id}">${esc(g.label)}  |  ${esc(when)}</option>`;
}

async function loadGames() {
  const sport = state.sport;
  const lg = A.SPORTS[sport];
  const sel = $('game-select');
  sel.innerHTML = '<option value="">Loading games...</option>';
  showError('');
  const parts = ['<option value="">No game, just watch my pulse</option>'];
  try {
    // Arkansas's schedule only exists in the college leagues.
    const [sched, board] = await Promise.allSettled([
      lg.college ? fp.schedule(sport, ARKANSAS) : Promise.resolve(null),
      fp.scoreboard(sport, ymd(new Date())),
    ]);
    if (sport !== state.sport) return; // switched sports while this was loading
    state.games.clear();
    if (sched.status === 'fulfilled' && sched.value) {
      const games = (sched.value.events || []).map((e) => addGame(e, sport)).filter(Boolean);
      const live = games.filter((g) => g.state === 'in');
      const next = games.filter((g) => g.state === 'pre').slice(0, 4);
      const recent = games.filter((g) => g.state === 'post').slice(-3).reverse();
      const hogs = [...live, ...next, ...recent];
      if (hogs.length) parts.push(`<optgroup label="Arkansas">${hogs.map(gameOption).join('')}</optgroup>`);
    }
    if (board.status === 'fulfilled') {
      const today = (board.value.events || []).map((e) => addGame(e, sport)).filter(Boolean)
        .sort((a, b) => (a.state === 'in' ? -1 : 0) - (b.state === 'in' ? -1 : 0) || a.date.localeCompare(b.date));
      if (today.length) parts.push(`<optgroup label="All of today's games">${today.map(gameOption).join('')}</optgroup>`);
      else parts.push(`<option value="" disabled>No ${esc(lg.name)} games today</option>`);
    }
    if (board.status === 'rejected' && (!lg.college || sched.status === 'rejected')) showError('Could not reach ESPN for the schedule. You can still record without a game.');
  } catch (e) {
    if (sport !== state.sport) return;
    showError(`Schedule failed: ${e.message}`);
  }
  sel.innerHTML = parts.join('');
  // Default to a live or next Arkansas game.
  const firstHog = sel.querySelector('optgroup[label="Arkansas"] option');
  if (firstHog) sel.value = firstHog.value;
  selectGame(sel.value);
}

$('game-select').addEventListener('change', (e) => selectGame(e.target.value));

function selectGame(id) {
  state.gameId = id;
  state.summary = null;
  const g = state.games.get(id);
  // Default to Arkansas when they're playing, otherwise the home team; "Rooting for" changes it.
  if (g) state.fanTeamId = g.sport && A.SPORTS[g.sport].college && [g.home.id, g.away.id].includes(ARKANSAS) ? ARKANSAS : g.home.id;
  renderFanPicker();
  renderBoard();
  renderFeed();
  pollSummary();
}

function renderFanPicker() {
  const sel = $('fan-select');
  const g = state.games.get(state.gameId);
  if (!g) { sel.innerHTML = '<option value="">--</option>'; sel.disabled = true; return; }
  sel.innerHTML = [g.away, g.home].map((t) => `<option value="${esc(t.id)}">${esc(t.abbr)}</option>`).join('');
  sel.value = state.fanTeamId;
  sel.disabled = !!state.session;
}

$('fan-select').addEventListener('change', (e) => {
  state.fanTeamId = e.target.value;
  renderBoard();
  renderFeed();
});

async function pollSummary() {
  if (!state.gameId) return;
  const id = state.gameId;
  const g = state.games.get(id);
  if (!g) return;
  try {
    const s = await fp.summary(g.sport, id);
    if (id !== state.gameId) return;
    state.summary = s;
    renderBoard();
    renderFeed();
  } catch { /* ESPN hiccup; next poll retries */ }
}

function renderBoard() {
  const el = $('board');
  const g = state.games.get(state.gameId);
  if (!g) { el.innerHTML = '<span class="board-empty">No game picked</span>'; return; }
  const comp = state.summary?.header?.competitions?.[0];
  const score = (teamId) => comp?.competitors?.find((c) => String(c.team?.id ?? c.id) === teamId)?.score ?? '';
  const status = comp?.status?.type?.shortDetail || '';
  const fan = g.home.id === state.fanTeamId ? g.home : g.away;
  const opp = fan === g.home ? g.away : g.home;
  el.innerHTML = `
    <span class="team fan">${esc(fan.abbr)}</span><span class="score">${esc(score(fan.id))}</span>
    <span class="team opp">${esc(opp.abbr)}</span><span class="score">${esc(score(opp.id))}</span>
    <span class="clock">${esc(status)}</span>`;
}

function renderFeed() {
  const el = $('feed');
  if (!state.summary) { el.innerHTML = `<li class="muted">${state.gameId ? 'Waiting on ESPN...' : 'No game picked.'}</li>`; return; }
  const sport = state.games.get(state.gameId)?.sport;
  const { plays, fanIsHome } = A.normalizePlays(state.summary, state.fanTeamId, 0, sport);
  const recent = plays.filter((p) => !p.hidden).slice(-10).reverse();
  if (!recent.length) { el.innerHTML = `<li class="muted">No plays yet. ${esc(A.kindOf(sport).start)} soon.</li>`; return; }
  el.innerHTML = recent.map((p) => `
    <li><span class="when">${esc(shortPeriod(p.periodLabel))} ${esc(p.clock)}</span>
    <span class="what ${p.scoring ? 'scoring' : ''} ${p.forFan === false ? 'opp' : 'fan'}">${esc(p.text)}</span>
    <span class="sc">${esc(A.scoreLine(p, fanIsHome))}</span></li>`).join('');
}

// ---------------------------------------------------------------- live chart
const liveChart = new Chart($('live-chart'), {
  type: 'line',
  data: { datasets: [{ data: [], borderColor: '#d2283a', borderWidth: 2.5, pointRadius: 0, tension: 0.35, spanGaps: 6000 }] },
  options: {
    animation: false, responsive: true, maintainAspectRatio: false, parsing: false,
    plugins: { legend: { display: false }, tooltip: { enabled: false } },
    scales: {
      x: { type: 'linear', min: -15, max: 0, grid: { color: '#1d2128' }, ticks: { color: '#8a8f98', callback: (v) => (v === 0 ? 'now' : `${v}m`) } },
      y: { suggestedMin: 60, suggestedMax: 100, grid: { color: '#1d2128' }, ticks: { color: '#8a8f98' } },
    },
  },
});

function updateLive() {
  const s = state.session;
  if (!s) return;
  const now = Date.now();
  $('session-clock').textContent = `Recording ${fmtDur(now - Date.parse(s.startedAt))}`;
  const recent = s.samples.filter((x) => x[0] >= now - 16 * 60000);
  const series = A.toSeries(recent);
  liveChart.data.datasets[0].data = series.t.map((t, i) => (series.pulse[i] == null ? null : { x: (t - now) / 60000, y: series.pulse[i] })).filter(Boolean);
  liveChart.update('none');

  const fresh = now - state.lastPulseAt < 6000 && state.lastPulse != null;
  $('bpm').textContent = !fresh ? '--' : state.lastPulse > A.PULSE_RELIABLE_MAX ? `${A.PULSE_RELIABLE_MAX}+` : Math.round(state.lastPulse);
  $('bpm').parentElement.classList.toggle('idle', !fresh);
  const dot = $('bpm-dot');
  dot.classList.toggle('on', fresh);
  if (fresh) dot.style.setProperty('--beat', `${(60 / state.lastPulse).toFixed(3)}s`);

  const last = series.t.length - 1;
  const base = last >= 0 && series.pulse[last] != null ? A.baselineAt(series, last) : null;
  const delta = $('delta');
  if (base == null) {
    delta.className = 'delta';
    delta.textContent = 'Settling in. Give it a minute to learn your normal.';
  } else {
    const d = Math.round(series.pulse[last] - base);
    delta.className = `delta ${d >= 4 ? 'up' : d <= -4 ? 'down' : ''}`;
    delta.innerHTML = d >= 4 ? `<b>+${d}</b> above your normal. Something's happening.`
      : d <= -4 ? `<b>${d}</b> below your normal. Calm stretch.`
      : `<b>${d >= 0 ? '+' : ''}${d}</b> right around your normal (${Math.round(base)}).`;
  }
}

// ---------------------------------------------------------------- cameras
// Any camera the OS sees shows up here, including a phone running a
// webcam app over Wi-Fi (it appears as a normal video device).
async function loadCameras() {
  const sel = $('camera-select');
  let cams = [];
  try { cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput'); } catch { /* no devices */ }
  const saved = localStorage.getItem('fp.camera') || '';
  sel.innerHTML = '<option value="">Default camera</option>' +
    cams.map((c, i) => `<option value="${esc(c.deviceId)}">${esc(c.label || `Camera ${i + 1}`)}</option>`).join('');
  sel.value = cams.some((c) => c.deviceId === saved) ? saved : '';
}
$('camera-select').addEventListener('change', (e) => localStorage.setItem('fp.camera', e.target.value));
navigator.mediaDevices.addEventListener('devicechange', loadCameras);

async function openPickedCamera() {
  const id = $('camera-select').value;
  if (!id) return null;
  return navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { deviceId: { exact: id }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
  });
}

function releaseHostStream() {
  for (const t of state.hostStream?.getTracks() || []) t.stop();
  state.hostStream = null;
}

// ---------------------------------------------------------------- recording
function newSession() {
  const g = state.games.get(state.gameId);
  const now = new Date();
  const fan = g ? (g.home.id === state.fanTeamId ? g.home : g.away) : null;
  return {
    id: `${ymd(now)}-${hms(now)}-${g ? g.id : 0}`,
    version: 2, // v2 adds game.sport; v1 files are all men's college basketball
    startedAt: now.toISOString(),
    endedAt: null,
    game: g ? { eventId: g.id, sport: g.sport, label: g.label, fanTeamId: state.fanTeamId, fanAbbr: fan?.abbr || '', date: g.date } : { eventId: null, sport: state.sport, label: 'Free watch', fanTeamId: null },
    tipoffTapMs: null,
    marks: [],
    samples: [], // [tMs, pulse, pulseConfidence, breathing]
  };
}

function setSignal(text, cls) {
  const el = $('signal');
  el.textContent = text;
  el.className = `v small ${cls || ''}`;
}

function onMetrics(buf, eventTsUs) {
  let m;
  try { m = decodeMetrics(buf); } catch { return; }
  if (!m || !state.session) return;
  if (state.tsOffsetMs == null) state.tsOffsetMs = Date.now() - tsToNumber(eventTsUs) / 1000;
  const toMs = (ts) => Math.round(tsToNumber(ts) / 1000 + state.tsOffsetMs);
  const s = state.session;
  for (const p of m.cardio?.pulseRate || []) {
    s.samples.push([toMs(p.timestamp), +p.value.toFixed(2), p.confidence != null ? +p.confidence.toFixed(3) : null, null]);
    state.lastPulse = p.value;
    state.lastPulseAt = Date.now();
  }
  for (const b of m.breathing?.rate || []) {
    s.samples.push([toMs(b.timestamp), null, null, +b.value.toFixed(2)]);
    $('breath').textContent = Math.round(b.value);
  }
}

function buildSdk() {
  const sdk = new SmartSpectraSDK({
    apiKey: state.config.apiKey,
    requestedMetrics: [...breathingMetrics, ...cardioMetrics],
    enableTelemetry: false,
    enableAccumulatedOutput: false,
  });
  sdk.on('streamAvailable', (stream) => { const v = $('preview'); v.srcObject = stream; v.play().catch(() => {}); });
  sdk.on('metrics', onMetrics);
  sdk.on('processingStatus', (st) => {
    if (st === ProcessingStatus.kRunning) setSignal('Finding your face...', 'warn');
    if (st === ProcessingStatus.kError) setSignal('Stopped with an error', 'bad');
  });
  sdk.on('validationStatus', (code, _ts, hint) => {
    if (code === ValidationCode.kOk) setSignal('Locked on', 'ok');
    else if (code === ValidationCode.kCameraTuning) setSignal('Adjusting camera...', 'warn');
    else setSignal(hint || (VALIDATION[code] || 'Check lighting').replace(/^k/, '').replace(/([a-z])([A-Z])/g, '$1 $2'), 'bad');
  });
  sdk.on('error', (code, message) => showError(`SmartSpectra: ${message} (${code})`));
  return sdk;
}

async function start() {
  showError('');
  if (!state.config?.hasKey) { showError('No API key yet. Put SMARTSPECTRA_API_KEY in the .env file (see README), then restart.'); return; }
  if (!state.config.consent) { $('consent').hidden = false; return; }
  const btn = $('btn-start');
  btn.disabled = true;
  state.session = newSession();
  state.tsOffsetMs = null;
  try {
    state.sdk = buildSdk();
    setSignal('Starting camera...', 'warn');
    state.hostStream = await openPickedCamera();
    if (state.hostStream) {
      state.sdk.useMediaStream(state.hostStream);
      const v = $('preview'); v.srcObject = state.hostStream; v.play().catch(() => {});
    }
    await state.sdk.start();
  } catch (e) {
    showError(`Could not start: ${e.message}`);
    state.session = null;
    try { state.sdk?.destroy(); } catch { /* already gone */ }
    state.sdk = null;
    releaseHostStream();
    btn.disabled = false;
    setSignal('Camera off');
    return;
  }
  btn.textContent = 'Stop';
  btn.classList.add('stop');
  btn.disabled = false;
  $('btn-tip').disabled = false;
  $('btn-tip').classList.remove('done');
  $('btn-tip').innerHTML = `${esc(A.kindOf(state.sport).start)}! <kbd>T</kbd>`;
  $('btn-mark').disabled = false;
  $('sport-select').disabled = true;
  $('game-select').disabled = true;
  $('fan-select').disabled = true;
  $('camera-select').disabled = true;
  loadCameras().then(() => { $('camera-select').disabled = true; }); // labels appear once camera access is granted
  state.timers.push(setInterval(updateLive, 1000));
  state.timers.push(setInterval(() => saveSession(), 15000));
}

async function stop() {
  const btn = $('btn-start');
  btn.disabled = true;
  for (const t of state.timers.splice(0)) clearInterval(t);
  try { await state.sdk?.stop(); } catch { /* ignore */ }
  try { state.sdk?.destroy(); } catch { /* ignore */ }
  state.sdk = null;
  releaseHostStream();
  $('preview').srcObject = null;
  const s = state.session;
  s.endedAt = new Date().toISOString();
  await saveSession();
  state.session = null;
  btn.textContent = 'Start watching';
  btn.classList.remove('stop');
  btn.disabled = false;
  $('btn-tip').disabled = true;
  $('btn-mark').disabled = true;
  $('sport-select').disabled = false;
  $('game-select').disabled = false;
  $('fan-select').disabled = !state.games.get(state.gameId);
  $('camera-select').disabled = false;
  applySportLabels();
  $('session-clock').textContent = 'Not recording';
  $('bpm').textContent = '--';
  $('bpm-dot').classList.remove('on');
  $('bpm').parentElement.classList.add('idle');
  setSignal('Camera off');
  if (s.samples.length) {
    switchView('replay');
    openReplay(s.id);
  }
}

async function saveSession() {
  if (!state.session) return;
  try { await fp.saveSession(state.session.id, state.session); } catch (e) { showError(`Save failed: ${e.message}`); }
}

function tipoff() {
  if (!state.session) return;
  state.session.tipoffTapMs = Date.now();
  const b = $('btn-tip');
  b.classList.add('done');
  b.innerHTML = `Synced ${fmtTime(state.session.tipoffTapMs)} <kbd>T to redo</kbd>`;
  saveSession();
}

function mark() {
  if (!state.session) return;
  state.session.marks.push(Date.now());
  const b = $('btn-mark');
  b.classList.add('flash');
  setTimeout(() => b.classList.remove('flash'), 250);
}

$('btn-start').addEventListener('click', () => (state.session ? stop() : start()));
$('btn-tip').addEventListener('click', tipoff);
$('btn-mark').addEventListener('click', mark);
document.addEventListener('keydown', (e) => {
  if (!state.session || e.target.tagName === 'SELECT' || e.repeat) return;
  if (e.code === 'Space') { e.preventDefault(); mark(); }
  if (e.key === 't' || e.key === 'T') tipoff();
});

// ---------------------------------------------------------------- replay
async function refreshSessions() {
  const list = await fp.listSessions();
  const el = $('session-list');
  $('data-folder').textContent = `Saved in ${await fp.dataFolder()}`;
  if (!list.length) { el.innerHTML = '<li class="muted">No games recorded yet.</li>'; return; }
  el.innerHTML = list.map((s) => `
    <li><button data-id="${esc(s.id)}" class="${state.replay.session?.id === s.id ? 'active' : ''}">
      <span class="s-label">${esc(s.label)}</span>
      <span class="s-meta">${esc(new Date(s.startedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}</span>
    </button></li>`).join('');
  for (const b of el.querySelectorAll('button')) b.addEventListener('click', () => openReplay(b.dataset.id));
}

async function openReplay(id) {
  const bd = $('breakdown');
  bd.innerHTML = '<div class="empty-state"><p>Lining up your pulse with the play-by-play...</p></div>';
  const session = await fp.loadSession(id);
  let summary = null;
  const eventId = session.game?.eventId;
  const sport = A.sportOf(session.game?.sport);
  if (eventId) {
    const key = `${sport}:${eventId}`;
    summary = state.summaryCache.get(key) || null;
    if (!summary) {
      try { summary = await fp.summary(sport, eventId); state.summaryCache.set(key, summary); } catch { summary = null; }
    }
  }
  state.replay = { session, summary, result: null, adjustMs: session.adjustMs || 0 };
  refreshSessions();
  renderReplay();
}

let fullChart = null;

function renderReplay() {
  const { session, summary, adjustMs } = state.replay;
  const r = A.analyze(session, summary, { adjustMs });
  state.replay.result = r;
  const comp = summary?.header?.competitions?.[0];
  const final = comp ? comp.competitors.map((c) => `${c.team?.abbreviation} ${c.score ?? ''}`).join(', ') : '';
  const gameStatus = comp?.status?.type?.shortDetail || '';
  const stat = (k, v, unit = '') => `<div class="stat"><div class="k">${k}</div><div class="v">${v}<small>${unit}</small></div></div>`;
  const n = (v) => (v == null ? '--' : Math.round(v));
  const noTip = summary && session.tipoffTapMs == null;
  const startWord = A.kindOf(r.sport).start.toLowerCase();

  $('breakdown').innerHTML = `
    <div class="bd-head">
      <div>
        <h1>${esc(session.game?.label || 'Free watch')}</h1>
        <div class="when">${esc(new Date(session.startedAt).toLocaleString([], { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}${final ? `  |  ${esc(gameStatus)}: ${esc(final)}` : ''}</div>
      </div>
      <div class="bd-actions">
        <button class="go" id="btn-card">Save share card</button>
        <button class="ghost" id="btn-delete">Delete this game</button>
      </div>
    </div>
    <div class="stats">
      ${stat('Average', n(r.stats.avg), ' bpm')}
      ${stat('Peak', r.stats.overRange ? `${A.PULSE_RELIABLE_MAX}+` : n(r.stats.peak), ' bpm')}
      ${stat('Lowest', n(r.stats.low), ' bpm')}
      ${stat('Watched', n(r.stats.minutes), ' min')}
      ${stat('Moments marked', session.marks?.length || 0)}
    </div>
    ${summary ? `<div class="sync-row">
      <span>TV delay ${noTip ? `(no ${esc(startWord)} tap, so this is a guess)` : `from your ${esc(startWord)} tap`}:</span>
      <output id="delay-out">${Math.round(r.tvDelayMs / 1000)}s</output>
      <span>Nudge</span><input type="range" id="adjust" min="-120" max="120" step="1" value="${Math.round(adjustMs / 1000)}">
    </div>` : ''}
    <div class="full-chart"><canvas id="full-chart"></canvas></div>
    <h2 class="section-title">The plays that got you</h2>
    ${momentsHtml(r)}
    ${r.marks.length ? `<h2 class="section-title">Moments you marked</h2>${marksHtml(r)}` : ''}
    ${r.calm ? `<p class="muted">Calmest five minutes: around ${esc(gameClockAt(r, r.calm.from))}, averaging ${Math.round(r.calm.avg)} bpm.</p>` : ''}
    ${r.stats.overRange ? `<p class="muted">You went past ${A.PULSE_RELIABLE_MAX} bpm at least once. That's the top of the range the camera model is rated for, so anything above it shows as ${A.PULSE_RELIABLE_MAX}+ instead of a number it can't stand behind.</p>` : ''}
    <p class="muted tiny">Camera-based estimates for fun. Not a medical device.</p>`;

  drawFullChart(r);
  $('btn-card').addEventListener('click', saveCard);
  const del = $('btn-delete');
  del.addEventListener('click', async () => {
    if (del.dataset.armed !== '1') { del.dataset.armed = '1'; del.textContent = 'Tap again to delete'; return; }
    await fp.deleteSession(session.id);
    state.replay = { session: null, summary: null, result: null, adjustMs: 0 };
    $('breakdown').innerHTML = '<div class="empty-state"><p>Deleted. That game\'s numbers are gone from this computer.</p></div>';
    refreshSessions();
  });
  const adj = $('adjust');
  if (adj) {
    let t;
    adj.addEventListener('input', () => {
      state.replay.adjustMs = +adj.value * 1000;
      $('delay-out').textContent = `${Math.round((A.tvDelayFromTipoff(summary, session.tipoffTapMs, session.game?.sport) + state.replay.adjustMs) / 1000)}s`;
      clearTimeout(t);
      t = setTimeout(async () => {
        session.adjustMs = state.replay.adjustMs;
        await fp.saveSession(session.id, session);
        renderReplay();
      }, 250);
    });
  }
}

function gameClockAt(r, t) {
  let last = null;
  for (const p of r.plays) { if (p.tv > t) break; last = p; }
  return last ? `${last.periodLabel} ${last.clock}` : fmtTime(t);
}

function swingTag(p) {
  if (!p || !p.swing || Math.abs(p.swing) < 0.01) return '';
  const pts = Math.round(p.swing * 100);
  return `<span class="swing ${pts > 0 ? 'up' : 'down'}">Win odds ${pts > 0 ? '+' : ''}${pts}%</span>`;
}

function momentsHtml(r) {
  if (!r.spikes.length) return '<p class="muted">No clear spikes. Either it was a calm game or the camera lost you a lot. Good light on your face helps.</p>';
  return `<ol class="moments">${r.spikes.map((s, i) => `
    <li>
      <div class="rank">${i + 1}</div>
      <div class="jump">+${Math.round(s.rise)}${s.capped ? '+' : ''}<small>${s.capped ? `bpm over your normal, went past ${A.PULSE_RELIABLE_MAX}` : `bpm over your normal, peaked at ${Math.round(s.pulse)}`}</small></div>
      <div>
        <div class="play ${s.headline?.forFan === false ? 'opp' : ''}">${esc(s.headline ? s.headline.text : 'Something off the play-by-play (a replay, a timeout, the couch?)')}</div>
        ${s.context.length ? `<div class="ctx">Right around: ${s.context.map((c) => esc(c.text)).join('  /  ')}</div>` : ''}
        <div class="tagline"><span>${esc(gameClockAt(r, s.t))}</span>${s.score ? `<span>${esc(s.score)}</span>` : ''}${swingTag(s.headline)}</div>
      </div>
    </li>`).join('')}</ol>`;
}

function marksHtml(r) {
  return `<ol class="moments">${r.marks.map((m, i) => `
    <li>
      <div class="rank" style="color: var(--amber)">${i + 1}</div>
      <div class="jump">${esc(fmtTime(m.t))}<small>you hit the button</small></div>
      <div><div class="play">${esc(m.headline ? m.headline.text : 'No play found near this mark')}</div>
      <div class="tagline"><span>${esc(gameClockAt(r, m.t))}</span>${m.score ? `<span>${esc(m.score)}</span>` : ''}${swingTag(m.headline)}</div></div>
    </li>`).join('')}</ol>`;
}

// Markers for periods, scoring plays, spikes and marks, drawn on the chart canvas.
const markerPlugin = {
  id: 'fpMarkers',
  afterDatasetsDraw(chart, _args, opts) {
    const { ctx, chartArea: a, scales: { x } } = chart;
    const r = opts.result; const origin = opts.origin;
    if (!r) return;
    const X = (t) => x.getPixelForValue((t - origin) / 60000);
    ctx.save();
    // period boundaries (halves, quarters, periods, innings, overtime)
    let prev = null;
    for (const p of r.plays) {
      if (prev != null && p.period !== prev) {
        ctx.strokeStyle = '#3a404a'; ctx.setLineDash([4, 4]);
        ctx.beginPath(); ctx.moveTo(X(p.tv), a.top); ctx.lineTo(X(p.tv), a.bottom); ctx.stroke(); ctx.setLineDash([]);
        ctx.fillStyle = '#8a8f98'; ctx.font = '500 12px "Barlow Condensed"';
        ctx.fillText(p.periodLabel.toUpperCase(), X(p.tv) + 5, a.top + 12);
      }
      prev = p.period;
    }
    // scoring ticks along the bottom: up for your team, down for theirs
    for (const p of r.plays) {
      if (!p.scoring) continue;
      const px = X(p.tv);
      if (px < a.left || px > a.right) continue;
      ctx.fillStyle = p.forFan === false ? '#6b7079' : '#ece6da';
      const h = p.big ? 10 : 6;
      ctx.fillRect(px - 1, a.bottom - h - 2, 2, h);
    }
    // your marks
    for (const m of r.marks) {
      const px = X(m.t);
      ctx.strokeStyle = '#f0b43c'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(px, a.top + 18); ctx.lineTo(px, a.bottom); ctx.stroke();
      ctx.fillStyle = '#f0b43c';
      ctx.beginPath(); ctx.moveTo(px, a.top + 18); ctx.lineTo(px + 9, a.top + 22); ctx.lineTo(px, a.top + 26); ctx.fill();
    }
    // the top of the model's rated range, only when you got there
    if (r.stats.overRange) {
      const py = chart.scales.y.getPixelForValue(A.PULSE_RELIABLE_MAX);
      ctx.strokeStyle = '#f0b43c'; ctx.setLineDash([6, 5]); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(a.left, py); ctx.lineTo(a.right, py); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = '#f0b43c'; ctx.font = '500 12px "Barlow Condensed"'; ctx.textAlign = 'right';
      ctx.fillText(`${A.PULSE_RELIABLE_MAX}+ ABOVE THIS LINE`, a.right - 4, py - 5); ctx.textAlign = 'start';
    }
    // numbered spikes
    r.spikes.forEach((s, i) => {
      const px = X(s.t); const py = chart.scales.y.getPixelForValue(s.pulse);
      ctx.fillStyle = '#d2283a';
      ctx.beginPath(); ctx.arc(px, py - 16, 10, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.font = '700 13px "Barlow Condensed"'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(i + 1), px, py - 15.5);
      ctx.textAlign = 'start'; ctx.textBaseline = 'alphabetic';
    });
    ctx.restore();
  },
};

function drawFullChart(r) {
  const origin = r.plays.length ? r.plays[0].tv : r.series.t[0] || 0;
  const pts = r.series.t.map((t, i) => (r.series.pulse[i] == null ? null : { x: (t - origin) / 60000, y: r.series.pulse[i] })).filter(Boolean);
  if (fullChart) fullChart.destroy();
  fullChart = new Chart($('full-chart'), {
    type: 'line',
    data: { datasets: [{ data: pts, borderColor: '#d2283a', borderWidth: 2, pointRadius: 0, tension: 0.3, spanGaps: 8000, fill: { target: 'origin', above: 'rgba(210,40,58,0.08)' } }] },
    plugins: [markerPlugin],
    options: {
      animation: false, responsive: true, maintainAspectRatio: false, parsing: false,
      layout: { padding: { top: 28 } },
      plugins: { legend: { display: false }, tooltip: { enabled: false }, fpMarkers: { result: r, origin } },
      scales: {
        x: { type: 'linear', grid: { color: '#1d2128' }, ticks: { color: '#8a8f98', callback: (v) => `${v}m` }, title: { display: true, text: r.plays.length ? `minutes after ${A.kindOf(r.sport).start.toLowerCase()} (your TV)` : 'minutes', color: '#8a8f98' } },
        y: { grace: '10%', grid: { color: '#1d2128' }, ticks: { color: '#8a8f98' } },
      },
    },
  });
}

async function renderCard() {
  const { session, summary, result } = state.replay;
  const canvas = document.createElement('canvas');
  await document.fonts.ready;
  drawCard(canvas, { session, summary, result, gameClockAt: (t) => gameClockAt(result, t) });
  return canvas;
}
// Used by the screenshot helper in main.js to check the card without a save dialog.
window.fanPulseCardPreview = async () => (await renderCard()).toDataURL('image/png');

async function saveCard() {
  const { session } = state.replay;
  const canvas = await renderCard();
  const name = `fan-pulse-${(session.game?.label || 'game').replace(/[^A-Za-z0-9]+/g, '-').toLowerCase()}-${session.id.slice(0, 8)}.png`;
  const saved = await fp.savePng(canvas.toDataURL('image/png'), name);
  if (saved) {
    const b = $('btn-card');
    b.textContent = 'Saved';
    setTimeout(() => { b.textContent = 'Save share card'; }, 1800);
  }
}

// ---------------------------------------------------------------- boot
$('consent-yes').addEventListener('click', async () => {
  state.config.consent = await fp.setConsent(true);
  $('consent').hidden = true;
});

(async function boot() {
  state.config = await fp.config();
  if (!state.config.consent) $('consent').hidden = false;
  loadSports();
  applySportLabels();
  await loadCameras();
  await loadGames();
  // loadGames clears the error line, so the missing-key warning goes after it.
  if (!state.config.hasKey) showError('No API key yet. Put SMARTSPECTRA_API_KEY in the .env file (see README), then restart.');
  // Live score + feed: every 15s during a game, every minute otherwise.
  let tick = 0;
  setInterval(() => {
    tick++;
    const live = state.summary?.header?.competitions?.[0]?.status?.type?.state === 'in';
    if (live || state.session || tick % 4 === 0) pollSummary();
  }, 15000);
})();
