import * as T from 'three';
import { M, mat, plastic, box, rbox, cyl, lathe, slab, roundRect, header, joint, ink, live, grip, smd, pinRow, label, tracks, tube, drill } from './kit.js';
import { half, row, corners, laminate, fan, indicator, rightAngle, passives, gull, legend, screw } from './assembly.js';

export function rtc(g,spec) {
  const names=spec.catalog.pins, pads=row(6,-17.5), extra=row(4,17.5), base=5.7;
  const y=laminate(g,{w:22,d:38,base,pads:pads.concat(extra),holes:corners(8.9,14.2,1.32),color:'#153d8b',
    top(c){
      fan(c,pads,0,-3,'#2153a7'); fan(c,extra,0,6,'#2153a7');
      for(const [list,z] of [[pads,-15.12],[extra,15.48]]) list.forEach(([x],i)=>ink(c,names[i],x,z,.98));
      ink(c,'ZS-042',-4,6.5,1.9); ink(c,'DS3231',-4,8.5,1.24); ink(c,'POWER',-4,13.45,1.1);
      for(let i=0;i<3;i++) ink(c,'A'+i,-8.8,-3.8+i*2.6,1);
    },
    back(c){fan(c,pads,0,2,'#2451a0');fan(c,extra,0,-4,'#2451a0');c.scale(-1,1);ink(c,'3V   BACKUP',0,13.75,1.16);}
  });
  const pins=rightAngle(g,names,pads,y,-1);
  g.add(smd.soic(0,y,-4.8,0,8,7.5,10.3,['DS3231','SN']),smd.diode(5.8,y,11.5,0,'4148'));
  gull(g,4.8,y,5.04,4,3.9,4.9,1.27,['24C32']);
  passives(g,y,[[-6,-11.64,'472'],[-3,-11.64,'472'],[0,-11.64,'472'],[3,-11.64,'472'],[6,-11.64],[8,-6,null,half],[8,-2,'103',half],[-4,2.2,'201'],[-4,4,'102'],[0,11,'201',half]]);
  for(let i=0;i<3;i++) for(const x of [-7.35,-6.3]) g.add(rbox(.86,.17,1.55,.08,M.tin,x,y+.08,-3.8+i*2.6,1));
  const power=indicator(g,-4,y,11.5);
  // Negative spring under the coin and stamped positive retaining clip.
  const holder=new T.Group(); holder.position.y=base; holder.rotation.x=Math.PI; g.add(holder);
  holder.add(cyl(10.9,1.13,M.black,0,.565,0,10.9,64),lathe([[10.88,1],[10.88,3.92],[10.65,4.2],[10.2,4.2],[10.2,1]],M.housing,0,0,0,64),
    rbox(4,.27,15,.12,M.tin,0,1.28,0));
  if(spec.props.battery) holder.add(lathe([[0,1.35],[9.5,1.35],[9.95,1.7],[9.95,4.06],[9.78,4.38],[9.26,4.47],[8.92,4.32],[8.65,4.47],[0,4.47]],M.steel,0,0,0,72),
    legend(14,3,0,4.49,-2.7,'CR2032',2.2,'#54575c'),legend(10,2,0,4.49,.24,'LITHIUM  3V',1.29,'#52585d'),legend(4,4,0,4.49,3.65,'+',3,'#424549'));
  for(const s of [-1,1]) holder.add(rbox(4.4,.4,5,.18,M.tin,0,4.74,s*9.7),rbox(4.35,4.85,.43,.16,M.tin,0,2.5,s*11.91),box(5,.28,2.8,M.solder,0,.14,s*12.4));
  return {pins,hull:[[22,y,38,0,y/2,0],[16,3,29,0,y+1.5,0],[16,3,9,0,y+1.65,-22]],update(s){power(s.lit);}};
}

