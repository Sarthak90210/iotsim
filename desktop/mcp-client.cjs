// MCP clients launch this relay. Only protocol bytes go to stdout.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
function fail(message) {
  console.error('ESP32 Bench:',message);
  process.exit(1);
}
const port = Number(process.env.LAB_PORT || 8032);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail('Invalid LAB_PORT.');
const dir = path.join(os.homedir(),'.esp32-bench-mcp');
try {
  const file = path.join(dir,port+'.json');
  for (const name of [dir,file]) {
    const s=fs.lstatSync(name);
    if (s.isSymbolicLink() || (process.getuid && (s.uid!==process.getuid() || (s.mode & 0o077)))) fail('Check private session permissions.');
  }
  const {id} = JSON.parse(fs.readFileSync(file,'utf8'));
  if (!/^[0-9a-f]{48}$/.test(id)) fail('Invalid session.');
  const socket = net.createConnection(process.platform==='win32' ? '\\\\.\\pipe\\esp32-bench-'+id : path.join(dir,id+'.sock'));
  socket.on('error',()=>fail('Cannot connect. Enable agent access in the running desktop app.'));
  socket.on('connect',()=>{ process.stdin.pipe(socket); socket.pipe(process.stdout); });
  socket.on('close',()=>{ process.stdin.unpipe(); process.stdin.pause(); });
  process.stdout.on('error',()=>socket.destroy());
} catch { fail('Start ESP32 Bench and enable agent access with Ctrl+Shift+M.'); }
