/**
 * Fills an empty demo install with the fictional data in data.ts. Every part checks for itself whether it
 * is already there, so a restart (or a start that stopped half way) adds only what is missing.
 */
import { randomBytes } from 'node:crypto';
import { config } from '../config.js';
import { encrypt, hashSecret } from '../crypto.js';
import type { KnowledgeService } from '../knowledge/service.js';
import type { MemoryService } from '../memory/service.js';
import { registerClient, skillScope } from '../oauth/service.js';
import { manifestSchema } from '../skills/manifest.js';
import type { SkillRegistry } from '../skills/registry.js';
import type { Store } from '../store/types.js';
import type { VaultService } from '../vault/service.js';
import { apiSkill, areas, calls, clients, knowledge as documents, memories, themes, vault as records } from './data.js';

export interface DemoDeps {
  store: Store;
  memory: MemoryService;
  vault: VaultService;
  knowledge: KnowledgeService;
  registry: SkillRegistry;
}

const LINK = /^(related:|rel:)/;

export async function seedDemo(deps: DemoDeps): Promise<Record<string, number>> {
  const { store, memory, vault, knowledge, registry } = deps;
  const added = { memories: 0, vault: 0, documents: 0, skills: 0, themes: 0, clients: 0, audit: 0 };

  if ((await memory.list()).length === 0) {
    // Links point at other entries: all entries first, the links once every target exists
    const saved = new Map<string, string>();
    for (const { source, tags, ...entry } of memories) {
      const r = await memory.save({ ...entry, tags: (tags ?? []).filter((t) => !LINK.test(t)) }, source ?? 'panel');
      saved.set(entry.key, r.entry.id);
      added.memories++;
    }
    for (const m of memories) {
      const links = (m.tags ?? []).filter((t) => LINK.test(t));
      const id = saved.get(m.key);
      if (links.length && id) await memory.update(id, { tags: links }, m.source ?? 'panel');
    }
  }

  if ((await vault.list()).length === 0) {
    for (const record of records) {
      await vault.create(record);
      added.vault++;
    }
  }

  const slugs = new Set((await knowledge.all()).map((d) => d.slug));
  for (const doc of documents) {
    if (doc.slug && slugs.has(doc.slug)) continue;
    await knowledge.create(doc, 'panel');
    added.documents++;
  }

  if (!registry.get(apiSkill.name)) {
    const now = new Date().toISOString();
    await store.putSkillDef({ name: apiSkill.name, manifest: manifestSchema.parse(apiSkill), enabled: true, createdAt: now, updatedAt: now });
    await store.putSecret(apiSkill.name, apiSkill.secrets[0].key, encrypt('demo-weather-key-0000000000'));
    await registry.load();
    added.skills++;
  }

  if ((await memory.themes()).length === 0) {
    const updatedAt = new Date().toISOString();
    for (const theme of themes) await memory.saveTheme({ ...theme, conflicts: [], updatedAt });
    for (const area of areas) await memory.saveArea({ ...area, updatedAt });
    added.themes = themes.length;
  }

  if ((await store.listClients()).length === 0) {
    const user = config.localAdmin.email;
    const ids = new Map<string, string>();
    const now = Date.now();
    for (const [i, c] of clients.entries()) {
      const { client } = await registerClient(store, { client_name: c.name, redirect_uris: ['http://127.0.0.1:9/callback'], token_endpoint_auth_method: 'none' });
      ids.set(c.name, client.clientId);
      // A refresh token nobody holds: the client shows up as connected, and nothing can be called with it
      await store.putToken({
        tokenHash: hashSecret(randomBytes(32).toString('base64url')),
        kind: 'refresh',
        clientId: client.clientId,
        userId: 'local-admin',
        userEmail: user,
        scope: c.skills.map(skillScope).join(' '),
        resource: `${config.publicUrl}/mcp`,
        family: randomBytes(8).toString('hex'),
        createdAt: new Date(now - (i + 2) * 86_400_000).toISOString(),
        expiresAt: new Date(now + 365 * 86_400_000).toISOString(),
        revokedAt: null,
        lastUsedAt: new Date(now - (i + 1) * 3_600_000).toISOString(),
      });
      added.clients++;
    }
    for (const [i, [name, skill, tool, args, result, ms]] of calls.entries()) {
      await store.addAudit({ ts: new Date(now - (calls.length - i) * 7 * 60_000).toISOString(), skill, tool, clientId: ids.get(name) ?? name, userId: user, ok: true, ms, argsPreview: JSON.stringify(args), resultPreview: result });
      added.audit++;
    }
  }
  return added;
}
