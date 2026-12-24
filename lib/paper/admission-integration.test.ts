import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
vi.mock('@/lib/python-runner', () => ({ runPython: vi.fn() }));
import { runPython } from '@/lib/python-runner';
import { getPaperQuotes } from './market';
import { acquireProcessSlot, PROCESS_LIMITS } from '@/lib/security/process-admission';
import { createFilesystemWorkRateBackend, setWorkRateBackendForTests, workRateLimit } from '@/lib/security/work-rate-limit';

afterEach(() => vi.resetAllMocks());
it('combines real shared admission with portfolio fan-out and preserves cancellation capacity', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'oracle-admission-integration-'));
  const restore = setWorkRateBackendForTests(createFilesystemWorkRateBackend(path.join(directory,'rates'), () => 100000));
  let active = 0, peak = 0;
  const releases: (() => void)[] = [];
  try {
    vi.mocked(runPython).mockImplementation(async () => {
      const release = acquireProcessSlot('helpers', path.join(directory,'slots'));
      peak = Math.max(peak, ++active);
      try { await new Promise(resolve => setTimeout(resolve,1)); return { price:100,currency:'USD' }; }
      finally { active--; release(); }
    });
    expect(workRateLimit('owner','paperRead')).toBeNull();
    expect(Object.keys(await getPaperQuotes(['A','B','C','D','E','F','G','H','I']))).toHaveLength(9);
    expect(peak).toBeLessThanOrEqual(4);
    expect(await readdir(path.join(directory,'slots'))).toHaveLength(0);
    for (let i=0;i<PROCESS_LIMITS.helpers;i++) releases.push(acquireProcessSlot('helpers',path.join(directory,'slots')));
    await expect(getPaperQuotes(['A'])).rejects.toMatchObject({ status:503 });
    releases.push(acquireProcessSlot('observations',path.join(directory,'slots')));
    releases.push(acquireProcessSlot('controls',path.join(directory,'slots')));
  } finally { restore(); releases.forEach(release => release()); await rm(directory,{recursive:true,force:true}); }
});
