// Share card: a 1200x675 PNG of your game night, sized for X and Substack.
'use strict';

const W = 1200, H = 675;
const C = { floor: '#0d0f12', rule: '#262b33', text: '#ece6da', muted: '#8a8f98', hot: '#d2283a', amber: '#f0b43c' };

function wrap(ctx, text, maxWidth, maxLines) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let line = '';
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = w;
      if (lines.length === maxLines) break;
    } else line = test;
  }
  if (lines.length < maxLines && line) lines.push(line);
  if (lines.length === maxLines && words.join(' ').length > lines.join(' ').length) {
    lines[maxLines - 1] = lines[maxLines - 1].replace(/\s*\S*$/, '') + '...';
  }
  return lines;
}

function drawCard(canvas, { session, summary, result: r, gameClockAt }) {
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = C.floor; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = C.hot; ctx.fillRect(0, 0, W, 6);

  // Title: final score from your side
  const comp = summary?.header?.competitions?.[0];
  const fanId = String(session.game?.fanTeamId ?? '');
  const fan = comp?.competitors?.find((c) => String(c.team?.id) === fanId);
  const opp = comp?.competitors?.find((c) => String(c.team?.id) !== fanId);
  ctx.fillStyle = C.muted; ctx.font = '500 22px "Barlow Condensed"';
  ctx.fillText('MY PULSE DURING', 56, 62);
  ctx.fillStyle = C.text; ctx.font = '700 54px "Barlow Condensed"';
  const title = fan && opp ? `${fan.team.abbreviation} ${fan.score ?? ''}  ${opp.team.abbreviation} ${opp.score ?? ''}` : (session.game?.label || 'Game night');
  ctx.fillText(title, 56, 116);
  ctx.fillStyle = C.muted; ctx.font = '400 20px "Barlow"';
  ctx.fillText(new Date(session.startedAt).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }), 56, 148);

  // Stats, right side
  const stats = [['AVG', r.stats.avg], ['PEAK', r.stats.peak], ['LOW', r.stats.low]];
  let sx = W - 56;
  ctx.textAlign = 'right';
  for (let i = stats.length - 1; i >= 0; i--) {
    const [k, v] = stats[i];
    ctx.fillStyle = i === 1 ? C.hot : C.text; ctx.font = '700 58px "Barlow Condensed"';
    ctx.fillText(v == null ? '--' : (k === 'PEAK' && r.stats.overRange) ? '110+' : String(Math.round(v)), sx, 112);
    ctx.fillStyle = C.muted; ctx.font = '500 18px "Barlow Condensed"';
    ctx.fillText(k, sx, 140);
    sx -= 130;
  }
  ctx.textAlign = 'left';

  // Chart
  const box = { x: 56, y: 186, w: W - 112, h: 230 };
  const origin = r.plays.length ? r.plays[0].tv : r.series.t[0];
  const pts = r.series.t.map((t, i) => [t, r.series.pulse[i]]).filter((p) => p[1] != null);
  if (pts.length > 1) {
    const t0 = pts[0][0], t1 = pts[pts.length - 1][0];
    let lo = Math.min(...pts.map((p) => p[1])), hi = Math.max(...pts.map((p) => p[1]));
    const pad = Math.max(4, (hi - lo) * 0.15); lo -= pad; hi += pad;
    const X = (t) => box.x + ((t - t0) / (t1 - t0 || 1)) * box.w;
    const Y = (v) => box.y + box.h - ((v - lo) / (hi - lo || 1)) * box.h;
    ctx.strokeStyle = C.rule; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(box.x, box.y + box.h + 0.5); ctx.lineTo(box.x + box.w, box.y + box.h + 0.5); ctx.stroke();
    // scoring ticks
    for (const p of r.plays) {
      if (!p.scoring || p.tv < t0 || p.tv > t1) continue;
      ctx.fillStyle = p.forFan === false ? '#4a4f58' : C.text;
      ctx.fillRect(X(p.tv) - 1, box.y + box.h - (p.value === 3 ? 12 : 7), 2, p.value === 3 ? 12 : 7);
    }
    // fill + line
    ctx.beginPath();
    pts.forEach(([t, v], i) => (i ? ctx.lineTo(X(t), Y(v)) : ctx.moveTo(X(t), Y(v))));
    ctx.lineTo(X(t1), box.y + box.h); ctx.lineTo(X(t0), box.y + box.h); ctx.closePath();
    const g = ctx.createLinearGradient(0, box.y, 0, box.y + box.h);
    g.addColorStop(0, 'rgba(210,40,58,0.35)'); g.addColorStop(1, 'rgba(210,40,58,0)');
    ctx.fillStyle = g; ctx.fill();
    ctx.beginPath();
    pts.forEach(([t, v], i) => (i ? ctx.lineTo(X(t), Y(v)) : ctx.moveTo(X(t), Y(v))));
    ctx.strokeStyle = C.hot; ctx.lineWidth = 3; ctx.lineJoin = 'round'; ctx.stroke();
    // spike badges (top 3)
    r.spikes.slice(0, 3).forEach((s, i) => {
      const px = X(s.t), py = Y(s.pulse) - 20;
      ctx.fillStyle = C.text; ctx.beginPath(); ctx.arc(px, py, 14, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = C.floor; ctx.font = '700 18px "Barlow Condensed"'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(i + 1), px, py + 1);
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    });
    void origin;
  }

  // Top 3 plays
  const top = r.spikes.slice(0, 3);
  const colW = (W - 112 - 40) / 3;
  top.forEach((s, i) => {
    const x = 56 + i * (colW + 20);
    const y = 460;
    ctx.fillStyle = C.rule; ctx.fillRect(x, y, colW, 1);
    ctx.fillStyle = C.hot; ctx.font = '700 40px "Barlow Condensed"';
    ctx.fillText(String(i + 1), x, y + 46);
    ctx.fillStyle = C.text; ctx.font = '700 30px "Barlow Condensed"';
    ctx.fillText(s.capped ? 'PAST 110 BPM' : `+${Math.round(s.rise)} BPM`, x + 34, y + 44);
    ctx.fillStyle = C.muted; ctx.font = '500 17px "Barlow Condensed"';
    ctx.fillText(`${gameClockAt(s.t).toUpperCase()}${s.score ? `   ${session.game?.fanAbbr || ''} ${s.score}` : ''}`, x, y + 74);
    ctx.fillStyle = C.text; ctx.font = '500 19px "Barlow"';
    wrap(ctx, s.headline ? s.headline.text : 'Off the play-by-play', colW - 8, 3)
      .forEach((ln, k) => ctx.fillText(ln, x, y + 104 + k * 25));
  });
  if (!top.length) {
    ctx.fillStyle = C.muted; ctx.font = '400 22px "Barlow"';
    ctx.fillText('No big spikes this time. Ice in the veins.', 56, 500);
  }

  // Footer
  ctx.fillStyle = C.muted; ctx.font = '400 15px "Barlow"';
  ctx.fillText('Fan Pulse  |  pulse read by webcam with Presage SmartSpectra  |  for fun, not a medical device', 56, H - 28);
}

module.exports = { drawCard };
