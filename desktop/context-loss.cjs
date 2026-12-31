const assert = require('node:assert/strict');
module.exports = async page => {
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => {
    if (/WebGL: INVALID_|Uncaught/.test(m.text())) errors.push(m.text());
  });
  const status = await page.evaluate(async () => {
    const {stage} = lab.bench;
    const gl = stage.renderer.getContext();
    const ext = gl.getExtension('WEBGL_lose_context');
    if (!ext) throw Error('WEBGL_lose_context unavailable');
    const prior = lab.data.scene.parts.map(p=>p.id);
    const event = name => new Promise(resolve=>gl.canvas.addEventListener(name,()=>resolve(),{once:true}));
    const lost = event('webglcontextlost');
    ext.loseContext();
    await lost;
    await new Promise(resolve=>setTimeout(resolve,250));
    const restored = event('webglcontextrestored');
    ext.restoreContext();
    await restored;
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    stage.draw(16,false);
    const pixels = new Uint8Array(4), colors = new Set();
    for(let i=1;i<8;i++)for(let j=1;j<8;j++){
      gl.readPixels(gl.drawingBufferWidth*i/8,gl.drawingBufferHeight*j/8,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
      colors.add(pixels.join(','));
    }
    return {lost:gl.isContextLost(), reduced:stage.reduced, colors:colors.size, prior, after:lab.data.scene.parts.map(p=>p.id)};
  });
  assert.equal(status.lost,false);
  assert.equal(status.reduced,true);
  assert.ok(status.colors>2,JSON.stringify(status));
  assert.deepEqual(status.after,status.prior);
  assert.deepEqual(errors,[]);
  console.log('PASS WebGL restore with',status.colors,'distinct samples');
};
