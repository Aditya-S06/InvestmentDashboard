import { beforeEach,expect,it,vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { PGlite } from '@electric-sql/pglite';
const db=vi.hoisted(()=>({ transaction:vi.fn(),query:vi.fn(),execute:vi.fn(),find:vi.fn() }));
vi.mock('@/lib/prisma',()=>({ prisma:{ $transaction:db.transaction } }));
import { readPaperTrade, mutatePaperTrade } from './read-trade';
beforeEach(()=>{
  vi.resetAllMocks();
  db.transaction.mockImplementation(work=>work({ $queryRaw:db.query,$executeRaw:db.execute,paperTrade:{ findFirst:db.find } }));
});
it('rejects an old oversized row before transferring text and JSON',async()=>{
  db.query.mockResolvedValue([{ allowed:false }]);
  await expect(readPaperTrade('owner','trade')).rejects.toMatchObject({ status:413 });
  expect(db.find).not.toHaveBeenCalled();
});
it('checks owner and byte budget in the same snapshot as the detail read',async()=>{
  db.query.mockResolvedValue([{ allowed:true }]);db.find.mockResolvedValue({ id:'trade' });
  expect(await readPaperTrade('owner','trade')).toEqual({ id:'trade' });
  expect(db.transaction).toHaveBeenCalledWith(expect.any(Function),{ isolationLevel:Prisma.TransactionIsolationLevel.RepeatableRead,timeout:10000 });
  expect(db.query.mock.calls[0][0].values).toEqual([2*1024*1024,'trade','owner']);
  expect(db.find).toHaveBeenCalledWith({ where:{ id:'trade',userId:'owner' } });
  db.query.mockResolvedValue([]);db.find.mockClear();
  expect(await readPaperTrade('other-owner','trade')).toBeNull();
  expect(db.find).not.toHaveBeenCalled();
});

it('executes the byte guard in PostgreSQL and isolates owners', async () => {
  const pg = new PGlite();
  try {
    await pg.exec(`CREATE TABLE "PaperTrade" (id text,"userId" text,notes text);
      INSERT INTO "PaperTrade" VALUES ('large','owner',repeat('x',2097153)),('small','owner','ok');`);
    db.query.mockImplementation(async sql => (await pg.query(sql.text,sql.values)).rows);
    await expect(readPaperTrade('owner','large')).rejects.toMatchObject({ status:413 });
    expect(db.find).not.toHaveBeenCalled();
    expect(await readPaperTrade('other-owner','large')).toBeNull();
    db.find.mockResolvedValue({ id:'small' });
    expect(await readPaperTrade('owner','small')).toEqual({ id:'small' });
  } finally { await pg.close(); }
},30000);

it('guards PATCH relation hydration and rolls back an oversized updated result', async () => {
  db.query.mockResolvedValue([{ allowed:false }]);
  await expect(mutatePaperTrade('owner','large', async () => ({}))).rejects.toMatchObject({ status:413 });
  expect(db.find).not.toHaveBeenCalled();
  const pg = new PGlite();
  try {
    await pg.exec(`CREATE TABLE "PaperTrade" (id text,"userId" text,status text,notes text,"postNotes" text);
      INSERT INTO "PaperTrade" VALUES ('near-limit','owner','OPEN',repeat('x',2097000),NULL);`);
    db.find.mockResolvedValue({ id:'near-limit',status:'OPEN',fills:[],account:{} });
    db.transaction.mockImplementation(async work => {
      await pg.exec('BEGIN ISOLATION LEVEL SERIALIZABLE');
      try {
        const result = await work({
          $executeRaw: async () => {},
          $queryRaw: async (sql: Prisma.Sql) => (await pg.query(sql.text,sql.values)).rows,
          paperTrade: {
            updateMany: async ({data}: {data: {postNotes: string}}) => { await pg.query('UPDATE "PaperTrade" SET "postNotes"=$1 WHERE id=$2',[data.postNotes,'near-limit']); return { count:1 }; },
            findFirst: db.find,
          },
        });
        await pg.exec('COMMIT');return result;
      } catch(error) { await pg.exec('ROLLBACK');throw error; }
    });
    await expect(mutatePaperTrade('owner','near-limit', async () => ({ postNotes:'x'.repeat(1024) }))).rejects.toMatchObject({ status:413 });
    expect(db.find).toHaveBeenCalledTimes(1);
    expect((await pg.query('SELECT "postNotes" FROM "PaperTrade"')).rows).toEqual([{ postNotes:null }]);
  } finally { await pg.close(); }
},30000);
