import { mkdirSync, rmdirSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const PROCESS_LIMITS = Object.freeze({ helpers: 8, controls: 2, supervisors: 2 });
export type ProcessPool = keyof typeof PROCESS_LIMITS | 'observations';

export class ProcessBusyError extends Error {
  readonly status = 503;
  constructor() { super("Process capacity is busy or unavailable. Retry shortly."); }
}

export function acquireProcessSlot(pool: ProcessPool, directory = process.env.ORACLE_PROCESS_ADMISSION_DIR || path.join(process.cwd(), ".data", "process-admission")): () => void {
  try { mkdirSync(directory, { recursive: true }); } catch { throw new ProcessBusyError(); }
  // Observers share the control pool but cannot occupy slot zero. Cancellation
  // can use either slot; this reserves capacity without increasing total children.
  const physicalPool = pool === 'observations' ? 'controls' : pool;
  const firstSlot = pool === 'observations' ? 1 : 0;
  for (let slot = firstSlot; slot < PROCESS_LIMITS[physicalPool]; slot++) {
    const lease = path.join(directory, `${physicalPool}-${slot}`);
    try { mkdirSync(lease); } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") continue;
      throw new ProcessBusyError();
    }
    const marker = path.join(lease, randomUUID());
    try { writeFileSync(marker, "", { flag: "wx" }); } catch {
      try { rmdirSync(lease); } catch {}
      throw new ProcessBusyError();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try { unlinkSync(marker); rmdirSync(lease); } catch {}
    };
  }
  throw new ProcessBusyError();
}
