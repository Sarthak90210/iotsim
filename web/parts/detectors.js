import * as T from 'three';
import { M, mat, plastic, box, rbox, cyl, lathe, ball, slab, roundRect, tube, ink, joint, live, grip } from './kit.js';
import { half, laminate, row, fan, indicator, passives, gull, rightAngle, legend } from './assembly.js';

// The edge header and terminal markings repeat across these small breakouts.
function breakout(g,spec,w,d,color,holes,print,back) {
  const names=spec.catalog.pins,pads=row(names.length,-d/2+1.45);
  const y=laminate(g,{w,d,pads,holes,color,top(c){
    if(spec.kind!=='touchpad') fan(c,pads,0,d*.41,'#ffffff1d',.12);
    names.forEach((n,i)=>ink(c,n,pads[i][0],-d/2+4,.95));
    print?.(c);
  },back(c){
    fan(c,pads,0,d*.41,'#ffffff24',.19);
    c.scale(-1,1);
    names.forEach((n,i)=>ink(c,n,-pads[i][0],-d/2+4,.94));
    back?.(c);
  }});
  const pins=rightAngle(g,names,pads,y,-1);
  const hull=[[w,y,d,0,y/2,0],[names.length*2.54,3,10,0,y+1.64,-d/2-3.5]];
  return {y,pins,hull};
}
export function irrx(g,spec) {
  const {y,pins,hull}=breakout(g,spec,15,21,'#171b20',[[-5.42,-5,1.1],[5.42,-5,1.1]],
    c=>ink(c,'IR',-5,1,1.45), c=>ink(c,'VS1838B',0,0,1.55));
  const lens=plastic('#16111c',.16);
  g.add(rbox(6.8,7.2,3.58,.48,lens,0,y+5.4,7),rbox(7.14,7.27,.44,.18,M.steel,0,y+5.4,5.12),
    legend(6,2,0,y+5.8,4.88,'1838B',1.25,'#444',Math.PI).rotateX(-half));
  const dome=ball(2.55,lens,0,y+5.5,8.6,32); dome.scale.z=.77;g.add(dome);
  for(const x of [-2.54,0,2.54]) g.add(box(.52,3.83,.43,M.tin,x,y+.1,6.95),joint(x,1.2,6.95).rotateX(Math.PI));
  for(const s of [-1,1])g.add(rbox(.24,6,2.85,.1,M.steel,s*3.45,y+5.46,6.54),box(1,.32,.72,M.tin,s*2.92,y+8.96,5.42));
  passives(g,y,[[0,-3,'102'],[0,-.92],[-3,3,'472']]);
  const power=indicator(g,3,y,2.2,'#23e066'), signal=indicator(g,0,y,2.2);
  hull.push([7.6,9.1,5.8,0,y+4.55,7.79]);
  return {pins,hull,update(s){power(s.lit);signal(s.busy && s.lit);}};
}

export function remote(g) {
  const shell=plastic('#202125'), film=mat('#323337',.52), grey=mat('#bbbcb8',.46);
  g.add(slab(roundRect(40,86,5.4),5.7,shell,0,.08,0,1.45),slab(roundRect(39.7,85.6,5.2),.5,M.hole,0,5.19,0,.2),
    slab(roundRect(39.32,85.24,5),.47,film,0,5.58,0,.19),slab(roundRect(37.83,83.82,4.45),.14,grey,0,6.02,0,.06));
  const back=new T.Group();back.rotation.x=Math.PI;g.add(back);
  back.add(slab(roundRect(27,25,2.8),.24,M.hole,0,-.22,-29.8),slab(roundRect(26.3,24.3,2.5),.27,M.housing,0,-.2,-29.8),
    legend(25,3,0,.1,-25,'CR2025    3V',2.45),legend(22,5,0,.1,-32,'←   OPEN',2.5),legend(28,5,0,-.052,9,'IR  •  38 kHz',2.5,'#939393'));
  for(let i=0;i<5;i++)back.add(rbox(7,.4,.54,.15,M.black,0,.19,-36-i*1.03,1));
  const diode=mat('#604672',.19,0,{emissive:'#9e50c9',emissiveIntensity:0});
  g.add(live(lathe([[1.65,0],[1.65,1.8],[1.5,2.4],[1.1,3],[.7,3.22],[0,3.34]],diode,0,3,-42).rotateX(-half)));
  const keys='CH- CH CH+ PREV NEXT PLAY - + EQ 0 100+ 200+ 1 2 3 4 5 6 7 8 9'.split(' ');
  const glyphs={'CH-':'CH−',PREV:'◀◀',NEXT:'▶▶',PLAY:'▶Ⅱ','-':'−'};
  const colors=['#cf2923','#2a3a3e','#244e83','#e77b1a','#e5e4df','#239398'].map(c=>plastic(c,.52));
  const buttons=[],meshes=[];
  keys.forEach((text,i)=>{
    const x=(i%3-1)*12,z=Math.floor(i/3)*11.3-33.9;
    const b=live(new T.Group()),hit=grip(10.95,2.4,9.86,0,.96,0);
    hit.userData.key=i; b.position.set(x,6.24,z);g.add(b);
    g.add(slab(roundRect(11.25,10.12,4.95),.24,M.hole,x,6.07,z,.1,5));
    const color=i<3?0:i<6?1:i<8?2:i===8?3:i===10||i===11?5:4;
    b.add(slab(roundRect(10.34,9.24,4.5),1.44,colors[color],0,-.19,0,.62,8),hit,
      legend(9.8,6,0,1.28,0,glyphs[text] || text,i<6||color===5?3.2:i===8?3.64:5.4,color===4?'#222427':'#fff'));
    buttons.push(b);meshes.push(hit);
  });
  return {pins:[],hull:[[40,7.4,86,0,3.7,0]],control:{kind:'key',meshes},update(s){
    buttons.forEach((b,i)=>{ b.position.y=s.keys?.includes(keys[i])?5.6:6.24; });
    diode.emissiveIntensity=s.sending?1.5:0;
  }};
}

