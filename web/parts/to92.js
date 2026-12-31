import { Shape } from 'three';
import { M, mat, slab, cyl } from './kit.js';

// The frame is stamped as one piece per lead, from the case down to the tapered cut.
export function to92(g) {
  const body = new Shape(), r = 2.45, a = Math.asin(1.335 / r);
  body.absarc(0,0,r,-a,Math.PI+a);
  body.closePath();
  g.add(slab(body,4.86,M.epoxy,0,3.78,0,.17,36),
    cyl(.5,.024,mat('#27292c',.6),-.94,8.64,-.52,.47,24));
  for (const side of [-1,0,1]) {
    const a = side*1.27, x = side*2.54;
    const blank = [[a-.36,4.1],[a+.36,4.1],[a+.36,3.39],[a+.213,3.22],
      [a+.213,2.61],[x+.21,1.02],[x+.21,-5.18],[x+.13,-5.5],
      [x-.13,-5.5],[x-.21,-5.18],[x-.21,1.02-side*.26],[a-.213,2.61-side*.26],
      [a-.213,3.22],[a-.36,3.39]];
    g.add(slab(blank,.36,M.tin,0,0,.18,.038).rotateX(-Math.PI/2));
  }
}

// Approach loose leads from three sides so the clip sleeves clear the case
// and one another. Seated leads are wired through their breadboard strips.
export function to92Pins(names, lift) {
  return names.map(([name,label],i) => ({
    name, label, at:[(i-1)*2.54, .5+lift, 0], fit:'leg', probe:1.6,
    dir:lift ? (i === 1 ? [0,0,1] : [i-1,0,0]) : [0,1,0],
  }));
}
