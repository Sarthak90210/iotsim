// A 14 inch laptop, open on the table. Its screen shows what it does on the network.
import * as THREE from 'three';
import { mat, plastic, rbox, cyl, live, turn, M, studio, ink, label, slab, roundRect } from './kit.js';
import { screw } from './assembly.js';

const W = 312, D = 218, LID = 212, LEAN = 0.3;
const PX = 1024, PY = 660;

export function laptop(g) {
  const shell = mat('#aeb4ba', 0.34, 0.85, { envMap: studio, envMapIntensity: 0.75 });
  const dark = plastic('#17191c', 0.55, { envMap: studio, envMapIntensity: 0.35 });
  const keys = plastic('#24272b', 0.6, { envMap: studio, envMapIntensity: 0.3 });
  const pad = mat('#9ea4ab', 0.42, 0.6, { envMap: studio, envMapIntensity: 0.6 });
  const rubber = mat('#101113', 0.95);

  // Taper the lower casting into a separate upper deck, with cut-through wells.
  const lower = slab(roundRect(W,D,10),8.4,shell,0,2.5,0,2.8);
  const pos = lower.geometry.attributes.position;
  for(let i=0;i<pos.count;i++){
    const f=1-Math.max(0,5.5-pos.getY(i))*.007;
    pos.setXYZ(i,pos.getX(i)*f,pos.getY(i),pos.getZ(i)*f);
  }
  lower.geometry.computeVertexNormals();
  const deck=roundRect(W,D,10);
  for (const [w,d,r,z] of [[280,107,4,-34],[117,67,4,62]]) {
    const edge=roundRect(w,d,r).getPoints(8).map(p=>new THREE.Vector2(p.x,p.y-z));
    deck.holes.push(new THREE.Path(edge.reverse()));
  }
  g.add(lower,slab(roundRect(W-.5,D-.5,10),.42,dark,0,10.6,0,.15),slab(deck,3.57,shell,0,10.96,0,.64,8),
    slab(roundRect(280,107,4),2.87,rubber,0,10.88,-34,.4),slab(roundRect(117,67,4),3.1,dark,0,10.87,62,.6),
    slab(roundRect(115.9,65.9,3.6),3.51,pad,0,10.92,62,.36));
  const underside=new THREE.Group();underside.rotation.x=Math.PI;g.add(underside);
  for(const x of [-136,136]) for(const z of [-92,92]) underside.add(cyl(6,2.6,rubber,x,-1.3,z,5.6,36));
  for(const x of [-141,-62,62,141])for(const z of [-78,78]){
    underside.add(cyl(2.54,.17,rubber,x,-2.47,z));
    screw(underside,x,-2.31,z,2.17);
  }
  for(let i=-26;i<=26;i++)for(const z of [54,69])underside.add(slab(roundRect(2,13,.98),.18,rubber,i*4,-2.6,z,0,2));
  for(const x of [-126,126]) for(let i=0;i<12;i++)underside.add(slab(roundRect(18,1.53,.73),.2,rubber,x,-2.6,-64+i*3.22,0,2));
  // All key legends share one atlas and one draw call. Each cap has its own bevel.
  const rows=[
    'esc F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 F11 F12 del ⏻',
    '~ 1 2 3 4 5 6 7 8 9 0 - = backspace:2',
    'tab:1.5 Q W E R T Y U I O P [ ] \\:1.5',
    'caps:1.8 A S D F G H J K L ; ’ enter:2.2',
    'shift:2.3 Z X C V B N M , . / shift:2.7',
    'ctrl:1.25 fn alt:1.25 space:6 alt:1.25 ctrl:1.25 ← arrows →',
  ];
  g.add(label(280,108,0,15.87,-34,7,c=>{
    const cap=(x,z,w,d,t)=>{
      g.add(slab(roundRect(w,d,1.42),2.19,keys,x,13.65,z,.56,2));
      if(t!=='space')ink(c,t,x+140,z+88,t.length===1?5.2:3.28,{color:'#e2e4e5',weight:500});
    };
    rows.forEach((line,j)=>{
      const row=line.split(' ').map(k=>k.split(':')),pitch=275/row.reduce((s,[,w])=>s+Number(w||1),0);
      let at=-137.5;
      for(const [t,size] of row){
        const w=pitch*Number(size||1),x=at+w/2,z=j? -64+(j-1)*18.34:-79.86;
        if(t==='arrows'){
          cap(x,z-4.54,w-1.9,7.51,'↑');cap(x,z+4.54,w-1.9,7.51,'↓');
        }else cap(x,z,w-1.9,j?16.48:10.65,t);
        at+=w;
      }
    });
  },{alphaTest:.28}));
  // Port shells, black recesses and insulated tongues sit in the side wall.
  for(const [side,z,width] of [[-1,-70,9],[-1,-52,9],[1,-66,14],[1,-44,4]]){
    const end=new THREE.Group();end.position.set(side*155.48,8.64,z);end.rotation.z=-side*Math.PI/2;g.add(end);
    if(width===4)end.add(cyl(2.39,.81,M.steel,0,.4,0),cyl(1.93,.85,rubber,0,.48,0));
    else {
      const h=width>10?5:3.46,r=width>10 ? .55 : 1.68;
      end.add(slab(roundRect(h,width,r),.84,M.steel,0,0,0,.14,6),slab(roundRect(h-.6,width-.64,r*.71),.24,rubber,0,.68,0,.09,6),
        rbox(.69,.24,width*.68,.11,width>10?mat('#174577'):dark,width>10?1:0,.94,0,1));
    }
  }
  for(const x of [-105,105]) {
    g.add(turn(cyl(5,43,dark,x,13.5,-D/2+5),0,0,Math.PI/2));
    for(const s of [-1,1])g.add(turn(cyl(5.18,4.6,shell,x+21*s,13.5,-D/2+5),0,0,Math.PI/2));
  }
  for(let i=-15;i<=15;i++)g.add(slab(roundRect(3.5,6,1.62),.22,dark,i*4.9,14.39,-96,0,4));
  const lid = new THREE.Group(); lid.position.set(0, 14.5, -D / 2 + 5); lid.rotation.x = -LEAN;
  lid.add(rbox(W, LID, 5.4, 2.4, shell, 0, LID / 2 + 2, -1.6, 4), rbox(W - 5, LID - 5, 0.8, 0.3, dark, 0, LID / 2 + 2, 1.3, 2));
  lid.add(cyl(1.63,.28,rubber,0,LID-3,1.85).rotateX(Math.PI/2),
    cyl(.97,.36,mat('#12304a',.15,.68),0,LID-3,1.88).rotateX(Math.PI/2));
  for (const x of [-13,13]) lid.add(cyl(.55,.24,rubber,x,LID-3,1.87).rotateX(Math.PI/2));
  const canvas = document.createElement('canvas'); canvas.width = PX; canvas.height = PY;
  const c = canvas.getContext('2d'), picture = new THREE.CanvasTexture(canvas); picture.colorSpace = THREE.SRGBColorSpace; picture.anisotropy = 8;
  const glass = new THREE.MeshPhysicalMaterial({ color: '#050607', roughness: 0.44, emissive: '#ffffff', emissiveMap: picture, emissiveIntensity: 0.95, clearcoat: 0.09, clearcoatRoughness: 0.42, specularIntensity: 0.17 });
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(W - 14, (W - 14) * PY / PX), glass); screen.position.set(0, LID / 2 + 4, 1.85);
  lid.add(live(screen)); g.add(lid);

  let shown = '';
  function draw(s) {
    const text = (t, x, y, size, color, weight = 400) => { c.font = `${weight} ${size}px system-ui, sans-serif`; c.fillStyle = color; let str = String(t);
      const width = 826 - x;
      if (c.measureText(str).width > width) {
        str = str.slice(0, 80);
        while (str && c.measureText(str + '…').width > width) str = str.slice(0,-1);
        str += '…';
      }
      c.fillText(str, x, y); };
    c.fillStyle = '#000'; c.fillRect(0, 0, PX, PY);
    if (!s.on) return;
    c.fillStyle = '#12313f'; c.fillRect(0, 0, PX, PY);
    c.fillStyle = '#f4f6f7'; c.beginPath(); c.roundRect(150, 120, 724, 400, 18); c.fill();
    c.save(); c.beginPath(); c.rect(150, 120, 724, 400); c.clip();
    text(s.name || 'laptop', 196, 200, 44, '#15191c', 650);
    const line = (k, v, y) => { text(k, 196, y, 30, '#5b656c'); text(v, 400, y, 30, '#15191c', 550); };
    line('Wi-Fi', s.wifi || '', 272);
    line('Address', s.ip || 'none', 326);
    if (s.mqtt) line('MQTT', s.mqtt.length ? s.mqtt.join(', ') : 'waiting for devices', 380);
    if (s.last) line('Last', s.last, 434);
    c.restore();
  }
  draw({ on: false });
  return {
    pins: [],
    hull: [[W, 15, D, 0, 7.5, 0], ...Array.from({length:5},(_,i)=>[W,41,18,0,35+i*40.5,-110-i*12.55])],
    update(s) {
      const now = JSON.stringify([s.on, s.name, s.wifi, s.ip, s.mqtt, s.last]);
      if (now === shown) return;
      shown = now; draw(s); picture.needsUpdate = true;
    },
  };
}
