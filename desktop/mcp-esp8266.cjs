// Compiles a real sketch using only the guarded MCP interface and checks
// permission, target selection, physical inputs and debug monitoring.
const assert = require('node:assert/strict');

module.exports = async ({client, page, call, mutate}) => {
  const project = 'second', board = 'wireless';
  await mutate('create_project',{name:project});
  await page.waitForFunction(name => location.hash==='#'+name,project);
  await mutate('edit_circuit', {operations:[
    {op:'add',id:board,kind:'nodemcu',props:{firmware:true}},
  ]});
  const status = await call('list_projects');
  await call('edit_firmware',{project, version:status.version, board, lang:'python',source:'print(123)'},true);
  const source = `void setup() {
    Serial.begin(115200);
    pinMode(D3, INPUT_PULLUP);
    pinMode(LED_BUILTIN, OUTPUT);
    Serial.println("Agent LX106 ready");
  }
  void loop() {
    digitalWrite(LED_BUILTIN, digitalRead(D3));
    if (!digitalRead(D3)) Serial.println("Flash pressed");
    delay(50);
  }`;
  await mutate('edit_firmware',{board,lang:'arduino',source});
  const file = await client.readResource({uri:'bench://projects/second/firmware/' + board});
  assert.match(file.contents[0].text,/Agent LX106 ready/);
  const job = await mutate('build_and_run',{board,timeoutMs:0});
  assert.ok(job.jobId);
  const until = Date.now()+180000;
  let state;
  do {
    const result = await client.readResource({uri:'bench://jobs/'+job.jobId});
    state = JSON.parse(result.contents[0].text).untrustedData.latestBoardStatus;
    if (state?.state==='done' || state?.state==='failed') break;
    await page.waitForTimeout(700);
  } while(Date.now()<until);
  assert.equal(state?.state,'done',JSON.stringify(state));
  const press = flash => mutate('control_simulation',{action:{type:'set_input',part_id:board,input_type:'board_button',flash}});
  await press(true);
  try {
    await page.waitForFunction(() => lab.state.wireless?.pins.D4 < 0.1 && document.getElementById('log').textContent.includes('Flash pressed'));
  } finally { await press(false); }
  await page.waitForFunction(() => lab.state.wireless.pins.D4>3);
  const log = await call('read_measurements',{project,source:'serial',board_id:board});
  assert.match(JSON.stringify(log.untrustedData),/Agent LX106 ready/);
  assert.match(JSON.stringify(log.untrustedData),/Flash pressed/);
  await mutate('control_simulation',{action:{type:'pause'}});
  await page.waitForFunction(() => !lab.mode.running);
  const count = await page.evaluate(()=>lab.state.wireless.instructions);
  await mutate('control_simulation',{action:{type:'step',board_id:board,count:3}});
  await page.waitForFunction(n => lab.state.wireless.instructions===n+3,count,{timeout:5000});
  await mutate('control_simulation',{action:{type:'run'}});

  // the same board as a page on the home network, reached from the laptop
  await mutate('edit_circuit', {operations:[{op:'add',id:'home',kind:'router'},{op:'add',id:'pc',kind:'laptop'}]});
  await mutate('edit_firmware',{board,lang:'arduino',source:`#include <EEPROM.h>
  #include <ESP8266WiFi.h>
  #include <ESP8266WebServer.h>
  ESP8266WebServer server(80);
  void setup() {
    EEPROM.begin(16);
    int n = EEPROM.read(0) == 255 ? 1 : EEPROM.read(0) + 1;
    EEPROM.write(0, n); EEPROM.commit();
    WiFi.hostname("agentnode"); WiFi.begin("lab", "password1");
    server.on("/", [n] { server.send(200, "text/plain", "run " + String(n) + ", led " + server.arg("led")); });
    server.begin();
  }
  void loop() { server.handleClient(); }`});
  await mutate('build_and_run',{board,timeoutMs:0});
  await page.waitForFunction(() => lab.state.home?.devices?.length === 2 && lab.state.pc?.joined && lab.data.flash?.wireless,null,{timeout:120000});
  const act = action => mutate('control_simulation',{action});
  const found = r => JSON.stringify(r);
  const net = found(await call('read_measurements',{project,source:'network'}));
  assert.match(net,/agentnode/); assert.doesNotMatch(net,/password1/);
  assert.match(found(await act({type:'laptop',op:'ping',part_id:'pc',host:'agentnode'})),/"received":4/);
  assert.match(found(await act({type:'laptop',op:'open_page',part_id:'pc',url:'http://agentnode/?led=on'})),/run 1, led on/);
  const settings = found(await act({type:'laptop',op:'open_page',part_id:'pc',url:'http://router/'}));
  assert.match(settings,/agentnode/); assert.doesNotMatch(settings,/password1/);
  await act({type:'laptop',op:'publish',part_id:'pc',topic:'lamp/set',message:'on',retain:true});
  await page.waitForFunction(() => document.querySelector('#clock'));
  await page.waitForTimeout(300);
  assert.match(found(await call('read_measurements',{project,source:'network'})),/lamp\/set = on/);
  await act({type:'erase_flash',board_id:board});
  await page.waitForFunction(() => lab.state.home?.devices?.length === 1);
  await page.waitForFunction(() => lab.state.home?.devices?.length === 2,null,{timeout:120000});
  assert.match(found(await act({type:'laptop',op:'open_page',part_id:'pc',url:'http://agentnode/'})),/run 1,/);
  console.log('PASS MCP home network: devices, ping, pages, router settings, MQTT and erased flash');
  console.log('PASS MCP ESP8266 project, firmware target, upload, flash switch, serial and CPU step');
};
