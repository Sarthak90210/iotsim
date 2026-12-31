import * as T from 'three';
import { M, mat, plastic, clear, box, rbox, cyl, lathe, slab, roundRect, label, ink, live, grip } from './kit.js';
import { legend, screw } from './assembly.js';

function readout(g,w,d,x,y,z,glow) {
  g.add(slab(roundRect(w+6,d+6,2.7),1.52,M.black,x,y,z,.62,6),slab(roundRect(w+1,d+1,1),.42,M.hole,x,y+1.4,z,.14,5));
  const screen=live(label(w,d,x,y+1.85,z,16,()=>{}));
  const m=screen.material, c=m.map.image.getContext('2d');
  m.roughness=.56;
  if(glow){m.emissiveMap=m.map;m.emissive.set('#fff');m.emissiveIntensity=.55;}
  g.add(screen,rbox(w+.2,.44,d+.2,.18,clear('#e6f3ef',.075),x,y+2.11,z,2));
  let last;
  return (text,unit='',beep=false)=>{
    const key=JSON.stringify([text,unit,beep]); if(last===key)return;
    last=key;
    c.fillStyle=glow?'#09161b':'#a6b59b'; c.fillRect(0,0,w,d);
    c.fillStyle=glow?'#80f7dc':'#172522'; c.textBaseline='middle';c.textAlign='right';
    c.font='600 '+(d*.71)+'px monospace';
    c.fillText(text,w-(unit?11:2),d*.54,w-(unit?13:4));
    c.font='600 '+(d*.205)+'px sans-serif';
    c.fillText(unit,w-1.6,d*.7,9);
    if(beep)c.fillText(')))',w-2,d*.26);
    m.map.needsUpdate=true;
  };
}
function jack(g,name,x,y,z,red) {
  const rim=red?mat('#ca2f24',.42):M.black;
  g.add(lathe([[6.1,0],[6,1.05],[5.5,1.53],[4.2,1.53],[3.8,1.2],[3.8,0]],rim,x,y,z),
    cyl(3.86,.23,M.hole,x,y+.12,z),lathe([[2.72,.2],[2.72,.97],[2.3,1.05],[1.95,.9],[1.95,.2]],M.brass,x,y,z));
  return {name,label:name,at:[x,y+1.4,z],fit:'post',probe:3.8};
}
function bottom(g,x,z) {
  const b=new T.Group(); b.rotation.x=Math.PI; g.add(b);
  for(const sx of [-x,x]) for(const sz of [-z,z]) {
    b.add(cyl(3,.94,M.housing,sx,-.47,sz),cyl(1.9,.2,M.hole,sx*.79,-.93,sz));
    screw(b,sx*.79,-.77,sz,1.53);
  }
  return b;
}
function dial(spec,prop,mesh,show,step=1) {
  const {min=0,max,options,label,unit=''}=spec.params[prop];
  show(spec.props[prop]);
  return {kind:'dial',prop,mesh,show,min,max:max ?? options.length-1,options,step,label,unit};
}
export function meter(g,spec) {
  const yellow=plastic('#f7b71a',.49), rubber=mat('#27292c',.68), face=mat('#383a3b',.55);
  g.add(slab(roundRect(72,137,10),10,yellow,0,1,0,3.2),slab(roundRect(72,137,10),1,M.black,0,10.65,0,.32),
    slab(roundRect(72,137,10),14,yellow,0,11.42,0,3),slab(roundRect(63,127,7),3.2,face,0,23,0,1.1));
  for(const s of [-1,1]) for(const z of [-52,49]) {
    g.add(rbox(6,22,24,2.9,rubber,33.3*s,12.4,z));
    for(let i=-2;i<=2;i++) g.add(rbox(2,15,1.7,.69,M.housing,35.7*s,12.5,z+i*3.4,1));
  }
  const rear=bottom(g,27,57);
  rear.add(slab(roundRect(48,80,3),.24,M.black,0,-1.08,2),slab(roundRect(47,79,2.8),.32,rubber,0,-1,2),
    slab(roundRect(38,55,2.4),.5,M.housing,0,-.86,0),legend(32,5,0,-.32,2,'9V   •   6F22',2.8));
  for(const z of [-30,35])screw(rear,0,-.54,z,1.66);
  const show=readout(g,52,20,0,26.18,-43,false);
  g.add(legend(55,5,0,26.24,-26.8,'DIGITAL MULTIMETER',2.45),legend(45,4,0,26.24,36,'500 mA   FUSED',1.95,'#f7c146'));
  const z=6, opts=spec.params.mode.options;
  g.add(cyl(22.4,.7,rubber,0,26.5,z,22,64),cyl(20.2,.8,M.hole,0,26.96,z,20.2,64));
  const faceplate=label(61,56,0,26.91,z,22,c=>{
    c.translate(30.5,28);
    for(let i=0;i<5;i++){
      const a=(i-2)*Math.PI/4;
      ink(c,['OFF','V⎓','mA','Ω',')))'][i],25*Math.sin(a),-25*Math.cos(a),3.56,{color:i===0?'#fbc443':'#eceeea'});
      c.save(); c.rotate(a); c.fillStyle='#ddd'; c.fillRect(-.36,-22.83,.72,2.7); c.restore();
    }
  },{alphaTest:.35}); g.add(faceplate);
  const knob=live(new T.Group());knob.position.set(0,27.3,z);g.add(knob);
  knob.add(lathe([[19.5,0],[19.5,2.4],[18.9,3.4],[17.7,3.85],[0,3.85]],M.housing,0,0,0,72),
    slab(roundRect(10,34,4.5),8,M.black,0,3.4,0,1.5),slab([[-2,-10],[0,-15],[2,-10]],.16,yellow,0,11.4,0));
  for(let i=0;i<56;i++){
    const a=i*Math.PI/28;
    knob.add(box(.83,2.64,.73,rubber,19.51*Math.sin(a),1.54,19.51*Math.cos(a)).rotateY(a));
  }
  for(let i=-3;i<=3;i++)knob.add(rbox(7,.62,.8,.28,rubber,0,11.39,i*2.5,1));
  const turn=mode=>{knob.rotation.y=(2-opts.indexOf(mode))*Math.PI/4;};
  const hit=grip(38,13,38,0,33,z);g.add(hit);
  const pins=['COM','V','A'].map((n,i)=>{
    const x=[0,19,-19][i];
    g.add(legend(16,5,x,26.23,42,['COM','V Ω','mA'][i],3.2));
    return jack(g,n,x,26.2,52,i!==0);
  });
  show('');
  return {pins,controls:[dial(spec,'mode',hit,turn)],hull:[[72,26.2,137,0,13.1,0],[40,13,40,0,32.7,z],[58,2.4,26,0,27.4,-43]],
    update(s) {
      const mode=s.mode ?? spec.props.mode;
      turn(mode);
      if(mode==='Off')show(''); else show(s.text ?? '',s.unit ?? '',s.beep);
    }
  };
}

