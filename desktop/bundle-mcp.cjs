const {buildSync} = require('esbuild');
const path = require('node:path');
module.exports = function bundle() {
  const absWorkingDir = path.resolve(__dirname,'..');
  const options = {absWorkingDir,bundle:true,minify:true,legalComments:'inline'};
  const widget=buildSync({...options,entryPoints:['mcp/widget.ts'],platform:'browser',write:false}).outputFiles[0].text;
  buildSync({...options,entryPoints:['mcp/server.ts'],platform:'node',target:'node22',format:'cjs',
    define:{WIDGET:JSON.stringify(widget)},outfile:'desktop/mcp-server.cjs'});
};
if(require.main===module) module.exports();
