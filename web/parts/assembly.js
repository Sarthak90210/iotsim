// Fabrication details shared by the course modules.
import * as T from 'three';
import { M, mat, mesh, box, rbox, cyl, slab, lathe, roundRect, drill, print, label, ink, live, joint, header, tracks, route, smd } from './kit.js';
export const half = Math.PI / 2;
export const row = (n, z, x = 0) => Array.from({ length: n }, (_, i) => [x + 2.54 * (i - (n - 1) / 2), z, .5]);
export const corners = (x, z, r = 1.55) => [[x,z,r], [-x,z,r], [-x,-z,r], [x,-z,r]];
export function legend(w, d, x, y, z, text, size, color = '#e5e6dd', rot = 0) {
  const o = label(w, d, x, y, z, Math.min(80, 1100 / w), c => ink(c, text, w / 2, d / 2, size, { color }), { alphaTest: .35 });
  o.rotation.z = rot;
  return o;
}
export function fan(c, pads, x, z, color, scale = .34) {
  const paths = pads.map(([a,b], i) => route([a,b], [x + (a - x) * scale, z + (b - z) * scale], .24 + .5 * i / pads.length));
  tracks(c, color, .22, paths);
  for (const path of paths) {
    const [u,v] = path.at(-1);
    for (const [rad,fill] of [[.33, color], [.15,'#10151b']]) {
      c.beginPath(); c.arc(u,v,rad,0,7); c.fillStyle = fill; c.fill();
    }
  }
}
// Split the two caps of one extrusion. Both skins share the actual drilled outline.
// Back artwork uses board coordinates. Flip x locally for lettering.
export function laminate(g, { w, d, base = 1.2, shape = roundRect(w,d,1), color = '#104681', pads = [], holes = [], top, back, t = 1.6 }) {
  const bores = pads.concat(holes);
  for (const [x,z,r,ring = r+.43] of bores) {
    drill(shape,x,z,r);
    // Both annular lands and the barrel are one piece of tin, independent of artwork orientation.
    g.add(lathe([[ring,t+.02],[r-.018,t+.02],[r-.018,-.02],[ring,-.02]], M.tin, x,base,z,24));
  }
  const geo = new T.ExtrudeGeometry(shape, { depth: t, bevelEnabled: false, curveSegments: 9 });
  geo.rotateX(-half);
  const { position: p, uv } = geo.attributes;
  for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i)/w+.5, .5-p.getZ(i)/d);
  const count = geo.groups[0].count / 2;
  geo.clearGroups();
  geo.addGroup(0,count,0); geo.addGroup(count,count,1); geo.addGroup(count*2,p.count-count*2,2);
  const skin = draw => mat('#fff', .4, 0, { clearcoat: .45, clearcoatRoughness: .3, map: print(w,d,Math.min(40,2048/Math.max(w,d)), c => {
    c.fillStyle = color; c.fillRect(0,0,w,d); c.translate(w/2,d/2);
    draw?.(c);
  }) });
  g.add(mesh(geo,[skin(back),skin(top),mat('#999568',.82)],0,base,0));
  return base+t;
}
export function passives(g,y,list) {
  for (const [x,z,text,a = 0,l = 1.6] of list) g.add(smd.chip(x,y,z,a,text ? 'r':'c',[l,l/2],text));
}
export function indicator(g,x,y,z,color = '#ff2614',a = 0) {
  const b = new T.Group(); b.position.set(x,y,z); b.rotation.y = a; g.add(b);
  const die = mat('#eeddbc',.27,0,{ emissive:color, emissiveIntensity:0, clearcoat:1 });
  b.add(box(1.5,.32,.82,M.white,0,.18,0), live(rbox(.94,.47,.76,.13,die,0,.52,0,2)));
  for (const s of [-1,1]) b.add(rbox(.49,.39,.86,.09,M.solder,s*.77,.19,0,1));
  b.add(box(.12,.025,.72,mat('#315541'),-.5,.39,0));
  return on => { die.emissiveIntensity = on ? 4 : 0; };
}
// Bent stamped lead with flat heel and toe. Use on all four sides for QFP.
export function gull(g,x,y,z,n,w,d,pitch,lines,quad = false,a = 0) {
  const b = new T.Group(); b.position.set(x,y,z); b.rotation.y = a; g.add(b);
  b.add(rbox(w,1.32,d,.19,M.epoxy,0,.83,0,2),cyl(.29,.04,M.hole,-w/2+.67,1.48,-d/2+.67));
  const size = Math.min(w*.16, d/(lines.length+2));
  lines.forEach((line,i) => b.add(legend(w*.9,size*1.3,0,1.51,(i-(lines.length-1)/2)*size*1.25,line,size,'#b3b4ab')));
  for (let face=0; face<(quad ? 4 : 2); face++) {
    const side = new T.Group(); side.rotation.y = face*(quad ? half : Math.PI); b.add(side);
    for (let i=0; i<n; i++) {
      const dz=(i-(n-1)/2)*pitch, width=pitch*.41;
      const lead=slab([[-.1,.86],[.28,.86],[.43,.76],[.63,.24],[.73,.17],[1.05,.17],[1.05,.04],[.68,.04],[.52,.14],[.32,.65],[.24,.72],[-.1,.72]],width,M.tin,w/2,0,dz+width/2);
      side.add(lead.rotateX(-half),box(.76,.09,width+.13,M.solder,w/2+.86,.045,dz));
    }
  }
  return b;
}
export function rightAngle(g,names,pads,y,sign = 1) {
  const z = pads[0][1], h = y+1.65;
  const strip = header(names.length,pads[0][0],0,0,{along:'x',down:1.35,up:8.4,tips:false});
  strip.rotation.x = sign*half; strip.position.set(0,h,z+sign*1.1); g.add(strip);
  return names.map((name,i) => {
    const [x] = pads[i];
    g.add(cyl(.45,.5,M.gold,x,h,z+sign*9.5,.2,4).rotateX(sign*half).rotateY(Math.PI/4),box(.64,4,.64,M.gold,x,h-1.9,z),joint(x,y-1.6,z).rotateX(Math.PI));
    return { name,label:name,at:[x,h,z+sign*3.6],dir:[0,0,sign],fit:'male',probe:5.7 };
  });
}
export function screw(g,x,y,z,r=1.25,metal=M.steel) {
  g.add(cyl(r,.24,metal,x,y,z,r*.87,20));
  for(const a of [.36,.36+half]) g.add(box(r*1.26,.027,r*.24,M.hole,x,y+.127,z).rotateY(a));
}
