import { describe, expect, it } from 'vitest';
import { config } from '../config.js';
import { checkGate, loadBaseline } from './gate.js';

const tolerance = { pct: 1, ratio: 0.01 };

describe('evaluation gate', () => {
  it('allows small fluctuation and closes on a large drop', () => {
    const baseline = { lexical: { recall5: 92.8, mrr: 0.894 } };
    expect(checkGate({ lexical: { recall5: 92.0, mrr: 0.886 } }, baseline, tolerance).failures).toEqual([]);
    const bad = checkGate({ lexical: { recall5: 91.5, mrr: 0.88 } }, baseline, tolerance);
    expect(bad.failures).toHaveLength(2);
    expect(bad.failures[0]).toContain('lexical.recall5');
    expect(bad.failures[1]).toContain('lexical.mrr');
  });

  it('skips an arm that did not run; a missing or invalid metric closes the gate', () => {
    const baseline = { lexical: { top1: 52.9, clearAccuracy: 100 }, semantic: { top1: 57.9 } };
    const r = checkGate({ lexical: { top1: 53, clearAccuracy: Number.NaN } }, baseline, tolerance);
    expect(r.skipped).toEqual(['semantic']);
    expect(r.failures).toEqual([expect.stringContaining('clearAccuracy')]);
    expect(checkGate({ lexical: {} }, { lexical: { top1: 50 } }, tolerance).failures).toHaveLength(1);
  });

  it('reads the baseline in the repo and it carries both sections', () => {
    const b = loadBaseline(config.serverRoot);
    expect(b.tolerance.pct).toBeGreaterThan(0);
    expect(b.memory.lexical.mrr).toBeGreaterThan(0);
    expect(b.route.lexical.top5).toBeGreaterThan(0);
  });
});
