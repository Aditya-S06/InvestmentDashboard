export class PaperApiError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = "PaperApiError";
  }
}
