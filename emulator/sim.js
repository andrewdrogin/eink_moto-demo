// Ride simulation: phone side (OsmAnd + GPS + send policy) and device side (BLE wakes, redraw, energy).
// Pure logic, no DOM — runs in the browser and in Node (tools/check-sim.mjs).
import { detectBends } from './pacenotes.js';

export const NAV = 0, WAIT = 1, NOPHONE = 2, SLEEP = 3, OFF = 4;
export const TT_OFFR = 12, TT_ARRIVE = 100, TT_CURVE = 101;
export const STEP = 0.5;               // simulation step, s
export const BATTERY_MAH = 400;
export const START_MINUTES = 14 * 60 + 5;
export const previewM = kmh => Math.max(1000, kmh / 3.6 * 60); // farther than a minute (at least 1 km) the maneuver is a straight arrow

// Energy model (estimates until measured with a USB meter on the real board).
export const ENERGY = {
  base_mA: 2.0,      // light sleep with BLE kept connected + board leakage — the big unknown (0.5…5 mA)
  conn_mAs: 0.04,    // one BLE connection event (~20 mA × 2 ms)
  rx_mAs: 0.3,       // wake CPU, take a packet
  render_mAs: 0.6,   // render a frame (~10 ms at 60 mA)
  partial_mAs: 2.5,  // flicker-free partial refresh
  clean_mAs: 5.0,    // solid white pass + draw (maneuver change)
};

const clamp01 = x => x < 0 ? 0 : x > 1 ? 1 : x;

