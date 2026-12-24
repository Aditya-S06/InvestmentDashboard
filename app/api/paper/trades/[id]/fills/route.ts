import { withMutationProtection } from '@/lib/security/mutation';
export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import {
  optionalDate,
  optionalString,
  paperError,
  paperJson,
  readJsonObject,
  requirePaperUser,
} from '@/lib/paper/http';
import { executePaperFill, updateTradeExcursion } from '@/lib/paper/service';
import { prisma } from '@/lib/prisma';
import { workRateLimit } from '@/lib/security/work-rate-limit';
import { fillPageInput, readFillPage } from '@/lib/paper/history';
import type { FillSide, FillType } from '@/lib/paper/types';

interface RouteContext {
  params: Promise<{ id: string }>;
}

const FILL_SIDES = new Set<FillSide>(['BUY', 'SELL']);
const FILL_TYPES = new Set<FillType>(['ENTRY', 'ADD', 'REDUCE', 'EXIT']);

export async function GET(request: Request, { params }: RouteContext) {
  const userId = await requirePaperUser();
  if (userId instanceof NextResponse) return userId;
  const limited = workRateLimit(userId, 'paperRead');
  if (limited) return limited;
  try {
    const input = fillPageInput(new URL(request.url));
    const tradeId = (await params).id;
    const trade = await prisma.paperTrade.findFirst({ where: { id: tradeId, userId }, select: { id: true } });
    if (!trade) return NextResponse.json({ error: 'Trade not found' }, { status: 404 });
    return paperJson(await readFillPage(userId, tradeId, input), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return paperError(error);
  }
}

async function POSTHandler(request: Request, { params }: RouteContext) {
  const userId = await requirePaperUser();
  if (userId instanceof NextResponse) return userId;
  const limited = workRateLimit(userId, 'paperWrite');
  if (limited) return limited;
  try {
    const body = await readJsonObject(request);
    const side = String(body.side || '').toUpperCase() as FillSide;
    const type = String(body.type || '').toUpperCase() as FillType;
    if (!FILL_SIDES.has(side)) throw new Error('side must be BUY or SELL');
    if (!FILL_TYPES.has(type)) throw new Error('type must be ENTRY, ADD, REDUCE, or EXIT');

    let trade = await executePaperFill(userId, (await params).id, {
      side,
      type,
      qty: body.qty,
      price: body.price,
      fee: body.fee,
      filledAt: optionalDate(body.filledAt, 'filledAt'),
      note: optionalString(body.note, 'note'),
    });
    if (trade.status === 'CLOSED') {
      try {
        trade = (await updateTradeExcursion(userId, trade.id)) ?? trade;
      } catch {
        // Execution is authoritative; unavailable historical data must not undo a completed fill.
      }
    }
    return paperJson(trade, 201);
  } catch (error) {
    return paperError(error);
  }
}

export const POST = withMutationProtection(POSTHandler);
