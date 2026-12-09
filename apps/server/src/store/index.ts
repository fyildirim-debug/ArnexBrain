import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { SqliteStore, type LegacyStore } from './sqlite.js';
import type { Store } from './types.js';

export type { Store } from './types.js';

export const DATABASE_FILE = 'arnex.db';
/** The file versions up to 0.1 kept everything in */
export const LEGACY_FILE = 'store.json';

/**
 * Opens the database under `dir`. An install that still has a `store.json` and an empty database is
 * moved over first: the whole file in one transaction, after which it is renamed to `store.json.imported`
 * and left in place as a copy. If the file cannot be read or imported the server does not start: starting
 * on an empty database would look like a working install with every memory gone.
 */
export async function openStore(dir: string, log: (line: string) => void = (line) => console.log(line)): Promise<SqliteStore> {
  const store = new SqliteStore(path.join(dir, DATABASE_FILE));
  await store.init();
  const legacy = path.join(dir, LEGACY_FILE);
  if (!fs.existsSync(legacy) || store.imported()) return store;
  if (!store.empty()) {
    log(`[store] ${LEGACY_FILE} was found next to a database that already holds data: it is not imported. Remove the file once you no longer need it`);
    return store;
  }
  let counts: Record<string, number>;
  try {
    counts = store.importLegacy(JSON.parse(fs.readFileSync(legacy, 'utf8')) as LegacyStore, legacy);
  } catch (err) {
    store.close();
    throw new Error(`${legacy} could not be imported into the database (${(err as Error).message}). Nothing was changed; the file is untouched`);
  }
  const rows = Object.values(counts).reduce((a, b) => a + b, 0);
  let kept = `${LEGACY_FILE}.imported`;
  try {
    fs.renameSync(legacy, path.join(dir, kept));
  } catch {
    kept = LEGACY_FILE;
  }
  log(`[store] ${LEGACY_FILE} imported into ${DATABASE_FILE}: ${rows} rows (${counts.memories ?? 0} memories, ${counts.knowledge ?? 0} documents, ${counts.vault ?? 0} vault records). The old file stays as ${kept}`);
  return store;
}

export async function createStore(): Promise<SqliteStore> {
  return openStore(config.dataDir);
}
