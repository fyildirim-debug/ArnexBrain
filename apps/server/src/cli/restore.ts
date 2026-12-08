import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { backupDir, listBackups, readBackup, restoreBackup, suggestedBackup, type BackupData, type RestoreReport } from '../backup.js';
import type { Store } from '../store/types.js';

/**
 * Restores a local backup into the configured store, from the command line:
 *
 *   node apps/server/dist/cli/restore.js --list
 *   node apps/server/dist/cli/restore.js --check [--file NAME]
 *   node apps/server/dist/cli/restore.js [--file NAME] [--overwrite] [--yes]
 *
 * It reads the same .env as the server: the backup opens only with the ARNEX_MASTER_KEY it was written with.
 * With the file store the server has to be stopped first: a running server keeps the store in memory and
 * would write its own copy over the restored one. `install.sh --restore` does the stop and start around it.
 */

export interface RestoreCliDeps {
  /** Folder the backups are in */
  dir: string;
  storeKind: 'file' | 'appwrite';
  /** Opened only for the restore itself; --list and --check never touch the store */
  openStore: () => Promise<Store>;
  out: (line: string) => void;
  confirm: (question: string) => Promise<boolean>;
  /** Whether a server is answering on this machine */
  serverRunning: () => Promise<boolean>;
}

const USAGE = `Usage: restore [options]

      --list           List the backups, newest first
      --check          Read a backup and show what it holds; change nothing
      --file NAME      Backup to use: a name from --list or a path (default: the newest, or the
                       last full one when the newest are of a store that lost its data)
      --overwrite      Write the backup's version over rows that already exist
                       (default: only rows that are missing are added)
  -y, --yes            Do not ask for confirmation
      --force          Restore even though a server is running on a file store
  -h, --help`;

interface Args {
  list: boolean;
  check: boolean;
  file: string | null;
  overwrite: boolean;
  yes: boolean;
  force: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): Args | string {
  const a: Args = { list: false, check: false, file: null, overwrite: false, yes: false, force: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--list') a.list = true;
    else if (arg === '--check') a.check = true;
    else if (arg === '--overwrite') a.overwrite = true;
    else if (arg === '--yes' || arg === '-y') a.yes = true;
    else if (arg === '--force') a.force = true;
    else if (arg === '--help' || arg === '-h') a.help = true;
    else if (arg === '--file') {
      const v = argv[++i];
      if (!v) return '--file needs a name or a path';
      a.file = v;
    } else return `unknown option: ${arg}`;
  }
  return a;
}

const kb = (n: number): string => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/**
 * The file to read: an explicit path, a name inside the backup folder, or the suggested backup: the newest,
 * unless the newest ones are of a store that lost its data and an older, fuller one is still there.
 */
async function pick(dir: string, file: string | null): Promise<{ full: string; name: string; note?: string } | string> {
  if (file) {
    const full = path.isAbsolute(file) || file.includes(path.sep) ? path.resolve(file) : path.join(dir, file);
    const st = await fs.stat(full).catch(() => null);
    return st?.isFile() ? { full, name: path.basename(full) } : `Backup not found: ${full}`;
  }
  const best = await suggestedBackup(dir);
  if (!best) return `No backups in ${dir}`;
  const note = best.guarded ? `Using ${best.file.name}: the newer backups hold much less (the store lost data). Pass --file to pick another.` : undefined;
  return { full: path.join(dir, best.file.name), name: best.file.name, note };
}

function describe(out: (line: string) => void, name: string, data: BackupData): void {
  out(`Backup   ${name}`);
  out(`Taken    ${data.createdAt}   store: ${data.store}`);
  for (const [k, n] of Object.entries(data.counts ?? {})) out(`  ${k.padEnd(24)} ${n}`);
}

function report(out: (line: string) => void, r: RestoreReport): void {
  out(`  ${''.padEnd(16)} ${'added'.padStart(8)} ${'already there'.padStart(14)}`);
  for (const [k, v] of Object.entries(r)) {
    if (!v) continue;
    out(`  ${k.padEnd(16)} ${String(v.restored).padStart(8)} ${String(v.skipped).padStart(14)}`);
  }
  if (r.tables?.bodiesMissing) out(`  ${r.tables.bodiesMissing} evidence rows came back without their text: the backup keeps the text of recent ones only.`);
}

/** Returns the process exit code: 0 done, 1 nothing done (error or declined), 2 refused because a server is running */
export async function restoreCli(argv: string[], deps: RestoreCliDeps): Promise<number> {
  const { out } = deps;
  const args = parseArgs(argv);
  if (typeof args === 'string') {
    out(`error: ${args}`);
    out(USAGE);
    return 1;
  }
  if (args.help) {
    out(USAGE);
    return 0;
  }
  if (args.list) {
    const files = await listBackups(deps.dir);
    if (!files.length) out(`No backups in ${deps.dir}`);
    for (const f of files) out(`${f.name}   ${f.at.slice(0, 16).replace('T', ' ')} UTC   ${kb(f.size)}`);
    return 0;
  }

  const picked = await pick(deps.dir, args.file);
  if (typeof picked === 'string') {
    out(`error: ${picked}`);
    return 1;
  }
  if (picked.note) out(picked.note);
  let data: BackupData;
  try {
    data = await readBackup(picked.full);
  } catch (err) {
    out(`error: ${picked.name} could not be read (${(err as Error).message}).`);
    out('A backup opens only with the ARNEX_MASTER_KEY it was written with; check the key in .env, or the file is damaged.');
    return 1;
  }
  describe(out, picked.name, data);
  if (args.check) {
    out('The backup is readable. Nothing was changed.');
    return 0;
  }

  if (deps.storeKind === 'file' && !args.force && (await deps.serverRunning())) {
    out('error: a server is running on this store. Stop it first (docker compose stop arnexbrain), or it will');
    out('write its in-memory copy over the restored data. "install.sh --restore" stops and starts it for you.');
    return 2;
  }
  const how = args.overwrite ? 'Rows that already exist will be overwritten with the version in the backup.' : 'Rows that already exist are kept; only missing ones are added.';
  out(how);
  if (!args.yes && !(await deps.confirm(`Restore into the ${deps.storeKind} store?`))) {
    out('Nothing was changed.');
    return 1;
  }
  const store = await deps.openStore();
  const result = await restoreBackup(store, data, { overwrite: args.overwrite });
  out('Restored:');
  report(out, result);
  return 0;
}

async function main(): Promise<void> {
  const { config } = await import('../config.js');
  const { createStore } = await import('../store/index.js');
  const code = await restoreCli(process.argv.slice(2), {
    dir: backupDir(),
    storeKind: config.store === 'appwrite' ? 'appwrite' : 'file',
    openStore: createStore,
    out: (line) => console.log(line),
    confirm: async (question) => {
      if (!process.stdin.isTTY) {
        console.log('No terminal to ask on; pass --yes to restore without a question.');
        return false;
      }
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question(`${question} [y/N] `);
      rl.close();
      return /^y(es)?$/i.test(answer.trim());
    },
    serverRunning: async () => {
      try {
        return (await fetch(`http://127.0.0.1:${config.port}/healthz`, { signal: AbortSignal.timeout(1500) })).ok;
      } catch {
        return false;
      }
    },
  });
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: Error) => {
    console.error(`error: ${err.message}`);
    process.exit(1);
  });
}