// LM393 comparator and brass-adjust 3296 trimmer.
function comparator(g,spec,mic) {
  const {y,pins,hull}=breakout(g,spec,15.5,35,mic?'#9d1822':'#154399',[[-5.43,12,1.34]],
    c=>{ink(c,'PWR',-5.56,-7,.95);ink(c,'DO',5.56,-7,.95);ink(c,'R3',5.84,6.34,1);},
    c=>{ink(c,mic?'KY-037':'IR FLAME',0,-5.6,1.96);ink(c,'LM393',0,-3.15,1.23);});
  gull(g,0,y,-8,4,3.9,4.9,1.27,['LM393']);
  passives(g,y,[[-5.58,-4.3,'102'],[5.58,-4.3,'102'],[-5.58,-11.82,'103'],[5.58,-11.82,'103'],[5.85,3.7,null,half],[5.9,.34,'103',half],[0,7.2,'104']]);
  const power=indicator(g,-5.56,y,-9),out=indicator(g,5.56,y,-9,'#32dc40');
  const blue=plastic('#1357bb');
  g.add(rbox(9.45,9.42,4.88,.27,blue,-.48,y+4.83,.9),rbox(9.62,.7,5,.18,blue,-.48,y+.49,.9,2),
    legend(8,2,-.5,y+5.6,3.37,'3296   104',1.34).rotateX(half),cyl(1.58,1.32,M.brass,-3.13,y+10,.9,1.48));
  g.add(lathe([[1.76,0],[1.76,.29],[1.61,.31],[1.58,0]],M.housing,-3.13,y+9.5,.9,28),
    box(.47,.06,2.94,mat('#77482b'),-3.13,y+10.67,.9).rotateY(Math.PI*spec.props.threshold),
    legend(8,2,-.5,y+5.6,-1.57,'1   2   3',1.16,'#e2ecf2').rotateX(-half));
  for(const x of [-3.02,-.48,2.06])g.add(joint(x,1.2,.9).rotateX(Math.PI),box(.45,2.36,.38,M.tin,x,2,.9));
  hull.push([10,10.8,5.1,-.48,y+5.4,.9],[13,2.3,9,0,y+1.15,-8]);
  const hit=grip(mic?11:7,mic?10:7,12,.82,y+(mic?5:3),17);g.add(hit);
  const control={kind:'turn',mesh:hit,text:v=>mic?Math.round(30+80*v)+' dB':Math.round(100*v)+'% flame'};
  return {y,pins,hull,control,update(s){power(s.lit);out(s.on && s.lit);}};
}
export function flame(g,spec) {
  const v=comparator(g,spec,false), h=v.y+3;
  for(const x of [-1.27,1.27]) g.add(tube([[x,v.y-1.6,12],[x,h-.8,12],[x,h,13.2],[x,h,18]],.29,M.tin,14,8),joint(x,1.2,12).rotateX(Math.PI));
  g.add(lathe([[0,0],[2.86,0],[2.86,1.03],[2.5,1.03],[2.5,5.8],[2.36,6.63],[2.1,7.16],[1.62,7.68],[.92,8.04],[0,8.22]],plastic('#201727',.15),0,h,17.8).rotateX(half));
  v.hull.push([6,6,13,0,h,19.5]);
  return v;
}
export function sound(g,spec) {
  const v=comparator(g,spec,true), h=v.y+5.1,x=1.07;
  for(const u of [-1,1]) g.add(tube([[x+u*1.27,v.y-1.6,10],[x+u*1.27,h-.8,10],[x+u*1.27,h,13.4]],.26,M.tin,14,8),joint(x+u*1.27,1.2,10).rotateX(Math.PI));
  const capsule=new T.Group();capsule.rotation.x=half;capsule.position.set(x,h,13);g.add(capsule);
  capsule.add(lathe([[4.25,0],[4.69,0],[4.87,.28],[4.87,6.1],[4.64,6.44],[4.33,6.54],[4.19,6.3],[4.19,5.98]],M.steel,0,0,0,56),
    cyl(4.32,.51,mat('#204738'),0,.23,0),cyl(4.25,.36,mat('#232327'),0,6.16,0));
  for(let i=-8;i<=8;i++)for(let j=-8;j<=8;j++)if(i*i+j*j<75) capsule.add(cyl(.135,.037,M.hole,i*.45,6.36,j*.45,.13,6));
  for(const u of [-1,1])capsule.add(joint(u*1.27,.06,0).rotateX(Math.PI));
  v.hull.push([10,10,9,x,h,15]);
  return v;
}
function switchBoard(g,spec,title) {
  const v=breakout(g,spec,15,22,'#15191a',[[-5.42,7.7,1.36]],
    c=>ink(c,'R1',-4.6,-1.1,.97),c=>ink(c,title,0,1,1.72));
  passives(g,v.y,[[-4.56,-3.32,'102'],[0,-3.32,'103']]);
  const led=indicator(g,4.6,v.y,-3.32);
  v.update=s=>led(s.on && s.lit);
  return v;
}
export function hall(g,spec) {
  const v=switchBoard(g,spec,'A3144'),h=v.y+3.2;
  for(const x of [-1.27,0,1.27]) g.add(box(.44,6,.4,M.tin,x,h-2.5,8.3),joint(x,1.2,8.3).rotateX(Math.PI));
  g.add(slab([[-2.3,-.8],[2.3,-.8],[2.3,.18],[1.65,.81],[-1.65,.81],[-2.3,.18]],4.21,M.epoxy,0,h,8.3,.12),
    legend(3.4,2.2,0,h+2.46,9.13,'3144',1.1,'#aaa').rotateX(half));
  const magnet=live(new T.Group()), hit=grip(12,6,12,0,0,0);
  magnet.rotation.x=half;magnet.position.set(0,9,51.75);
  magnet.add(lathe([[0,-2.5],[5.7,-2.5],[6,-2.22],[6,2.22],[5.7,2.5],[0,2.5]],M.steel,0,0,0,56),
    legend(8,6,0,2.51,0,'N',4,'#95342a'),hit);
  g.add(magnet);v.hull.push([5,7.47,2,0,v.y+3.735,8.3]);
  const led=v.update;
  return {...v,control:{kind:'turn',mesh:hit,mover:magnet,text:f=>Math.round((1-f)*40)+' mm'},update(s){led(s);magnet.position.z=11.75+40*(1-(s.value ?? 0));}};
}
export function tilt(g,spec) {
  const v=switchBoard(g,spec,'SW-520D'),can=live(new T.Group());
  can.position.set(0,v.y+3,7.3);g.add(can);
  const hit=grip(7,14,7,0,6.4,0);
  can.add(hit,cyl(2.54,11.9,plastic('#242528'),0,6.32,0,2.54,44),cyl(2.69,.79,M.steel,0,.5,0),
    cyl(2.62,.58,M.tin,0,12.34,0,2.39),cyl(2.07,.13,M.housing,0,12.67,0),legend(4,1.6,0,6,2.56,'520D',1.2).rotateX(half));
  for(const x of [-1.27,1.27])g.add(box(.5,5,.44,M.tin,x,v.y+.6,7.3),joint(x,1.2,7.3).rotateX(Math.PI));
  v.hull.push([6,3,6,0,v.y+1.5,7.3]);
  const led=v.update;
  return {...v,control:{kind:'turn',mesh:hit,mover:can,text:f=>Math.round(f*90)+'°'},update(s){led(s);can.rotation.x=(s.value ?? 0)*half;}};
}
export function touchpad(g,spec) {
  const {y,pins,hull}=breakout(g,spec,15,22,'#ab1928',[],c=>{
    for(const r of [4.9,5.65]){c.strokeStyle='#eee7de';c.lineWidth=.26;c.beginPath();c.arc(0,4.7,r,0,7);c.stroke();}
    ink(c,'TOUCH',0,4.73,1.63);
    ink(c,'A',-4.85,-1.52,.95);ink(c,'B',4.85,-1.52,.95);
  },c=>{ink(c,'TTP223',0,-3,1.36);});
  for(const x of [-4.85,4.85])for(const z of [-3.13,-4.35])g.add(rbox(1.4,.14,.94,.06,M.tin,x,y+.07,z,1));
  const rear=new T.Group();rear.position.y=1.2;rear.rotation.x=Math.PI;g.add(rear);
  gull(rear,0,0,-3.44,3,1.7,3,.95,['223']).scale.y=.72;
  passives(rear,0,[[-4,-4.7,'102',half],[4,-4.7,null,half],[0,.2]]);
  const led=indicator(g,0,y,-3.74),hit=grip(11,2,11,0,y+.44,4.65);
  g.add(hit);
  return {pins,hull,control:{kind:'press',mesh:hit},update(s){led(s.lit && s.on);}};
}