export function funcgen(g,spec) {
  const body=mat('#cacaca',.44,.26),rubber=mat('#363d43',.62),blue=plastic('#246192');
  g.add(slab(roundRect(112,76,6.5),9,body,0,1,0,2.68),slab(roundRect(111.8,75.8,6.43),1.9,rubber,0,9.18,0,.43),
    slab(roundRect(112,76,6.5),12,body,0,10.35,0,2.15),slab(roundRect(106,70,4.54),1.12,M.housing,0,21.86,0,.49));
  const rear=bottom(g,47,29);
  for(let i=-8;i<=8;i++){
    rear.add(slab(roundRect(1.9,20,.92),.22,M.hole,i*3.65,-1.14,11,0,4));
    for(const s of [-1,1])g.add(rbox(.39,4.64,1.69,.16,M.hole,s*55.91,16,i*3.33,1));
  }
  rear.add(legend(50,8,0,-.94,-15,'50 Ω    •    100 kHz',3.8));
  const screen=readout(g,58,16,-17,22.94,-18,true);
  g.add(legend(30,4,31,23,-29,'FUNCTION GEN',2.76),legend(28,4,31,23,-5.6,'WAVEFORM',2.26));
  const optics=label(28,6,31,23.05,-10.6,28,c=>{
    c.strokeStyle='#7fcce8';c.lineWidth=.4;
    for(let i=0;i<3;i++){
      c.beginPath();
      for(let n=0;n<=48;n++){
        const t=n/48, s=[Math.sin(t*2*Math.PI),n<24?1:-1,4*Math.abs(t-.5)-1][i];
        c.lineTo(i*10+t*8,3-s*1.76);
      }
      c.stroke();
    }
  },{alphaTest:.33});g.add(optics);
  const controls=[];
  function knob(x,z,key,step) {
    const rotor=live(new T.Group()),hit=grip(15,12,15,x,28,z);
    rotor.position.set(x,23,z);g.add(rotor,hit);
    g.add(cyl(8,.4,rubber,x,23,z,8,40));
    rotor.add(lathe([[7.18,.3],[7.18,1.45],[6.7,1.95],[6.7,9.5],[6.22,10.06],[0,10.06]],M.black,0,0,0,44),
      cyl(5.68,.42,body,0,10.15,0,5.48),rbox(.79,.43,3.66,.1,blue,0,10.27,-4.41,1));
    for(let i=0;i<36;i++){
      const a=i*Math.PI/18;
      rotor.add(box(.56,6.8,.67,rubber,6.72*Math.sin(a),5.69,6.72*Math.cos(a)).rotateY(a));
    }
    const {options,min,max}=spec.params[key];
    controls.push(dial(spec,key,hit,v=>{
      const f=options ? options.indexOf(v)/(options.length-1) : (v-min)/(max-min);
      rotor.rotation.y=(.5-f)*(options?1.72:4.83);
    },step));
  }
  for(const [x,key,name,step] of [[-39,'hertz','Hz',10],[-18,'volts','V p-p',.1],[3,'offset','OFFSET',.1]]){
    knob(x,10,key,step);g.add(legend(19,5,x,23,21,name,2.4));
  }
  knob(31,-20,'shape',1);
  const cap=live(rbox(13,3.6,7,1.68,blue,-39,24.62,29)), button=grip(14,5,8,-39,25,29);
  g.add(cap,button,legend(23,4,-18,23,29,'OUTPUT',2.5));
  const flip=on=>{cap.position.y=on?23.81:24.61;};flip(spec.props.on);
  controls.push({kind:'switch',mesh:button,prop:'on',label:'Output',show:flip});
  const pins=['OUT','GND'].map((name,i)=>{
    const x=22+i*19;g.add(legend(18,4,x,23,23,i?'GND':'OUT  50Ω',2.48));
    return jack(g,name,x,23,12,!i);
  });
  screen('');
  return {pins,controls,hull:[[112,23,76,0,11.5,0],[58,10.5,16,-18,28.25,10],[16,10.5,16,31,28.25,-20],[64,2.4,22,-17,24.2,-18]],
    update(s){flip(s.on);screen(s.on?s.text ?? '':'');}};
}
