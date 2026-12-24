import { beforeEach, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
const db=vi.hoisted(() => ({ query:vi.fn(), find:vi.fn(), transaction:vi.fn(), execute:vi.fn() }));
vi.mock("@/lib/auth/require-user", () => ({ requireUser:async () => ({ userId:"owner" }) }));
vi.mock("@/lib/prisma", () => ({ prisma:{ $transaction:db.transaction } }));
import { GET } from "@/app/api/paper/export/route";
import { resetWorkRateLimitsForTests } from "@/lib/security/work-rate-limit";

beforeEach(() => {
  vi.resetAllMocks(); resetWorkRateLimitsForTests();
  db.transaction.mockImplementation(work => work({ $queryRaw:db.query, $executeRaw:db.execute, paperTrade:{ findMany:db.find } }));
  db.query.mockResolvedValue([{ trades:0n, fills:0n, bytes:0n }]); db.find.mockResolvedValue([]);
});
it("rejects over-budget histories before materializing trades", async () => {
  db.query.mockResolvedValue([{ trades:201n, fills:0n, bytes:0n }]);
  expect((await GET(new Request("http://local/api/paper/export"))).status).toBe(413);
  expect(db.find).not.toHaveBeenCalled();
});
it("uses identical owner/date scope in preflight and snapshot export", async () => {
  const response=await GET(new Request("http://local/api/paper/export?from=2026-01-01&to=2026-02-01"));
  expect(response.status).toBe(200);
  expect(db.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel:Prisma.TransactionIsolationLevel.RepeatableRead, timeout:10000 });
  const query=db.query.mock.calls[0][0];
  expect(query.values).toEqual(["owner", new Date("2026-01-01"),new Date("2026-02-01"),201,2001,2001]);
  expect(db.find.mock.calls[0][0].where).toEqual({ userId:"owner",createdAt:{ gte:new Date("2026-01-01"),lt:new Date("2026-02-01") } });
});
it("rejects invalid ranges and repeated exports before database work", async () => {
  expect((await GET(new Request("http://local/api/paper/export?from=2026-02-30"))).status).toBe(400);
  expect((await GET(new Request("http://local/api/paper/export?from=2026-03-01&to=2026-01-01"))).status).toBe(400);
  expect((await GET(new Request("http://local/api/paper/export"))).status).toBe(429);
  expect(db.transaction).not.toHaveBeenCalled();
});
