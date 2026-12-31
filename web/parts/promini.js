import { M, mat, rbox, cyl, slab, roundRect, drill, header, joint, ink, live, grip, smd } from './kit.js';
import { half, laminate, row, fan, passives, indicator, gull, legend } from './assembly.js';

export function promini(g, spec) {
  const down = spec.pose.y > 0, base = down ? 2.5 : 1.35;
  const side = Array.from({length:24},(_,i) => [i<12 ? -7.62 : 7.62,(i%12-5.5)*2.54,.5]);
  const inset = [[-4.3,6.5,.5],[-4.3,9.04,.5],[4.3,6.5,.5],[4.3,9.04,.5]];
  const uart = row(6,-15.1), pads = side.concat(inset,uart);
  // Keep the corner lands separate on both faces of the board.
  for(const pad of uart) pad[3]=.76;
  side[0][3]=side[12][3]=.82;
  const names = spec.catalog.pins, aliases = { D1:'TXO', D0:'RXI', RESET:'RST', RESET2:'RST', GND2:'GND', '5V':'VCC' };
  const y = laminate(g,{ w:17.8,d:33,base,pads,color:'#125894',
    top(c) {
      fan(c,pads,0,-1,'#2370ad');
      side.forEach(([x,z],i) => ink(c,aliases[names[i]] || names[i], Math.sign(x)*5.74,Math.max(z,-13.4),.88,{turn:-half}));
      inset.forEach(([x,z],i) => ink(c,names[24+i],x,z+1.35,.8));
      ['GND','CTS','VCC','TXO','RXI','DTR'].forEach((s,i) => ink(c,s,uart[i][0],-16.18,.62));
      ink(c,'RST',0,10.15,.95); ink(c,'PWR',-3.5,-6.4,.76); ink(c,'L',3.5,-6.4,.85);
    },
    back(c) {
      fan(c,pads,0,3,'#1e68a3',.51);
      c.scale(-1,1);
      ink(c,'PRO MINI',0,-3,1.9); ink(c,'5V  •  16 MHz',0,-.65,1.15);
      ink(c,'ATmega328P',0,1.14,.95);
      side.forEach(([x,z],i) => ink(c,aliases[names[i]] || names[i],-x*.73,Math.max(z,-13.4),.9,{turn:half}));
    }
  });
  for(const x of [-7.62,7.62]) {
    const strip=header(12,x,down?0:y,-13.97,down ? {up:4.8,down:5.5} : {up:8.5,down:2.6});
    // Bevel the inner corner of the first insulator to clear the programming pad.
    const end=strip.children[0];
    end.geometry.dispose();
    end.geometry=slab([[-1.27,.17],[.17,-1.27],[.75,-1.27],[1.27,-.75],[1.27,.75],[.75,1.27],[-.75,1.27],[-1.27,.75]],2.5,M.housing).geometry;
    if(x<0) end.rotation.y=-half;
    g.add(strip);
  }
  const pins = names.map((name,i) => {
    const [x,z]=pads[i];
    if(i>=24) return {name,label:name,at:[x,y,z],fit:'hole'};
    const r=pads[i][3];
    g.add(down ? joint(x,y,z,r) : joint(x,base,z,r).rotateX(Math.PI));
    return {name,label:aliases[name] ? name+' / '+aliases[name] : name,at:[x,y+(down ? .9 : 2.55),z],fit:down?'joint':'male',probe:down?1.2:5};
  });
  gull(g,0,y,-.8,8,7,7,.8,['MEGA328P','AU'],true);
  g.add(smd.sot23(-2.35,y,-10.8,0,'K50'),smd.tantalum(2.18,y,-10.9,0,['106','16V']));
  passives(g,y,[[-4.35,-10.9,null,half],[4.36,-11,null,half],[-1.2,-7.65,'102'],[1.2,-7.65,'102'],[-3.55,4.52],[3.55,4.52],[0,8.54,'103']]);
  g.add(rbox(3.4,.6,1.42,.14,M.ceramic,0,y+.3,6.26),rbox(3,.3,1.27,.13,M.tin,0,y+.72,6.26),legend(2.9,.9,0,y+.89,6.26,'16.00',.68,'#454649'));
  for(const x of [-1.25,0,1.25]) g.add(rbox(.56,.25,1.9,.08,M.solder,x,y+.12,6.26,1));
  const pwr = indicator(g,-3.6,y,-7.65,'#38de53'), led = indicator(g,3.6,y,-7.65,'#ff9517');
  const z=13.04;
  g.add(rbox(4.4,1.42,3.4,.22,M.housing,0,y+.71,z),slab(drill(roundRect(4.4,3.45,.29),0,0,1.15),.27,M.steel,0,y+1.36,z,.04,6));
  for(const s of [-1,1]) for(const t of [-1,1]) g.add(rbox(1,.35,.7,.08,M.solder,s*2.42,y+.2,z+t,1),cyl(.21,.09,M.black,s*1.75,y+1.64,z+t*1.2));
  const cap = live(cyl(1.08,1.15,mat('#eeeae0'),0,y+1.91,z,1)), hit=grip(5,3,4,0,y+1.55,z);
  g.add(cap,hit);
  const show = held => { cap.position.y = y+1.91-(held ? .31 : 0); };
  const controls = spec.props.firmware ? [{kind:'push',name:'RESET',label:'RESET stops the board until released',mesh:hit,show}] : [];
  return { pins, legs:true, legPins:pins.slice(0,24), controls, hull:[[17.8,y,33,0,y/2,0],[11,2.5,30,0,y+1.25,0],...down?[]:[-7.62,7.62].map(x=>[2.54,8.6,30.48,x,y+4.3,0])],
    visualState(s) { return (s.pins?.['5V']>2.5 ? 1 : 0) | (s.pins?.D13>2.5 ? 2 : 0) | (s.resetHeld ? 4 : 0); },
    update(s) { const on=s.pins?.['5V']>2.5; pwr(on); led(on && s.pins.D13>2.5); show(s.resetHeld); }
  };
}
