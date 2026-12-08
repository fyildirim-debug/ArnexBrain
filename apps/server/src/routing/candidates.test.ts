import { describe, expect, it } from 'vitest';
import { ToolIndex, cardText, cardVersion, localDecision, rankTools, toolCard, type Embedder, type ToolCard } from './candidates.js';

const card = (name: string, description: string, opts: Partial<ToolCard> = {}): ToolCard => ({
  name,
  skillTitle: name.split('_')[0]!,
  title: null,
  description,
  params: {},
  readOnly: true,
  destructive: false,
  ...opts,
});

const catalog = [
  card('knowledge_memory_list', 'Lists persistent memory entries page by page'),
  card('knowledge_memory_delete', 'Removes an entry from persistent memory', { readOnly: false, destructive: true }),
  card('appwrite_projects', 'Shows Appwrite projects and their teams'),
  card('appwrite_buckets', 'Returns the Appwrite storage bucket list'),
  card('cloudflare_zones', 'Returns the Cloudflare zone list'),
  card('cloudflare_dns_del', 'Deletes a DNS record', { readOnly: false, destructive: true }),
];

describe('local tool finder: lexical rank', () => {
  it('a knowledge_* tool does not pull a request to itself when only a common verb matches', async () => {
    const r = await rankTools('list the Appwrite projects', catalog);
    expect(r.mode).toBe('lexical');
    expect(r.ranked[0]!.name).toBe('appwrite_projects');
    const index = new ToolIndex(catalog);
    const lex = index.lexical('list the Appwrite projects');
    const list = lex.find((x) => x.name === 'knowledge_memory_list')!;
    expect(list.score).toBeLessThan(lex[0]!.score / 3);
    // When the verb is a name match together with a noun its weight does not drop
    expect(index.lexical('list the memory entries')[0]!.name).toBe('knowledge_memory_list');
  });

  it('finds name words through Turkish inflection and dotted İ', async () => {
    expect((await rankTools('Appwrite projelerini listele', catalog)).ranked[0]!.name).toBe('appwrite_projects');
    expect((await rankTools("Cloudflare'deki zone'ları göster", catalog)).ranked[0]!.name).toBe('cloudflare_zones');
    expect((await rankTools('APPWRİTE BUCKET LİSTESİ', catalog)).ranked[0]!.name).toBe('appwrite_buckets');
  });

  it('puts a tool named in full in the request first; a single name is a clear decision', async () => {
    const index = new ToolIndex(catalog);
    const r = await rankTools('see the projects with the appwrite_buckets tool', index);
    expect(r.ranked[0]!.name).toBe('appwrite_buckets');
    expect(localDecision('see the projects with the appwrite_buckets tool', index)).toMatchObject({ choice: 'appwrite_buckets', clear: true });
    expect(localDecision('appwrite_buckets and cloudflare_zones', index)?.clear).toBe(false);
    expect(localDecision('list', index)?.clear ?? false).toBe(false);
    expect(localDecision('listele', index)?.clear ?? false).toBe(false);
    expect(localDecision('xyz', index)).toBeNull();
  });

  it('does not change the catalog and is deterministic', async () => {
    const before = JSON.stringify(catalog);
    const a = await rankTools('delete the dns record', catalog);
    const b = await rankTools('delete the dns record', catalog);
    expect(a).toEqual(b);
    expect(JSON.stringify(catalog)).toBe(before);
  });
});

