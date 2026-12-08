import path from 'node:path';
import { config } from '../config.js';
import { AppwriteStore } from './appwrite.js';
import { FileStore } from './file.js';
import type { Store } from './types.js';

export type { Store } from './types.js';

export async function createStore(): Promise<Store> {
  const store: Store =
    config.store === 'appwrite' ? new AppwriteStore() : new FileStore(path.join(config.dataDir, 'store.json'));
  await store.init();
  return store;
}