export function matrix(g,spec) {
  const names=spec.catalog.pins, input=row(5,-23.4), output=row(5,23.4), sockets=[...row(8,-6.58),...row(8,16.28)];
  const pads=input.concat(output,sockets);
  const y=laminate(g,{w:32,d:50,pads,holes:corners(13.6,22.55,1.48),color:'#124c8d',
    top(c) {
      fan(c,pads,0,-5,'#2163ae');
      names.forEach((n,i)=>ink(c,n.replace('2',''),pads[i][0],i<5?-20.82:21.55,.94));
      ink(c,'IN',-9,-21,1.4); ink(c,'OUT',-9,21.75,1.26);
    },
    back(c){fan(c,pads,0,1,'#2361a6',.64);c.scale(-1,1);ink(c,'MAX7219',0,4,2.5);ink(c,'8 × 8     •     1088AS',0,7,1.38);}
  });
  const pins=rightAngle(g,names.slice(0,5),input,y,-1).concat(rightAngle(g,names.slice(5),output,y));
  gull(g,0,y,-15.8,12,7.5,15.7,1.27,['MAX7219','CWG'],false,half);
  passives(g,y,[[-11,-17.5,'103',half,2],[11,-17.5,null,half,2]]);
  g.add(smd.tantalum(-13.4,y,-14,half,['106','16V']));
  for(const z of [-6.58,16.28]) g.add(rbox(20.32,5,2.54,.2,M.housing,0,y+2.5,z));
  for(const [x,z] of sockets) g.add(joint(x,y-1.6,z).rotateX(Math.PI),box(.52,1.5,.52,M.tin,x,y+5.5,z));
  const h=y+6;
  g.add(rbox(32,7.5,32,.44,M.white,0,h+3.75,4.85),slab(roundRect(31.95,31.95,.52),.48,M.black,0,h+7.44,4.85,.09),
    legend(16,3,0,h+4.5,20.87,'1088AS',2.2,'#48474a').rotateX(half));
  const lens=mat('#a49e98',.35), red=mat('#b91005',.33,0,{emissive:'#ff1c09',emissiveIntensity:0});
  const dots=live(new T.InstancedMesh(new T.CylinderGeometry(1.51,1.53,.14,24),red,64));
  const spots=[];
  for(let i=0;i<64;i++){
    const x=((i%8)-3.5)*4,z=((i>>3)-3.5)*4+4.85;
    g.add(lathe([[1.62,0],[1.59,.09],[1.49,.14],[0,.14]],lens,x,h+7.91,z,24));
    spots.push(new T.Matrix4().makeTranslation(x,h+8,z));
  }
  dots.count=0; dots.frustumCulled=false; g.add(dots);
  return {pins,hull:[[32,y,50,0,y/2,0],[32,14.1,32,0,y+7,4.85],[30,3,10,0,y+1.5,-16],...[1,-1].map(s=>[13,3,10,0,y+1.62,s*28])],
    update(s) {
      const brightness=s.bright || 0;
      dots.count=0;
      if(brightness) spots.forEach((m,i)=>{ if(s.rows?.[i>>3] & (128>>(i%8))) dots.setMatrixAt(dots.count++,m); });
      red.emissiveIntensity=brightness*2.1; dots.instanceMatrix.needsUpdate=true;
    }
  };
}

