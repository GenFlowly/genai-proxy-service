import { untilAborted } from '../runner/mcp-bridge/questions';

/**
 * The line the app's dialogs wait in: one is open at a time, whatever asks (both MCP gates, a run, a
 * path, a secret, a confirmation, a folder), so that none comes up over another, under a click that
 * was meant for it.
 */
export class DialogLine {
  private last: Promise<unknown> = Promise.resolve();
  private closedAt = Number.NEGATIVE_INFINITY;

  /** Waits until every dialog before this one is gone, or `signal` aborts; the function it answers lets the next one in. */
  async enter(signal?: AbortSignal): Promise<() => void> {
    const before = this.last;
    let done: () => void = () => undefined;
    this.last = Promise.all([before, new Promise<void>((resolve) => { done = resolve; })]);
    await untilAborted(before, signal);
    return () => {
      this.closedAt = Date.now();
      done();
    };
  }

  /** How long ago the last dialog closed. */
  sinceLast(): number {
    return Date.now() - this.closedAt;
  }
}
