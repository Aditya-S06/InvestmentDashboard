import { expect, it, vi } from "vitest";
import { retryPaperConflict } from "./transaction";

it("retries only confirmed serialization rollbacks, with a fixed attempt budget", async () => {
  const work = vi.fn().mockRejectedValueOnce({ code: "P2034" }).mockResolvedValue("ok");
  expect(await retryPaperConflict(work)).toBe("ok");
  expect(work).toHaveBeenCalledTimes(2);
  const busy = vi.fn().mockRejectedValue({ code: "P2034" });
  await expect(retryPaperConflict(busy)).rejects.toMatchObject({ status:409 });
  expect(busy).toHaveBeenCalledTimes(3);
  const ambiguous = vi.fn().mockRejectedValue(new Error("connection lost"));
  await expect(retryPaperConflict(ambiguous)).rejects.toThrow("connection lost");
  expect(ambiguous).toHaveBeenCalledTimes(1);
});
