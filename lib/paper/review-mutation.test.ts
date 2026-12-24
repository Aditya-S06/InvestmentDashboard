import { beforeEach, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
const db=vi.hoisted(()=>({ transaction:vi.fn(),query:vi.fn(),execute:vi.fn(),find:vi.fn() }));
vi.mock('@/lib/prisma',()=>({ prisma:{ $transaction:db.transaction } }));
import { mutatePaperReview } from './review-mutation';
beforeEach(()=>{
  vi.resetAllMocks();
  db.transaction.mockImplementation(work=>work({ $queryRaw:db.query,$executeRaw:db.execute,journalReview:{ findFirst:db.find } }));
  db.find.mockResolvedValue({ id:'review' });
});
it('rejects oversized legacy reviews before a mutation callback or full hydration',async()=>{
  db.query.mockResolvedValue([{ allowed:false }]);
  const write=vi.fn();
  await expect(mutatePaperReview('owner',{ id:'review' },write)).rejects.toMatchObject({ status:413 });
  expect(write).not.toHaveBeenCalled();
  expect(db.find).toHaveBeenCalledExactlyOnceWith({ where:{ id:'review',userId:'owner' },select:{ id:true } });
  expect(db.query.mock.calls[0][0].values).toEqual([2097152,'review','owner']);
});
it('checks the result budget inside the same transaction before returning text/JSON',async()=>{
  db.query.mockResolvedValueOnce([{ allowed:true }]).mockResolvedValueOnce([{ allowed:false }]);
  const write=vi.fn().mockResolvedValue({ id:'review' });
  await expect(mutatePaperReview('owner',{ id:'review' },write)).rejects.toMatchObject({ status:413 });
  expect(write).toHaveBeenCalledTimes(1);
  expect(db.find).toHaveBeenCalledTimes(1);
  expect(db.transaction).toHaveBeenCalledWith(expect.any(Function),{ isolationLevel:Prisma.TransactionIsolationLevel.Serializable,timeout:10000 });
});
