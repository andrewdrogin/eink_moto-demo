// Emulator UI: plays a scenario through sim.js, draws the device screen with the real WASM renderer.
import { createSim, STEP, BATTERY_MAH, START_MINUTES, describe, turnName, NAV, SLEEP } from './sim.js';
import { posAt } from './pacenotes.js';

const $ = s => document.querySelector(s);
const wasm = (await WebAssembly.instantiate(await (await fetch('eui.wasm')).arrayBuffer())).instance.exports;
const mem = () => new Uint8Array(wasm.memory.buffer);
const enc = new TextEncoder();

// ---------- e-paper screen ----------
const scr = $('#screen'), sctx = scr.getContext('2d');
const img = sctx.createImageData(200, 200);
const PAL = [[233, 231, 224], [168, 167, 161], [95, 94, 90], [29, 29, 27]];
let shown = new Float32Array(40000), painted = shown, from = shown, to = shown, anim = null;

function renderFb(v) {
  const c = v.curve, sd = c ? [...c.sides, [0, 0], [0, 0], [0, 0]] : [[0, 0], [0, 0], [0, 0]];
  wasm.set_curve(c ? c.angle : 0, c ? c.sev : 3, c ? Math.min(3, c.sides.length) : 0, sd[0][0], sd[0][1], sd[1][0], sd[1][1], sd[2][0], sd[2][1]);
  mem().set(enc.encode((v.street || '') + '\0'), wasm.street());
  const flags = (v.charging ? 1 : 0) | (v.stale ? 2 : 0) | (v.showStreet ? 4 : 0) | (v.danger ? 8 : 0)
    | (v.split ? 16 : 0) | (v.temp != null ? 32 | ((v.temp & 0xFF) << 8) : 0);
  wasm.set_arrival(v.arrive ?? -1, v.left ? 1 : 0);
  wasm.render(v.screen, v.turn ?? 1, v.exit ?? 0, v.dist ?? -1, v.progress ?? 2000, v.minutes ?? -1, v.battery ?? 100, flags, v.dest ?? -1);
  return Float32Array.from(mem().subarray(wasm.fb(), wasm.fb() + 40000));
}

function present(v, clean, instant) {
  const fb = renderFb(v);
  if (instant) { shown = fb; anim = null; paint(shown); return; }
  // start from what is on screen right now (a redraw can arrive mid-animation at ×5 and faster)
  from = painted; to = fb; anim = { t0: performance.now(), clean, k: 1 / Math.max(1, mult) };
}

function paint(levels) {
  const d = img.data;
  for (let i = 0; i < 40000; i++) {
    const l = Math.min(3, Math.max(0, levels[i])), a = Math.min(2, Math.floor(l)), f = l - a, p = PAL[a], q = PAL[Math.min(3, a + 1)];
    d[i * 4] = p[0] + (q[0] - p[0]) * f; d[i * 4 + 1] = p[1] + (q[1] - p[1]) * f; d[i * 4 + 2] = p[2] + (q[2] - p[2]) * f; d[i * 4 + 3] = 255;
  }
  sctx.putImageData(img, 0, 0);
  painted = levels;
}

// Partial: changed pixels settle over ~260 ms. Clean: whole panel goes white, then the new frame appears.
function animate(now) {
  if (!anim) return;
  // rAF timestamps can be slightly earlier than performance.now() taken in present()
  // durations are panel time, so they shrink with the playback speed
  const e = Math.max(0, now - anim.t0) / anim.k, cur = new Float32Array(40000);
  if (anim.clean) {
    if (e < 180) { const k = e / 180; for (let i = 0; i < 40000; i++) cur[i] = from[i] * (1 - k); }
    else { const k = Math.min(1, (e - 180) / 240); for (let i = 0; i < 40000; i++) cur[i] = to[i] * k; }
    if (e >= 420) { shown = to; anim = null; }
  } else {
    const k = Math.min(1, e / 260);
    for (let i = 0; i < 40000; i++) cur[i] = from[i] + (to[i] - from[i]) * k;
    if (k >= 1) { shown = to; anim = null; }
  }
  paint(anim ? cur : shown);
}

