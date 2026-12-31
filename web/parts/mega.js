// Mega 2560 R3. The power and analogue bank is nearest the viewer, USB to the left.
import * as T from 'three';
import { M, box, rbox, cyl, lathe, ink, smd, roundRect, slab } from './kit.js';
import { laminate, fan, half, gull, indicator, legend } from './assembly.js';
import { materials, chip0603, icspHeader, tactSwitch, dcJack, usbShell, crystalCan, elecCap } from './boards.js';

const pitch = 2.54;
function socket(g, pads, y, width, depth) {
  const x = (pads[0][0]+pads.at(-1)[0])/2, z = (pads[0][1]+pads.at(-1)[1])/2;
  const lip = roundRect(width*pitch-.05, depth*pitch-.05, .19);
  for (const [u,v] of pads) {
    const a = u-x, b = z-v, r = .75;
    lip.holes.push(new T.Path([[-r,-r],[-r,r],[r,r],[r,-r]].map(([i,j])=>new T.Vector2(a+i,b+j))));
    g.add(box(1.46,.12,1.46,M.brass,u,y+7.93,v),box(1.04,.15,1.04,M.hole,u,y+7.94,v));
  }
  g.add(rbox(width*pitch-.06,7.92,depth*pitch-.06,.15,M.housing,x,y+3.97,z,1),
    slab(lip,.66,M.housing,x,y+7.84,z,.11,4));
}

