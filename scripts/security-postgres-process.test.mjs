import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { postgresChildEnvironment, postgresProcessFailure, normalizePostgresOutput, startPostgresProcess, waitForPostgresOutput } from './security-postgres-process.mjs';

test('Windows children retain command processor/system paths without inheriting application secrets', () => {
  const env = postgresChildEnvironment('C:\\synthetic', 'C:\\PostgreSQL\\bin', 'win32');
  assert.equal(env.COMSPEC, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(env.PATH, 'C:\\PostgreSQL\\bin;C:\\Windows\\System32;C:\\Windows');
  assert.equal(env.USERPROFILE, 'C:\\synthetic');
  assert.equal(env.APPDATA, 'C:\\synthetic');
  assert.equal(env.DATABASE_URL, undefined);
  assert.equal(env.PGPASSWORD, undefined);
  assert.equal(env.PG_RESTRICT_EXEC, undefined);
});

test('failure preserves stdout, stderr and hexadecimal Windows status', () => {
  const error = postgresProcessFailure('initdb',3221226505,null,'initialization diagnostic','restricted token failure');
  assert.match(error.message,/0xC0000409/);
  assert.match(error.message,/initialization diagnostic/);
  assert.match(error.message,/restricted token failure/);
  assert.match(error.message,/not a migration-test result/);
  assert.match(postgresProcessFailure('initdb',1,null,'','').message,/no stdout or stderr captured/);
});

function syntheticNode(source, options={}) {
  return startPostgresProcess(process.execPath,['-e',source],{
    cwd:process.cwd(),env:postgresChildEnvironment(process.cwd(),path.dirname(process.execPath)),
    timeoutMs:3000,...options,
  });
}

test('parent exit resolves even when descendants keep output pipes open', async () => {
  const child=new EventEmitter();
  Object.assign(child,{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),unref(){},kill(){}});
  const session=startPostgresProcess('synthetic',[],{env:{},spawnProcess:()=>child,drainMs:10,timeoutMs:1000});
  child.stdout.write('completed');
  child.emit('exit',0,null); // No close event: a descendant holds the pipes.
  assert.deepEqual(await session.completion,{code:0,signal:null,stdout:'completed',stderr:''});
  assert.equal(child.stdout.destroyed,true);
});

test('a stalled process has a bounded lifetime', async () => {
  const session=syntheticNode('setInterval(()=>{},1000)',{timeoutMs:150});
  await assert.rejects(session.completion,error=>error.timedOut===true);
});

test('READY does not remove the interactive client lifetime limit', async () => {
  const session=syntheticNode("console.log('READY');setInterval(()=>{},1000)",{keepInputOpen:true,timeoutMs:2000});
  await waitForPostgresOutput(session,'READY',1500);
  await assert.rejects(session.completion,error=>error.timedOut===true);
});

test('abort cancels a running synthetic client', async () => {
  const controller=new AbortController();
  const session=syntheticNode("console.log('READY');setInterval(()=>{},1000)",{signal:controller.signal});
  await waitForPostgresOutput(session,'READY');
  controller.abort(new Error('synthetic cancellation'));
  await assert.rejects(session.completion,/synthetic cancellation/);
});

test('missing READY cancels the interactive client', async () => {
  const session=syntheticNode('setInterval(()=>{},1000)',{keepInputOpen:true});
  await assert.rejects(waitForPostgresOutput(session,'READY',100),/did not reach READY/);
  await assert.rejects(session.completion,error=>error.timedOut===true);
});

test('a client exiting before READY reports its output', async () => {
  const session=syntheticNode("console.error('synthetic failure');process.exitCode=1");
  await assert.rejects(waitForPostgresOutput(session,'READY'),/synthetic failure/);
});


test('SQL output normalizes Windows record separators while preserving exact values', () => {
  const expected='1.500000|1.500000|1.500000\n950.000000\n3';
  assert.equal(normalizePostgresOutput('1.500000|1.500000|1.500000\r\n950.000000\r\n3'),expected);
  assert.equal(normalizePostgresOutput(expected),expected);
  assert.equal(normalizePostgresOutput('  value \r\n\r\n'), '  value \n\n');
  assert.notEqual(normalizePostgresOutput('1.500000|1.500000|1.500000\r\n949.000000\r\n3'),expected);
});
