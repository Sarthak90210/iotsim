const {ipcMain, dialog} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const {randomBytes} = require('node:crypto');

module.exports = function install(win,port,url) {
  const page = win.webContents, pending = new Map(), clients = new Set();
  const dir = path.join(os.homedir(),'.esp32-bench-mcp');
  const file = path.join(dir,port+'.json');
  const id = randomBytes(24).toString('hex');
  const endpoint = process.platform==='win32' ? '\\\\.\\pipe\\esp32-bench-'+id : path.join(dir,id+'.sock');
  let listener, access='off', generation=0, blocked=false;
  function reply(event,key,result) {
    if (event.sender===page && event.senderFrame===page.mainFrame) pending.get(key)?.(result);
  }
  ipcMain.on('bench:reply',reply);
  function request(data) {
    if (blocked || page.isDestroyed() || new URL(page.getURL()).origin !== url) throw Error('Reload the desktop workspace before retrying.');
    const key=randomBytes(16).toString('hex');
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        blocked=true;
        pending.get(key)?.({error:'Desktop timed out. Inspect your project and reload before retrying.'});
      },45000);
      pending.set(key,result=>{
        clearTimeout(timer); pending.delete(key);
        if (result.error) reject(Error(result.error)); else resolve(result.value);
      });
      page.send('bench:request',key,data);
    });
  }
  function stop() {
    generation++; access='off';
    for (const socket of clients) socket.destroy();
    for (const done of pending.values()) done({error:'Agent access stopped.'});
    if (listener) {
      listener.close(); listener=null;
      try { if(JSON.parse(fs.readFileSync(file,'utf8')).id===id) fs.unlinkSync(file); } catch {}
    }
    if (!win.isDestroyed()) win.setTitle('ESP32 Bench');
  }
  function enable(mode) {
    if (!['observer','assistant','autonomous','restricted'].includes(mode)) throw Error('Unknown agent mode.');
    const projects = (process.env.BENCH_MCP_PROJECTS||'').split(',').filter(Boolean);
    if(mode==='restricted' && !projects.length) throw Error('Set BENCH_MCP_PROJECTS before using restricted mode.');
    const {serve} = require('./mcp-server.cjs');
    fs.mkdirSync(dir,{mode:0o700,recursive:true});
    const s=fs.lstatSync(dir);
    if (!s.isDirectory() || (process.getuid && (s.uid!==process.getuid() || (s.mode & 0o077)))) throw Error('MCP directory must be private to your account.');
    const session=++generation;
    const current=()=>{if(session!==generation || access==='off') throw Error('Agent session ended.');};
    const attach=serve({
      mode, projects, request: data=>{current();return request(data);},
      capture:async()=>{
        // the graphics process may be busy for a moment
        let image; for(let tries=0;!image;tries++){current();try{image=await page.capturePage();}catch(error){if(tries===3)throw error;await new Promise(done=>setTimeout(done,250));}}
        return (image.getSize().width>1440?image.resize({width:1440}):image).toJPEG(83).toString('base64');},
      approve:async detail=>{
        current();
        const answer=await dialog.showMessageBox(win,{type:'question',message:'Allow this agent operation?',detail,buttons:['Cancel','Allow once'],cancelId:0,defaultId:0});
        current(); return answer.response===1;
      }
    });
    const server=listener=net.createServer(socket=>{
      if (clients.size>=6 || session!==generation) return socket.destroy();
      clients.add(socket);socket.once('close',()=>clients.delete(socket));socket.on('error',()=>socket.destroy());
      attach(socket).catch(()=>socket.destroy());
    });
    server.on('error',e=>{if (server===listener){stop();dialog.showErrorBox('Agent access',e.message);}});
    server.listen(endpoint,()=>{
      if (listener!==server) return;
      try {
        const temp=file+'.'+id;
        fs.writeFileSync(temp,JSON.stringify({id}),{mode:0o600,flag:'wx'});
        fs.renameSync(temp,file);
        access=mode; win.setTitle('ESP32 Bench · MCP '+mode);
      } catch(e) { stop(); dialog.showErrorBox('Agent access',e.message); }
    });
  }
  function start(mode) {try{enable(mode);}catch(e){stop();dialog.showErrorBox('Agent access',e.message);}}
  page.on('did-finish-load',()=>{blocked=false;});
  win.on('page-title-updated',(event,title)=>{
    if(access!=='off'){event.preventDefault();win.setTitle(title+' · MCP '+access);}
  });
  page.on('before-input-event',(event,key)=>{
    if(key.type!=='keyDown'||key.isAutoRepeat||!key.control||!key.shift||key.key.toLowerCase()!=='m') return;
    event.preventDefault();
    const choice=dialog.showMessageBoxSync(win,{message:'Local agent access',detail:'Current mode: '+access+'. Local clients on this account can inspect the open workspace, source code and screenshots. Assistant asks before changes. Autonomous accepts confirmed agent operations.',buttons:['Cancel','Off','Observer','Assistant','Autonomous'],defaultId:0,cancelId:0});
    if (choice<1) return;
    stop();
    if(choice>1) start(['','','observer','assistant','autonomous'][choice]);
  });
  win.once('closed',()=>{stop();ipcMain.removeListener('bench:reply',reply);});
  if (process.env.BENCH_MCP_MODE && process.env.BENCH_MCP_MODE!=='off') start(process.env.BENCH_MCP_MODE);
  return stop;
};
