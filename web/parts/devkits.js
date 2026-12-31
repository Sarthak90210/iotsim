// Development boards with 2.54 mm headers. Both port shells face the nearest edge.
import * as T from 'three';
import { M, mat, box, rbox, cyl, slab, roundRect, label, ink, smd, header, joint, live } from './kit.js';
import { chip0603, materials, tactSwitch } from './boards.js';
import { laminate, fan, half, indicator, legend } from './assembly.js';

function typeC(x,y,z,front) {
  const g=new T.Group(); g.position.set(x,y,z); if (front) g.rotation.y=Math.PI;
  const shell=roundRect(9.05,3.32,1.61);
  shell.holes.push(new T.Path(roundRect(8.35,2.69,1.33).getPoints(9).reverse()));
  g.add(slab(shell,7.32,M.steel,0,1.68,-3.66,.08,8).rotateX(half),
    slab(roundRect(8.4,2.78,1.36),1.24,M.black,0,1.68,2.32,.08,8).rotateX(half),
    rbox(6.58,.65,5.42,.21,M.epoxy,0,1.68,-.01,2));
  for (let i=0;i<12;i++) {
    const u=(i-5.5)*.5;
    for (const d of [-1,1]) g.add(box(.21,.06,3.78,M.gold,u,1.68+d*.326,-.55));
    g.add(box(.27,.24,1.12,M.tin,u,.16,3.94),box(.32,.12,.84,M.solder,u,.06,4.33));
  }
  for (const d of [-1,1]) {
    g.add(rbox(.93,.048,1.78,.023,M.hole,1.84*d,3.35,1.63,1),
      rbox(.78,.074,1.55,.034,M.tin,1.84*d,3.39,1.76,1));
    for (const k of [-1,1])g.add(box(.38,1.7,1.14,M.steel,d*4.27,.85,k*2.32),
      rbox(1.18,.25,1.6,.1,M.solder,d*4.36,.125,k*2.32,1));
  }
  g.add(box(.064,.04,7,M.housing,0,3.34,0));
  return g;
}

function board(g,spec,w,d,span,color,draw) {
  const down=spec.pose.y>0,base=down?2.5:1.32,names=spec.catalog.pins,n=names.length/2;
  const pads=names.map((_,i)=>[i<n?-span/2:span/2,(i%n-(n-1)/2)*2.54,.47]);
  const silk=(c,back)=>{
    fan(c,pads,0,0,back?'#ffffff18':'#ffffff21',.48);
    if(back)c.scale(-1,1);
    names.forEach((name,i)=>{
      const [x,z]=pads[i], short=name.replace(/_2$/,'').replace(/^GND\d?$/,'G');
      ink(c,short,(back?-1:1)*(x-Math.sign(x)*2.03),z,w>20?1.04:.86,{turn:-half});
    });
    draw(c,back);
  };
  const y=laminate(g,{w,d,pads,base,color,top:c=>silk(c,false),back:c=>silk(c,true)});
  for(const x of [-span/2,span/2])g.add(header(n,x,down?0:y,pads[0][1],down?{up:4.9,down:5.5}:{up:8.45,down:2.5}));
  const pins=pads.map(([x,z],i)=>{
    const name=names[i];
    g.add(down?joint(x,y,z):joint(x,base,z).rotateX(Math.PI));
    return {name,label:/^\d+$/.test(name)?'GPIO'+name:name,at:[x,y+(down ? .9 : 2.55),z],fit:down?'joint':'male',probe:down?1.2:5.5};
  });
  const hull=[[w,y,d,0,y/2,0]];
  if(!down)for(const x of [-span/2,span/2])hull.push([2.54,8.7,n*2.54,x,y+4.35,0]);
  return {pins,hull,controls:[],legs:true,y};
}

function buttons(g,v,x,z,bootPin,scale=1) {
  const S=materials();
  for(const sign of [-1,1]) {
    const name=sign<0?'EN':'BOOT';
    g.add(tactSwitch(x*sign,v.y,z,S,S.black,scale,v.controls,name));
    v.controls.at(-1).label=sign<0?'RST resets the board':'BOOT pulls GPIO'+bootPin+' low';
  }
}

function components(g,y,list) {
  for(const [x,z,text,a=0,k=1] of list) {
    const o=chip0603(x,y,z,a,text?'r':'c',materials(),k);
    if(text)o.add(legend(1,.68,0,.46,0,text,.45));
    g.add(o);
  }
}