// opts: { dest, left (the time left instead of the arrival), street, rally, charging, battery (start %), linkLoss: [[t0, t1]], pwr: [[t, 'short'|'long']] }
export function createSim(sc, opts, distKey) {
  const bends = opts.rally ? detectBends(sc) : [];
  const end = sc.duration;
  const arrive = Math.round((START_MINUTES * 60 + end) / 60) % 1440; // exact: the simulation knows its end, the app has to estimate it (Pace.kt)
  const ph = { lastKey: null, pending: null, sent: 0, interval: 1, arrivedAt: null, announced: -1 };
  const dev = {
    packet: null, shownKey: null, shownGlyph: null, nextWake: 0, interval: 1,
    mAs: 0, wakes: 0, rx: 0, partial: 0, clean: 0, off: false, waitSince: null,
  };
  const events = [];
  let t = 0;
  const log = msg => { events.push([t, msg]); if (events.length > 200) events.shift(); };

  function sampleAt(tt) {
    const s = sc.samples;
    let i = Math.min(s.length - 2, Math.max(0, Math.floor(tt)));
    while (i > 0 && s[i][0] > tt) i--;
    const f = clamp01((tt - s[i][0]) / Math.max(1e-6, s[i + 1][0] - s[i][0]));
    return { along: s[i][1] + (s[i + 1][1] - s[i][1]) * f, speed: s[i][2] + (s[i + 1][2] - s[i][2]) * f };
  }

  // What OsmAnd + our app know right now, as a screen description.
  function phoneView(tt) {
    const { along, speed } = sampleAt(tt);
    const v = { screen: NAV, turn: 1, exit: 0, dist: -1, progress: 2000, dest: -1, arrive: -1, street: '', curve: null, danger: 0, along, speed, ttm: Infinity };
    if (ph.arrivedAt == null && (tt >= end - 0.01 || along >= sc.length - 10)) ph.arrivedAt = tt;
    if (ph.arrivedAt != null) {
      if (tt - ph.arrivedAt < 30) { v.turn = TT_ARRIVE; v.dist = 0; } else v.screen = WAIT;
      return v;
    }
    if (opts.dest) { v.dest = Math.max(0, Math.round(sc.length - along)); v.arrive = arrive; }
    const off = sc.off.find(([a, b]) => along >= a && along < b);
    if (off) { v.turn = TT_OFFR; v.dist = Math.round(along - off[0]); v.ttm = 0; return v; }
    let k = sc.maneuvers.findIndex(m => m.at > along + 2);
    if (k < 0) k = sc.maneuvers.length - 1;
    const m = sc.maneuvers[k], prevAt = k > 0 ? sc.maneuvers[k - 1].at : 0;
    v.turn = m.arrive ? (m.at - along <= 10 ? TT_ARRIVE : 1) : m.turnType; // the flag only at the end itself
    v.exit = m.exit || 0;
    v.dist = Math.max(0, Math.round(m.at - along));
    v.progress = Math.round(1000 * clamp01((along - prevAt) / Math.max(1, m.at - prevAt)));
    v.street = m.street || '';
    v.ttm = v.dist / Math.max(speed / 3.6, 3);
    // far away: straight arrow, so a "keep right" 5 km ahead doesn't make you change lanes early
    if (v.dist <= previewM(speed)) ph.announced = k; // braking must not hide it again
    if (ph.announced !== k) { v.turn = 1; v.exit = 0; }
    if (bends.length && v.dist > 250) {
      // a bend is announced up to its entry; once you are 20 m into it the next thing is shown
      const b = bends.find(b => b.start + 20 > along && b.start < m.at - 60);
      if (b && b.start - along < 400) {
        v.turn = TT_CURVE; v.curve = b; v.exit = 0; v.street = '';
        v.dist = Math.max(0, Math.round(b.start - along));
        v.progress = Math.round(1000 * clamp01((along - (b.start - 400)) / 400));
        v.ttm = v.dist / Math.max(speed / 3.6, 3);
        // hazard sign blinks every 2 s before a dangerous bend
        if (b.danger && along < b.start + 20 && Math.floor(tt / 2) % 2 === 0) v.danger = 1;
      }
    }
    return v;
  }

  const showsStreet = v => opts.street && v.screen === NAV && v.dist >= 0 && v.dist < 1000 && v.street && v.turn !== TT_OFFR;
  const glyphKey = v => [v.screen, v.turn, v.exit, v.curve ? v.curve.start : -1].join('|');
  // Changes exactly when what the phone would show changes → one BLE packet.
  const phoneKey = v => [glyphKey(v), distKey(v.dist), v.progress > 1000 ? -1 : Math.round(v.progress / 25),
    v.dest < 0 ? -1 : distKey(v.dest), showsStreet(v) ? v.street : '', v.danger].join('|');

  // BLE wake interval the phone asks for (adaptive peripheral latency).
  function interval(v) {
    if (v.screen !== NAV) return 4; // never slower, see docs/PROTOCOL.md
    if (v.curve && v.curve.danger) return 1;
    return v.ttm < 45 ? 1 : 4;
  }

  const battery = () => Math.max(0, Math.round(opts.battery - (opts.charging ? 0 : dev.mAs / 3600 / BATTERY_MAH * 100)));
  const linkDownAt = tt => { for (const [a, b] of opts.linkLoss || []) if (tt >= a && tt < b) return a; return null; };

  function deviceView(tt) {
    const p = dev.packet ? { ...dev.packet.v } : { screen: WAIT, turn: 1, dist: -1, progress: 2000, dest: -1 };
    const minutes = START_MINUTES + Math.floor(tt / 60);
    const down = linkDownAt(tt);
    // ambient temperature from the board sensor, always shown (standing in the sun it shows how hot the bike gets)
    const v = { ...p, minutes, battery: battery(), charging: !!opts.charging, stale: 0, left: !!opts.left, showStreet: showsStreet(p),
      split: 1, temp: Math.round(opts.temp ?? 14) };
    if (dev.off) return { screen: OFF, minutes, battery: v.battery };
    if (down != null && tt - down > 30) return { screen: NOPHONE, minutes, battery: v.battery };
    if (down != null && tt - down > 5) v.stale = 1;
    if (v.screen === WAIT) {
      if (dev.waitSince == null) dev.waitSince = tt;
      if (tt - dev.waitSince > 60) v.screen = SLEEP;
    } else dev.waitSince = null;
    return v;
  }
  const deviceKey = v => [glyphKey(v), distKey(v.dist ?? -1), v.progress > 1000 ? -1 : Math.round((v.progress ?? 2000) / 25),
    v.dest < 0 || v.dest == null ? -1 : distKey(v.dest), v.showStreet ? v.street : '', v.danger, v.stale, v.arrive, v.left,
    v.minutes, v.battery <= 25 || v.screen === SLEEP ? v.battery : 'ok', v.charging, v.temp].join('|');

  // Advances one STEP. Returns { view, clean } when the device redraws, else null.
  function step() {
    for (const [pt, kind] of opts.pwr || []) {
      if (pt >= t && pt < t + STEP) {
        if (kind === 'long') { dev.off = !dev.off; log(dev.off ? 'PWR довго: вимкнено' : 'PWR довго: увімкнено'); }
        else { if (dev.off) dev.off = false; dev.shownGlyph = null; log('PWR коротко: чисте оновлення'); }
      }
    }
    dev.mAs += ENERGY.base_mA * STEP;
    const pv = phoneView(t);
    const pk = phoneKey(pv);
    if (pk !== ph.lastKey) { ph.lastKey = pk; ph.pending = { v: pv, key: pk }; ph.sent++; }
    ph.interval = interval(pv);
    const down = linkDownAt(t);
    if (!dev.off && t >= dev.nextWake) {
      if (down == null) {
        dev.wakes++; dev.mAs += ENERGY.conn_mAs;
        if (ph.pending) {
          dev.mAs += ENERGY.rx_mAs; dev.rx++;
          dev.packet = ph.pending; ph.pending = null;
        }
        if (dev.interval !== ph.interval) { dev.interval = ph.interval; log(`BLE: прокидання раз на ${dev.interval} с`); }
      }
      dev.nextWake = t + dev.interval;
    }
    if (down === t || (down != null && Math.abs(t - down - 5) < STEP / 2)) log(down === t ? 'Зв\'язок втрачено' : 'Відстань стала сірою');
    const dv = deviceView(t);
    const dk = deviceKey(dv);
    let out = null;
    if (dk !== dev.shownKey) {
      const g = glyphKey(dv);
      const clean = dev.shownGlyph !== null && g !== dev.shownGlyph || dev.shownGlyph === null;
      dev.mAs += ENERGY.render_mAs + (clean ? ENERGY.clean_mAs : ENERGY.partial_mAs);
      if (clean) { dev.clean++; log(`Чисте оновлення: ${describe(dv)}`); } else dev.partial++;
      dev.shownKey = dk; dev.shownGlyph = g;
      out = { view: dv, clean };
    }
    t += STEP;
    return out;
  }

  return {
    step, bends, ph, dev, events,
    get t() { return t; },
    get end() { return end + 120; },
    arrival: end,
    phoneView: () => phoneView(t),
    battery,
  };
}

const NAMES = { 1: 'прямо', 2: 'ліворуч', 3: 'плавно ліворуч', 4: 'різко ліворуч', 5: 'праворуч', 6: 'плавно праворуч', 7: 'різко праворуч',
  8: 'тримайся лівіше', 9: 'тримайся правіше', 10: 'розворот', 11: 'розворот праворуч', 12: 'зʼїхав з маршруту', 13: 'кільце', 14: 'кільце (лівосторонній)', 100: 'фініш', 101: 'поворот траси' };
export function turnName(v) {
  if (v.turn === 101 && v.curve) return `поворот траси ${v.curve.angle > 0 ? 'праворуч' : 'ліворуч'} ${Math.abs(v.curve.angle)}°, рівень ${v.curve.sev}${v.curve.danger ? ', небезпечний' : ''}`;
  return (NAMES[v.turn] || `тип ${v.turn}`) + (v.exit ? `, виїзд ${v.exit}` : '');
}
export function describe(v) {
  const s = ['', 'очікую маршрут', 'немає телефона', 'сон', 'вимкнено'][v.screen];
  return s || `${turnName(v)}${v.dist >= 0 ? `, ${v.dist} м` : ''}`;
}
