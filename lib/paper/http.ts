import 'server-only';

import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth/require-user';
import * as shared from '@/lib/http/json';
import { assertPaperJsonDepth, boundedPaperJson, PAPER_LIMITS } from './limits';

import { PaperApiError } from './error';
import { ProcessBusyError } from '@/lib/security/process-admission';
export { PaperApiError } from './error';

const fail = (message: string, status = 400) => new PaperApiError(message, status);

export async function requirePaperUser(): Promise<string | NextResponse> {
  const auth = await requireUser();
  return auth instanceof NextResponse ? auth : auth.userId;
}

export function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  return shared.readJsonObject(request, fail, PAPER_LIMITS.requestBytes);
}

export function paperJson(data: unknown, init?: ResponseInit | number): NextResponse {
  try { assertPaperJsonDepth(data); } catch (error) {
    if (!(error instanceof PaperApiError)) throw error;
    return NextResponse.json({ error: error.message }, { status: error.status, headers: { 'Cache-Control': 'no-store' } });
  }
  const body = JSON.stringify(shared.jsonSafe(data));
  if (Buffer.byteLength(body, 'utf8') > PAPER_LIMITS.responseBytes) return NextResponse.json({ error: 'Response exceeds the 4 MiB limit. Request a smaller scope.' }, { status: 413,headers:{ 'Cache-Control':'no-store' } });
  const responseInit = typeof init === 'number' ? { status: init } : init;
  return new NextResponse(body, { ...responseInit, headers: { ...Object.fromEntries(new Headers(responseInit?.headers)), 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

export function paperError(error: unknown): NextResponse {
  if (error instanceof ProcessBusyError) return NextResponse.json({ error:error.message }, { status:503,headers:{ 'Retry-After':'3','Cache-Control':'no-store' } });
  if (error instanceof PaperApiError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  const conflict = shared.uniqueConstraintResponse(error);
  if (conflict) return conflict;

  const message = error instanceof Error ? error.message : 'Paper portfolio request failed';
  const validationMessage =
    /must|required|cannot|exceed|invalid|only|missing|below|above|position|risk|equity|cash|USD-listed/i.test(message);
  return NextResponse.json(
    { error: validationMessage ? message : 'Paper portfolio request failed' },
    { status: validationMessage ? 400 : 500 },
  );
}

export function optionalString(value: unknown, field: string, maxLength = 20_000) {
  const text = shared.optionalString(value, field, fail, maxLength);
  if (text && Buffer.byteLength(text, 'utf8') > PAPER_LIMITS.jsonBytes) throw new PaperApiError(`${field} exceeds the 64 KiB text limit`, 413);
  return text;
}

export function requiredString(value: unknown, field: string, maxLength = 20_000) {
  const text = optionalString(value, field, maxLength);
  if (!text) throw fail(`${field} is required`);
  return text;
}

export function stringArray(value: unknown, field: string) {
  const items = shared.stringArray(value, field, fail);
  if (items) boundedPaperJson(items);
  return items;
}

export function optionalDate(value: unknown, field: string) {
  return shared.optionalDate(value, field, fail);
}