// The HX711 carrier and bar share a low base. The free end carries the pan.
export function loadcell(g,spec) {
  const aluminium=mat('#c5c8ca',.46,.86),base=mat('#373e47',.49,.53);
  g.add(slab(roundRect(98,52,5),3.5,base,0,.9,0,1));
  for(const [x,z] of corners(43,20))g.add(cyl(3.6,1,M.black,x,.5,z),cyl(2.56,.23,M.hole,x,4.4,z));
  for(const [x,z] of corners(39,18)){
    const foot=new T.Group();foot.position.set(x,.9,z);foot.rotation.x=Math.PI;g.add(foot);
    screw(foot,0,.14,0,1.72);
  }
  g.add(rbox(22,5.6,12.7,.59,aluminium,-28,7.2,7));
  // Cross-drilled relief and exposed bridge gauges between solid, tapped ends.
  const span=roundRect(34,12.7,.42);
  for(const x of [-5.5,5.5])drill(span,x,0,5.1);
  g.add(slab(span,12.7,aluminium,0,16.35,.65,.23,18).rotateX(half));
  for(const side of [-1,1]){
    const end=roundRect(23,12.7,.34), x=28.5*side;
    for(const dx of [-6,6])drill(end,dx,0,1.94);
    g.add(slab(end,12.7,aluminium,x,10,7,.22));
    for(const dx of [-6,6]) {
      g.add(lathe([[2.35,0],[2.35,.48],[1.94,.54],[1.94,0]],M.steel,x+dx,22.7,7));
      if(side<0)screw(g,x+dx,23.4,7,1.86);
    }
    g.add(rbox(21,.69,10,.34,M.white,0,16.35+side*6.57,7),rbox(17,.31,6,.14,mat('#d0d3c9'),0,16.35+side*6.98,7));
  }
  g.add(legend(14,4,0,23.52,7,'5 kg',2.36,'#343b41'),legend(15,7,28,16,13.38,'↓  5 kg',3.4,'#322f36').rotateX(half));
  const tray=live(new T.Group());tray.position.set(28.5,23.27,7);g.add(tray);
  tray.add(rbox(18,2,9,.4,M.steel,0,1,0),lathe([[0,2],[14,2],[16,2.8],[17.9,4.7],[17.45,5.12],[15.7,3.76],[14,3.4],[0,3.4]],aluminium,0,0,0,72));
  const mass=live(new T.Group()), hit=grip(31,18,31,0,10,0);tray.add(hit,mass);mass.position.y=3.4;
  mass.add(lathe([[0,0],[11,0],[12,.8],[12,12],[11,13],[4,13],[3,14],[3,17],[5,18],[5,20],[4.6,20.4],[0,20.4]],M.brass,0,0,0,56));
  for(let i=0;i<3;i++)mass.add(cyl(12.09,.34,M.gold,0,9+i,0,12.09,56));
  const carrier=new T.Group();carrier.position.set(-17,4.4,-13);g.add(carrier);
  const pads=row(4,-9),bridge=row(6,9),names=spec.catalog.pins;
  const y=laminate(carrier,{w:32,d:21,pads:pads.concat(bridge),holes:corners(13.5,8,1.23),base:2.6,color:'#164f38',
    top(c){
      fan(c,pads.concat(bridge),0,0,'#286a49');
      names.forEach((n,i)=>ink(c,n,pads[i][0],-7.08,.96));
      bridge.forEach(([x],i)=>ink(c,['E+','E−','A−','A+','B−','B+'][i],x,7,.96));
      ink(c,'HX711',-11,-4,1.62);
    }
  });
  for(const [x,z] of corners(13.5,8)){carrier.add(cyl(1.87,2.6,M.brass,x,1.3,z,1.87,6));screw(carrier,x,y+.15,z,1.56);}
  gull(carrier,0,y,0,8,4,9.9,1.27,['HX711']);
  carrier.add(smd.sot23(-9,y,.6,0),smd.tantalum(10,y,0,half));
  passives(carrier,y,[[6,-3,'103'],[6,0],[6,3,'103'],[-6,3,'102'],[-6,-3,null,half],[-10,4]]);
  for(const [i,color] of [mat('#b6251c'),M.black,M.white,mat('#369249')].entries()){
    const x=bridge[i][0]-17;
    g.add(joint(x,y+4.4,-4),tube([[x,y+4.4,-4],[x,11,-5],[x+3,15,-6-i],[x+11,20,-5-i],[0,22,2+i]],.49,color,24,10));
  }
  const pins=rightAngle(carrier,names,pads,y,-1);
  for(const pin of pins){pin.at[0]-=17;pin.at[1]+=4.4;pin.at[2]-=13;}
  const update=s=>{
    const f=s.grams != null?s.grams/5000:(s.value ?? 0);
    tray.position.y=23.27-.24*f;mass.visible=f>0;mass.scale.setScalar(Math.max(.02,Math.cbrt(f)));
  };
  update({});
  return {pins,hull:[[98,4.4,52,0,2.2,0],[80,13,13,0,16.35,7],[34,6.7,23,-17,7.75,-13],[36,6,36,28.5,26,7]],
    control:{kind:'turn',mesh:hit,text:v=>Math.round(v*5000)+' g'},update};
}

