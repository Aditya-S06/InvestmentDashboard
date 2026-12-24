import path from 'node:path';
import { spawn } from 'node:child_process';

// Explicit allowlist: never inherit app variables, credential paths, or user shell profiles.
export function postgresChildEnvironment(directory, bin, platform = process.platform) {
  const env = {
    TEMP: directory, TMP: directory, TMPDIR: directory, HOME: directory,
    PGPASSFILE: path.join(directory, 'absent-password-file'),
    PGSERVICEFILE: path.join(directory, 'absent-service-file'),
    PGCONNECT_TIMEOUT: '5', PGSSLMODE: 'disable',
  };
  if (platform === 'win32') {
    const windows = 'C:\\Windows';
    Object.assign(env, {
      SystemRoot: windows, WINDIR: windows, SystemDrive: 'C:',
      COMSPEC: path.win32.join(windows, 'System32', 'cmd.exe'),
      PATH: [bin, path.win32.join(windows, 'System32'), windows].join(';'),
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory,
    });
  } else env.PATH = [bin, '/usr/bin', '/bin'].join(':');
  return env;
}

// Normalize platform record separators without changing SQL values or whitespace.
export function normalizePostgresOutput(output) {
  return output.replace(/\r\n/g, '\n');
}

export function postgresProcessFailure(name, code, signal, stdout, stderr) {
  const hex = Number.isInteger(code) && code > 0x7fffffff ? ' / 0x' + (code >>> 0).toString(16).toUpperCase() : '';
  const output = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n').slice(-8192);
  const hint = name === 'initdb' ? '\nThe temporary cluster did not initialize. This is not a migration-test result. No existing application database was used.' : '';
  return new Error(name + ' failed (' + (code ?? 'no exit code') + hex + (signal ? ', signal ' + signal : '') + '):\n' + (output || '[no stdout or stderr captured]') + hint);
}


/** A helper exiting is distinct from its inherited output pipes closing. Bound both waits. */
export function startPostgresProcess(executable, args, {
  cwd, env, input, keepInputOpen = false, signal, timeoutMs = 45000,
  label = path.basename(executable), spawnProcess = spawn, drainMs = 100,
}) {
  if (signal?.aborted) throw signal.reason ?? new Error(label + ' cancelled');
  const child = spawnProcess(executable, args, { cwd, env, windowsHide: true, stdio: ['pipe','pipe','pipe'] });
  let stdout = '', stderr = '', settled = false, timer, drain;
  let resolveCompletion, rejectCompletion;
  const completion = new Promise((resolve,reject) => { resolveCompletion=resolve;rejectCompletion=reject; });
  // An interactive caller may still be waiting for READY when completion rejects.
  completion.catch(() => {});
  const detach = () => {
    clearTimeout(timer);clearTimeout(drain);
    signal?.removeEventListener('abort', onAbort);
    child.stdin?.destroy();child.stdout?.destroy();child.stderr?.destroy();
    child.unref();
  };
  const finish = (error,result) => {
    if (settled) return;
    settled = true;detach();
    if (error) rejectCompletion(error); else resolveCompletion(result);
  };
  const cancel = error => {
    if (settled) return;
    try { child.kill('SIGKILL'); } catch {}
    finish(error);
  };
  const onAbort = () => cancel(signal.reason ?? new Error(label + ' cancelled'));
  child.stdout.on('data',chunk => { stdout=(stdout+chunk.toString()).slice(-65536); });
  child.stderr.on('data',chunk => { stderr=(stderr+chunk.toString()).slice(-65536); });
  child.stdin.on('error',()=>{});
  child.once('error',error => finish(error));
  child.once('exit',(code,exitSignal) => {
    if (settled) return;
    // pg_ctl can leave server descendants holding pipe handles after it exits.
    drain=setTimeout(()=>finish(null,{ code,signal:exitSignal,stdout,stderr }),drainMs);
  });
  child.once('close',(code,exitSignal) => finish(null,{ code,signal:exitSignal,stdout,stderr }));
  timer=setTimeout(() => {
    const error=new Error(label+' timed out after '+Math.ceil(timeoutMs/1000)+' seconds.\n'+[stdout.trim(),stderr.trim()].filter(Boolean).join('\n').slice(-8192));
    error.timedOut=true;cancel(error);
  },timeoutMs);
  signal?.addEventListener('abort',onAbort,{ once:true });
  if (signal?.aborted) onAbort();
  if (!settled && !keepInputOpen) child.stdin.end(input);
  return { child,completion,cancel,get stdout(){ return stdout; } };
}

export function waitForPostgresOutput(session, marker, timeoutMs = 10000) {
  return new Promise((resolve,reject) => {
    let done=false;
    const finish = error => {
      if(done) return;
      done=true;clearTimeout(timer);session.child.stdout.removeListener('data',check);
      if(error) reject(error);else resolve();
    };
    const check = () => { if(session.stdout.includes(marker)) finish(); };
    const timer=setTimeout(()=>{
      const error=new Error('Concurrent PostgreSQL client did not reach '+marker+' within '+Math.ceil(timeoutMs/1000)+' seconds');
      error.timedOut=true;session.cancel(error);finish(error);
    },timeoutMs);
    session.child.stdout.on('data',check);
    session.completion.then(result=>finish(postgresProcessFailure('psql',result.code,result.signal,result.stdout,result.stderr)),finish);
    check();
  });
}
