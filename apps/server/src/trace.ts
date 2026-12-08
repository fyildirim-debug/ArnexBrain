import { auditPreview } from './redact.js';
import type { Store } from './store/types.js';

/**
 * Query and routing traces are written to the audit table (not to memory). The tool name is marked
 * with a `·trace` suffix (memory_ask·trace, route·trace); the owner's evaluation set (question → correct entry or
 * tool) is built from these rows later. Texts are cleaned of secret values; the values of tool
 * arguments are not written, only their keys.
 */
export const TRACE_SUFFIX = '·trace';
/** The preview column is 2000 characters; arrays are shortened so the JSON fits without being cut */
const TRACE_LIMIT = 1400;

export interface Trace {
  skill: string;
  tool: string;
  clientId?: string;
  userId?: string;
  ok?: boolean;
  ms: number;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
}

function fit(output: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...output };
  for (const [k, v] of Object.entries(out)) if (Array.isArray(v)) out[k] = [...v];
  while (JSON.stringify(out).length > TRACE_LIMIT) {
    const longest = Object.entries(out).filter(([, v]) => Array.isArray(v) && v.length).sort((a, b) => (b[1] as unknown[]).length - (a[1] as unknown[]).length)[0];
    if (!longest) break;
    (longest[1] as unknown[]).pop();
    out.truncated = true;
  }
  return out;
}

/** Writes the trace; a write error does not fail the call (can be called without awaiting) */
export function recordTrace(store: Store, t: Trace): Promise<void> {
  const preview = auditPreview(t.skill, t.tool, t.input, JSON.stringify(fit(t.output)));
  return store
    .addAudit({
      ts: new Date().toISOString(),
      skill: t.skill,
      tool: `${t.tool}${TRACE_SUFFIX}`.slice(0, 64),
      clientId: (t.clientId || 'panel').slice(0, 64),
      userId: t.userId ?? '',
      ok: t.ok ?? true,
      ms: Math.max(0, Math.round(t.ms)),
      ...preview,
    })
    .catch(() => undefined);
}
