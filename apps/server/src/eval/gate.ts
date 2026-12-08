import fs from 'node:fs';
import path from 'node:path';

/**
 * Evaluation gate: compares measurement results with the baseline in eval/baseline.json.
 * The gate closes if a percentage metric (recall, top-1...) drops by more than `pct` points, or a
 * ratio metric (MRR) by more than `ratio`. A metric missing from the baseline, or an arm that did not
 * run (e.g. no semantic model in CI), is skipped; a skipped arm is reported but does not close the
 * gate. When a metric improves the baseline is raised by hand (the gate catches drops, it does not force improvements).
 */
export interface Tolerance { pct: number; ratio: number }
export type Metrics = Record<string, number>;
export interface Baseline { tolerance: Tolerance; memory: Record<string, Metrics>; route: Record<string, Metrics> }

/** Baseline values less than or equal to 1 are ratios (MRR), larger ones are percentages */
const isRatio = (baseline: number) => baseline <= 1;

export function checkGate(results: Record<string, Metrics | undefined>, baseline: Record<string, Metrics>, tolerance: Tolerance): { failures: string[]; skipped: string[]; passed: string[] } {
  const failures: string[] = [];
  const skipped: string[] = [];
  const passed: string[] = [];
  for (const [arm, expected] of Object.entries(baseline)) {
    const got = results[arm];
    if (!got) { skipped.push(arm); continue; }
    for (const [metric, base] of Object.entries(expected)) {
      const value = got[metric];
      const allowed = isRatio(base) ? tolerance.ratio : tolerance.pct;
      const min = base - allowed;
      const label = `${arm}.${metric} ${value === undefined ? '(missing)' : isRatio(base) ? value.toFixed(3) : value.toFixed(1)} (baseline ${base}, at least ${isRatio(base) ? min.toFixed(3) : min.toFixed(1)})`;
      if (value === undefined || !Number.isFinite(value) || value < min - 1e-9) failures.push(label);
      else passed.push(label);
    }
  }
  return { failures, skipped, passed };
}

export function loadBaseline(serverRoot: string): Baseline {
  return JSON.parse(fs.readFileSync(path.join(serverRoot, 'eval', 'baseline.json'), 'utf8')) as Baseline;
}

/** Prints the gate; if it closes, sets the process exit code to 1 */
export function reportGate(name: string, result: ReturnType<typeof checkGate>): void {
  for (const arm of result.skipped) console.log(`gate     ${name}.${arm} skipped (arm did not run)`);
  if (result.failures.length) {
    for (const f of result.failures) console.log(`gate ✗   ${name}.${f}`);
    console.log(`gate     ${name}: CLOSED — ${result.failures.length} metric(s) below the baseline`);
    process.exitCode = 1;
  } else console.log(`gate ✓   ${name}: ${result.passed.length} metric(s) at or above the baseline`);
}
