import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Write context: the edge layers (tool handlers, panel routes, brain jobs) put the evidence id and
 * job id here when they start a job; MemoryService.commit() and the ledger records read them.
 * Call signatures do not change (~20 call sites in ai.ts and control.ts).
 */
export interface WriteCtx {
  /** Evidence row that led to this write (episodes) */
  episodeId?: string;
  /** Brain job (id of the jobs row) */
  jobId?: string;
  /** MCP client, panel e-mail or job kind */
  actor?: string;
  /** Input evidence the plan evidence is based on */
  inputs?: string[];
  /** Model confidence of the action (edge provenance) */
  confidence?: number;
  /** Model operation (ledger): organize, theme, bridge … */
  operation?: string;
}

export const writeContext = new AsyncLocalStorage<WriteCtx>();

export const currentWrite = (): WriteCtx => writeContext.getStore() ?? {};

/** Runs on top of the existing context, adding to it */
export function withWrite<T>(patch: WriteCtx, fn: () => Promise<T>): Promise<T> {
  return writeContext.run({ ...currentWrite(), ...patch }, fn);
}
