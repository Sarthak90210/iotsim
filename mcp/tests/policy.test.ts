import test from 'node:test';
import assert from 'node:assert/strict';
import {queue,session,projectName,safeError,type Host} from '../policy.js';
const host:Host={mode:'restricted',projects:['a'],request:async()=>({project:'b',version:'v'}),approve:async()=>false,capture:async()=>''};

test('restricted access denies even the active project outside its scope', async()=>{
  const policy=session(host);
  assert.doesNotThrow(()=>policy.allowed('a'));
  await assert.rejects(policy.active(),/outside/);
});
test('project identifiers exclude filesystem and prototype keys',()=>{
  for(const key of ['../../file','a/b','b\\c','__proto__','prototype','constructor','a'.repeat(64)])assert.equal(projectName.safeParse(key).success,false);
});
test('preview tokens are session-local, single use and argument bound',()=>{
  const a=session(host),b=session(host);
  const token=a.ticket('a');
  assert.throws(()=>b.redeem(token,'a'));
  a.redeem(token,'a');
  assert.throws(()=>a.redeem(token,'a'));
  assert.throws(()=>a.redeem(a.ticket('a'),'b'));
});
test('serialize work across clients and bound writes',async()=>{
  const run=queue(),events:number[]=[];
  await Promise.all([run(true,async()=>{await new Promise(r=>setTimeout(r,10));events.push(1);}),run(true,async()=>{events.push(2);})]);
  assert.deepEqual(events,[1,2]);
  for(let i=0;i<58;i++)await run(true,async()=>{});
  await assert.rejects(run(true,async()=>{}),/Too many/);
  assert.equal(await run(false,async()=>1),1);
});
test('suppress host paths and stack frames',()=>{
  assert.doesNotMatch(safeError(Error('ENOENT /home/me/private')),/private/);
  assert.equal(safeError(Error('Choose a pin.\n at handler')),'Choose a pin.');
});