function wroom(g,y) {
  const b=new T.Group(); b.position.set(0,y,-19.8); g.add(b);
  const green=mat('#11372c',.48), steel=mat('#c0c1bc',.36,.88);
  b.add(slab(roundRect(18,25.5,.54),.82,green,0,.08,0,.04,6),
    rbox(16.75,.42,17.13,.17,M.tin,0,1.11,3.36,2),
    rbox(16.5,2.24,16.8,.52,steel,0,2.16,3.36,3));
  const aerial=label(17.9,6.65,0,.93,-9.29,55,c=>{
    c.fillStyle='#12372f';c.fillRect(0,0,18,6.65);
    c.strokeStyle='#aeaa68';c.lineWidth=.57;c.lineJoin='round';c.beginPath();
    [[1.3,6.65],[1.3,.72],[5.7,.72],[5.7,4.76],[7.8,4.76],[7.8,.72],[10.2,.72],[10.2,4.76],[12.6,4.76],[12.6,.72],[16.9,.72],[16.9,3.75]].forEach(([x,z])=>c.lineTo(x,z));
    c.moveTo(3.5,6.65);c.lineTo(3.5,.72);c.stroke();
    for(let i=0;i<15;i++){c.fillStyle='#c8b96c';c.beginPath();c.arc(5.6+i*.77,6.17,.16,0,7);c.fill();}
  });
  b.add(aerial,label(15.34,15.5,0,3.29,3.36,52,c=>{
    const text=(t,z,size)=>ink(c,t,7.67,z,size,{color:'#505454',weight:500});
    text('ESP32-S3',3.25,2.15); text('WROOM-1',5.53,1.76);text('2.4 GHz   •   Wi-Fi',8.28,1.21);
    text('802.11 b / g / n',10.2,1.1);text('3V3      40 MHz',13.22,1.05);
  },{alphaTest:.28}));
  for (const x of [-7.25,7.25])for (const z of [-3.59,10.25])b.add(cyl(.39,.058,M.tin,x,3.29,z,.31,16));
  for(let face=0;face<3;face++){
    const bank=new T.Group();bank.rotation.y=[half,-half,0][face];b.add(bank);
    const n=face===2?12:14;
    for(let i=0;i<n;i++){
      const x=(i-(n-1)/2)*1.27+(face===0?-3.59:face===1?3.59:0),z=face===2?12.75:9;
      bank.add(box(.79,.91,.47,M.gold,x,.5,z-.12),box(.83,.14,1.49,M.tin,x,.07,z+.18),
        cyl(.33,.99,M.solder,x,.5,z+.18,.19,8));
    }
  }
}

function pixel(g,x,y,z) {
  const m=mat('#e3dbc8',.29,0,{emissive:'#000',emissiveIntensity:0,clearcoat:.65});
  g.add(rbox(5,1.65,5,.29,M.nylon,x,y+.89,z,2),cyl(2.14,.16,M.steel,x,y+1.68,z,2.13,36),
    live(cyl(1.98,.23,m,x,y+1.74,z,1.88,40)));
  for(const sx of [-1,1])for(const sz of [-1,1])g.add(box(.91,.4,1.12,M.tin,x+sx*2.43,y+.2,z+sz*1.46));
  return rgb=>{
    const [red,green,blue]=rgb || [0,0,0], peak=Math.max(red,green,blue);
    m.emissive.setRGB(red/255,green/255,blue/255,T.SRGBColorSpace);
    m.color.set('#e3dbc8').multiplyScalar(1-.91*peak/255);
    m.emissiveIntensity=peak ? 1.9 : 0;
  };
}

export function esp32s3(g,spec) {
  const v=board(g,spec,27.94,62,25.4,'#151a20',(c,back)=>{
    if(back){
      ink(c,'ESP32-S3',0,-5,2.95);ink(c,'DevKitC-1',0,-1.47,2.13);
      ink(c,'USB-UART      USB',0,27.61,1.36);
    }else{
      for(const [text,x,z] of [['RST',-6.5,16.3],['BOOT',6.5,16.3],['UART',-5.38,22.63],['USB',5.38,22.63],
          ['RGB',6,-4.46],['PWR',-7.5,-4.46]])ink(c,text,x,z,1.18);
    }
  });
  const {y}=v;
  wroom(g,y);
  g.add(typeC(-5.38,y,28.54,true),typeC(5.38,y,28.54,true),
    smd.sot223(-5.45,y,7.6,0,['1117','3V3']),smd.sot23(-1.79,y,-1.84,0,'Y1'),smd.sot23(-1.79,y,1.04,0,'Y1'),
    smd.qfn(5.26,y,8.75,Math.PI/4,5,7,['CP2102','USB']));
  buttons(g,v,6.5,19.29,0);
  components(g,y,[[-7.45,.55,'102'],[-7.52,2.38],[1.26,3.55,'102'],[4.94,3.49],[8.48,3.44,'103'],
    [1.24,13,'103'],[4.66,13],[8.3,13],[-7.54,13],[-4.3,13],[-1.3,13,'103'],[-1.3,15.5,'103'],
    [1.21,18.25,null,half],[-1.21,18.25,'103',half],[-1,21.28],[1.25,21.28]]);
  const power=indicator(g,-7.46,y,-1.8), rgb=pixel(g,5.52,y,-.83);
  v.hull.push([18.8,3.4,25.6,0,y+1.7,-19.8],[19.97,2.36,25,0,y+1.18,8.5],[20,3.54,8,0,y+1.77,28.5]);
  return {...v,update(s){power(!s.off);rgb(s.off?null:s.rgb);}};
}

