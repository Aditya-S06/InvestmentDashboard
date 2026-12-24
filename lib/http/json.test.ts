import { expect, it } from 'vitest';
import { readJsonObject } from './json';
const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });
const request = (body: string | Uint8Array, headers?: Record<string, string>) => new Request('http://localhost', { method: 'POST', body: typeof body === 'string' ? body : new Uint8Array(body).buffer, headers });

it('enforces actual streamed bytes with absent or dishonest Content-Length', async () => {
  for (const headers of [undefined, { 'content-length': '1' }]) {
    await expect(readJsonObject(request(JSON.stringify({ ignored: 'x'.repeat(256 * 1024) }), headers), fail)).rejects.toMatchObject({ status: 413 });
  }
});
it('rejects excessive nesting and invalid UTF-8, preserving domain status', async () => {
  await expect(readJsonObject(request('{"x":'.repeat(34) + '0' + '}'.repeat(34)), fail)).rejects.toMatchObject({ status: 413 });
  await expect(readJsonObject(request(new Uint8Array([123,34,120,34,58,34,255,34,125])), fail)).rejects.toMatchObject({ status: 400 });
  expect(await readJsonObject(request('{"x":"😀"}'), fail)).toEqual({ x: '😀' });
});
it('does not wait for an uncooperative stream cancellation', async () => {
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(1025)); }, cancel() { return new Promise(() => {}); } });
  const req = new Request('http://localhost', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
  await expect(readJsonObject(req, fail, 1024)).rejects.toMatchObject({ status: 413 });
});
