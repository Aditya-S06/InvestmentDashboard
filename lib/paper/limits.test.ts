import { expect, it, vi } from "vitest";
vi.mock("@/lib/auth/require-user", () => ({ requireUser: vi.fn() }));
import { boundedPaperJson, PAPER_LIMITS } from "./limits";
import { readJsonObject, paperJson, optionalString } from "./http";

it("counts UTF-8 bytes and preserves exact JSON boundaries", () => {
  expect(Buffer.byteLength(boundedPaperJson("x".repeat(PAPER_LIMITS.jsonBytes-2)))).toBe(PAPER_LIMITS.jsonBytes);
  expect(() => boundedPaperJson("😀".repeat(20000))).toThrow("64 KiB");
  expect(() => optionalString("😀".repeat(18000), "notes", 50000)).toThrow("64 KiB");
});

it("limits streamed requests even with missing or dishonest content lengths", async () => {
  for (const headers of [new Headers(), new Headers({ "content-length":"1" })]) {
    const request = new Request("http://local", { method:"POST", body:JSON.stringify({ text:"x".repeat(PAPER_LIMITS.requestBytes) }), headers });
    await expect(readJsonObject(request)).rejects.toMatchObject({ status:413 });
  }
  await expect(readJsonObject(new Request("http://local", { method:"POST", body:"[]" }))).rejects.toMatchObject({ status:400 });
  let nested: unknown = {};
  for (let i=0;i<34;i++) nested={ nested };
  await expect(readJsonObject(new Request("http://local", { method:"POST", body:JSON.stringify(nested) }))).rejects.toMatchObject({ status:413 });
  expect(await readJsonObject(new Request("http://local", { method:"POST", body:'{"ok":true}' }))).toEqual({ ok:true });
});

it("bounds response bytes and keeps success responses uncached", () => {
  expect(paperJson({ notes:"x".repeat(PAPER_LIMITS.responseBytes) }).status).toBe(413);
  expect(paperJson({ ok:true }).headers.get("cache-control")).toBe("no-store");
});

it("rejects deeply nested legacy values before recursive serialization", async () => {
  let value: unknown = {};
  for (let i = 0; i < 10000; i++) value = { nested: value };
  expect(() => boundedPaperJson(value)).toThrow("nesting");
  const response = paperJson({ snapshot: value });
  expect(response.status).toBe(413);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ error: "JSON nesting exceeds the supported limit" });
});
