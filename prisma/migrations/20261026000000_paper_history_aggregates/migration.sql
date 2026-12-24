BEGIN;
LOCK TABLE "PaperTrade", "PaperTradeFill" IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE "PaperTrade"
  ADD COLUMN "historyClosedQty" DECIMAL(20,6) NOT NULL DEFAULT 0,
  ADD COLUMN "historyOpenQty" DECIMAL(20,6) NOT NULL DEFAULT 0,
  ADD COLUMN "historyMaxQty" DECIMAL(20,6) NOT NULL DEFAULT 0,
  ADD COLUMN "historyLastAt" TIMESTAMP(3);

WITH running AS (
  SELECT "tradeId", "filledAt", type, qty,
    SUM(CASE WHEN type IN ('ENTRY', 'ADD') THEN qty ELSE -qty END) OVER (
      PARTITION BY "tradeId" ORDER BY "filledAt", "createdAt", id ROWS UNBOUNDED PRECEDING
    ) AS open_qty
  FROM "PaperTradeFill"
), totals AS (
  SELECT "tradeId", COALESCE(SUM(qty) FILTER (WHERE type IN ('REDUCE', 'EXIT')), 0) AS closed_qty,
    SUM(CASE WHEN type IN ('ENTRY', 'ADD') THEN qty ELSE -qty END) AS open_qty,
    MAX(open_qty) AS max_qty, MAX("filledAt") AS last_at
  FROM running GROUP BY "tradeId"
)
UPDATE "PaperTrade" trade SET "historyClosedQty" = totals.closed_qty,
  "historyOpenQty" = totals.open_qty, "historyMaxQty" = totals.max_qty, "historyLastAt" = totals.last_at
FROM totals WHERE trade.id = totals."tradeId";

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM (
    SELECT qty, SUM(CASE WHEN type IN ('ENTRY', 'ADD') THEN qty ELSE -qty END) OVER (
      PARTITION BY "tradeId" ORDER BY "filledAt", "createdAt", id ROWS UNBOUNDED PRECEDING
    ) AS open_qty FROM "PaperTradeFill"
  ) ledger WHERE qty <= 0 OR open_qty < 0) THEN
    RAISE EXCEPTION 'Paper fill ledger requires reconciliation before aggregate migration';
  END IF;
  IF EXISTS (SELECT 1 FROM "PaperTrade" WHERE "historyOpenQty" <> qty OR "historyOpenQty" < 0 OR "historyMaxQty" < "historyOpenQty") THEN
    RAISE EXCEPTION 'Paper fill ledger requires reconciliation before aggregate migration';
  END IF;
END $$;

CREATE FUNCTION maintain_paper_history() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE delta DECIMAL(20,6); previous_at TIMESTAMP(3); previous_qty DECIMAL(20,6);
BEGIN
  IF TG_OP <> 'INSERT' THEN
    IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM "PaperTrade" WHERE id = OLD."tradeId") THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Paper fill ledger is immutable';
  END IF;
  SELECT "historyLastAt", "historyOpenQty" INTO previous_at, previous_qty FROM "PaperTrade" WHERE id = NEW."tradeId" FOR UPDATE;
  IF previous_at IS NOT NULL AND NEW."filledAt" < previous_at THEN RAISE EXCEPTION 'Paper fills must be chronological'; END IF;
  delta := CASE WHEN NEW.type IN ('ENTRY', 'ADD') THEN NEW.qty ELSE -NEW.qty END;
  IF NEW.qty <= 0 OR previous_qty + delta < 0 THEN RAISE EXCEPTION 'Paper fill quantity is invalid'; END IF;
  UPDATE "PaperTrade" SET
    "historyClosedQty" = "historyClosedQty" + CASE WHEN NEW.type IN ('REDUCE', 'EXIT') THEN NEW.qty ELSE 0 END,
    "historyMaxQty" = GREATEST("historyMaxQty", "historyOpenQty" + delta),
    "historyOpenQty" = "historyOpenQty" + delta, "historyLastAt" = NEW."filledAt"
  WHERE id = NEW."tradeId";
  RETURN NEW;
END $$;
CREATE TRIGGER paper_history_ledger AFTER INSERT OR UPDATE OR DELETE ON "PaperTradeFill"
FOR EACH ROW EXECUTE FUNCTION maintain_paper_history();
DROP INDEX IF EXISTS "PaperTradeFill_tradeId_filledAt_idx";
CREATE INDEX "PaperTradeFill_tradeId_filledAt_createdAt_id_idx" ON "PaperTradeFill" ("tradeId", "filledAt", "createdAt", id);
CREATE INDEX "PaperTrade_userId_createdAt_id_idx" ON "PaperTrade" ("userId", "createdAt", id);
CREATE INDEX "PaperTrade_userId_status_closedAt_id_idx" ON "PaperTrade" ("userId", status, "closedAt", id);
COMMIT;
