import { readFileSync } from 'node:fs';
import v8 from 'node:v8';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { config } from './config.js';
import { SkillRegistry } from './skills/registry.js';
import { SkillRunner } from './skills/runner.js';
import { createStore } from './store/index.js';
import { VaultService } from './vault/service.js';
import { vaultSkill } from './vault/skill.js';
import { MemoryService } from './memory/service.js';
import { KnowledgeService } from './knowledge/service.js';
import { knowledgeSkill } from './knowledge/skill.js';
import { importSeeds } from './knowledge/seed.js';
import { MemoryAiControl } from './memory/control.js';
import { BackupService } from './backup.js';
import { StorageV3, attachStorage } from './storage/v3.js';
import { CodexAccount, CodexCli } from './image/codex.js';
import { ImageService } from './image/service.js';
import { imageSkill } from './image/skill.js';
import { webSkill } from './web/skill.js';
import { seedDemo } from './demo/seed.js';

/** Process and container (cgroup v2) memory usage, MB */
function memoryLine(): string {
  const mb = (n: number) => Math.round(n / 1048576);
  const cg = (name: string): string => {
    try {
      const v = readFileSync(`/sys/fs/cgroup/${name}`, 'utf8').trim();
      return v === 'max' ? 'unlimited' : String(mb(Number(v)));
    } catch {
      return '?';
    }
  };
  const m = process.memoryUsage();
  return `process rss ${mb(m.rss)} MB (heap ${mb(m.heapUsed)}/${mb(v8.getHeapStatistics().heap_size_limit)}, external ${mb(m.external)}) · container ${cg('memory.current')}/${cg('memory.max')} MB, peak ${cg('memory.peak')}`;
}

