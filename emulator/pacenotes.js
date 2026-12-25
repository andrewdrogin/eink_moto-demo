// Rally-style pace notes: finds bends in the route geometry that are not navigation maneuvers.
// Prototype for the emulator; the same algorithm goes to the phone app later.
// Needs route geometry — OsmAnd's AIDL navigation callback does not provide it (open question).

const R = 6371000, rad = d => d * Math.PI / 180;
function bearing(a, b) {
  const y = Math.sin(rad(b[1] - a[1])) * Math.cos(rad(b[0]));
  const x = Math.cos(rad(a[0])) * Math.sin(rad(b[0])) - Math.sin(rad(a[0])) * Math.cos(rad(b[0])) * Math.cos(rad(b[1] - a[1]));
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
const wrap = a => ((a + 540) % 360) - 180;

export function posAt(track, d) {
  const { pts, cum } = track;
  let lo = 0, hi = cum.length - 1;
  if (d <= 0) return pts[0];
  if (d >= cum[hi]) return pts[hi];
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= d) lo = m; else hi = m; }
  const t = (d - cum[lo]) / Math.max(1e-6, cum[hi] - cum[lo]);
  return [pts[lo][0] + (pts[hi][0] - pts[lo][0]) * t, pts[lo][1] + (pts[hi][1] - pts[lo][1]) * t];
}

// Severity like rally notes: 1 = tightest … 6 = fast and open, from the minimum radius.
export function severity(r) { return r < 30 ? 1 : r < 55 ? 2 : r < 90 ? 3 : r < 140 ? 4 : r < 220 ? 5 : 6; }
export function isDangerous(b) { return b.sev <= 2 || (Math.abs(b.angle) >= 80 && b.sev <= 3); }

export function detectBends(sc) {
  const STEP = 10, total = sc.track.cum[sc.track.cum.length - 1], N = Math.floor(total / STEP) - 1;
  const h = [];
  for (let i = 0; i <= N; i++) h.push(bearing(posAt(sc.track, i * STEP), posAt(sc.track, i * STEP + STEP)));
  const raw = h.slice(1).map((x, i) => wrap(x - h[i]));
  const dh = raw.map((_, i) => { let s = 0, n = 0; for (let k = -2; k <= 2; k++) if (raw[i + k] !== undefined) { s += raw[i + k]; n++; } return s / n; });
  const bends = [];
  let i = 0;
  while (i < dh.length) {
    if (Math.abs(dh[i]) < 1.2) { i++; continue; }
    const sign = Math.sign(dh[i]);
    let j = i, gap = 0;
    while (j + 1 < dh.length && (Math.sign(dh[j + 1]) === sign && Math.abs(dh[j + 1]) >= 1.2 || gap++ < 2)) { j++; if (Math.sign(dh[j]) === sign && Math.abs(dh[j]) >= 1.2) gap = 0; }
    while (j > i && !(Math.sign(dh[j]) === sign && Math.abs(dh[j]) >= 1.2)) j--;
    const seg = raw.slice(i, j + 1);
    const angle = seg.reduce((a, b) => a + b, 0);
    const peak = Math.max(...dh.slice(i, j + 1).map(Math.abs));
    const r = STEP / rad(peak);
    const start = i * STEP, end = (j + 1) * STEP;
    if (Math.abs(angle) >= 25) {
      const half = Math.floor(seg.length / 2);
      const m1 = seg.slice(0, half).reduce((a, b) => a + Math.abs(b), 0) / Math.max(1, half);
      const m2 = seg.slice(half).reduce((a, b) => a + Math.abs(b), 0) / Math.max(1, seg.length - half);
      bends.push({ start, end, angle: Math.round(angle), r: Math.round(r), sev: severity(r), tightens: m2 > m1 * 1.4 });
    }
    i = j + 1;
  }
  // drop bends that coincide with navigation maneuvers (already announced with an arrow)
  const out = bends.filter(b => !sc.maneuvers.some(m => m.at > b.start - 80 && m.at < b.end + 80));
  for (const b of out) {
    b.danger = isDangerous(b);
    b.sides = (sc.inters || []).filter(x => x.at >= b.start - 20 && x.at <= b.end + 20).slice(0, 3)
      .map(x => [Math.max(5, Math.min(95, Math.round(25 + 55 * (x.at - b.start) / Math.max(1, b.end - b.start)))), x.rel[0]]);
  }
  return out;
}
