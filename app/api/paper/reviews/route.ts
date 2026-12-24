import { withMutationProtection } from '@/lib/security/mutation';
export const dynamic = 'force-dynamic';

import { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { workRateLimit } from '@/lib/security/work-rate-limit';
import {
  optionalDate,
  optionalString,
  paperError,
  paperJson,
  readJsonObject,
  requirePaperUser,
} from '@/lib/paper/http';
import { getOrCreatePaperAccount } from '@/lib/paper/service';
import { readReviewPage } from '@/lib/paper/review-history';
import { mutatePaperReview } from '@/lib/paper/review-mutation';
import type { ReviewType } from '@/lib/paper/types';

const REVIEW_TYPES = new Set<ReviewType>(['DAY', 'WEEK']);

function reviewType(value: unknown): ReviewType {
  const type = String(value || '').toUpperCase() as ReviewType;
  if (!REVIEW_TYPES.has(type)) throw new Error('reviewType must be DAY or WEEK');
  return type;
}

function periodStart(value: unknown): Date {
  const date = optionalDate(value, 'periodStart');
  if (!date) throw new Error('periodStart is required');
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

async function metrics(userId: string, type: ReviewType, start: Date) {
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + (type === 'DAY' ? 1 : 7));
  // Nullable boolean grouping returns at most three rows in one DB snapshot.
  const groups = await prisma.paperTrade.groupBy({
    by: ['planFollowed'],
    where: { userId, status: 'CLOSED', closedAt: { gte: start, lt: end } },
    _sum: { realizedPnl: true },
    _count: { _all: true },
  });
  const followed = groups.find((group) => group.planFollowed === true)?._count._all ?? 0;
  const graded = groups.reduce((sum, group) => sum + (group.planFollowed != null ? group._count._all : 0), 0);
  const ruleAdherencePct = graded ? new Prisma.Decimal(followed).div(graded).mul(100) : null;
  return {
    netPnl: groups.reduce((sum, group) => sum.plus(group._sum.realizedPnl ?? 0), new Prisma.Decimal(0)),
    tradeCount: groups.reduce((sum, group) => sum + group._count._all, 0),
    ruleAdherencePct,
    adherenceSnapshot: {
      followed,
      graded,
      percent: ruleAdherencePct?.toFixed(4) ?? null,
    } as Prisma.InputJsonValue,
  };
}

function reviewGrade(value: unknown): number | null {
  if (value == null || value === '') return null;
  const grade = Number(value);
  if (!Number.isInteger(grade) || grade < 1 || grade > 5) {
    throw new Error('grade must be an integer from 1 to 5');
  }
  return grade;
}

export async function GET(request: Request) {
  const userId = await requirePaperUser();
  if (userId instanceof NextResponse) return userId;
  const limited = workRateLimit(userId, 'paperRead');
  if (limited) return limited;
  try {
    const url = new URL(request.url);
    const typeParam = url.searchParams.get('type');
    const type = typeParam ? reviewType(typeParam) : undefined;
    const from = optionalDate(url.searchParams.get('from'), 'from');
    const to = optionalDate(url.searchParams.get('to'), 'to');
    if (from && to && from > to) throw new Error('from cannot be after to');
    return paperJson(await readReviewPage(userId, { type, from, to, cursor: url.searchParams.get('cursor') }));
  } catch (error) {
    return paperError(error);
  }
}

async function POSTHandler(request: Request) {
  const userId = await requirePaperUser();
  if (userId instanceof NextResponse) return userId;
  const limited = workRateLimit(userId, 'review');
  if (limited) return limited;
  try {
    const body = await readJsonObject(request);
    const type = reviewType(body.reviewType);
    const start = periodStart(body.periodStart);
    const [account, snapshot] = await Promise.all([
      getOrCreatePaperAccount(userId),
      metrics(userId, type, start),
    ]);
    const grade = reviewGrade(body.grade);
    const reflections = optionalString(body.reflections, 'reflections') || null;
    const whatWentWell = optionalString(body.whatWentWell, 'whatWentWell') || null;
    const whatToImprove = optionalString(body.whatToImprove, 'whatToImprove') || null;
    const focusNext = optionalString(body.focusNext, 'focusNext') || null;
    const item = await mutatePaperReview(userId, { reviewType: type, periodStart: start }, tx => tx.journalReview.upsert({
      select: { id:true },
      where: { userId_reviewType_periodStart: { userId, reviewType: type, periodStart: start } },
      create: {
        accountId: account.id,
        userId,
        reviewType: type,
        periodStart: start,
        grade,
        reflections,
        whatWentWell,
        whatToImprove,
        focusNext,
        ...snapshot,
      },
      update: { grade, reflections, whatWentWell, whatToImprove, focusNext, ...snapshot },
    }));
    return paperJson(item, 201);
  } catch (error) {
    return paperError(error);
  }
}

async function PATCHHandler(request: Request) {
  const userId = await requirePaperUser();
  if (userId instanceof NextResponse) return userId;
  const limited = workRateLimit(userId, 'review');
  if (limited) return limited;
  try {
    const body = await readJsonObject(request);
    const id = optionalString(body.id, 'id', 64);
    if (!id) throw new Error('id is required');
    const current = await prisma.journalReview.findFirst({ where: { id, userId }, select: { id:true,reviewType:true,periodStart:true } });
    if (!current) return NextResponse.json({ error: 'Review not found' }, { status: 404 });

    const data: Prisma.JournalReviewUncheckedUpdateInput = {};
    if (body.grade !== undefined) data.grade = reviewGrade(body.grade);
    if (body.reflections !== undefined) {
      data.reflections = optionalString(body.reflections, 'reflections') || null;
    }
    if (body.whatWentWell !== undefined) {
      data.whatWentWell = optionalString(body.whatWentWell, 'whatWentWell') || null;
    }
    if (body.whatToImprove !== undefined) {
      data.whatToImprove = optionalString(body.whatToImprove, 'whatToImprove') || null;
    }
    if (body.focusNext !== undefined) {
      data.focusNext = optionalString(body.focusNext, 'focusNext') || null;
    }
    if (body.refreshSnapshot === true) {
      Object.assign(data, await metrics(userId, current.reviewType, current.periodStart));
    }
    const item = await mutatePaperReview(userId, { id }, async tx => {
      const result = await tx.journalReview.updateMany({ where: { id, userId }, data });
      if (!result.count) throw new Error('Review not found');
      return { id };
    });
    return paperJson(item);
  } catch (error) {
    return paperError(error);
  }
}

export const POST = withMutationProtection(POSTHandler);
export const PATCH = withMutationProtection(PATCHHandler);
