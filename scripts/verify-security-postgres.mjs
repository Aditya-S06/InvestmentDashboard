// Isolated synthetic verification. Does not read app configuration, DSNs, or credential stores.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { postgresChildEnvironment, postgresProcessFailure, normalizePostgresOutput, startPostgresProcess, waitForPostgresOutput } from './security-postgres-process.mjs';

const bin = process.argv[2];
if (!bin) throw new Error('Pass the PostgreSQL bin directory. This script creates its own synthetic cluster.');
const directory = await mkdtemp(path.join(tmpdir(), 'oracle-security-pg-'));
const data = path.join(directory, 'data');
const executable = name => path.join(bin, name + (process.platform === 'win32' ? '.exe' : ''));
const env = postgresChildEnvironment(directory, bin);
const controller = new AbortController();
let phase = 'preparing temporary cluster';
const progress = message => { phase=message;console.log('[postgres verification] '+message); };
const interrupted = () => controller.abort(new Error('Verification interrupted; attempting bounded temporary-cluster shutdown.'));
process.on('SIGINT',interrupted);process.on('SIGTERM',interrupted);
const overall=setTimeout(()=>controller.abort(new Error('Verification exceeded its 180-second deadline during '+phase)),180000);
const heartbeat=setInterval(()=>console.log('[postgres verification] Still working: '+phase),10000);
const sessions=new Set();
const launch = (name,args,options={}) => {
  const session=startPostgresProcess(executable(name),args,{cwd:directory,env,signal:controller.signal,...options});
  sessions.add(session);session.completion.then(()=>sessions.delete(session),()=>sessions.delete(session));
  return session;
};
const run = async (name,args,input,options={}) => {
  const result=await launch(name,args,{input,...options}).completion;
  if(result.code!==0) throw postgresProcessFailure(name,result.code,result.signal,result.stdout,result.stderr);
  return result.stdout;
};
let port;
const clientArgs=['-X','--no-password','-h','127.0.0.1','-p',String(port),'-U','postgres','-d','postgres','-qAt','-v','ON_ERROR_STOP=1','-v','VERBOSITY=sqlstate'];
const sqlEnv={...env,PGOPTIONS:'-c statement_timeout=45000 -c lock_timeout=5000 -c idle_in_transaction_session_timeout=20000'};
const sql = async text => normalizePostgresOutput(await run('psql',clientArgs,text,{env:sqlEnv,timeoutMs:60000}));
let started=false;
let failure;
try {
  console.log('[postgres verification] Synthetic directory: '+directory);
  progress('Allocating loopback port (5-second limit)');
  const listener=net.createServer();
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{listener.close();reject(new Error('Loopback port allocation timed out'));},5000);
    listener.once('error',error=>{clearTimeout(timer);reject(error);});
    listener.listen(0,'127.0.0.1',()=>{
      port=listener.address().port;
      listener.close(error=>{clearTimeout(timer);if(error)reject(error);else resolve();});
    });
  });
  clientArgs[clientArgs.indexOf('-p')+1]=String(port);
  progress('Initializing isolated synthetic cluster (60-second limit)');
  await run('initdb',['-D',data,'-A','trust','-U','postgres','--no-locale','--encoding=UTF8'],undefined,{timeoutMs:60000});
  progress('Starting temporary PostgreSQL server (40-second limit)');
  started=true; // Cleanup must attempt a stop even if startup reports a timeout.
  await run('pg_ctl',['-D',data,'-l',path.join(directory,'synthetic-server.log'),'-o','-h 127.0.0.1 -p '+port,'-t','30','-w','start'],undefined,{timeoutMs:40000});
  progress('Creating 100,000 synthetic fills (60-second limit)');
  await sql(`CREATE TABLE "PaperTrade" (id text PRIMARY KEY,qty decimal(20,6) NOT NULL,"userId" text DEFAULT 'owner',"createdAt" timestamp DEFAULT '2026-01-01',status text DEFAULT 'CLOSED',"closedAt" timestamp DEFAULT '2026-01-02');
    CREATE TABLE "PaperTradeFill" (id text PRIMARY KEY,"tradeId" text REFERENCES "PaperTrade"(id) ON DELETE CASCADE,type text NOT NULL,qty decimal(20,6) NOT NULL,"filledAt" timestamp(3) NOT NULL,"createdAt" timestamp(3) NOT NULL);
    CREATE TABLE synthetic_account (id text PRIMARY KEY,cash decimal(20,6));
    INSERT INTO "PaperTrade" (id,qty) VALUES ('large',0),('concurrent',1);
    INSERT INTO synthetic_account VALUES ('account',1000);
    INSERT INTO "PaperTradeFill" SELECT n::text,'large',CASE WHEN n%2=1 THEN 'ENTRY' ELSE 'EXIT' END,0.125,timestamp '2026-01-01'+n*interval '1 second',timestamp '2026-01-01'+n*interval '1 second' FROM generate_series(1,100000) n;
    INSERT INTO "PaperTradeFill" VALUES ('initial','concurrent','ENTRY',1,'2026-01-01','2026-01-01');`);
  const migration=await readFile(new URL('../prisma/migrations/20261026000000_paper_history_aggregates/migration.sql',import.meta.url),'utf8');
  progress('Applying aggregate migration and checking totals');
  await sql(migration);
  assert.equal((await sql(`SELECT "historyClosedQty"::text||'|'||"historyOpenQty"::text||'|'||"historyMaxQty"::text FROM "PaperTrade" WHERE id='large';`)).trim(),'6250.000000|0.000000|0.125000');
  progress('Checking bounded-history index plan');
  const plan=await sql(`ANALYZE "PaperTradeFill"; EXPLAIN (ANALYZE,FORMAT JSON) SELECT id FROM "PaperTradeFill" WHERE "tradeId"='large' AND ("filledAt","createdAt",id) > (timestamp '2026-01-02',timestamp '2026-01-02','86400') ORDER BY "filledAt","createdAt",id LIMIT 101;`);
  assert.match(plan,/PaperTradeFill_tradeId_filledAt_createdAt_id_idx/);
  progress('Checking concurrent serializable transactions (25-second client limits)');
  const openTransaction=async()=>{
    const session=launch('psql',clientArgs,{env:sqlEnv,keepInputOpen:true,timeoutMs:25000,label:'Concurrent psql'});
    session.child.stdin.write(`BEGIN ISOLATION LEVEL SERIALIZABLE; SELECT cash FROM synthetic_account WHERE id='account'; SELECT qty FROM "PaperTrade" WHERE id='concurrent'; SELECT 'READY';
`);
    await waitForPostgresOutput(session,'READY');
    return session;
  };
  const [a,b]=await Promise.all([openTransaction(),openTransaction()]);
  const writeFill=id=>`INSERT INTO "PaperTradeFill" VALUES ('${id}','concurrent','ADD',0.25,'2026-01-02','2026-01-02'); UPDATE "PaperTrade" SET qty=qty+0.25 WHERE id='concurrent'; UPDATE synthetic_account SET cash=cash-25 WHERE id='account'; COMMIT;`;
  a.child.stdin.end(writeFill('worker-a'));assert.equal((await a.completion).code,0);
  b.child.stdin.end(writeFill('worker-b'));const conflict=await b.completion;
  assert.notEqual(conflict.code,0);assert.match(conflict.stderr,/40001/);
  // Retry only after PostgreSQL confirms the rival transaction rolled back.
  progress('Retrying confirmed serialization conflict and reconciling balances');
  await sql('BEGIN ISOLATION LEVEL SERIALIZABLE; '+writeFill('worker-b'));
  assert.equal((await sql(`SELECT qty::text||'|'||"historyOpenQty"::text||'|'||"historyMaxQty"::text FROM "PaperTrade" WHERE id='concurrent'; SELECT cash::text FROM synthetic_account; SELECT count(*) FROM "PaperTradeFill" WHERE "tradeId"='concurrent';`)).trim(),'1.500000|1.500000|1.500000\n950.000000\n3');
  progress('Checking rollback, immutable ledger, and cascade deletion');
  const mutation=await sql(`BEGIN; INSERT INTO "PaperTradeFill" VALUES ('rolled','concurrent','ADD',0.25,'2026-01-03','2026-01-03'); ROLLBACK; SELECT "historyOpenQty"::text FROM "PaperTrade" WHERE id='concurrent';`);
  assert.equal(mutation.trim(),'1.500000');
  await assert.rejects(sql(`UPDATE "PaperTradeFill" SET qty=2 WHERE id='initial';`),/P0001/);
  await sql(`DELETE FROM "PaperTrade" WHERE id='concurrent';`);
  assert.equal((await sql(`SELECT count(*) FROM "PaperTradeFill" WHERE "tradeId"='concurrent';`)).trim(),'0');

} catch (error) {
  failure=error;
  throw error;
} finally {
  clearTimeout(overall);
  for (const session of sessions) session.cancel(new Error('Verification finished; closing remaining synthetic clients'));
  progress('Shutting down temporary cluster (20-second limit)');
  let safeToRemove=!started && !failure?.timedOut && !controller.signal.aborted;
  if(!started && !safeToRemove) console.error('Temporary cluster retained at '+directory+' because initialization was interrupted or timed out.');
  try {
    if(started) {
      try { await run('pg_ctl',['-D',data,'-m','fast','-t','15','-w','stop'],undefined,{signal:undefined,timeoutMs:20000});safeToRemove=true; }
      catch (cleanupError) {
        console.error('Temporary cluster retained at '+directory+' because shutdown could not be confirmed.');
        console.error('Scoped shutdown command: '+JSON.stringify(executable('pg_ctl'))+' -D '+JSON.stringify(data)+' -m fast -t 15 -w stop');
        if(!failure) throw cleanupError;
        console.error('Cleanup: '+cleanupError.message);
      }
    }
    // Never remove storage if shutdown is uncertain.
    if(safeToRemove) {
      assert.equal(path.dirname(directory),tmpdir());
      await rm(directory,{recursive:true,force:true});
    }
  } finally {
    clearInterval(heartbeat);
    process.removeListener('SIGINT',interrupted);process.removeListener('SIGTERM',interrupted);
  }
}
console.log(JSON.stringify({ engine:'PostgreSQL',migrationFills:100000,indexPlan:true,independentConnections:2,serializationConflict:'40001',retryReconciled:true,rollback:true,immutableLedger:true,cascade:true }));
