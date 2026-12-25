// Retry only the read-only preparation step. Never retry docker run, SQL or deployment.
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
const images = new Set(['postgres:18.6','postgres:16-alpine','postgres:16.14-alpine','postgres:18-alpine',
  'nginx:1.28-alpine','node:20-alpine','node:20-bookworm-slim','alpine:3.23']);
const pull = image => spawnSync('docker',['pull',image],{
  timeout:120000,encoding:'utf8',maxBuffer:4*1024*1024,stdio:['ignore','pipe','pipe'],
});
export async function preload(image, run=pull, wait=sleep) {
  if (!images.has(image)) throw Error('UNREVIEWED_FIXTURE_IMAGE');
  for (let attempt=1;attempt<=3;attempt++) {
    const result=run(image);
    if (result.status===0 && !result.error && !result.signal) return attempt;
    const message=String(result.stderr || '');
    if (result.status!==1 || result.error || result.signal || attempt===3 ||
        /denied|unauthorized|forbidden|too many requests|manifest unknown|certificate|x509/i.test(message) ||
        !/\b(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|connection reset by peer|i\/o timeout)\b/i.test(message))
      throw Error('FIXTURE_PULL_FAILED attempt='+attempt);
    await wait(attempt===1 ? 3000 : 10000);
  }
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if (process.argv.length!==3) throw Error('Expected one public fixture image');
  console.log('FIXTURE_PULL=PASS attempts='+await preload(process.argv[2]));
}