export function pca9685(g,spec) {
  const names=spec.catalog.pins, bus=row(6,0).map(([x])=>[-29.45,x,.5]),other=bus.map(([,z])=>[29.45,z,.5]);
  const banks=[4,9.08,6.54].map(z=>row(16,z)),supply=[[-11,-8,.76],[-6,-8,.76]];
  const y=laminate(g,{w:62,d:25.4,pads:bus.concat(other,supply,banks.flat()),holes:corners(28.25,10.1,1.55),color:'#123e84',
    top(c) {
      fan(c,banks[0],3,-4,'#24549b',.36);
      for(const side of [-1,1])bus.forEach(([,z],i)=>ink(c,names[i],25.87*side,z,1.14));
      banks[0].forEach(([x],i)=>ink(c,String(i),x,1.66,1.34));
      ['PWM','V+','GND'].forEach((s,i)=>ink(c,s,-22.56,4+2.54*i,1.08));
      ink(c,'PCA9685',16,-10.72,1.85);ink(c,'16 CH   •   12 BIT',16,-8.61,1.12);
      ink(c,'PWR',23,-10.42,1.14);ink(c,'+',-11,-2.44,1.7);ink(c,'−',-6,-2.44,1.7);
      for(let i=0;i<3;i++)ink(c,'A'+i,13+i*3,-6.3,1.04);
    },
    back(c){
      fan(c,banks[0],3,-4,'#265597',.44);fan(c,bus.concat(other),2,-4,'#204c99');
      c.scale(-1,1);ink(c,'PCA9685    •    16 CHANNEL PWM',-10,-7,1.55);
      banks[0].forEach(([x],i)=>ink(c,String(i),-x,1.7,1.34));
    }
  });
  const pins=[];
  function strip(pads,material,along) {
    g.add(header(pads.length,pads[0][0],y,pads[0][1],{along,body:material,down:2.5}));
    for(const [x,z] of pads) {
      g.add(joint(x,1.2,z).rotateX(Math.PI));
      const name=names[pins.length];
      pins.push({name,label:name,at:[x,y+2.55,z],fit:'male',probe:5.5});
    }
  }
  strip(bus,M.housing,'z');
  const green=plastic('#267a40');
  for(const [x,z] of supply){
    const shell=roundRect(5,9.8,.38);
    shell.holes.push(new T.Path(roundRect(3.84,4.3,.32).getPoints(4).reverse().map(v=>v.add(new T.Vector2(0,-.9)))));
    g.add(slab(shell,8.5,green,x,y+4.9,z-4.25,.13,5).rotateX(half),
      cyl(2.04,.16,M.hole,x,y+9.78,z),joint(x,1.2,z).rotateX(Math.PI),
      box(3.94,4.4,.22,M.hole,x,y+4,z+.67),
      box(3.74,.36,4.6,M.brass,x,y+2.18,z-1.64),box(3.74,1.18,4.6,M.brass,x,y+5.48,z-1.64));
    for(const dx of [-1.69,1.69])g.add(box(.39,3.36,4.6,M.brass,x+dx,y+3.79,z-1.64));
    screw(g,x,y+9.95,z,1.82);
    const name=names[pins.length];pins.push({name,label:name,at:[x,y+4,-12.5],dir:[0,0,-1],fit:'screw',probe:4});
  }
  banks.forEach((pads,i)=>strip(pads,[mat('#efb524'),M.housing,mat('#bd2829')][i],'x'));
  gull(g,3,y,-5.58,14,4.4,9.7,.65,['PCA9685','PW'],false,half);
  g.add(smd.sot23(22,y,-4,0),smd.diode(-18.8,y,-2,half),
    lathe([[0,0],[3.7,0],[4,.4],[4,1.7],[3.79,2],[4,2.3],[4,10.6],[3.77,11],[0,11]],plastic('#1a1c23'),-18,y,-8.07),
    cyl(3.55,.14,M.tin,-18,y+11,-8.07),legend(6,2,-18,y+11.1,-8.07,'1000µ',1.31,'#35373c'));
  passives(g,y,[[-2,-1.17],[-2,-10],[-5,.18,'103'],[9,-3,'103',half],[9,-8,'103',half],[21,-.7,'102']]);
  for(let i=0;i<3;i++)for(const z of [-4.56,-3.16])g.add(rbox(1.83,.2,1.17,.08,parseInt(spec.props.address,16)&(1<<i)?M.solder:M.gold,13+i*3,y+.11,z,1));
  const led=indicator(g,23,y,-8,'#39df69');
  return {pins,hull:[[62,y,25.4,0,y/2,0],[41,8.7,7.62,0,y+4.35,6.54],[18.5,11,9,-13,y+5.5,-8],[3,8.7,15.3,-29.45,y+4.35,0],[30,2,11,9,y+1,-5]],update(s){led(s.on);}};
}

