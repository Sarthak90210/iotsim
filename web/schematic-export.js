// Self-contained SVG and PNG schematic export with ISO/KiCad border frame and title block.
// Outputs pure inline-styled SVG with escaped text, no scripts, no external resources, and no UI handles.

const SVG_NS = 'http://www.w3.org/2000/svg';
const SANS = "'Liberation Sans','DejaVu Sans',Arial,Helvetica,sans-serif";
const MONO = "'Liberation Mono','DejaVu Sans Mono',ui-monospace,Consolas,monospace";

export function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// Print-ready light-paper presentation attributes keyed by schematic class name.
const PRINT_STYLES = {
  'sch-sym-stroke': { fill: 'none', stroke: '#14181c', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
  'sch-sym-open': { fill: '#ffffff' },
  'sch-sym-fill': { fill: '#14181c' },
  'sch-sym-thin': { fill: 'none', stroke: '#14181c', 'stroke-width': '1.35', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
  'sch-sym-dot': { fill: '#ffffff', stroke: '#14181c', 'stroke-width': '1.7' },
  'sch-arrow-solid': { fill: '#14181c' },
  'sch-pkg-dashed': { fill: 'none', stroke: '#55606a', 'stroke-width': '1.2', 'stroke-dasharray': '4 3' },
  'sch-ic-body': { fill: '#fffdf7', stroke: '#14181c', 'stroke-width': '2' },
  'sch-net-device': { fill: '#f4f7fa', stroke: '#33465a', 'stroke-width': '1.8', 'stroke-dasharray': '5 3' },
  'sch-bb-body': { fill: '#f6f7f5', stroke: '#515a62', 'stroke-width': '1.8', 'stroke-dasharray': '6 3' },
  'sch-glyph-stroke': { fill: 'none', stroke: '#3a4a5a', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
  'sch-glyph-thin': { fill: 'none', stroke: '#5c6b78', 'stroke-width': '1.1', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
  'sch-glyph-fill': { fill: '#3a4a5a' },
  'sch-status-on': { fill: '#1e8e4e' },
  'sch-pin-stub': { stroke: '#14181c', 'stroke-width': '1.8', 'stroke-linecap': 'round' },
  'sch-pin-arrow': { fill: '#1b4d89' },
  'sch-pin-export': { fill: '#ffffff', stroke: '#14181c', 'stroke-width': '1.2' },
  'sch-ref': { 'font-family': SANS, 'font-size': '13px', 'font-weight': '700', fill: '#0f3a66' },
  'sch-user': { 'font-family': SANS, 'font-size': '10.5px', 'font-weight': '600', fill: '#2c3640' },
  'sch-val': { 'font-family': MONO, 'font-size': '10.5px', 'font-weight': '500', fill: '#45515c' },
  'sch-pol': { 'font-family': MONO, 'font-size': '12px', 'font-weight': '700', fill: '#14181c' },
  'sch-ic-center': { 'font-family': SANS, 'font-size': '14px', 'font-weight': '700', fill: '#14181c' },
  'sch-ic-sub': { 'font-family': SANS, 'font-size': '11px', 'font-weight': '500', fill: '#4a5560' },
  'sch-ic-micro': { 'font-family': MONO, 'font-size': '8.5px', 'font-weight': '600', fill: '#455464' },
  'sch-pin-label': { 'font-family': MONO, 'font-size': '11.5px', 'font-weight': '600', fill: '#14181c' },
  'sch-pin-micro': { 'font-family': MONO, 'font-size': '9.5px', 'font-weight': '600', fill: '#47525c' },
  'sch-wire-seg': { fill: 'none', 'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
  'sch-wire-loose': { fill: 'none', 'stroke-width': '2', 'stroke-dasharray': '4 4', 'stroke-linecap': 'round' },
  'sch-loose-end': { fill: '#ffffff', 'stroke-width': '1.8' },
  'sch-cross-mask': { stroke: '#ffffff', 'stroke-width': '5.5', 'stroke-linecap': 'butt' },
  'sch-cross-arc': { fill: 'none', 'stroke-width': '2.2', 'stroke-linecap': 'round' },
  'sch-junction-dot': { stroke: '#ffffff', 'stroke-width': '1' },
  'sch-flag-stem': { fill: 'none', 'stroke-width': '2', 'stroke-linecap': 'round' },
  'sch-flag-bar': { 'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
  'sch-flag-text': { 'font-family': MONO, 'font-size': '10.5px', 'font-weight': '700', fill: '#1c2126', 'paint-order': 'stroke', stroke: '#ffffff', 'stroke-width': '3px' },
  'sch-label-box': { fill: '#fffdf7', 'stroke-width': '1.5' },
  'sch-label-text': { 'font-family': MONO, 'font-size': '10px', 'font-weight': '700', fill: '#14181c' },
  'sch-wire-tag-bg': { fill: '#ffffff', 'stroke-width': '1.2' },
  'sch-wire-tag-text': { 'font-family': MONO, 'font-size': '9.5px', 'font-weight': '700', fill: '#14181c' },
};

function applyInlineStyles(node) {
  const clsAttr = node.getAttribute?.('class') || '';
  const classes = clsAttr.split(/\s+/).filter(Boolean);
  const tag = node.tagName?.toLowerCase() || '';

  // Skip interactive/non-printable elements
  if (tag === 'title' || classes.includes('sch-wire-hit') || classes.includes('sch-pin-hit') || classes.includes('sch-select-ring') || classes.includes('sch-hit')) {
    return false;
  }

  const resolved = {};
  for (const c of classes) {
    const map = PRINT_STYLES[c];
    if (map) Object.assign(resolved, map);
  }
  if (classes.includes('is-pwr')) {
    if (classes.includes('sch-pin-label') || classes.includes('sch-flag-text')) resolved.fill = '#b3261e';
    if (classes.includes('sch-pin-export')) resolved.stroke = '#b3261e';
  }
  if (classes.includes('is-gnd')) {
    if (classes.includes('sch-pin-label') || classes.includes('sch-flag-text')) resolved.fill = '#1c2126';
  }
  if (classes.includes('is-compact')) {
    resolved['font-size'] = '9.5px';
  }

  // Apply defaults first; explicit inline attributes (e.g. per-net wire stroke color) win.
  for (const [k, v] of Object.entries(resolved)) {
    if (!node.hasAttribute(k) || (k === 'fill' && classes.includes('sch-led-die') === false)) {
      if (!(k === 'fill' && node.hasAttribute('fill') && (classes.includes('sch-junction-dot') || classes.includes('sch-led-halo') || classes.includes('sch-led-die') || classes.includes('sch-sym-thin')))) {
        node.setAttribute(k, v);
      }
    }
  }
  if (classes.includes('sch-led-die')) node.setAttribute('stroke', '#14181c');
  if (classes.includes('sch-cross-mask')) node.setAttribute('stroke', '#ffffff');
  if (classes.includes('sch-flag-text')) node.setAttribute('stroke', '#ffffff');

  // Remove non-portable attributes (no CSS classes, DOM ids, ARIA, tabindex, handlers, filters).
  for (const attr of [...node.attributes]) {
    const name = attr.name.toLowerCase();
    if (name === 'class' || name === 'tabindex' || name === 'role' || name === 'filter' || name.startsWith('aria-') || name.startsWith('data-') || name.startsWith('on') || name === 'href' || name === 'xlink:href') {
      node.removeAttribute(attr.name);
    }
  }
  return true;
}

function cloneForExport(src) {
  const tag = src.tagName?.toLowerCase();
  if (!tag || tag === 'script' || tag === 'foreignobject' || tag === 'title') return null;
  const copy = src.cloneNode(false);
  if (!applyInlineStyles(copy)) return null;
  for (const child of src.childNodes) {
    if (child.nodeType === 3) copy.appendChild(child.cloneNode(false));
    else if (child.nodeType === 1) {
      const c = cloneForExport(child);
      if (c) copy.appendChild(c);
    }
  }
  return copy;
}

export function buildFrameAndTitleBlock(x, y, w, h, meta = {}) {
  const pad = 18;
  const bx = x + pad, by = y + pad, bw = w - pad * 2, bh = h - pad * 2;
  const tbW = Math.min(340, Math.max(250, bw * 0.34));
  const tbH = 74;
  const tx = bx + bw - tbW, ty = by + bh - tbH;
  const project = escapeXml(meta.project || 'Untitled');
  const date = escapeXml(meta.date || new Date().toISOString().slice(0, 10));
  const sheet = escapeXml(meta.sheet || '1 / 1');
  const plugPart = meta.plugs > 0 ? ` · ${meta.plugs} legs` : '';
  const summary = escapeXml(`${meta.parts ?? 0} parts · ${meta.wires ?? 0} wires${plugPart} · ${meta.nets ?? 0} nets`);
  const modeNote = escapeXml(meta.foldRails ? 'Rail flags' : 'Wired rails');

  const lines = [];
  // Crisp white sheet background + double drafting border
  lines.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#ffffff"/>`);
  lines.push(`<rect x="${bx - 5}" y="${by - 5}" width="${bw + 10}" height="${bh + 10}" fill="none" stroke="#1b2631" stroke-width="1.6"/>`);
  lines.push(`<rect x="${bx}" y="${by}" width="${bw}" height="${bh}" fill="none" stroke="#1b2631" stroke-width="0.9"/>`);

  // Zone ticks (4 columns x 3 rows)
  const cols = 4, rows = 3;
  for (let i = 1; i < cols; i++) {
    const zx = bx + (bw * i) / cols;
    lines.push(`<line x1="${zx.toFixed(1)}" y1="${by - 5}" x2="${zx.toFixed(1)}" y2="${by}" stroke="#1b2631" stroke-width="0.8"/>`);
    lines.push(`<line x1="${zx.toFixed(1)}" y1="${by + bh}" x2="${zx.toFixed(1)}" y2="${by + bh + 5}" stroke="#1b2631" stroke-width="0.8"/>`);
  }
  for (let i = 0; i < cols; i++) {
    const lx = bx + (bw * (i + 0.5)) / cols;
    lines.push(`<text x="${lx.toFixed(1)}" y="${by - 8}" text-anchor="middle" font-family="${MONO}" font-size="9px" fill="#52606d">${i + 1}</text>`);
    lines.push(`<text x="${lx.toFixed(1)}" y="${by + bh + 13}" text-anchor="middle" font-family="${MONO}" font-size="9px" fill="#52606d">${i + 1}</text>`);
  }
  for (let j = 1; j < rows; j++) {
    const zy = by + (bh * j) / rows;
    lines.push(`<line x1="${bx - 5}" y1="${zy.toFixed(1)}" x2="${bx}" y2="${zy.toFixed(1)}" stroke="#1b2631" stroke-width="0.8"/>`);
    lines.push(`<line x1="${bx + bw}" y1="${zy.toFixed(1)}" x2="${bx + bw + 5}" y2="${zy.toFixed(1)}" stroke="#1b2631" stroke-width="0.8"/>`);
  }
  const rowLabels = ['A', 'B', 'C'];
  for (let j = 0; j < rows; j++) {
    const ly = by + (bh * (j + 0.5)) / rows + 3;
    lines.push(`<text x="${bx - 10}" y="${ly.toFixed(1)}" text-anchor="middle" font-family="${MONO}" font-size="9px" fill="#52606d">${rowLabels[j]}</text>`);
    lines.push(`<text x="${bx + bw + 10}" y="${ly.toFixed(1)}" text-anchor="middle" font-family="${MONO}" font-size="9px" fill="#52606d">${rowLabels[j]}</text>`);
  }

  // Title block (bottom right)
  lines.push(`<g>`);
  lines.push(`<rect x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" width="${tbW.toFixed(1)}" height="${tbH}" fill="#fbfaf6" stroke="#1b2631" stroke-width="1.2"/>`);
  lines.push(`<line x1="${tx.toFixed(1)}" y1="${ty + 30}" x2="${(tx + tbW).toFixed(1)}" y2="${ty + 30}" stroke="#1b2631" stroke-width="0.8"/>`);
  lines.push(`<line x1="${tx.toFixed(1)}" y1="${ty + 52}" x2="${(tx + tbW).toFixed(1)}" y2="${ty + 52}" stroke="#1b2631" stroke-width="0.8"/>`);
  lines.push(`<line x1="${(tx + tbW * 0.62).toFixed(1)}" y1="${ty + 30}" x2="${(tx + tbW * 0.62).toFixed(1)}" y2="${ty + tbH}" stroke="#1b2631" stroke-width="0.8"/>`);
  lines.push(`<text x="${(tx + 10).toFixed(1)}" y="${ty + 13}" font-family="${SANS}" font-size="9px" font-weight="600" fill="#5c6b78">PROJECT</text>`);
  lines.push(`<text x="${(tx + 10).toFixed(1)}" y="${ty + 25}" font-family="${SANS}" font-size="13.5px" font-weight="700" fill="#0f3a66">${project}</text>`);
  lines.push(`<text x="${(tx + 10).toFixed(1)}" y="${ty + 44}" font-family="${MONO}" font-size="9.5px" fill="#32404d">${summary}</text>`);
  lines.push(`<text x="${(tx + tbW * 0.62 + 8).toFixed(1)}" y="${ty + 44}" font-family="${MONO}" font-size="9.5px" fill="#32404d">Date: ${date}</text>`);
  lines.push(`<text x="${(tx + 10).toFixed(1)}" y="${ty + 66}" font-family="${SANS}" font-size="9.5px" fill="#52606d">ESP32 Bench · ${modeNote}</text>`);
  lines.push(`<text x="${(tx + tbW * 0.62 + 8).toFixed(1)}" y="${ty + 66}" font-family="${MONO}" font-size="9.5px" font-weight="700" fill="#1b2631">Sheet: ${sheet}</text>`);
  lines.push(`</g>`);
  return lines.join('\n');
}

export function validateExportSvg(svgText) {
  const s = String(svgText || '');
  const issues = [];
  if (!s.startsWith('<?xml') && !s.startsWith('<svg')) issues.push('Missing SVG root');
  if (/<script\b/i.test(s)) issues.push('Contains <script>');
  if (/<foreignObject\b/i.test(s)) issues.push('Contains <foreignObject>');
  if (/\b(?:xlink:)?href\s*=/i.test(s)) issues.push('Contains external href');
  if (/\burl\s*\(/i.test(s)) issues.push('Contains url(...) reference');
  if (/\son[a-z]+\s*=/i.test(s)) issues.push('Contains inline event handler');
  if (/font-family=""/.test(s)) issues.push('Broken unescaped quotes in font-family attribute');
  if (!s.includes('Sheet:')) issues.push('Missing title block sheet field');
  return issues;
}

export function exportSchematicSvg({ layers, bounds, meta, renderExportParts, renderExportContent }) {
  const margin = 44;
  const minW = 760;
  const minH = 440;
  const rawW = Math.max(120, (bounds.maxX ?? 600) - (bounds.minX ?? 0));
  const rawH = Math.max(90, (bounds.maxY ?? 400) - (bounds.minY ?? 0));
  const extraBottom = 86; // guarantee room for the title block without covering symbols
  const sheetW = Math.max(minW, Math.ceil(rawW + margin * 2));
  const sheetH = Math.max(minH, Math.ceil(rawH + margin * 2 + extraBottom));
  const vx = Math.floor((bounds.minX ?? 0) - margin - (sheetW - (rawW + margin * 2)) / 2);
  const vy = Math.floor((bounds.minY ?? 0) - margin - (sheetH - (rawH + margin * 2 + extraBottom)) / 2);

  // Build printable layers (prefer renderExportContent so dark mode exports crisp print colors).
  const contentG = document.createElementNS(SVG_NS, 'g');
  if (typeof renderExportContent === 'function') {
    const freshG = document.createElementNS(SVG_NS, 'g');
    renderExportContent(freshG);
    const styled = cloneForExport(freshG);
    if (styled) contentG.appendChild(styled);
  } else {
    for (const layerKey of ['wires', 'crossings']) {
      if (!layers[layerKey]) continue;
      const g = cloneForExport(layers[layerKey]);
      if (g) contentG.appendChild(g);
    }
    const partsG = document.createElementNS(SVG_NS, 'g');
    if (typeof renderExportParts === 'function') renderExportParts(partsG);
    const styledPartsG = cloneForExport(partsG);
    if (styledPartsG) contentG.appendChild(styledPartsG);
    for (const layerKey of ['junctions', 'flags']) {
      if (!layers[layerKey]) continue;
      const g = cloneForExport(layers[layerKey]);
      if (g) contentG.appendChild(g);
    }
  }

  const serializer = new XMLSerializer();
  const bodyXml = serializer.serializeToString(contentG);
  const frameXml = buildFrameAndTitleBlock(vx, vy, sheetW, sheetH, meta);
  const titleText = escapeXml(`${meta?.project || 'Untitled'} — Electrical Schematic`);

  const xml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="${SVG_NS}" version="1.1" width="${sheetW}" height="${sheetH}" viewBox="${vx} ${vy} ${sheetW} ${sheetH}">`,
    `<title>${titleText}</title>`,
    frameXml,
    bodyXml,
    `</svg>`,
  ].join('\n');

  const issues = validateExportSvg(xml);
  if (issues.length) throw new Error(`Exported SVG validation failed: ${issues.join(', ')}`);
  return { xml, width: sheetW, height: sheetH };
}

export async function exportSchematicPng(svgXml, width, height, maxDim = 2800) {
  const scale = Math.min(2, maxDim / Math.max(width, height, 1));
  const outW = Math.max(1, Math.round(width * scale));
  const outH = Math.max(1, Math.round(height * scale));
  const blob = new Blob([svgXml], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'sync';
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('Could not rasterize schematic SVG.'));
      img.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(img, 0, 0, outW, outH);
    const pngBlob = await new Promise((resolve, reject) => {
      canvas.toBlob(b => (b ? resolve(b) : reject(new Error('PNG encoding failed.'))), 'image/png');
    });
    return { blob: pngBlob, width: outW, height: outH };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
