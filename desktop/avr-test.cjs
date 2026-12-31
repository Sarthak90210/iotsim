const assert=require('node:assert/strict');
module.exports=async(page,reopen)=>{
  const source=`void setup(){
    Serial.begin(9600);
    pinMode(13,OUTPUT);
    pinMode(12,OUTPUT);digitalWrite(12,HIGH);
    pinMode(4,INPUT_PULLUP);
    digitalWrite(13,digitalRead(4));
    // Hardware Timer1 Fast PWM mode 14 on D9: 16MHz/8 = 2MHz, ICR1=39999 => 50 Hz servo signal.
    pinMode(9,OUTPUT);
    TCCR1A=_BV(COM1A1)|_BV(WGM11);
    TCCR1B=_BV(WGM13)|_BV(WGM12)|_BV(CS11);
    ICR1=39999;
    OCR1A=2000; // 1.0 ms (5.0% duty)
    Serial.println("BOOT328");
  }
  void loop(){
    if(Serial.available()){
      int ch=Serial.read();
      if(ch=='X'){digitalWrite(13,LOW);digitalWrite(12,LOW);Serial.println(ch);}
      else if(ch=='S'){OCR1A=4000;Serial.println("SERVO2MS");}
    }
  }`;
  try {
    if(!reopen){
      await page.evaluate(()=>{
        lab.bench.add('uno');lab.bench.add('nano');
        lab.bench.add('resistor');lab.bench.add('led');
        lab.bench.add('servo');
        lab.bench.connect('uno1.D12','resistor1.1');
        lab.bench.connect('resistor1.2','led1.A');
        lab.bench.connect('led1.K','uno1.GND');
        lab.bench.connect('uno1.5V','servo1.V+');
        lab.bench.connect('uno1.GND','servo1.GND');
        lab.bench.connect('uno1.D9','servo1.SIG');
      });
      for(const id of ['uno1','nano1']){
        await page.evaluate(id=>lab.bench.select(id),id);
        await page.locator('#inspector label.set:has-text("Run Arduino firmware") input').check();
        await page.evaluate(id=>lab.bench.select(id),id);
        await page.waitForFunction(id=>!!lab.data.code[id],id);
        await page.evaluate(({id,source})=>{
          const m=monaco.editor.getEditors()[0].getModel();
          m.setValue(source);
          if(lab.data.code[id].source!==source)throw Error('wrong editor');
          document.getElementById('build').click();
        },{id,source});
        await page.waitForFunction(id=>lab.state[id]?.pins?.D13>4.9,id,{timeout:30000});
      }
    }
    await page.waitForFunction(()=>['uno1','nano1'].every(id=>lab.state[id]?.pins?.D13>4.9),null,{timeout:30000});
    await page.evaluate(()=>lab.bench.select('uno1'));
    await page.waitForFunction(()=>lab.state.led1?.ma>1);
    console.log('AVR-driven external LED current (mA)',await page.evaluate(()=>lab.state.led1.ma));
    await page.waitForFunction(()=>document.getElementById('log').textContent.includes('BOOT328'));

    // Open the real Signals/Scope drawer and watch uno1.D9.
    await page.keyboard.press('s');
    await page.waitForSelector('#signals:not([hidden])', { timeout: 10000 });
    await page.evaluate(()=>{
      const span=document.querySelector('#scope .span');
      if(span){span.value='100000';span.dispatchEvent(new Event('change'));}
      const add=document.querySelector('#scope .add');
      add.value='uno1.D9';
      add.dispatchEvent(new Event('change'));
    });
    const measureScopePulse = () => page.evaluate(() => {
      const ch = lab.scope.channels.find(c => c.end === 'uno1.D9');
      if (!ch) return null;
      let rise = null;
      const pulses = [];
      for (const e of ch.events) {
        if (e.v > 2.5 && rise === null) rise = e.t;
        else if (e.v < 0.8 && rise !== null) { pulses.push({ rise, widthUs: e.t - rise }); rise = null; }
      }
      if (pulses.length < 2) return null;
      const a = pulses.at(-2), b = pulses.at(-1);
      return { widthUs: b.widthUs, hz: 1e6 / (b.rise - a.rise) };
    });
    await page.waitForFunction(()=>lab.state.servo1?.us>950 && lab.state.servo1?.us<1050,null,{timeout:15000});
    await page.waitForFunction(()=>lab.state.servo1?.angle<65,null,{timeout:15000});
    await page.waitForFunction(()=>/50(?:\.\d+)? Hz/.test(document.querySelector('#scope ul li span')?.textContent||''),null,{timeout:10000});
    const scope1=await page.evaluate(()=>document.querySelector('#scope ul li span')?.textContent||'');
    const pulse1=await measureScopePulse();
    const servo1=await page.evaluate(()=>({us:lab.state.servo1?.us,angle:lab.state.servo1?.angle}));
    console.log('AVR 1ms servo + scope:',servo1,pulse1,scope1);
    assert.match(scope1,/50(?:\.\d+)? Hz/);
    assert.match(scope1,/high [45]\.\d%/);
    assert.ok(pulse1 && Math.abs(pulse1.widthUs - 1000) < 10 && Math.abs(pulse1.hz - 50) < 0.5, `bad 1ms pulse: ${JSON.stringify(pulse1)}`);

    // Switch Timer1 OCR1A to 2.0 ms via serial 'S' and verify servo moves toward 135 deg + scope updates.
    await page.evaluate(()=>{
      document.getElementById('line').value='S';
      document.getElementById('send').requestSubmit();
    });
    await page.waitForFunction(()=>lab.state.servo1?.us>1950 && lab.state.servo1?.us<2050,null,{timeout:15000});
    await page.waitForFunction(()=>lab.state.servo1?.angle>105,null,{timeout:15000});
    await page.waitForFunction(()=>/high (?:9\.\d|10\.\d)%/.test(document.querySelector('#scope ul li span')?.textContent||''),null,{timeout:10000});
    const scope2=await page.evaluate(()=>document.querySelector('#scope ul li span')?.textContent||'');
    const pulse2=await measureScopePulse();
    const servo2=await page.evaluate(()=>({us:lab.state.servo1?.us,angle:lab.state.servo1?.angle}));
    console.log('AVR 2ms servo + scope:',servo2,pulse2,scope2);
    assert.ok(pulse2 && Math.abs(pulse2.widthUs - 2000) < 10 && Math.abs(pulse2.hz - 50) < 0.5, `bad 2ms pulse: ${JSON.stringify(pulse2)}`);

    // Verify serial 'X' drops only uno1 D13/D12 while nano1 remains unaffected.
    await page.evaluate(()=>{
      document.getElementById('line').value='X';
      document.getElementById('send').requestSubmit();
    });
    await page.waitForFunction(()=>Object.values(lab.state).some(s=>s.pins?.D13===0),null,{timeout:8000});
    await page.waitForFunction(()=>lab.state.led1.ma<0.1);
    assert.equal(await page.evaluate(()=>Object.values(lab.state).filter(s=>s.pins?.D13>4.9).length),1);

    // Remove probe on reopen=true so test cleanup is tidy; also verify reset restarts uno1 cleanly.
    await page.evaluate(()=>{
      document.querySelector('#scope ul button')?.click();
    });
    if(reopen){
      await page.evaluate(()=>document.getElementById('reset').click());
      await page.waitForFunction(()=>lab.state.uno1?.pins?.D13>4.9 && lab.state.servo1?.us>950 && lab.state.servo1?.us<1050,null,{timeout:15000});
      console.log('AVR reset restored uno1 D13 and 1ms servo pulse');
      // Verify native AVR chip view + single-instruction Step while paused.
      await page.evaluate(()=>lab.bench.select('uno1'));
      await page.click('[data-pane="chip"]');
      await page.waitForFunction(()=>lab.chip?.arch==='ATmega328P' && lab.chip?.cores?.[0]?.a?.length===32,null,{timeout:10000});
      const insBefore = await page.evaluate(()=>lab.chip.instructions);
      await page.click('#run');
      await page.waitForFunction(()=>!lab.mode.running && !document.getElementById('step').disabled,null,{timeout:5000});
      await page.click('#step');
      await page.waitForFunction(prev=>lab.chip?.instructions>prev,insBefore,{timeout:5000});
      console.log('AVR chip view + Step ok:', insBefore, '->', await page.evaluate(()=>lab.chip.instructions));
      await page.click('#run');
      await page.waitForFunction(()=>lab.mode.running,null,{timeout:5000});
    }
    if (reopen) await require('./board-buttons.cjs')(page, [['uno1','RESET'],['nano1','RESET']]);
    console.log('PASS AVR Uno + Nano GPIO, serial input, Timer1 servo/scope, chip/Step, isolation, reopen='+reopen);
  }catch(e){
    console.error(await page.evaluate(()=>[document.getElementById('log').textContent.slice(-500),document.querySelector('#scope ul')?.textContent,lab.state,location.hash]));
    throw e;
  }
};
