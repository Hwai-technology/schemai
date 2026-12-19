/**
 * Code of the latest analysed alerts, so the AI can explain them.
 * It lives only in memory: the audit history never stores the user's code.
 */
export class CodeCache {
  private readonly code = new Map<string, string>();

  public constructor(private readonly maxEntries = 20) {}

  public remember(recordId: string, text: string): void {
    this.code.delete(recordId);
    this.code.set(recordId, text);
    if (this.code.size > this.maxEntries) {
      this.code.delete(this.code.keys().next().value as string);
    }
  }

  /** The code of that alert, or an empty text if it is no longer available. */
  public get(recordId: string): string {
    return this.code.get(recordId) ?? '';
  }
}
