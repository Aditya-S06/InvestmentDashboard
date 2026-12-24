import { withMutationProtection } from '@/lib/security/mutation';
export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { workRateLimit } from '@/lib/security/work-rate-limit';
import {
  journalError,
  journalJson,
  optionalString,
  readJsonObject,
  requiredDate,
  requireJournalUser,
} from '@/lib/journal/http';

export async function GET() {
  const userId = await requireJournalUser();
  if (userId instanceof NextResponse) return userId;
  try {
    const reviews = await prisma.personalReview.findMany({
      where: { userId },
      orderBy: [{ periodStart: 'desc' }, { createdAt: 'desc' }],
      take: 50,
    });
    return journalJson({
      items: reviews.map((review) => ({
        ...review,
        periodType: review.reviewType,
      })),
    });
  } catch (error) {
    return journalError(error);
  }
}

async function POSTHandler(request: Request) {
  const userId = await requireJournalUser();
  if (userId instanceof NextResponse) return userId;
  const limited = workRateLimit(userId, 'review');
  if (limited) return limited;
  try {
    const body = await readJsonObject(request);
    const reviewType = String(body.reviewType ?? body.periodType ?? 'DAY').toUpperCase();
    if (reviewType !== 'DAY' && reviewType !== 'WEEK') throw new Error('reviewType must be DAY or WEEK');
    const periodStart = requiredDate(body.periodStart, 'periodStart');
    periodStart.setUTCHours(0, 0, 0, 0);

    // One statement gives totals/count a consistent snapshot without loading trades.
    const closedInPeriod = await prisma.personalTrade.aggregate({
      where: {
        userId,
        status: 'CLOSED',
        closedAt: {
          gte: periodStart,
          lt: new Date(
            periodStart.getTime() + (reviewType === 'WEEK' ? 7 : 1) * 24 * 60 * 60 * 1000,
          ),
        },
      },
      _sum: { realizedPnl: true },
      _count: { _all: true },
    });
    const netPnl = closedInPeriod._sum.realizedPnl ?? 0;

    const review = await prisma.personalReview.upsert({
      where: {
        userId_reviewType_periodStart: {
          userId,
          reviewType,
          periodStart,
        },
      },
      create: {
        userId,
        reviewType,
        periodStart,
        grade: body.grade == null || body.grade === '' ? null : Number(body.grade),
        whatWentWell: optionalString(body.whatWentWell, 'whatWentWell'),
        whatToImprove: optionalString(body.whatToImprove, 'whatToImprove'),
        focusNext: optionalString(body.focusNext, 'focusNext'),
        netPnl,
        tradeCount: closedInPeriod._count._all,
      },
      update: {
        grade: body.grade == null || body.grade === '' ? null : Number(body.grade),
        whatWentWell: optionalString(body.whatWentWell, 'whatWentWell'),
        whatToImprove: optionalString(body.whatToImprove, 'whatToImprove'),
        focusNext: optionalString(body.focusNext, 'focusNext'),
        netPnl,
        tradeCount: closedInPeriod._count._all,
      },
    });

    return journalJson({ review: { ...review, periodType: review.reviewType } }, 201);
  } catch (error) {
    return journalError(error);
  }
}

export const POST = withMutationProtection(POSTHandler);
