/**
 * Serial write queue (one per process): evidence and ledger rows are written in order.
 *  - An interactive item (appendNow) goes to the front; on a network/5xx error it is retried after 0.25 / 1 / 4 s,
 *    then the error returns to the caller (the operation is not done without evidence). An interactive item is never dropped.
 *  - A background item (journal, ledger, brain event) is retried while waiting at the head (1 s → 5 min);
 *    if the buffer exceeds 5,000 items or 64 MB, the oldest unstarted journal item is dropped first,
 *    or if none, the oldest unstarted background item, and it is logged loudly.
 *  - A permanent error (4xx; except 409/408/429) is not retried: the item is dropped, the queue does not clog.
 */

export class QueueDropped extends Error {}

interface Item<T> {
  run: () => Promise<T>;
  resolve: (v: T) => void;
  reject: (err: unknown) => void;
  interactive: boolean;
  started: boolean;
  tries: number;
  /** estimated memory (bytes): body + metadata */
  bytes: number;
  /** item kind (e.g. journal, ai-event, ledger): on overflow journal items are dropped first */
  label: string;
}

/** Byte limit of the background buffer */
export const QUEUE_MAX_BYTES = 64 * 1024 * 1024;

const retryable = (err: unknown): boolean => {
  const status = (err as { status?: number })?.status;
  if (typeof status !== 'number') return true; // network error, timeout
  return status >= 500 || status === 408 || status === 429;
};

export class AppendQueue {
  private items: Array<Item<unknown>> = [];
  private working = false;
  private wake: (() => void) | null = null;
  private sleepTimer: NodeJS.Timeout | null = null;
  dropped = 0;
  droppedBytes = 0;
  /** estimated total size of the pending background items */
  private backgroundBytes = 0;

  constructor(
    private readonly opts: { max?: number; maxBytes?: number; interactiveDelays?: number[]; backoffMs?: (tries: number) => number; log?: (line: string) => void } = {},
  ) {}

  get size(): number {
    return this.items.length;
  }

  /** estimated size of the pending background items (bytes) */
  get bytes(): number {
    return this.backgroundBytes;
  }

  push<T>(run: () => Promise<T>, interactive = false, meta: { bytes?: number; label?: string } = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const item: Item<T> = { run, resolve, reject, interactive, started: false, tries: 0, bytes: Math.max(0, meta.bytes ?? 256), label: meta.label ?? 'arka-plan' };
      if (interactive) {
        // Behind the started item, ahead of the pending background items
        const at = this.items.findIndex((x) => !x.started && !x.interactive);
        if (at < 0) this.items.push(item as Item<unknown>);
        else this.items.splice(at, 0, item as Item<unknown>);
      } else {
        this.items.push(item as Item<unknown>);
        this.backgroundBytes += item.bytes;
        this.trim();
      }
      if (this.wake && interactive) this.wake();
      void this.loop();
    });
  }

  /** Removes the item from the queue if it has not started (interactive timeout) */
  cancel(pred: (run: () => Promise<unknown>) => boolean): boolean {
    const i = this.items.findIndex((x) => !x.started && pred(x.run));
    if (i < 0) return false;
    const [item] = this.items.splice(i, 1);
    this.settle(item!);
    item!.reject(new QueueDropped('removed from the queue'));
    return true;
  }

  /** An item leaving the queue is subtracted from the background byte counter */
  private settle(item: Item<unknown>): void {
    if (!item.interactive) this.backgroundBytes = Math.max(0, this.backgroundBytes - item.bytes);
  }

  /** If the count or byte limit is exceeded: the oldest unstarted journal item first, otherwise the oldest background item */
  private trim(): void {
    const max = this.opts.max ?? 5000;
    const maxBytes = this.opts.maxBytes ?? QUEUE_MAX_BYTES;
    let background = this.items.filter((x) => !x.interactive).length;
    while (background > max || this.backgroundBytes > maxBytes) {
      let i = this.items.findIndex((x) => !x.interactive && !x.started && x.label === 'journal');
      if (i < 0) i = this.items.findIndex((x) => !x.interactive && !x.started);
      if (i < 0) break;
      const [item] = this.items.splice(i, 1);
      background--;
      this.settle(item!);
      this.dropped++;
      this.droppedBytes += item!.bytes;
      item!.reject(new QueueDropped('buffer overflowed'));
      const mb = (n: number) => (n / 1024 / 1024).toFixed(1).replace('.', ',');
      (this.opts.log ?? console.error)(`[storage] !!! evidence buffer overflowed: oldest ${item!.label} item dropped (${Math.max(1, Math.round(item!.bytes / 1024))} KB; total ${this.dropped} items, ${mb(this.droppedBytes)} MB; buffer ${background} items, ${mb(this.backgroundBytes)} MB)`);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.wake = () => {
        if (this.sleepTimer) clearTimeout(this.sleepTimer);
        this.sleepTimer = null;
        this.wake = null;
        resolve();
      };
      this.sleepTimer = setTimeout(() => this.wake?.(), ms);
      this.sleepTimer.unref?.();
    });
  }

  private async loop(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      while (this.items.length) {
        const item = this.items[0]!;
        item.started = true;
        try {
          const value = await item.run();
          this.items.shift();
          this.settle(item);
          item.resolve(value);
        } catch (err) {
          item.tries++;
          const delays = this.opts.interactiveDelays ?? [250, 1000, 4000];
          if (!retryable(err) || (item.interactive && item.tries > delays.length)) {
            this.items.shift();
            this.settle(item);
            item.reject(err);
            continue;
          }
          item.started = false;
          const wait = item.interactive ? delays[item.tries - 1]! : (this.opts.backoffMs ?? ((n: number) => Math.min(300_000, 1000 * 2 ** Math.min(n - 1, 9))))(item.tries);
          await this.sleep(wait);
        }
      }
    } finally {
      this.working = false;
    }
  }

  /** On shutdown tries to write the pending items within the budget */
  async flush(budgetMs: number): Promise<boolean> {
    const deadline = Date.now() + budgetMs;
    this.wake?.();
    while (this.items.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    return this.items.length === 0;
  }
}
