import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { consumeSharedWorkRateLimit } from './shared-work-rate-limit';
import { createFilesystemWorkRateBackend, createMemoryWorkRateBackend } from './work-rate-limit';
const policy = { perMinute:12, sharedPerMinute:240 };

it('uses identical decisions in memory and on disk, including denied refills and clock rollback', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'oracle-rate-parity-'));
  let now = 100000;
  const parityPolicy = { perMinute:3,sharedPerMinute:20 };
  const memory = createMemoryWorkRateBackend(() => now);
  const disk = createFilesystemWorkRateBackend(directory, () => now);
  try {
    for (const at of [100000,104999,101000,105000,90000,160000]) {
      now = at;
      for (let i = 0; i < 30; i++) {
        const user = i < 6 ? 'same-user' : 'user-' + i;
        expect(disk.consume('review',user,parityPolicy)).toEqual(memory.consume('review',user,parityPolicy));
      }
    }
  } finally { await rm(directory, { recursive:true,force:true }); }
});

it('does not rewrite persisted state for denied requests', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'oracle-rate-denials-'));
  try {
    for (let i=0; i<12; i++) consumeSharedWorkRateLimit(directory,'review','owner',policy,100000);
    const before = await readFile(path.join(directory,'review.json'),'utf8');
    for (let i=0; i<50; i++) expect(consumeSharedWorkRateLimit(directory,'review','owner',policy,104000)?.status).toBe(429);
    expect(await readFile(path.join(directory,'review.json'),'utf8')).toBe(before);
  } finally { await rm(directory,{recursive:true,force:true}); }
});

it('persists both budgets across callers and refills without charging rejected work', async () => {
  const directory=await mkdtemp(path.join(tmpdir(),'oracle-rate-'));
  try {
    for (let i=0;i<12;i++) expect(consumeSharedWorkRateLimit(directory,'review','owner',policy,100000)).toBeNull();
    expect(consumeSharedWorkRateLimit(directory,'review','owner',policy,100000)).toEqual({ status:429, seconds:5 });
    expect(consumeSharedWorkRateLimit(directory,'review','owner',policy,90000)).toEqual({ status:429, seconds:5 });
    expect(consumeSharedWorkRateLimit(directory,'review','owner',policy,105000)).toBeNull();
    expect(await readFile(path.join(directory,'review.json'),'utf8')).not.toContain('owner');
    for (let i=0;i<227;i++) expect(consumeSharedWorkRateLimit(directory,'review','user-'+i,policy,105000)).toBeNull();
    // Refill caps deployment tokens at 240, then 1 owner and 227 other requests leave 12.
    for (let i=0;i<12;i++) expect(consumeSharedWorkRateLimit(directory,'review','extra-'+i,policy,105000)).toBeNull();
    expect(consumeSharedWorkRateLimit(directory,'review','next',policy,105000)?.status).toBe(503);
    expect(consumeSharedWorkRateLimit(directory,'review','next',policy,165000)).toBeNull();
  } finally { await rm(directory,{ recursive:true,force:true }); }
});

it('fails closed for a held/crashed lock and corrupted or oversized state', async () => {
  const directory=await mkdtemp(path.join(tmpdir(),'oracle-rate-bad-'));
  try {
    await mkdir(path.join(directory,'review.lock'));
    expect(consumeSharedWorkRateLimit(directory,'review','owner',policy,100000)?.status).toBe(503);
    await rm(path.join(directory,'review.lock'),{ recursive:true });
    for (const value of ['invalid',JSON.stringify({ users:{}, shared:{ tokens:9999,at:100000 } }),'x'.repeat(1024*1024+1)]) {
      await writeFile(path.join(directory,'review.json'),value);
      expect(consumeSharedWorkRateLimit(directory,'review','owner',policy,100000)?.status).toBe(503);
    }
  } finally { await rm(directory,{ recursive:true,force:true }); }
});

it('coordinates independent workers without multiplying the user quota', async () => {
  const directory=await mkdtemp(path.join(tmpdir(),'oracle-rate-workers-'));
  const moduleUrl=pathToFileURL(path.resolve('lib/security/shared-work-rate-limit.ts')).href;
  try {
    const results=await Promise.all(Array.from({ length:16 },()=>new Promise<number>((resolve,reject)=>{
      const child=spawn(process.execPath,['--input-type=module','-e',`import { consumeSharedWorkRateLimit } from ${JSON.stringify(moduleUrl)};
        const result=consumeSharedWorkRateLimit(${JSON.stringify(directory)},'review','owner',{perMinute:12,sharedPerMinute:240},100000);
        process.stdout.write(String(result?.status ?? 200));`],{ cwd:directory, env:{ SystemRoot:'C:\\Windows',NODE_ENV:'test' }, windowsHide:true,stdio:['ignore','pipe','pipe'] });
      let output='';let errors='';child.stdout.on('data',chunk=>output+=chunk);child.stderr.on('data',chunk=>errors+=chunk);
      child.once('error',reject);child.once('close',code=>code===0?resolve(Number(output)):reject(new Error(errors)));
    })));
    let admitted=results.filter(status=>status===200).length;
    expect(admitted).toBeGreaterThan(0);expect(admitted).toBeLessThanOrEqual(12);
    while (!consumeSharedWorkRateLimit(directory,'review','owner',policy,100000)) admitted++;
    expect(admitted).toBe(12);
    expect(consumeSharedWorkRateLimit(directory,'review','owner',policy,100000)).toEqual({ status:429,seconds:5 });
  } finally { await rm(directory,{ recursive:true,force:true }); }
},15000);
