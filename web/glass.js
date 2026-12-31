// Liquid glass for the panels: they bend, blur and catch the light of the bench behind them. The glass
// is React Bits' GlassSurface; this file puts it on plain elements. Where it cannot run, the panels
// keep the blurred background they have in style.css.
import { createSheet, createPiece, holdPiece, wake, stamp, engine } from './vendor/react-bits/glass-surface.js';
import { el } from './ui.js';

const LOOK = { refraction: 1.5, depth: 26, zoom: 1, dispersion: 0.45, frost: 4, saturation: 1.3, brightness: 1.04, shine: 1.5, lightAngle: 325, shadow: 0.45, followPointer: true, merge: 0, cutout: false };
/// How much color each kind of glass has. What holds text to read is nearly solid.
const TINTS = { bar: { day: ['#ffffff', 0.2], night: ['#2a2f32', 0.34] }, sheet: { day: ['#fbfcfb', 0.68], night: ['#1c1f21', 0.7] }, dark: { day: ['#15181a', 0.86], night: ['#15181a', 0.62] } };
const tint = kind => { const [color, opacity] = TINTS[kind][document.documentElement.dataset.room]; return { tint: color, tintOpacity: opacity }; };
/// The engine moves what stands on the glass with it, through these two properties.
const content = host => ({ style: { set opacity(v) { host.style.setProperty('--show', v === '' ? 1 : v); }, set transform(v) { host.style.setProperty('--flex', v || 'none'); } } });
const stage = host => { const canvas = el('canvas'), s = el('div', { className: 'glass-stage' }, canvas); s.dataset.glassStage = ''; s.ariaHidden = 'true'; host.dataset.glass = ''; host.prepend(s); return canvas; };
const plain = () => document.documentElement.classList.remove('liquid');

/// Makes one panel of glass. `delay` is when it appears after the page has loaded, in seconds.
export function pane(host, kind, { radius = 22, elasticity = 0, delay = 0, look = {} } = {}) {
  const canvas = stage(host), pieces = new Set(), piece = createPiece({ host, content: content(host), settings: () => ({ borderRadius: radius, ...tint(kind), elasticity, interactive: elasticity > 0, adaptive: false }), delay, onInk() {} });
  pieces.add(piece); createSheet({ host, canvas, pieces, root: document.getElementById('stage'), shaped: false, material: () => ({ ...LOOK, ...look }), onPlain: plain });
  if (elasticity) host.addEventListener('pointerdown', e => { if (!e.button) holdPiece(piece, e); });
}
/// Glass for pieces that come and go inside `host`, and run together like drops where they meet.
export function drops(host, kind, radius, look = {}) {
  const canvas = stage(host), pieces = new Set(), all = new Map();
  createSheet({ host, canvas, pieces, root: document.getElementById('stage'), shaped: false, material: () => ({ ...LOOK, merge: 14, ...look }), onPlain: plain });
  return {
    add(node) { const p = createPiece({ host: node, content: content(node), settings: () => ({ borderRadius: radius, ...tint(kind), elasticity: 0.5, interactive: false, adaptive: false }), delay: 0, onInk() {} }); pieces.add(p); all.set(node, p); wake(); },
    remove(node) { const p = all.get(node); if (p) { p.leave(); pieces.delete(p); all.delete(node); wake(); } },
  };
}
document.documentElement.classList.add('liquid'); if (engine.failed) plain();
export { wake, stamp };
