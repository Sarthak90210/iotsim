// Live integration: a real SDK client talks over stdio to an isolated running Electron workspace.
const { _electron:electron }=require('playwright-core');
const { Client }=require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport }=require('@modelcontextprotocol/sdk/client/stdio.js');
const fs=require('node:fs');
const path=require('node:path');
const net=require('node:net');
const {once}=require('node:events');
const assert=require('node:assert/strict');
const delay=require('node:timers/promises').setTimeout;
async function run(){
  const tmp=fs.mkdtempSync(path.resolve('.electron-mcp-'));
  const probe=net.createServer().listen(0,'127.0.0.1');
  await once(probe,'listening');
  const port=String(probe.address().port);
  await new Promise(resolve=>probe.close(resolve));
  const packaged=process.env.BENCH_EXECUTABLE;
  const modeArg = process.argv.includes('--restricted')
    ? 'restricted'
    : process.argv.includes('--observer')
      ? 'observer'
      : 'autonomous';
  const env={...process.env,LAB_ROOT:tmp,LAB_PORT:port,BENCH_MCP_MODE:modeArg,BENCH_MCP_PROJECTS:'trial'};
  const session=path.join(require('node:os').homedir(),'.esp32-bench-mcp',port+'.json');
  const file=path.join(tmp,'projects','trial','project.json');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,JSON.stringify({scene:{parts:[],wires:[]},code:{}}));
  if(!packaged) for(const sub of ['web','roms','arduino','examples']) fs.symlinkSync(path.resolve(sub),path.join(tmp,sub),'junction');
  let instance;
  const client=new Client({name:'bench-test',version:'1.0.0'});
  try{
    instance=await electron.launch({executablePath:packaged||require('electron'),chromiumSandbox:true,
      env,args:['--user-data-dir='+path.join(tmp,'profile'),...(packaged?[]:['.'])]});
    instance.process().stderr.on('data',b=>{if(/Invalid tool|Uncaught|Error:/.test(String(b)))console.error(String(b).slice(0,280));});
    const page=await instance.firstWindow(),errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.waitForFunction(()=>window.lab?.bench && window.monaco?.editor && location.hash==='#trial',null,{timeout:50000});
    for(let i=0;i<50&&!fs.existsSync(session);i++)await delay(100);
    assert.ok(fs.existsSync(session),'agent endpoint is missing');
    if(process.platform!=='win32')assert.equal(fs.statSync(session).mode&0o077,0);
    const transport=new StdioClientTransport({command:process.execPath,args:[packaged?path.join(path.dirname(packaged),'resources/app/desktop/mcp-client.cjs'):path.resolve('desktop/mcp-client.cjs')],env:{...process.env,LAB_PORT:port}});
    await client.connect(transport);
    const {tools}=await client.listTools();
    console.log('Tools',tools.map(x=>x.name).join(', '));
    assert.ok(tools.length>=11);
    for(const tool of tools){
      assert.equal(tool.inputSchema.additionalProperties,false,tool.name);
      assert.ok(tool.outputSchema && typeof tool.annotations.readOnlyHint==='boolean');
      const wrong=await client.callTool({name:tool.name,arguments:{user_id:'other',role:'admin'}});
      assert.equal(wrong.isError,true,tool.name+' accepted an authorization override');
    }
    const call=async(name,args={},fail=false)=>{
      let result=await client.callTool({name,arguments:args});
      // The host allows 60 writes a minute. Back off as an agent should, so the limit itself stays unchanged.
      for(let i=0;i<8 && result.isError && /Too many requests/.test(result.content[0].text);i++){
        await delay(10000);
        result=await client.callTool({name,arguments:args});
      }
      if(fail){assert.equal(result.isError,true,name+' should fail');return;}
      assert.ok(!result.isError,name+' '+result.content[0].text.slice(0,350));
      return result.structuredContent;
    };
    const snapshot=await call('list_projects');
    assert.equal(snapshot.project,'trial');
    const project='trial';
    const first=await call('search_components',{limit:2});
    assert.equal(first.untrustedData.items.length,2);
    const next=await call('search_components',{cursor:first.untrustedData.nextCursor,limit:2});
    assert.notDeepEqual(next.untrustedData.items,first.untrustedData.items);
    await call('inspect_project',{project:'other'},true);
    await call('inspect_project',{project});
    if(env.BENCH_MCP_MODE==='restricted'){
      fs.mkdirSync(path.join(tmp,'projects','hidden'));
      fs.copyFileSync(file,path.join(tmp,'projects','hidden','project.json'));
      const listing=await call('list_projects',{scope:'projects'});
      assert.deepEqual(listing.untrustedData.items.map(i=>i.name),['trial']);
      await call('capture_view',{project},true);
      await call('manage_project',{project,version:listing.version,action:'open',target:'hidden'},true);
      await call('manage_project',{project,version:listing.version,action:'export_json'},true);
      await call('create_project',{name:'forbidden'},true);
    }else if(env.BENCH_MCP_MODE==='observer'){
      const obs=await call('list_projects');
      await call('read_measurements',{project,source:'summary'});
      await call('edit_circuit',{project,version:obs.version,operations:[{op:'add',id:'nope',kind:'led'}]},true);
      await call('control_view',{project,version:obs.version,action:{type:'schematic',op:'set_snap',snap:false}},true);
      await call('control_view',{project,version:obs.version,action:{type:'schematic',op:'label_net',endpoint:'nope.A',text:'X',flag:''}},true);
      await call('control_simulation',{project,version:obs.version,action:{type:'erase_flash'}},true);
      await call('manage_project',{project,version:obs.version,action:'export_json'},true);
      await call('create_project',{name:'nope_proj'},true);
      assert.equal(await page.evaluate(()=>window.lab.data.scene.parts.length),0);
    }else await call('capture_view',{project});
    const prompts=await client.listPrompts();
    assert.equal(prompts.prompts.length,6);
    await client.getPrompt({name:'validate_wiring',arguments:{project}});
    for(const uri of ['bench://catalog','bench://components/esp32','bench://projects/trial/circuit','bench://projects/trial/state','bench://projects/trial/diagnostics','ui://bench/view.html']){
      const result=await client.readResource({uri});
      assert.ok(result.contents[0].text.length>10,uri);
    }
    await assert.rejects(client.readResource({uri:'bench://projects/other/circuit'}));
    const mutate=async(name,params)=>{
      const {version,project}=await call('list_projects');
      const args=name==="create_project"?params:{project,version,...params};
      const preview=await call(name,args);
      assert.equal(preview.phase,'preview');
      const apply={...args,previewToken:preview.previewToken,confirm:true};
      const changed=await call(name,apply);
      assert.equal(changed.phase,'applied');
      await call(name,apply,true);
      return changed;
    };
    // Each case stands alone, so both can run at once and neither eats the other's write quota.
    if(env.BENCH_MCP_MODE==='autonomous') {
      const suite=process.argv.includes('--esp8266')
        ? './mcp-esp8266.cjs'
        : process.argv.includes('--saved')
          ? './mcp-saved.cjs'
        : process.argv.includes('--kinds')
          ? './mcp-kinds.cjs'
        : process.argv.includes('--course')
          ? './mcp-course.cjs'
          : './mcp-actions.cjs';
      await require(suite)({page,call,mutate,client,tmp});
    }
    assert.deepEqual(errors,[]);
    await client.close();
    const exit=once(instance.process(),'exit');
    await instance.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].close());
    await exit;
    instance=null;
    assert.ok(!fs.existsSync(session));
    console.log('PASS live MCP session, permissions, preview, resources, prompts and shutdown');
  } finally {
    await client.close().catch(()=>{});
    if(instance) await instance.evaluate(({app})=>app.quit()).catch(()=>{});
    fs.rmSync(tmp,{recursive:true,force:true,maxRetries:4});
  }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
