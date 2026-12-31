import * as T from 'three';
import { M, mat, box, rbox, tube, joint, ink, tracks, live, grip, smd, clear } from './kit.js';
import { half, row, laminate, fan, indicator, rightAngle, passives, gull } from './assembly.js';

export function soil(g) {
  const shape = new T.Shape();
  shape.moveTo(-9,49); shape.lineTo(9,49); shape.quadraticCurveTo(11.5,49,11.5,46.5);
  shape.lineTo(11.5,16); shape.lineTo(9.6,13); shape.lineTo(9.6,-31); shape.lineTo(2.45,-47.3);
  shape.quadraticCurveTo(0,-50.7,-2.45,-47.3); shape.lineTo(-9.6,-31); shape.lineTo(-9.6,13);
  shape.lineTo(-11.5,16); shape.lineTo(-11.5,46.5); shape.quadraticCurveTo(-11.5,49,-9,49);
  const pads=row(3,-42), holes=[[-8,-45,1.55],[8,-45,1.55]];
  function electrodes(c) {
    fan(c,pads,0,-24,'#35383a');
    tracks(c,'#373838',.82,[[[-4,-21],[-8,-17],[-8,30],[0,46],[8,30],[8,-17],[4,-21]]]);
    c.fillStyle='#232628'; c.beginPath(); c.moveTo(-6,-18); c.lineTo(6,-18); c.lineTo(6,29); c.lineTo(0,42); c.lineTo(-6,29); c.fill();
  }
  const y=laminate(g,{w:23,d:98,base:1,shape,pads,holes,color:'#17191b',back:electrodes,top(c) {
    electrodes(c);
    tracks(c,'#e6eadf',.46,[[[-10,-16.8],[10,-16.8]]]);
    ink(c,'MAX',6,-18.5,1.45);
    ink(c,'Capacitive Soil Moisture',-2,5,2.28,{turn:-half}); ink(c,'Sensor v1.2',1.45,4,2.28,{turn:-half});
    ['GND','VCC','AOUT'].forEach((s,i)=>ink(c,s,(i-1)*3.5,-39,1.04));
    ink(c,'U1',-6,-31,1); ink(c,'C3',7.6,-26,1);
  }});
  gull(g,-1,y,-29,4,3.9,4.9,1.27,['TLC555','I']);
  g.add(smd.sot23(5.1,y,-34,0,'662K'),smd.sot23(-5.3,y,-36,0,'A7'));
  passives(g,y,[[.2,-36,'103'],[.2,-34],[5,-30],[5,-27,'102'],[-7,-27,'104'],[-6,-24],[0,-23,'103'],[5,-23],[-2.6,-20,'102']]);
  const ivory=mat('#e5dfc9',.45);
  g.add(rbox(10.2,5.6,7.9,.32,M.nylon,0,y+2.8,-44.8),rbox(8.9,4.4,4,.2,ivory,0,y+2.82,-50.45),
    rbox(4.7,.72,6.6,.18,ivory,0,y+5.86,-47.3),box(4.8,.56,.88,M.nylon,0,y+6.27,-46));
  const pins=['GND','V+','AO'].map((name,i)=>{
    const x=pads[i][0], u=(i-1)*2.54+6;
    g.add(joint(x,1,-42).rotateX(Math.PI),box(1.4,.06,1.75,M.tin,x,y+5.6,-42.8),box(1.92,2.1,.15,M.hole,x,y+2.8,-52.42));
    g.add(tube([[x,y+2.8,-52],[x,5,-56],[x+2,3,-62],[u,1.6,-70],[u,1.37,-74]],.63,[M.black,mat('#d0231e'),mat('#efc22e')][i],24,12));
    g.add(rbox(2.5,2.54,11.4,.13,M.housing,u,1.35,-78.7,2),box(1.3,.05,2.3,M.hole,u,2.62,-77.8),box(.92,.08,1.73,M.brass,u,2.64,-78),
      box(1.68,1.68,.08,M.brass,u,1.35,-84.4),box(1.43,1.43,.1,M.hole,u,1.35,-84.41));
    return {name,label:name,at:[u,1.35,-84.45],dir:[0,0,-1],fit:'socket'};
  });
  const hit=grip(18,3,57,0,1.8,14); g.add(hit);
  return {pins,hull:[[23,y,80,0,y/2,-9],[14,y,16,0,y/2,39],[11,6.7,12,0,y+3.35,-46.5],[7.62,2.7,11.5,6,1.35,-78.7]],
    control:{kind:'turn',mesh:hit,text:v=>Math.round(v*100)+'% moisture'},update(){}};
}

export function waterlevel(g) {
  const pads=row(3,-29.4), holes=[[-7,-27,1.55],[7,-27,1.55]];
  const y=laminate(g,{w:20,d:62,base:1.1,color:'#b01e22',pads,holes,
    top(c) {
      fan(c,pads,0,-15,'#d3382f');
      tracks(c,'#d63f30',.8,[[[-4,-16],[-7.7,-12],[-7.7,-9]],[[3,-15],[8.9,-11],[8.9,30],[7.5,30]]]);
      ['S','+','−'].forEach((s,i)=>ink(c,s,pads[i][0],-26,1.85));
      ink(c,'Water Sensor',0,-11.82,1.88); ink(c,'Q1',-3,-17,1);
      ink(c,'R1',-6,-22,1); ink(c,'R2',6,-22,1);
    },
    back(c) {fan(c,pads,2,-13,'#cb322c'); c.scale(-1,1); ink(c,'WATER LEVEL',0,-20,1.7);}
  });
  const metal=mat('#e4b974',.32,.87);
  for(let i=0;i<10;i++) g.add(rbox(1.2,.09,38,.04,metal,(i-4.5)*1.64,y+.05,10+(i%2?1:-1),1));
  for(const s of [-1,1]) g.add(box(14.4,.1,1,metal,s*.82,y+.05,10+19.5*s));
  g.add(smd.sot23(0,y,-19.2,0,'J3Y'));
  passives(g,y,[[-6,-20,'102'],[6,-20,'102'],[-6,-16.6,'103']]);
  const power=indicator(g,6,y,-16.6);
  const pins=rightAngle(g,['AO','V+','GND'],pads,y,-1);
  const hit=grip(17,3,40,0,2,10), film=live(box(19.8,.12,40,clear('#7ecfdc',.23),0,y+.18,10));
  const edge=live(rbox(19.8,.28,.46,.13,clear('#9cecff',.76),0,y+.21,30,2));
  g.add(hit,film,edge);
  function update(s) {
    power(s.powered);
    const depth=Math.min(40,Math.max(0,s.depth_mm ?? (s.value || 0)*40));
    film.visible=edge.visible=depth>0;
    film.scale.z=Math.max(.0001,depth/40); film.position.z=30-depth/2; edge.position.z=30-depth;
  }
  update({});
  return {pins,hull:[[20,y,62,0,y/2,0],[16,3,17,0,y+1.5,-21],[8,3,9,0,y+1.6,-34]],control:{kind:'turn',mesh:hit,text:v=>(40*v).toFixed(1)+' mm'},update};
}
