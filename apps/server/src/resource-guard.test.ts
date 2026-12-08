import { afterEach, describe, expect, it } from 'vitest';
import { parseMemAvailableMb, parsePressure, ResourceGuard } from './resource-guard.js';

const meminfo = (mb: number) => `MemTotal:       32000000 kB\nMemFree:         1000000 kB\nMemAvailable:   ${mb * 1024} kB\n`;
const psi = (avg10: number, avg60: number) => `some avg10=${avg10.toFixed(2)} avg60=${avg60.toFixed(2)} avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`;

function rig() {
  const files: Record<string, string | null> = { '/proc/meminfo': meminfo(8000), '/proc/pressure/memory': psi(0, 0), '/proc/pressure/cpu': psi(0, 0) };
  let now = 1_000_000;
  const logs: string[] = [];
  const guard = new ResourceGuard((f) => files[f] ?? null, () => now, (l) => logs.push(l));
  return { files, guard, logs, tick: (ms: number) => { now += ms; } };
}

afterEach(() => {
  delete process.env.ARNEX_GUARD;
  delete process.env.ARNEX_GUARD_MIN_MEM_MB;
});

describe('resource guard', () => {
  it('reads the /proc formats; a missing file ignores the measure', () => {
    expect(parseMemAvailableMb(meminfo(2048))).toBe(2048);
    expect(parseMemAvailableMb(null)).toBeNull();
    expect(parsePressure(psi(3.5, 12.25), 'avg10')).toBe(3.5);
    expect(parsePressure(psi(3.5, 12.25), 'avg60')).toBe(12.25);
    expect(parsePressure('full avg10=90.00 avg60=90.00 avg300=0 total=0', 'avg10')).toBeNull();
    const { files, guard } = rig();
    files['/proc/pressure/cpu'] = null;
    files['/proc/pressure/memory'] = null;
    expect(guard.check().tight).toBe(false);
    expect(guard.check().sample.cpuPressure).toBeNull();
  });

  it('tightens when free RAM drops; leaving needs a higher threshold and 2 minutes of calm (hysteresis)', () => {
    const { files, guard, logs, tick } = rig();
    expect(guard.check().tight).toBe(false);
    expect(logs[0]).toMatch(/guard active: free RAM 8000 MB/);
    files['/proc/meminfo'] = meminfo(1000);
    tick(1_000);
    // Sampling happens every 5 s: nothing changes immediately
    expect(guard.check().tight).toBe(false);
    tick(5_000);
    const s = guard.check();
    expect(s.tight).toBe(true);
    expect(s.reason).toMatch(/free RAM 1000 MB < 1536 MB/);
    // Slightly above the entry threshold is not enough (exit is 1.6x: 2458 MB)
    files['/proc/meminfo'] = meminfo(2000);
    tick(10 * 60_000);
    expect(guard.check().tight).toBe(true);
    // Calm, but it does not leave before 2 minutes have passed
    files['/proc/meminfo'] = meminfo(4000);
    tick(6_000);
    expect(guard.check().tight).toBe(true);
    tick(60_000);
    expect(guard.check().tight).toBe(true);
    // Strain in between resets the calm counter
    files['/proc/pressure/memory'] = psi(15, 1);
    tick(6_000);
    expect(guard.check().tight).toBe(true);
    files['/proc/pressure/memory'] = psi(0, 0);
    tick(6_000);
    guard.check();
    tick(119_000);
    expect(guard.check().tight).toBe(true);
    tick(6_000);
    expect(guard.check().tight).toBe(false);
    expect(logs.some((l) => l.includes('has recovered'))).toBe(true);
  });

  it('CPU pressure (avg60) and memory pressure (avg10) each tighten on their own; ARNEX_GUARD=off disables', () => {
    const { files, guard, tick } = rig();
    guard.check();
    files['/proc/pressure/cpu'] = psi(90, 70);
    tick(6_000);
    expect(guard.check().reason).toMatch(/CPU pressure 70%/);
    process.env.ARNEX_GUARD = 'off';
    expect(guard.check().tight).toBe(false);
    delete process.env.ARNEX_GUARD;
    const other = rig();
    other.guard.check();
    other.files['/proc/pressure/memory'] = psi(25, 5);
    other.tick(6_000);
    expect(other.guard.check().reason).toMatch(/memory pressure 25%/);
  });

  it('ARNEX_GUARD_MIN_MEM_MB changes the entry threshold', () => {
    process.env.ARNEX_GUARD_MIN_MEM_MB = '4096';
    const { guard } = rig();
    expect(guard.check().tight).toBe(false);
    const low = rig();
    low.files['/proc/meminfo'] = meminfo(3000);
    expect(low.guard.check().tight).toBe(true);
  });
});
