import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Offline integration checks only: no local account files, real upstream or paid calls.
const here=path.dirname(fileURLToPath(import.meta.url));
const disabled=new Set(['all.mjs']);
for(const name of (await readdir(here)).filter(n=>n.endsWith('.mjs')&&!disabled.has(n)).sort()){
  console.log(`\n▶ test/${name}`);
  const result=spawnSync(process.execPath,[path.join(here,name)],{stdio:'inherit',env:process.env,timeout:60000});
  if(result.error)throw result.error;
  if(result.status!==0)process.exit(result.status??1);
}
console.log('\nPASS: all offline integration checks');
