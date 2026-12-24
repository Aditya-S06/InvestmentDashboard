// Bounded synthetic filesystem benchmark. No application, provider or env-file access.
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { consumeSharedWorkRateLimit } from '../lib/security/shared-work-rate-limit.ts';

// Optional operator-selected shared-storage parent. All files are NEW synthetic data.
const parent = path.resolve(process.argv[2] || tmpdir());
const directory = await mkdtemp(path.join(parent, 'oracle-capacity-'));
const moduleUrl = new URL('../lib/security/shared-work-rate-limit.ts', import.meta.url).href;
const policy = { perMinute:240, sharedPerMinute:2400 };
const now = 100000; // Fixed logical time makes quota assertions independent of benchmark speed.
const percentiles = values => {
  const sorted = [...values].sort((a,b) => a-b);
  const at = p => sorted[Math.min(sorted.length-1, Math.floor(sorted.length*p))];
  return { p50:at(.50),p95:at(.95),p99:at(.99),max:sorted.at(-1) };
};

async function burst(scope, mode, count = 128, workerCount = 8) {
  const children = [], runs = [], ready = [];
  let timer;
  try {
    for (let worker=0;worker<workerCount;worker++) {
      const code = `import { consumeSharedWorkRateLimit } from ${JSON.stringify(moduleUrl)};
        import { performance } from 'node:perf_hooks';
        process.once('message', async () => {
          const samples=[]; const statuses={};
          for(let i=0;i<${count};i++) {
            const user=${JSON.stringify(mode)} === 'denied' ? 'denied-owner' : 'synthetic-'+((${worker}*${count}+i)%1024);
            const start=performance.now();
            const result=consumeSharedWorkRateLimit(${JSON.stringify(directory)},${JSON.stringify(scope)},user,${JSON.stringify(policy)},${now});
            samples.push(performance.now()-start);
            const status=result?.status ?? 200;statuses[status]=(statuses[status]??0)+1;
            await new Promise(resolve=>setImmediate(resolve));
          }
          process.send({samples,statuses,rss:process.resourceUsage().maxRSS*1024});process.disconnect();
        }); process.send('ready');`;
      const child = spawn(process.execPath,['--input-type=module','-e',code], {
        cwd:directory, env:{SystemRoot:process.env.SystemRoot || 'C:\\Windows',NODE_ENV:'test'},
        windowsHide:true,stdio:['ignore','ignore','pipe','ipc'],
      });
      children.push(child);
      let output, errors='';
      ready.push(new Promise((resolve,reject) => {
        child.on('message', message => { if(message==='ready') resolve(); else output=message; });
        child.once('error',reject);
        child.once('close',() => { if(!output) reject(new Error('Benchmark worker exited before completing')); });
      }));
      runs.push(new Promise((resolve,reject) => {
        child.stderr.on('data',chunk => { errors=(errors+chunk).slice(0,2000); });
        child.once('error',reject);
        child.once('close',code => code===0 && output ? resolve(output) : reject(new Error(errors || 'Benchmark worker failed')));
      }));
    }
    const deadline = new Promise((_,reject) => { timer=setTimeout(()=>reject(new Error('Synthetic burst exceeded 30 seconds')),30000); });
    const completed = Promise.all(runs);
    completed.catch(()=>{});
    await Promise.race([Promise.all(ready),deadline]);
    const start=performance.now();
    children.forEach(child => child.send('start'));
    const results=await Promise.race([completed,deadline]);
    const statuses={};
    results.forEach(result => Object.entries(result.statuses).forEach(([status,n])=>{statuses[status]=(statuses[status]??0)+n;}));
    return { workers:workerCount,requests:count*workerCount,elapsedMs:performance.now()-start,
      requestMs:percentiles(results.flatMap(result=>result.samples)),statuses,
      peakWorkerRssBytes:Math.max(...results.map(result=>result.rss)) };
  } finally {
    clearTimeout(timer);
    children.forEach(child=>{if(child.exitCode===null)child.kill();});
    await Promise.allSettled(runs);
  }
}

try {
  const seed=[];
  for(let i=0;i<1024;i++) {
    const start=performance.now();
    assert.equal(consumeSharedWorkRateLimit(directory,'deskSummary','synthetic-'+i,policy,now),null);
    seed.push(performance.now()-start);
  }
  const concurrent=await burst('deskSummary','many-users');
  const state=JSON.parse(await readFile(path.join(directory,'deskSummary.json'),'utf8'));
  assert.equal(2400-state.shared.tokens,1024+(concurrent.statuses[200]??0));
  assert.equal(Object.keys(state.users).length,1024);
  for(let i=0;i<policy.perMinute;i++) assert.equal(consumeSharedWorkRateLimit(directory,'review','denied-owner',policy,now),null);
  const before=await readFile(path.join(directory,'review.json'),'utf8');
  const denied=await burst('review','denied',64);
  assert.equal(denied.statuses[200]??0,0);
  assert.equal(await readFile(path.join(directory,'review.json'),'utf8'),before);
  const restarted=await burst('review','denied',1,1);
  assert.equal(restarted.statuses[429],1);
  console.log(JSON.stringify({synthetic:true,retainedUsers:1024,seedMs:percentiles(seed),concurrent,denied,
    restartPreservedQuota:true,deniedStateUnchanged:true,productionCapacityVerified:false}));
} finally {
  assert.equal(path.dirname(directory),parent);
  assert.ok(path.basename(directory).startsWith('oracle-capacity-'));
  await rm(directory,{recursive:true,force:true});
}
