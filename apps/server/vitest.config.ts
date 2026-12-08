import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Tests do not download models from the network; semantic search falls back to local keyword search. The resource
    // guard must not hold back jobs depending on the load of the test machine (its own test runs with a fake reader)
    env: { ARNEX_SEMANTIC: 'off', ARNEX_GUARD: 'off' },
  },
});
