import type { SchemaReport } from './rows.js';

/** Startup log line of the storage v3 table setup */
export function schemaLine(r: SchemaReport): string {
  const sec = (r.ms / 1000).toFixed(1);
  if (!r.ok) {
    const why = r.error ?? r.drift.filter((d) => d.blocking).map((d) => `${d.table}.${d.column}: ${d.kind} (${d.expected} ≠ ${d.actual})`).join(', ');
    return `[storage] !!! schema v3 setup failed (${why}): v3 is off and the old path stays active`;
  }
  return `[storage] schema v3 ready (${sec} s): tables +${r.tables.created}/=${r.tables.existing} · columns +${r.columns.created}/=${r.columns.existing} · indexes +${r.indexes.created}/=${r.indexes.existing} · memories +${r.memories} · drift ${r.drift.length}`;
}
