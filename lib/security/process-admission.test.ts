import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { acquireProcessSlot, PROCESS_LIMITS } from "./process-admission";

it('reserves cancellation capacity while an observer occupies the shared controls pool', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'oracle-control-reserve-'));
  const releases: (() => void)[] = [];
  try {
    releases.push(acquireProcessSlot('observations', directory));
    expect(() => acquireProcessSlot('observations', directory)).toThrow('capacity');
    releases.push(acquireProcessSlot('controls', directory));
    expect(() => acquireProcessSlot('controls', directory)).toThrow('capacity');
    expect(await readdir(directory)).toHaveLength(PROCESS_LIMITS.controls);
  } finally { releases.forEach(release => release()); await rm(directory, { recursive: true, force: true }); }
});

it("admits only two supervisors during a sixteen-worker burst", async () => {
  const directory=await mkdtemp(path.join(tmpdir(),"oracle-burst-"));
  const moduleUrl=pathToFileURL(path.resolve("lib/security/process-admission.ts")).href;
  const children: ReturnType<typeof spawn>[]=[];
  const closed: Promise<unknown>[]=[];
  try {
    const results=await Promise.all(Array.from({ length:16 }, () => new Promise<string>((resolve,reject) => {
      const child=spawn(process.execPath,["--input-type=module","-e",`import { acquireProcessSlot } from ${JSON.stringify(moduleUrl)};
        try { const release=acquireProcessSlot('supervisors',${JSON.stringify(directory)}); process.stdout.write('admitted'); process.stdin.resume(); process.stdin.once('end',()=>{ release(); }); }
        catch { process.stdout.write('busy'); }`], { cwd:directory,env:{ NODE_ENV:"test",SystemRoot:"C:\\Windows" },windowsHide:true,stdio:["pipe","pipe","pipe"] });
      children.push(child);
      closed.push(new Promise(done => child.once("close",done)));
      child.once("error",reject);
      child.stdout!.once("data",data=>resolve(String(data)));
    })));
    expect(results.filter(value=>value==='admitted')).toHaveLength(PROCESS_LIMITS.supervisors);
    expect(results.filter(value=>value==='busy')).toHaveLength(14);
  } finally {
    children.forEach(child=>child.stdin?.end());
    await Promise.all(closed);
    expect(await readdir(directory)).toHaveLength(0);
    await rm(directory,{ recursive:true,force:true });
  }
},15000);

it("has a fixed shared budget, separate control capacity, and idempotent release", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "oracle-slots-"));
  const releases: (() => void)[] = [];
  try {
    for (let i=0; i<PROCESS_LIMITS.helpers; i++) releases.push(acquireProcessSlot("helpers", directory));
    expect(() => acquireProcessSlot("helpers", directory)).toThrow("capacity");
    const control = acquireProcessSlot("controls", directory);
    control(); control();
    releases.pop()!();
    releases.push(acquireProcessSlot("helpers", directory));
    expect(await readdir(directory)).toHaveLength(PROCESS_LIMITS.helpers);
  } finally { releases.forEach(release => release()); await rm(directory, { recursive:true, force:true }); }
});

it("coordinates independent workers and retains reservations after a worker dies", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "oracle-worker-slots-"));
  const moduleUrl = pathToFileURL(path.resolve("lib/security/process-admission.ts")).href;
  const releases: (() => void)[] = [];
  try {
    for (let i=0; i<PROCESS_LIMITS.helpers-1; i++) releases.push(acquireProcessSlot("helpers", directory));
    const result = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", `import { acquireProcessSlot } from ${JSON.stringify(moduleUrl)}; acquireProcessSlot('helpers', ${JSON.stringify(directory)}); process.stdout.write('reserved');`],
        { cwd:directory, env:{ NODE_ENV:"test", SystemRoot:"C:\\Windows" }, windowsHide:true, stdio:["ignore","pipe","pipe"] });
      let output="", errors="";
      child.stdout.on("data", chunk => output+=chunk);
      child.stderr.on("data", chunk => errors+=chunk);
      child.once("error", reject);
      child.once("close", code => code===0 ? resolve(output) : reject(new Error(errors)));
    });
    expect(result).toBe("reserved");
    expect(() => acquireProcessSlot("helpers", directory)).toThrow("capacity");
  } finally { releases.forEach(release => release()); await rm(directory, { recursive:true, force:true }); }
});
