import { workRateLimit } from '@/lib/security/work-rate-limit';
import { withMutationProtection } from '@/lib/security/mutation';
export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { paperError, paperJson, readJsonObject, requirePaperUser } from '@/lib/paper/http';
import { resetPaperAccount } from '@/lib/paper/service';

async function POSTHandler(request: Request) {
  const userId = await requirePaperUser();
  if (userId instanceof NextResponse) return userId;
  const limited = workRateLimit(userId, 'paperWrite');
  if (limited) return limited;
  try {
    const body = await readJsonObject(request);
    return paperJson({
      account: await resetPaperAccount(userId, body.startingEquity),
      reset: true,
    });
  } catch (error) {
    return paperError(error);
  }
}

export const POST = withMutationProtection(POSTHandler);
