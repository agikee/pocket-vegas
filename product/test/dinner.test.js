import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

test('two owner connectors find a dinner time and keep a source-derived disclosure inside its room',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'pv-private-dinner-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const marker='hospital appointment '+randomUUID();
  const file=join(dir,'jane-private-source.json');
  await writeFile(file,JSON.stringify({title:marker}),{mode:0o600});
  const args=['--test','test/dinner-scenario.js'];
  const env={...process.env,PV_DINNER_FIXTURE:dir};
  delete env.NODE_TEST_CONTEXT;
  const result=await promisify(execFile)(process.execPath,args,{
    env,timeout:165000,maxBuffer:1024*1024,
  }).catch(e=>e);
  const output=result.stdout+'\n'+result.stderr;
  assert.ok(!output.includes(marker),'A private source line appeared in application or worker output');
  assert.ok(!result.code,output.replaceAll(marker,'[private]'));
  assert.match(output,/two private rooms qualified/);
});
