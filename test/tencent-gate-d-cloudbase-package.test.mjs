import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

test('CloudBase function package is rebuilt from a clean directory and passes syntax/load/hash gates',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'dramago-cloudbase-package-')),output=path.join(root,'gate-d-preview-control');
  try{
    const script=fileURLToPath(new URL('../experiments/tencent-gate-d-preview/scripts/package-cloudbase-function.mjs',import.meta.url));
    const raw=execFileSync(process.execPath,[script,output],{encoding:'utf8'});
    const result=JSON.parse(raw),files=(await readdir(output)).sort();
    assert.equal(result.ok,true);assert.deepEqual(files,['core.js','index.js','package.json']);
    const manifest=JSON.parse(await readFile(path.join(root,'gate-d-preview-control.manifest.json'),'utf8'));
    assert.equal(manifest.schema,'dramago-cloudbase-package-v1');
    assert.deepEqual(Object.keys(manifest.files).sort(),files);
    assert.equal((await readFile(path.join(output,'core.js'),'utf8')).match(/const crypto=require\('node:crypto'\);/gu)?.length,1);
  }finally{await rm(root,{recursive:true,force:true});}
});