export function mega(g,spec) {
  const S = materials(), base=1.28, names=spec.catalog.pins, controls=spec.props.firmware ? [] : undefined;
  const pads = names.map((_,i) => {
    if (i < 24) return [(i-8+(i>=8?1:0))*pitch,24.13,.49];
    if (i < 50) return [(i-24-11.6+(i>=34 ? .6 : 0)+(i>=42?1:0))*pitch,-24.13,.49];
    return [44.45+(i%2)*pitch, (Math.floor((i-50)/2)-8.5)*pitch,.49];
  });
  const outline = new T.Shape([[-50.8,-26.67],[48.22,-26.67],[50.8,-24.09],[50.8,20.1],
    [48.2,22.7],[48.2,25.54],[47.07,26.67],[-50.8,26.67]].map(([x,z])=>new T.Vector2(x,-z)));
  const holes=[[-36.83,-24.13],[-36.83,24.13],[15.24,-19.05],[15.24,8.89],[45.72,-24.62],[45.72,24.62]].map(([x,z])=>[x,z,1.61]);
  // The 86 occupied bores are hidden between the socket moulding and the solder.
  const y=laminate(g,{w:101.6,d:53.34,base,shape:outline,holes,color:'#006d75',
    top(c){
      fan(c,pads,-1.72,-1,'#16919c',.4);
      pads.forEach(([x,z],i)=>{
        const n=names[i].replace(/^GND\d$/,'GND').replace(/^5V\d$/,'5V').replace(/^D/,'');
        if(i<50)ink(c,n,x,z-Math.sign(z)*3.68,1.1,{turn:-half});
        else if(n==='GND')ink(c,n,i%2?48.83:42.61,20.76,.9,{turn:-half});
        else ink(c,n,i%2?49.29:41.62,z,1.13);
      });
      for(const [name,x,z,size] of [['MEGA',27,1,4.6],['2560',27,5.4,2.43],['POWER',-10,17.17,1.53],['ANALOG IN',21,17.17,1.53],
        ['COMMUNICATION',29,-17.61,1.27],['DIGITAL    (PWM ~)',-4,-17.61,1.46],['RESET',-44,-20.32,1.15],['ON',34,11.4,1.12],
        ['L',-16,-6,1.26],['RX',-15.4,-11,1.1],['TX',-15.4,-8.5,1.1],['ICSP',33,-11.12,1.16]])ink(c,name,x,z,size);
    },
    back(c){
      fan(c,pads,2,0,'#20878d',.23);
      for (const [x,z] of pads) {
        c.fillStyle='#b9c2b7';c.beginPath();c.arc(x,z,.93,0,7);c.fill();
      }
      c.scale(1,-1); ink(c,'MEGA  2560',0,-1.8,3.92); ink(c,'ATmega2560   •   16 MHz',0,2.37,1.72);
      for(let i=52;i<84;i++)ink(c,names[i].slice(1),i%2?49.34:41.69,-pads[i][1],1.07);
    }
  });
  for(const [start,n] of [[0,8],[8,8],[16,8],[24,10],[34,8],[42,8]])socket(g,pads.slice(start,start+n),y,n,1);
  socket(g,pads.slice(50),y,2,18);
  const pins=pads.map(([x,z],i)=>{
    g.add(lathe([[.86,0],[.58,.29],[.43,.64],[0,.65]],M.solder,x,base,z,8).rotateX(Math.PI),
      box(.48,1.39,.48,M.tin,x,base-.34,z));
    return {name:names[i],label:names[i],at:[x,y+8.5,z],fit:'socket',probe:3.5};
  });
  g.add(usbShell(-46,y,-11.3,S,false).rotateY(half),dcJack(-45.2,y,17.48,S).rotateY(half),
    tactSwitch(-44.7,y,-23.55,S,S.whiteBtn,1.12,controls,'RESET'),
    icspHeader(33,y,-6.47,S),icspHeader(-30,y,1.52,S),
    crystalCan(-27.6,y,-18,S,.69).rotateY(half),
    elecCap(-33,y,17.1,S),elecCap(-25.52,y,17.1,S),
    smd.sot223(-32,y,8.7,0,['1117']),smd.diode(-43.48,y,7.85,0,'M7'));
  for (const [x,z,r] of [[-46,-17.3,1.36],[-46,-5.3,1.36],[-42,17.5,1.35],[-46.7,13.45,1.08],[-48,17.48,1.12],
      [-39,-12.5,.8],[-39,-10,.8],[-41.4,-12.5,.8],[-41.4,-10,.8]]) {
    g.add(lathe([[r,0],[r*.78,.31],[r*.43,.65],[0,.68]],M.solder,x,base,z,12).rotateX(Math.PI));
  }
  gull(g,1.23,y,-2.3,25,14,14,.5,['ATMEGA2560','16AU','2416'],true,Math.PI/4);
  gull(g,-28.5,y,-8.7,8,7,7,.8,['MEGA16U2','AU'],true,Math.PI/4);
  gull(g,-17.34,y,6.42,4,3.92,4.91,1.27,['LMV358']);
  g.add(smd.sot23(-24,y,5,0),smd.sot23(-8,y,14.67,0),
    rbox(4.83,.98,3.2,.22,S.fuseGreen,-44,y+.49,-.66),rbox(4.4,.94,2,.18,M.tin,1,y+.47,13),
    legend(4.2,1.5,1,y+.97,13,'16.00',.88,'#35363b'));
  for(const x of [-46.12,-41.88])g.add(box(.82,1.22,3.25,M.solder,x,y+.61,-.66));
  for(const [x,z,text,a=0] of [[-36,-8],[-36,-10,'101'],[-36,-12,'101'],[-20,-15,'102'],[-16,-15,'102'],[-24,-2,'472'],
    [-9,5.84],[-6.3,9.18],[-4,10],[-7,-10.76],[8.24,-11.2],[12.46,-8],[13.56,1],[7.72,8.64],[16.7,12],
    [24,11.43,'103'],[28,11.43,'103'],[28,-9,'103'],[24,-9,'103'],[-20,14,'102',half],[-2,13],[4.66,13]]) {
    const c = chip0603(x,y,z,a,text?'r':'c',S);
    if (text) c.add(legend(.98,.69,0,.458,0,text,.46));
    g.add(c);
  }
  for(const z of [-11,-8.5])g.add(rbox(2,.74,1.23,.13,M.nylon,-18,y+.37,z,1),box(.94,.08,.88,M.ceramic,-18,y+.75,z));
  // Bussed resistor arrays near the serial bridge and expansion bus.
  for (const [x,z] of [[-18.4,-2.7],[21.6,-12.6],[30,14],[36.1,3.5],[36.1,-1.2],[-11.6,12.3]]) {
    g.add(rbox(3.2,.54,1.57,.12,M.epoxy,x,y+.36,z,1),legend(2.34,.82,x,y+.65,z,'102',.64));
    for (const dz of [-.83,.83]) for (const dx of [-1.2,-.4,.4,1.2])
      g.add(box(.39,.46,.67,M.tin,x+dx,y+.24,z+dz));
  }
  const power=indicator(g,37.1,y,11.4,'#25ee51'), user=indicator(g,-18,y,-6,'#ff9814');
  const flags=s=>(s.pins?.['5V']>2.5?1:0)|(s.pins?.D13>2.5?2:0)|(s.resetHeld?4:0);
  return {pins,controls,visualState:flags,
    hull:[[101.6,y,53.34,0,y/2,0],[17,11.4,12,-46,y+5.7,-11.3],[15,11.2,9,-45,y+5.6,17.48],
      [63.5,8.5,2.54,10.16,y+4.25,24.13],[70.1,8.5,2.54,4.3,y+4.25,-24.13],[5.08,8.5,45.72,45.72,y+4.25,0],
      [72,3,31,0,y+1.5,0],[15,6,7,-29,y+3,17.1],[8,8.6,6,33,y+4.3,-6.47],[8,8.6,6,-30,y+4.3,1.52]],
    update(s){const v=flags(s); power(v&1);user((v&3)===3);controls?.[0].show(v&4);}
  };
}
