import { expect, it, vi } from 'vitest';
vi.mock('@/lib/auth/require-user', () => ({ requireUser: vi.fn() }));
import { readJsonObject, journalError } from './http';

it('rejects large unused journal fields with a domain 413 response', async () => {
  const req = new Request('http://localhost/api/journal/reviews', { method: 'POST', body: JSON.stringify({ unused: 'x'.repeat(512 * 1024) }) });
  const error = await readJsonObject(req).catch(error => error);
  expect(journalError(error).status).toBe(413);
});