export function rfid(g,spec) {
  const pads=row(8,-27.24),names=spec.catalog.pins;
  function antenna(c) {
    for(let turn=0;turn<5;turn++){
      c.beginPath(); c.roundRect(-19.5+turn,1+turn,39-2*turn,26-2*turn,3.48-.46*turn);
      c.lineWidth=.56;c.strokeStyle='#448bbd';c.stroke();
    }
    tracks(c,'#448bbd',.39,[[[-4,5],[-4,-2],[-1,-5]],[[4,1],[4,-2],[2,-4]]]);
  }
  const y=laminate(g,{w:40.5,d:59.5,pads,holes:[[-17.2,-26,1.55],[17.2,-26,1.55],[-17.2,-3,1.55],[17.2,-3,1.55]],color:'#135b9e',
    top(c) {
      antenna(c);fan(c,pads,0,-11,'#2a75b4');
      names.forEach((n,i)=>ink(c,n,pads[i][0],-23.27,1.22,{turn:-half}));
      ink(c,'RFID-RC522',0,11.6,3); ink(c,'13.56 MHz',0,16,1.88);
      ink(c,'3.3V',-14,-8,1.4); ink(c,'LED',15,-13,1.2);
    },
    back(c) {antenna(c);fan(c,pads,0,-10,'#2e78b7');c.scale(-1,1);ink(c,'MFRC522',0,-7,2.8);ink(c,'SPI   •   3.3V',0,-3.54,1.5);}
  });
  const pins=pinRow(g,names.map(n=>[n,n]),pads[0][1],y);
  const chip=new T.Group(); chip.position.set(0,y,-12); chip.rotation.y=Math.PI/4; g.add(chip);
  chip.add(rbox(5,.86,5,.11,M.epoxy,0,.52,0),cyl(.21,.03,M.hole,-1.91,.95,-1.91),
    legend(4,1,0,.97,-.48,'RC522',.89,'#adb1ab'),legend(3,1,0,.97,.63,'01',.78,'#adb1ab'));
  for(let i=0;i<4;i++) {
    const side=new T.Group();side.rotation.y=i*half;chip.add(side);
    for(let j=0;j<8;j++)side.add(rbox(.78,.21,.28,.06,M.solder,2.44,.11,(j-3.5)*.5,1));
  }
  g.add(slab(roundRect(4.7,10.38,2.28),3.5,M.tin,-11,y,-15,.29,10),
    legend(9,3,-11,y+3.53,-15,'27.120',1.36,'#474749',half));
  passives(g,y,[[-6,-12],[-6,-14,'102'],[-6,-16],[-6,-18,'103'],[6,-15],[6,-12,'103'],[6,-10],
    [10,-16,'102'],[10,-13],[10,-10,'103'],[14,-16,'102'],[14,-10],[0,-19],[3,-19,'103'],
    ...[-10,-7,-4,4,7,10].flatMap(x=>[[x,-5,null,half],[x,-1.86,'102']])]);
  const led=indicator(g,15,y,-18);
  const card=live(new T.Group()),hit=grip(84,2,53,0,.42,0);
  card.add(slab(roundRect(85.6,53.98,3.18),.8,M.white,0,0,0,.16),hit,
    label(78,43,0,.815,0,12,c=>{
      c.fillStyle='#244462';c.fillRect(0,36,78,1.5);
      ink(c,'ACCESS',1,5,4.6,{align:'left',color:'#234665'});
      for(let i=0;i<4;i++){
        c.beginPath();c.arc(63,21,4+i*2.8,-.74,.74);
        c.strokeStyle='#335675';c.lineCap='round';c.lineWidth=1.29;c.stroke();
      }
    },{alphaTest:.3}));
  function update(s){
    led(s.lit);
    card.position.set(s.near?0:69,s.near?7.4:.1,s.near?15:6);
    card.rotation.y=s.near?0:-.12;
  }
  g.add(card);update({});
  return {pins,hull:[[40.5,y,59.5,0,y/2,0],[21,8.7,2.6,0,y+4.35,-27.24],[31,3.65,17,0,y+1.82,-11]],control:{kind:'press',mesh:hit,mover:card},update};
}
