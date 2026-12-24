\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '5s';
EXPLAIN (ANALYZE, BUFFERS)
SELECT fill.id, fill.qty, fill."filledAt" FROM "PaperTradeFill" fill
JOIN "PaperTrade" trade ON trade.id = fill."tradeId"
WHERE fill."tradeId" = :'trade_id' AND trade."userId" = :'owner_id'
ORDER BY fill."filledAt" DESC, fill."createdAt" DESC, fill.id DESC LIMIT 101;
EXPLAIN (ANALYZE, BUFFERS)
SELECT id FROM "PaperTrade" WHERE "userId" = :'owner_id'
ORDER BY "createdAt", id LIMIT 201;
EXPLAIN (ANALYZE, BUFFERS)
SELECT id FROM "PaperTrade" WHERE "userId" = :'owner_id' AND status = 'CLOSED'
ORDER BY "closedAt", id LIMIT 5001;
SELECT COUNT(*) AS inconsistent_trade_count FROM "PaperTrade"
WHERE "userId" = :'owner_id' AND (qty <> "historyOpenQty" OR "historyOpenQty" < 0 OR "historyMaxQty" < "historyOpenQty");
ROLLBACK;