// ---------- map ----------
// Wheel zooms around the rider; zoomed in, the map follows the rider and turns heading-up (like the device would).
const map = $('#map'), mctx = map.getContext('2d');
let fit = null, zoom = 1;
const M_LAT = 110540, M_LON = 111320;
function setupMap(sc) {
  let a = 90, b = -90, c = 180, d = -180;
  for (const [la, lo] of sc.track.pts) { a = Math.min(a, la); b = Math.max(b, la); c = Math.min(c, lo); d = Math.max(d, lo); }
  const lat0 = (a + b) / 2, k = Math.cos(lat0 * Math.PI / 180);
  const wm = (d - c) * k * M_LON, hm = (b - a) * M_LAT;
  fit = { lat: lat0, lon: (c + d) / 2, k, s: Math.min((map.width - 20) / (wm || 1), (map.height - 20) / (hm || 1)) };
  zoom = 1;
}
map.addEventListener('wheel', e => {
  e.preventDefault();
  zoom = Math.min(400, Math.max(1, zoom * (e.deltaY < 0 ? 1.25 : 0.8)));
}, { passive: false });
map.addEventListener('dblclick', () => { zoom = 1; });

function drawMap(sc, sim, along) {
  const css = getComputedStyle(document.documentElement);
  const W = map.width, H = map.height;
  mctx.clearRect(0, 0, W, H);
  mctx.lineJoin = mctx.lineCap = 'round';
  const here = posAt(sc.track, along);
  // heading from the track around the rider
  const p1 = posAt(sc.track, Math.max(0, along - 15)), p2 = posAt(sc.track, along + 15);
  const head = Math.atan2((p2[1] - p1[1]) * fit.k * M_LON, (p2[0] - p1[0]) * M_LAT); // radians, 0 = north, + = east
  const follow = zoom > 1.01;
  const c0 = follow ? { lat: here[0], lon: here[1] } : fit, rot = follow ? head : 0, sc0 = fit.s * zoom; // rotating by +heading puts the travel direction up
  const cx = W / 2, cy = follow ? H * 0.62 : H / 2, cr = Math.cos(rot), sr = Math.sin(rot);
  const proj = ([la, lo]) => {
    const x = (lo - c0.lon) * fit.k * M_LON, y = (la - c0.lat) * M_LAT;
    return [cx + (x * cr - y * sr) * sc0, cy - (x * sr + y * cr) * sc0];
  };
  const path = (from, to, color, w) => {
    mctx.strokeStyle = color; mctx.lineWidth = w; mctx.beginPath();
    let first = true;
    sc.track.pts.forEach((p, i) => { const c = sc.track.cum[i]; if (c < from || c > to) return; const [x, y] = proj(p); first ? mctx.moveTo(x, y) : mctx.lineTo(x, y); first = false; });
    mctx.stroke();
  };
  const w = follow ? 5 : 3;
  path(0, Infinity, css.getPropertyValue('--line'), w);
  path(0, along, css.getPropertyValue('--fg'), w);
  // no maneuver marks or bend colours: the map is only the road, maneuvers are read from the device screen
  // rider: arrow pointing along the track
  const [x, y] = proj(here), a = follow ? 0 : head;
  mctx.save(); mctx.translate(x, y); mctx.rotate(a);
  mctx.fillStyle = '#d9622b'; mctx.beginPath(); mctx.moveTo(0, -9); mctx.lineTo(6, 6); mctx.lineTo(0, 3); mctx.lineTo(-6, 6); mctx.closePath(); mctx.fill();
  mctx.restore();
  mctx.fillStyle = css.getPropertyValue('--muted'); mctx.font = '11px system-ui, sans-serif'; mctx.textBaseline = 'alphabetic';
  mctx.fillText(follow ? `×${zoom.toFixed(1)} · за напрямком руху · подвійний клік — весь маршрут` : 'колесо — наблизити', 8, H - 8);
}

// ---------- state ----------
let index = [], sc = null, sim = null, playing = false, mult = 20, simT = 0;
const opts = { dest: true, left: false, street: false, rally: true, charging: false, battery: 80, linkLoss: [], pwr: [] };

function rebuild(targetT) {
  sim = createSim(sc, opts, wasm.dist_key);
  let last = null;
  do { const r = sim.step(); if (r) last = r; } while (sim.t < targetT);
  simT = sim.t;
  if (last) present(last.view, false, true);
  updatePanels();
}

async function load(name) {
  sc = await (await fetch(`../data/scenarios/${name}.json`)).json();
  opts.linkLoss = []; opts.pwr = [];
  setupMap(sc);
  $('#scrub').max = String(Math.round(sc.duration + 120));
  rebuild(0);
  try { localStorage.setItem('eink-moto-scenario', name); } catch {}
}

const fmtT = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const hhmm = m => `${Math.floor(m / 60) % 24}:${String(m % 60).padStart(2, '0')}`;
function dl(el, rows) { el.innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join(''); }

