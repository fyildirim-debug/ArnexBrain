import fs from 'node:fs';

/**
 * Resource guard: when the host is under strain (low free RAM, high memory/CPU pressure) background jobs
 * (brain rounds, vector warm-up at startup) wait; the interactive read path never waits. This protects
 * a small VPS that shares its memory with other services.
 *
 * Sources: /proc/meminfo MemAvailable and /proc/pressure (PSI). In a container without lxcfs
 * both look at the whole machine, which is intended: protect the other services. If a file
 * cannot be read, that measure is ignored (the guard never blocks work because of it).
 *
 * Hysteresis: the thresholds for entering and leaving the tight state differ; to leave, the measures must
 * stay calm for at least CALM_HOLD_MS, so jobs do not flip on and off.
 * ARNEX_GUARD=off disables the guard; ARNEX_GUARD_MIN_MEM_MB changes the entry threshold.
 */

export interface GuardSample {
  /** MemAvailable (MB) */
  memMb: number | null;
  /** memory pressure: "some avg10" (%) */
  memPressure: number | null;
  /** CPU pressure: "some avg60" (%) */
  cpuPressure: number | null;
}

export interface GuardState {
  tight: boolean;
  reason: string | null;
  /** last state change (ms) */
  since: number;
  sample: GuardSample;
}

type Reader = (file: string) => string | null;

const readProc: Reader = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/** Sampling happens at most this often (so every round does not read /proc) */
const SAMPLE_MS = 5_000;
const CALM_HOLD_MS = 2 * 60_000;

export function parseMemAvailableMb(meminfo: string | null): number | null {
  const m = meminfo?.match(/^MemAvailable:\s+(\d+)\s*kB/m);
  return m ? Math.round(Number(m[1]) / 1024) : null;
}

export function parsePressure(psi: string | null, field: 'avg10' | 'avg60'): number | null {
  const m = psi?.match(new RegExp(`^some\\b.*\\b${field}=([\\d.]+)`, 'm'));
  return m ? Number(m[1]) : null;
}

export class ResourceGuard {
  private state: GuardState = { tight: false, reason: null, since: Date.now(), sample: { memMb: null, memPressure: null, cpuPressure: null } };
  private sampledAt = 0;
  private calmSince = 0;

  constructor(
    private readonly read: Reader = readProc,
    private readonly now: () => number = Date.now,
    private readonly log: (line: string) => void = (line) => console.log(line),
  ) {}

  private get enabled(): boolean {
    return (process.env.ARNEX_GUARD ?? 'on').toLowerCase() !== 'off';
  }

  private limits() {
    const minMem = Math.max(256, Number(process.env.ARNEX_GUARD_MIN_MEM_MB ?? 1536) || 1536);
    return {
      enter: { memMb: minMem, memPressure: 10, cpuPressure: 50 },
      exit: { memMb: Math.round(minMem * 1.6), memPressure: 2, cpuPressure: 25 },
    };
  }

  sample(): GuardSample {
    return {
      memMb: parseMemAvailableMb(this.read('/proc/meminfo')),
      memPressure: parsePressure(this.read('/proc/pressure/memory'), 'avg10'),
      cpuPressure: parsePressure(this.read('/proc/pressure/cpu'), 'avg60'),
    };
  }

  /** Current state; sampling happens once per SAMPLE_MS */
  check(): GuardState {
    if (!this.enabled) return { ...this.state, tight: false, reason: null };
    const now = this.now();
    if (now - this.sampledAt < SAMPLE_MS) return this.state;
    const first = !this.sampledAt;
    this.sampledAt = now;
    const s = this.sample();
    const { enter, exit } = this.limits();
    if (first) this.log(`[resource] guard active: free RAM ${s.memMb ?? '?'} MB, memory pressure ${s.memPressure ?? '?'}%, CPU pressure ${s.cpuPressure ?? '?'}% (entry threshold ${enter.memMb} MB)`);
    const pressing: string[] = [];
    if (s.memMb !== null && s.memMb < enter.memMb) pressing.push(`free RAM ${s.memMb} MB < ${enter.memMb} MB`);
    if (s.memPressure !== null && s.memPressure > enter.memPressure) pressing.push(`memory pressure ${s.memPressure}%`);
    if (s.cpuPressure !== null && s.cpuPressure > enter.cpuPressure) pressing.push(`CPU pressure ${s.cpuPressure}%`);
    const calm = (s.memMb === null || s.memMb >= exit.memMb)
      && (s.memPressure === null || s.memPressure <= exit.memPressure)
      && (s.cpuPressure === null || s.cpuPressure <= exit.cpuPressure);
    if (!this.state.tight && pressing.length) {
      this.state = { tight: true, reason: pressing.join(', '), since: now, sample: s };
      this.calmSince = 0;
      this.log(`[resource] host is under strain, background jobs are waiting: ${this.state.reason}`);
    } else if (this.state.tight) {
      if (pressing.length) this.state.reason = pressing.join(', ');
      this.calmSince = calm ? this.calmSince || now : 0;
      if (this.calmSince && now - this.calmSince >= CALM_HOLD_MS) {
        this.state = { tight: false, reason: null, since: now, sample: s };
        this.calmSince = 0;
        this.log(`[resource] host has recovered, background jobs resume (free RAM ${s.memMb ?? '?'} MB)`);
      }
    }
    this.state.sample = s;
    return this.state;
  }
}

/** One guard per process */
export const resourceGuard = new ResourceGuard();