describe('local tool finder: semantic rank and RRF', () => {
  // Fake embedding: the tool whose card text contains "bucket" is closest to the query
  const vec = (text: string) => (/bucket|uploaded/i.test(text) ? [1, 0] : [0, 1]);
  const calls: Array<{ kind: string; id?: string; version?: string }> = [];
  const embed: Embedder = async (kind, text, id, version) => {
    calls.push({ kind, id, version });
    return vec(text);
  };

  it('a semantic candidate without a lexical match enters the fused ranking; card vectors are requested by id + digest', async () => {
    const r = await rankTools('where are my uploaded files kept', catalog, { embed });
    expect(r.mode).toBe('hybrid');
    expect(r.ranked[0]!.name).toBe('appwrite_buckets');
    expect(r.ranked[0]!.lexicalRank).toBeNull();
    expect(r.ranked[0]!.semanticRank).toBe(1);
    const passage = calls.find((c) => c.kind === 'passage' && c.id === 'tool:appwrite_buckets')!;
    const bucket = catalog.find((c) => c.name === 'appwrite_buckets')!;
    expect(passage.version).toBe(cardVersion(bucket));
    expect(cardText(bucket)).toContain('appwrite buckets.');
    expect(calls.filter((c) => c.kind === 'query')).toHaveLength(1);
  });

  it('falls back to the lexical rank alone when there is no model or it fails', async () => {
    const failing: Embedder = async () => {
      throw new Error('Semantic search is off (ARNEX_SEMANTIC=off)');
    };
    const r = await rankTools('list the Appwrite projects', catalog, { embed: failing });
    expect(r.mode).toBe('lexical');
    expect(r.note).toContain('ARNEX_SEMANTIC=off');
    expect(r.ranked[0]!.name).toBe('appwrite_projects');
  });

  it('the candidate card carries the parameter details', () => {
    const c = toolCard('cloudflare_dns_find', 'Cloudflare', {
      name: 'dns_find',
      description: 'Searches DNS records',
      params: { domain: { type: 'string', description: 'Domain', required: true }, query: { type: 'string', description: 'Search text', required: false } },
      readOnly: true,
      destructive: false,
    } as never);
    expect(c.params).toEqual({ domain: { type: 'string', required: true, description: 'Domain' }, query: { type: 'string', required: false, description: 'Search text' } });
    expect(cardText(c)).toContain('Parameters: domain, query.');
  });
});

describe('search hints', () => {
  const cards = [
    card('cloudflare_block_ip', 'Adds an IP access rule: block, challenge or whitelist.', { keywords: ['ip engelle', 'ip yasakla', 'ban an address'] }),
    card('cloudflare_ratelimit_add', 'Adds a rate limit rule: a source that exceeds the limit on matching requests is blocked.'),
    card('cloudflare_dns', 'Lists the DNS records of a zone.'),
  ];

  it('matches through a hint even when the user\'s word is not in the card description; the hint enters the semantic card too', async () => {
    const index = new ToolIndex(cards);
    expect(index.lexical('şu adresi yasakla 203.0.113.4')[0]?.name).toBe('cloudflare_block_ip');
    expect(index.lexical('ban 203.0.113.4')[0]?.name).toBe('cloudflare_block_ip');
    expect((await rankTools('ban this ip', index)).ranked[0]).toMatchObject({ name: 'cloudflare_block_ip', lexicalRank: 1 });
    expect(cardText(cards[0]!)).toContain('Example requests: ip engelle; ip yasakla; ban an address.');
    // The text of a card without hints does not change (its vector cache stays valid)
    expect(cardText(cards[1]!)).not.toContain('Example requests');
  });

  it('a clear decision does not count hints: a hint match alone does not run a tool', () => {
    const index = new ToolIndex(cards);
    for (const request of ['ip yasakla ip yasakla lütfen yasakla', 'ban the address please ban it']) expect(index.lexical(request)[0]?.name, request).toBe('cloudflare_block_ip');
    // Without hints the same request scores nothing beyond a name match; it does not count as clear
    for (const request of ['yasakla', 'ban']) {
      expect(index.lexical(request, { hints: false }), request).toEqual([]);
      expect(localDecision(request, index), request).toBeNull();
    }
  });

  it('takes the hints of a package skill from its manifest and those of a built-in skill from routing/keywords.ts', () => {
    const def = { name: 'x', description: 'Description.', params: {}, readOnly: true, destructive: false };
    expect(toolCard('sample_x', 'Sample', { ...def, keywords: ['custom hint'] }).keywords).toEqual(['custom hint']);
    expect(toolCard('vault_search', 'Vault', def).keywords).toEqual(expect.arrayContaining(['şifremi bul', 'find my password']));
    expect(toolCard('sample_x', 'Sample', def).keywords).toBeUndefined();
  });
});
