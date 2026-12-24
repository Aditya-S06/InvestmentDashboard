import { PaperApiError } from "./error";

export async function retryPaperConflict<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await work(); } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "P2034") throw error;
      if (attempt >= 2) throw new PaperApiError("Paper account changed concurrently. Refresh and retry.", 409);
      await new Promise(resolve => setTimeout(resolve, 10 + Math.floor(Math.random() * 20)));
    }
  }
}