function c3Package(g,y,z) {
  g.add(rbox(5,.89,5,.14,M.epoxy,0,y+.5,z,2),cyl(.24,.026,M.hole,-1.88,y+.945,z-1.85,.22,16),
    legend(4.6,1.4,0,y+.96,z-.65,'ESP32-C3',.8,'#b7b5ab'),
    legend(4.3,.91,0,y+.96,z+.61,'FH4',.66,'#acaaa3'));
  for(let i=0;i<4;i++){
    const edge=new T.Group();edge.position.set(0,y,z);edge.rotation.y=i*half;g.add(edge);
    for(let j=0;j<8;j++){
      const x=(j-3.5)*.5;
      edge.add(box(.28,.09,.8,M.solder,x,.045,2.44),box(.24,.2,.45,M.tin,x,.132,2.32));
    }
  }
}

export function esp32c3(g,spec) {
  const v=board(g,spec,18,22.52,15.24,'#11171d',(c,back)=>{
    if(back){
      ink(c,'ESP32-C3',0,-2.06,1.74);ink(c,'SuperMini',0,.16,1.3);
      ink(c,'GPIO 8     LED',0,5.33,.99);
    }else{
      ink(c,'RST',-2.9,-.29,.8);ink(c,'BOOT',2.9,-.29,.8);
      ink(c,'8',3.77,8.58,.88);ink(c,'P',-3.77,8.58,.88);
      c.strokeStyle='#917e49'; c.lineWidth=.26; c.beginPath();
      c.moveTo(-.48,5.31);c.lineTo(-.48,6.68);c.lineTo(-1.32,7.52);c.lineTo(-1.32,9.65);c.stroke();
    }
  });
  const {y}=v;
  g.add(typeC(0,y,-8.61,false));
  buttons(g,v,2.9,-2.08,9,.70);
  c3Package(g,y,3.14);
  // Four-terminal crystal with a crimped cap, opposite the LDO.
  const ldo=smd.sot23(-4.1,y,2.88,half,'662K'); ldo.scale.setScalar(.82);
  g.add(ldo,
    rbox(2,.42,3.2,.17,M.black,3.98,y+.28,2.93,2),
    rbox(1.92,.24,3.1,.11,M.tin,3.98,y+.57,2.93,2),
    rbox(1.66,.31,2.78,.15,M.steel,3.98,y+.79,2.93,2),
    legend(2.31,1.19,3.98,y+.96,2.93,'40.0',.67,'#57544e',half));
  for(const sign of [-1,1])for(const end of [-1,1])g.add(box(.75,.19,.79,M.solder,3.98+sign*.72,y+.096,2.93+end*1.28));
  components(g,y,[[0,-2.3,null,half,.79],[-3.96,.82,null,0,.7],[-3.97,5.03,null,0,.78],
    [3.97,.62,'101',0,.64],[3.97,5.31,null,0,.78],[-3.75,6.28,'102',0,.8],[3.75,6.39,'102',0,.8],
    [-1.52,6.64,null,0,.71],[.4,6.64,null,0,.69],[1.67,7.92,null,half,.77],[-.34,8.09,'0',0,.61]]);
  const power=indicator(g,-3.75,y,7.28), blue=indicator(g,3.75,y,7.38,'#0748ff');
  const oxide=mat('#bd3026',.32), z=9.75;
  g.add(rbox(3.24,1.09,1.67,.17,oxide,0,y+.62,z,3),
    box(.17,.02,.97,M.nylon,-.64,y+1.172,z));
  for(const s of [-1,1])g.add(rbox(.51,1.18,1.75,.12,M.tin,1.42*s,y+.64,z,2),
    rbox(.92,.23,1.91,.09,M.solder,1.48*s,y+.115,z,1));
  v.hull.push([9.38,3.52,7.5,0,y+1.76,-8.61],[10.8,1.87,3.28,0,y+.935,-2.08],[10.5,1.26,10.4,0,y+.63,5.24]);
  return {...v,update(s){power(!s.off);blue(!s.off && s.led);}};
}
