import { withMutationProtection } from '@/lib/security/mutation';
export const dynamic = 'force-dynamic';

import { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { workRateLimit } from '@/lib/security/work-rate-limit';
import { boundedPaperJson } from '@/lib/paper/limits';
import {
  PaperApiError,
  optionalString,
  paperError,
  paperJson,
  readJsonObject,
  requiredString,
  requirePaperUser,
  stringArray,
} from '@/lib/paper/http';
import {
  assertRiskWithinLimit,
  calculateTradeRisk,
  positiveInputDecimal,
  riskPercent,
  validateStop,
} from '@/lib/paper/math';
import { getPaperQuote, normalizeUsEquitySymbol } from '@/lib/paper/market';
import { bookEquity } from '@/lib/paper/service';
import type { PaperSide } from '@/lib/paper/types';
import { readPaperTradeForDisplay, clearPaperTradeDetails, mutatePaperTrade, deleteUnfilledPaperTrade } from '@/lib/paper/read-trade';

interface RouteContext {
  params: Promise<{ id: string }>;
}

function jsonValue(value: unknown, field: string): Prisma.InputJsonValue | Prisma.NullTypes.DbNull {
  if (value == null) return Prisma.DbNull;
  try {
    boundedPaperJson(value);
    return value as Prisma.InputJsonValue;
  } catch (error) {
    if (error instanceof PaperApiError) throw error;
    throw new Error(`${field} must be valid JSON`);
  }
}

export async function GET(_request: Request, { params }: RouteContext) {
  const userId = await requirePaperUser();
  if (userId instanceof NextResponse) return userId;
  const limited = workRateLimit(userId, 'paperRead');
  if (limited) return limited;
  try {
    const trade = await readPaperTradeForDisplay(userId,(await params).id);
    if (!trade) return NextResponse.json({ error: 'Trade not found' }, { status: 404 });
    return paperJson(trade, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return paperError(error);
  }
}

async function PATCHHandler(request: Request, { params }: RouteContext) {
  const userId = await requirePaperUser();
  if (userId instanceof NextResponse) return userId;
  const limited = workRateLimit(userId, 'paperWrite');
  if (limited) return limited;
  try {
    const body = await readJsonObject(request);
    const id = (await params).id;
    if (body.clearDetails === true) return paperJson(await clearPaperTradeDetails(userId, id, body));
    const symbolQuote = body.symbol == null ? null : await getPaperQuote(normalizeUsEquitySymbol(body.symbol));
    const updated = await mutatePaperTrade(userId, id, async (tx, trade) => {

      const data: Prisma.PaperTradeUncheckedUpdateInput = {};
      const requestedStatus = body.status == null ? undefined : String(body.status).toUpperCase();
      if (requestedStatus && requestedStatus !== trade.status) {
        if (requestedStatus !== 'CANCELLED' || trade.status !== 'PLANNED' || trade.fills.length > 0) {
          throw new Error('Only an unfilled planned trade can be cancelled');
        }
        data.status = 'CANCELLED';
      }

      if (trade.status === 'PLANNED') {
        const side = (body.side == null ? trade.side : String(body.side).toUpperCase()) as PaperSide;
        if (side !== 'LONG' && side !== 'SHORT') throw new Error('side must be LONG or SHORT');
        const symbol =
          body.symbol == null ? trade.symbol : normalizeUsEquitySymbol(body.symbol);
        if (symbol !== trade.symbol && symbolQuote?.symbol !== symbol) throw new Error('Symbol validation is required');
        const plannedEntry =
          body.plannedEntry === null
            ? null
            : body.plannedEntry === undefined
              ? trade.plannedEntry
              : positiveInputDecimal(body.plannedEntry as string, 'plannedEntry');
        const plannedStop =
          body.plannedStop === null
            ? trade.stop
            : body.plannedStop === undefined
              ? trade.plannedStop
              : positiveInputDecimal(body.plannedStop as string, 'plannedStop');
        const stop =
          body.stop === undefined ? trade.stop : positiveInputDecimal(body.stop as string, 'stop');
        const plannedShares =
          body.plannedShares === null
            ? null
            : body.plannedShares === undefined
              ? trade.plannedShares
              : positiveInputDecimal(body.plannedShares as string, 'plannedShares', 6);
        if (plannedEntry && plannedStop) validateStop(plannedEntry, plannedStop, side);

        let plannedRisk: Prisma.Decimal | null = null;
        let plannedRiskPct: Prisma.Decimal | null = null;
        if (plannedEntry && plannedStop && plannedShares) {
          const equity = await bookEquity(tx, userId, trade.account);
          plannedRisk = calculateTradeRisk(plannedEntry, plannedStop, plannedShares, side);
          assertRiskWithinLimit(plannedRisk, equity);
          plannedRiskPct = riskPercent(plannedRisk, equity);
          if (side === 'LONG' && plannedEntry.mul(plannedShares).gt(trade.account.cash)) {
            throw new Error('Planned long entry exceeds available cash');
          }
        }

        data.symbol = symbol;
        data.side = side;
        data.thesis =
          body.thesis === undefined ? trade.thesis : requiredString(body.thesis, 'thesis');
        data.invalidation =
          body.invalidation === undefined
            ? trade.invalidation
            : requiredString(body.invalidation, 'invalidation');
        data.plannedEntry = plannedEntry;
        data.plannedStop = plannedStop;
        data.plannedShares = plannedShares;
        data.plannedTarget =
          body.plannedTarget === null
            ? null
            : body.plannedTarget === undefined
              ? trade.plannedTarget
              : positiveInputDecimal(body.plannedTarget as string, 'plannedTarget');
        data.plannedRisk = plannedRisk;
        data.plannedRiskPct = plannedRiskPct;
        data.stop = stop;
        data.target =
          body.target === null
            ? null
            : body.target === undefined
              ? trade.target
              : positiveInputDecimal(body.target as string, 'target');
        if (body.setupTag !== undefined) data.setupTag = optionalString(body.setupTag, 'setupTag', 100) || null;
        if (body.strategyTag !== undefined) {
          data.strategyTag = optionalString(body.strategyTag, 'strategyTag', 100) || null;
        }
        if (body.preNotes !== undefined) data.preNotes = optionalString(body.preNotes, 'preNotes') || null;
        if (body.regimeSnapshot !== undefined) data.regimeSnapshot = jsonValue(body.regimeSnapshot, 'regimeSnapshot');
        if (body.quantSnapshot !== undefined) data.quantSnapshot = jsonValue(body.quantSnapshot, 'quantSnapshot');
      } else if (trade.status === 'OPEN') {
        if (body.stop !== undefined) {
          if (!trade.avgEntry) throw new Error('Open trade is missing average entry');
          const stop = positiveInputDecimal(body.stop as string, 'stop');
          validateStop(trade.avgEntry, stop, trade.side);
          const risk = calculateTradeRisk(trade.avgEntry, stop, trade.qty, trade.side);
          assertRiskWithinLimit(risk, await bookEquity(tx, userId, trade.account));
          data.stop = stop;
        }
        if (body.target !== undefined) {
          data.target = body.target === null ? null : positiveInputDecimal(body.target as string, 'target');
        }
      }

      if (body.insightMessageId !== undefined) {
        const insightMessageId = optionalString(body.insightMessageId, 'insightMessageId', 64) || null;
        if (insightMessageId) {
          const accessible = await tx.insightMessage.findFirst({
            where: { id: insightMessageId, session: { userId } },
            select: { id: true },
          });
          if (!accessible) throw new Error('insightMessageId is not accessible');
        }
        data.insightMessageId = insightMessageId;
      }
      if (body.planFollowed !== undefined) {
        if (body.planFollowed !== null && typeof body.planFollowed !== 'boolean') {
          throw new Error('planFollowed must be a boolean');
        }
        data.planFollowed = body.planFollowed as boolean | null;
      }
      if (body.emotionTags !== undefined) data.emotionTags = stringArray(body.emotionTags, 'emotionTags') ?? [];
      if (body.mistakeTags !== undefined) data.mistakeTags = stringArray(body.mistakeTags, 'mistakeTags') ?? [];
      if (body.rating !== undefined) {
        const rating = body.rating === null ? null : Number(body.rating);
        if (rating !== null && (!Number.isInteger(rating) || rating < 1 || rating > 5)) {
          throw new Error('rating must be an integer from 1 to 5');
        }
        data.rating = rating;
      }
      if (body.managementNotes !== undefined) {
        data.managementNotes = optionalString(body.managementNotes, 'managementNotes') || null;
      }
      if (body.postNotes !== undefined) data.postNotes = optionalString(body.postNotes, 'postNotes') || null;

      return data;
    });
    return paperJson(updated);
  } catch (error) {
    return paperError(error);
  }
}

async function DELETEHandler(_request: Request, { params }: RouteContext) {
  const userId = await requirePaperUser();
  if (userId instanceof NextResponse) return userId;
  const limited = workRateLimit(userId, 'paperWrite');
  if (limited) return limited;
  try {
    await deleteUnfilledPaperTrade(userId, (await params).id);
    return paperJson({ success: true });
  } catch (error) {
    return paperError(error);
  }
}

export const PATCH = withMutationProtection(PATCHHandler);
export const DELETE = withMutationProtection(DELETEHandler);