let panelsAt = 0;
function updatePanels() {
  const pv = sim.phoneView(), d = sim.dev, hours = sim.t / 3600, mAh = d.mAs / 3600, avg = hours > 0 ? mAh / hours : 0;
  $('#clock').textContent = `${fmtT(sim.t)} / ${fmtT(sc.duration)}  ·  ${hhmm(START_MINUTES + Math.floor(sim.t / 60))}`;
  $('#scrub').value = String(Math.round(sim.t));
  dl($('#phone'), [
    ['Швидкість', `${Math.round(pv.speed)} км/год`],
    ['Маневр', pv.screen === NAV ? turnName(pv) : describe(pv)],
    ['До маневру', pv.dist >= 0 ? `${pv.dist} м` : '—'],
    ['До цілі', `${((sc.length - pv.along) / 1000).toFixed(1)} км`],
    ['Вулиця', pv.street || '—'],
    ['Пакетів надіслано', sim.ph.sent],
  ]);
  const avgLeft = avg > 0 ? ((opts.battery - 25) / 100 * BATTERY_MAH / avg) : Infinity;
  dl($('#dev'), [
    ['BLE прокидання', `раз на ${d.interval} с (${d.wakes})`],
    ['Прийнято пакетів', d.rx],
    ['Оновлень екрана', `${d.partial} часткових, ${d.clean} чистих`],
    ['Витрачено', `${mAh.toFixed(2)} mAh`],
    ['Середній струм', `${avg.toFixed(2)} mA`],
    ['Заряд', `${sim.battery()}%`],
    ['Вистачить до 25%', isFinite(avgLeft) ? `≈ ${avgLeft.toFixed(0)} год їзди` : '—'],
  ]);
  $('#log').innerHTML = sim.events.slice(-40).reverse().map(([t, m]) => `<li>${fmtT(t)} — ${m}</li>`).join('');
}

// ---------- loop ----------
let lastFrame = performance.now();
function frame(now) {
  const dt = Math.min(0.25, (now - lastFrame) / 1000);
  lastFrame = now;
  if (playing && sim) {
    const target = Math.min(sim.end, simT + dt * mult);
    let last = null, clean = false;
    while (sim.t < target) { const r = sim.step(); if (r) { last = r; clean ||= r.clean; } }
    simT = target;
    if (last) present(last.view, clean, false);
    if (sim.t >= sim.end) { playing = false; $('#play').textContent = '▶'; }
  }
  animate(now);
  if (sc && sim) {
    drawMap(sc, sim, sim.phoneView().along);
    if (now - panelsAt > 200) { panelsAt = now; updatePanels(); }
  }
  requestAnimationFrame(frame);
}

// ---------- controls ----------
$('#play').onclick = () => { playing = !playing; $('#play').textContent = playing ? '❚❚' : '▶'; };
document.querySelectorAll('[data-mult]').forEach(b => b.onclick = () => {
  mult = +b.dataset.mult;
  document.querySelectorAll('[data-mult]').forEach(x => x.classList.toggle('on', x === b));
});
$('#scrub').oninput = e => rebuild(+e.target.value);
$('#scenario').onchange = e => load(e.target.value);
$('#realsize').onclick = () => $('#device').classList.toggle('real');
const opt = (id, key) => { $(id).onchange = e => { opts[key] = e.target.checked; rebuild(simT); }; };
opt('#optDest', 'dest'); opt('#optStreet', 'street'); opt('#optRally', 'rally'); opt('#optCharging', 'charging');
$('#optBattery').oninput = e => { opts.battery = +e.target.value; $('#optBatteryV').textContent = `${opts.battery}%`; };
$('#optBattery').onchange = () => rebuild(simT);
$('#linkLoss').onclick = () => { const t0 = Math.ceil(simT / STEP) * STEP; opts.linkLoss.push([t0, t0 + 40]); rebuild(simT); };
$('#boot').onclick = () => { opts.left = !opts.left; rebuild(simT); try { localStorage.setItem('eink-moto-left', opts.left ? '1' : ''); } catch {} };
$('#pwrShort').onclick = () => { opts.pwr.push([Math.ceil(simT / STEP) * STEP, 'short']); rebuild(simT); };
$('#pwrLong').onclick = () => { opts.pwr.push([Math.ceil(simT / STEP) * STEP, 'long']); rebuild(simT); };
document.addEventListener('keydown', e => { if (e.code === 'Space' && e.target.tagName !== 'INPUT') { e.preventDefault(); $('#play').click(); } });

// ---------- start ----------
index = await (await fetch('../data/scenarios/index.json')).json();
$('#scenario').innerHTML = index.map(s => `<option value="${s.name}">${s.title}</option>`).join('');
let initial = index[0].name;
try { opts.left = localStorage.getItem('eink-moto-left') === '1'; } catch {}
try { const saved = localStorage.getItem('eink-moto-scenario'); if (saved && index.some(s => s.name === saved)) initial = saved; } catch {}
$('#scenario').value = initial;
await load(initial);
requestAnimationFrame(frame);
