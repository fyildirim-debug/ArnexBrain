import fs from 'node:fs';

/**
 * Deletes a test's temporary directory. When a test ends, background writes from the store, the journal
 * or the brain may still be running and the delete races with ENOTEMPTY; it is retried a few times, and if it
 * still fails the directory stays in the OS temp area (test assertions are not affected).
 */
export function rmTemp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw err;
  }
}