async function main(): Promise<void> {
  const store = await createStore();
  // Local backup: starts right at startup; the brain (rounds, model benchmark) starts work only once this backup
  // has finished. The server accepts requests without waiting for the backup; a failed backup does not stop the server.
  const backups = new BackupService(store);
  const firstBackup = backups.run('startup');
  // Storage v3: after the startup backup the schema is set up and activated. If v3 was installed earlier, the
  // memory/journal/panel writes in between do not fall back to the legacy path; they wait for activation (at most 60 s).
  // Emergency switch: ARNEX_STORAGE_V3=off (no new table is touched)
  const storageOff = (process.env.ARNEX_STORAGE_V3 ?? '').trim().toLowerCase() === 'off';
  const storage = storageOff ? null : attachStorage(store, new StorageV3(store));
  storage?.expectBoot();
  if (storageOff) console.log('[storage] v3 is off (ARNEX_STORAGE_V3=off): the legacy path stays in use');
  const vault = new VaultService(store);
  // Search hints are derived data: on the persistent runtime disk, next to the vector cache
  const memory = new MemoryService(store, { hintsPath: path.join(config.runtimeDir, 'memory', 'search-hints.json') });
  const memoryAiControl = new MemoryAiControl(store, memory, vault);
  // ChatGPT (Codex CLI) session: on the persistent disk (RUNTIME_DIR/codex), logged in from the Images page of the
  // panel with a device code. Both the image skill and the brain's ChatGPT provider use the same session
  const codexAccount = new CodexAccount(new CodexCli({ bin: config.codexBin, home: config.codexHome }));
  // Demo: no model provider and no background brain; a visitor must not be able to start outbound work
  if (!config.demo) memoryAiControl.attachChatGpt(codexAccount, { effort: config.chatgptEffort });
  memoryAiControl.cliHold = () => (backups.busy ? 'backup running' : null);
  // In the first 6 minutes after startup the memory usage is logged every 20 seconds: how close the peak of the startup
  // backup gets to the container limit (crash diagnosis; if the process dies the last line shows the peak)
  const memoryLog = setInterval(() => console.log(`[mem] ${memoryLine()}`), 20_000);
  memoryLog.unref();
  setTimeout(() => clearInterval(memoryLog), 6 * 60_000).unref();
  // The brain's provider may be ChatGPT: the status of the Codex session is logged at startup
  if (!config.demo) void codexAccount.status().then((st) => console.log(`[chatgpt] ${st.installed ? `Codex CLI · ${st.loggedIn ? `logged in${st.plan ? ` (${st.plan})` : ''}` : 'not logged in'}` : st.detail}`)).catch(() => undefined);
  // v3 boot starts as soon as the backup finishes (it does not depend on the steps below): writes waiting in the
  // startup window continue immediately once it is activated
  const storageBoot = storage ? firstBackup.then((file) => storage.boot({ backupOk: !!file }).catch((err: Error) => { console.error('[storage] !!! v3 boot failed:', err.message); return false; })) : firstBackup.then(() => false);
  if (!config.demo) {
    await memoryAiControl.activateBackgroundOnce().catch((err: Error) => console.warn('[memory-ai] could not activate the background:', err.message));
    await memoryAiControl.activateContinuousOnce().catch((err: Error) => console.warn('[memory-ai] could not activate continuous organizing:', err.message));
    await memoryAiControl.activateAdaptiveOnce().catch((err: Error) => console.warn('[memory-ai] could not activate the adaptive pace:', err.message));
    await memoryAiControl.activateBudgetOnce().catch((err: Error) => console.warn('[memory-ai] could not apply the budget plan:', err.message));
  }
  const memoryAi = memoryAiControl.ai;
  // Prepare the vectors in the background: the first question must not wait for thousands of entries to be embedded
  setTimeout(() => {
    const t0 = Date.now();
    void memory.warmVectors()
      .then((n) => console.log(`[memory] vectors of ${n} entries are ready (${Math.round((Date.now() - t0) / 1000)} s)`))
      .catch((err: Error) => console.warn('[memory] vector warm-up skipped:', err.message));
  }, 15_000).unref();
  if (storage) backups.afterRun = () => storage.daily().catch((err: Error) => console.error('[storage] !!! daily storage job failed:', err.message));
  void storageBoot.then(() => {
    backups.start();
    if (config.demo) return;
    setInterval(() => { void memoryAiControl.tick().catch((err: Error) => console.error('[memory-ai] Automatic organizing failed:', err.message)); }, 60_000).unref();
    void memoryAiControl.activateModelBenchOnce().catch((err: Error) => console.warn('[memory-ai] could not schedule the model benchmark:', err.message));
  });
  const knowledge = new KnowledgeService(store, memory);
  memoryAiControl.attachKnowledge(knowledge);
  const seeded = await importSeeds(knowledge, config.knowledgeDir).catch((err: Error) => {
    console.warn('[knowledge] could not import the seeds:', err.message);
    return null;
  });
  if (seeded?.imported.length) console.log(`[knowledge] imported: ${seeded.imported.join(', ')}`);
  // ChatGPT image generation: the Codex CLI session and the gallery are on the persistent disk (RUNTIME_DIR)
  const image = new ImageService(codexAccount, { root: config.imageDir });
  // The usage windows are shared: the value the brain measures is written to the image skill's persistent record, and when it has no measurement it reads from there
  memoryAiControl.quotaStore = { read: () => image.loadQuota(), write: (quota) => image.noteQuota(quota) };
  // ARNEX_DISABLED_SKILLS leaves optional built-in skills out of this install (the installer sets it)
  const off = (name: string) => config.disabledSkills.includes(name);
  const registry = new SkillRegistry(store, [
    vaultSkill(vault),
    knowledgeSkill(knowledge, memory, memoryAi, vault, { backupLine: () => backups.line() }),
    ...(off('image') ? [] : [imageSkill(image)]),
    ...(off('web') ? [] : [webSkill(vault)]),
  ]);
  await registry.load();
  // The install block (knowledge_install) describes the capabilities from the live skill list; it writes no project information
  knowledge.setCapabilities(() => registry.list().map((s) => ({ name: s.manifest.name, title: s.manifest.title, description: s.manifest.description, tools: s.manifest.tools.map((t) => `${s.manifest.name}_${t.name}`) })));
  const runner = new SkillRunner(store);
  if (config.demo) {
    // The themes live in the v3 tables: wait for them before writing
    await storageBoot;
    const added = await seedDemo({ store, memory, vault, knowledge, registry });
    const parts = Object.entries(added).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`);
    console.log(`[demo] read-only demo · login ${config.localAdmin.email} · ${parts.length ? `added ${parts.join(', ')}` : 'data already in place'}`);
  }
  const app = createApp({ store, registry, runner, vault, knowledge, memory, memoryAiControl, image: off('image') ? undefined : image });

  // Image retention: unpinned images and temporary files 30 days (ARNEX_IMAGE_RETENTION_DAYS) past their last change
  // are deleted, and the gallery does not exceed the disk cap (ARNEX_IMAGE_MAX_MB). 2 min after startup, then every 6 hours.
  const imageCleanup = () => image.sweep()
    .then((r) => { if (r.expired || r.overCap || r.version || r.temp) console.log(`[image] cleanup: ${r.expired} expired, ${r.overCap} over the cap, ${r.version} old versions, ${r.temp} temp files · ${r.freedMb} MB freed · gallery ${r.totalMb} MB`); })
    .catch((err: Error) => console.warn('[image] cleanup failed:', err.message));
  if (!off('image')) setTimeout(() => { void imageCleanup(); setInterval(() => void imageCleanup(), 6 * 60 * 60 * 1000).unref(); }, 120_000).unref();

  // Cleanup of expired codes/tokens
  const sweep = () => store.purgeExpired().catch((err: Error) => console.error('[cleanup]', err.message));
  void sweep();
  setInterval(sweep, 6 * 60 * 60 * 1000).unref();

  // On shutdown, write the accumulated usage statistics (so they are not lost on a deploy restart)
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      void Promise.allSettled([memory.flushUsage(), memory.semantic.save(), memory.hints.save(), memoryAiControl.journal.save(), storage?.shutdown(4000)]).finally(() => {
        // Folds the write-ahead log into the database file, so a copy of that one file is complete
        store.close();
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 5000).unref();
    });
  }

  serve({ fetch: app.fetch, port: config.port, hostname: '0.0.0.0' }, (info) => {
    console.log(`ArnexBrain ${config.publicUrl} (port ${info.port}) · store: sqlite`);
    console.log(`skills: ${registry.list().map((s) => `${s.manifest.name}(${s.tools.size})`).join(', ') || '(none)'}`);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
