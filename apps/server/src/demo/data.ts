/**
 * The content of the demo mode (ARNEX_DEMO=on). Everything here is fictional: no real person, company,
 * address or secret. The values that look like secrets are placeholders.
 */
import type { KnowledgeInput } from '../knowledge/service.js';
import type { MemoryInput } from '../memory/service.js';
import type { StoredArea, StoredTheme } from '../memory/galaxy.js';
import type { VaultInput } from '../vault/service.js';

export type DemoMemory = MemoryInput & { key: string; source?: string };

export const memories: DemoMemory[] = [
  // person / preferences
  { key: 'alex-profile', text: 'Alex is a freelance full-stack developer who builds web shops and mobile apps for small businesses.', category: 'person', pinned: true },
  { key: 'alex-working-hours', text: 'Alex works 09:30–18:00 on weekdays and does not want deploys after 17:00 or on Fridays.', category: 'preference', tags: ['related:deploy-policy'] },
  { key: 'answer-style', text: 'Alex prefers short answers with the command first and the explanation after it.', category: 'preference', pinned: true },
  { key: 'language-preference', text: 'Alex writes commit messages and code comments in English, chats in Turkish or English.', category: 'preference' },
  { key: 'editor-setup', text: 'Alex uses VS Code with the Vim extension, a dark theme and the JetBrains Mono font.', category: 'tool' },
  { key: 'maya-designer', text: 'Maya is the freelance designer Alex works with; she delivers Figma files and owns the Acme brand guide.', category: 'person', tags: ['related:acme-brand-guide'] },
  { key: 'sam-client', text: 'Sam is the owner of Acme Coffee and the main contact for the Acme Shop project.', category: 'person', project: 'Acme Shop', tags: ['related:acme-shop-overview'] },

  // Acme Shop
  { key: 'acme-shop-overview', text: 'Acme Shop is the online coffee store of Acme Coffee, built with Next.js 15 and a Postgres database.', category: 'project', project: 'Acme Shop', pinned: true, tags: ['related:acme-db-server', 'related:acme-payments'] },
  { key: 'acme-shop-address', text: 'Acme Shop is served at shop.example.com behind Cloudflare; the staging copy is at staging.shop.example.com.', category: 'infrastructure', project: 'Acme Shop', tags: ['rel:part_of:acme-shop-overview', 'related:acme-shop-overview'] },
  { key: 'acme-db-server', text: 'The Acme Shop database is Postgres 17 on db1.example.com, port 5432, with nightly dumps to object storage.', category: 'infrastructure', project: 'Acme Shop' },
  { key: 'acme-payments', text: 'Acme Shop takes payments through Stripe Checkout; webhooks arrive at /api/stripe/webhook.', category: 'project', project: 'Acme Shop', tags: ['rel:depends_on:acme-shop-overview', 'related:acme-shop-overview'] },
  { key: 'acme-shipping-rule', text: 'Orders over 750 TRY ship for free in Acme Shop; below that a flat 60 TRY shipping fee applies.', category: 'decision', project: 'Acme Shop' },
  { key: 'acme-search-decision', text: 'Decision: Acme Shop product search uses Postgres full-text search instead of Algolia, to keep the monthly cost at zero.', category: 'decision', project: 'Acme Shop', tags: ['related:acme-db-server'] },
  { key: 'acme-image-cdn', text: 'Product photos of Acme Shop are stored as WebP in the media bucket and served through the CDN at img.example.com.', category: 'infrastructure', project: 'Acme Shop' },
  { key: 'acme-brand-guide', text: 'The Acme brand colours are espresso brown #4B2E2B and cream #F5EBDD; the headline font is Fraunces.', category: 'project', project: 'Acme Shop' },
  { key: 'acme-launch', text: 'Acme Shop went live on 2026-10-14 with 38 products in four categories.', category: 'project', project: 'Acme Shop' },
  { key: 'acme-newsletter', text: 'Acme Shop newsletter signups go to a Buttondown list; a welcome email with a 10% code is sent automatically.', category: 'project', project: 'Acme Shop' },

  // Northwind mobile
  { key: 'northwind-overview', text: 'Northwind is a habit-tracking mobile app built with Expo and React Native, with a Supabase backend.', category: 'project', project: 'Northwind', pinned: true, tags: ['related:northwind-release'] },
  { key: 'northwind-release', text: 'Northwind 2.3 is in review on the App Store; version 2.3.1 adds the streak widget for iOS.', category: 'project', project: 'Northwind' },
  { key: 'northwind-push', text: 'Northwind push notifications go through Expo Push; reminders are scheduled in the user\'s own time zone.', category: 'tool', project: 'Northwind', tags: ['rel:part_of:northwind-overview', 'related:northwind-overview'] },
  { key: 'northwind-analytics', text: 'Northwind uses PostHog for product analytics with session recording turned off for privacy.', category: 'decision', project: 'Northwind' },
  { key: 'northwind-pricing', text: 'Northwind Pro costs 4.99 USD a month or 29.99 USD a year, with a 7-day free trial.', category: 'decision', project: 'Northwind' },
  { key: 'northwind-build', text: 'Northwind builds run on EAS Build; production builds are triggered by tags that start with v.', category: 'tool', project: 'Northwind', tags: ['related:northwind-release'] },

  // Homelab / infrastructure
  { key: 'homelab-server', text: 'The homelab server is an Intel N100 mini PC with 16 GB RAM running Debian 13 and Docker.', category: 'infrastructure', project: 'Homelab', tags: ['related:homelab-services'] },
  { key: 'homelab-services', text: 'The homelab runs Home Assistant, Jellyfin, Immich and an ArnexBrain instance behind Caddy.', category: 'infrastructure', project: 'Homelab', tags: ['rel:depends_on:homelab-server'] },
  { key: 'homelab-backup', text: 'Homelab backups run every night at 03:00 with restic to a Backblaze B2 bucket, keeping 14 daily snapshots.', category: 'infrastructure', project: 'Homelab', tags: ['related:homelab-server'] },
  { key: 'homelab-vpn', text: 'Remote access to the homelab goes through Tailscale; no port is open to the internet except 443.', category: 'decision', project: 'Homelab' },
  { key: 'vps-main', text: 'The main VPS is a 4 vCPU / 8 GB machine at vps1.example.com that hosts client sites with Docker Compose.', category: 'infrastructure' },
  { key: 'deploy-policy', text: 'Deploys go out from the main branch through GitHub Actions; every deploy runs the test suite first.', category: 'decision', tags: ['related:vps-main'] },
  { key: 'dns-provider', text: 'All example.com zones are on Cloudflare; DNS changes are made through the API, never by hand.', category: 'infrastructure' },
  { key: 'monitoring', text: 'Uptime of every public site is watched by Uptime Kuma, which alerts Alex on Telegram.', category: 'tool', tags: ['related:vps-main'] },

  // Blog
  { key: 'blog-stack', text: 'Alex\'s blog is an Astro site with MDX posts, deployed to Cloudflare Pages from the blog repository.', category: 'project', project: 'Blog' },
  { key: 'blog-schedule', text: 'Alex aims for one blog post every two weeks, published on Tuesday mornings.', category: 'preference', project: 'Blog' },
  { key: 'blog-next-post', text: 'The next blog post is about running a second brain for AI assistants on a small VPS.', category: 'project', project: 'Blog', tags: ['related:blog-stack'] },

  // tools / habits
  { key: 'git-workflow', text: 'Alex squashes feature branches into main and writes commit messages in the imperative mood.', category: 'tool' },
  { key: 'testing-habit', text: 'New features get a Vitest test first; end-to-end tests use Playwright against the staging site.', category: 'tool', tags: ['related:deploy-policy'] },
  { key: 'package-manager', text: 'Alex uses pnpm for every JavaScript project and Node.js 22 LTS.', category: 'tool' },
  { key: 'invoice-tool', text: 'Client invoices are made in Invoice Ninja on the homelab and sent on the first working day of the month.', category: 'tool', project: 'Homelab' },

  // facts / insights
  { key: 'office-move', text: 'Alex moved the office from Kadıköy to a co-working space in Moda in September 2026.', category: 'fact' },
  { key: 'insight-friday', text: 'Most incidents in the last quarter followed Friday deploys, which is why Friday deploys are avoided.', category: 'insight', tags: ['related:alex-working-hours', 'related:deploy-policy'] },
  { key: 'insight-coffee', text: 'Acme Shop orders peak on Monday mornings; stock alerts should be checked on Sunday evenings.', category: 'insight', project: 'Acme Shop' },
  // saved by connected clients
  { key: 'acme-shop-gift-cards-launch', text: 'Acme Shop gift cards launch on 2026-12-15 with values of 250, 500 and 1000 TRY.', category: 'project', project: 'Acme Shop', source: 'mcp' },
  { key: 'northwind-was-submitted-app-store', text: 'Northwind 2.3.1 was submitted to the App Store on 2026-12-07.', category: 'project', project: 'Northwind', source: 'mcp' },
];

export const vault: VaultInput[] = [
  { type: 'database', title: 'Acme Shop database', fields: { engine: 'postgres', host: 'db1.example.com', port: '5432', database: 'acme_shop', user: 'acme', password: 'demo-not-a-real-password-1' }, tags: ['acme'], project: 'Acme Shop' },
  { type: 'server', title: 'Main VPS', fields: { host: 'vps1.example.com', port: '22', user: 'deploy', password: 'demo-not-a-real-password-2', provider: 'Example Cloud' }, tags: ['server'] },
  { type: 'api_key', title: 'Stripe (live)', fields: { service: 'Stripe', key: 'demo-not-a-real-stripe-key', endpoint: 'https://api.stripe.com' }, tags: ['payments'], project: 'Acme Shop' },
  { type: 'api_key', title: 'Weather API', fields: { service: 'Open Weather', key: 'demo-weather-key-0000000000' }, tags: ['api'] },
  { type: 'password', title: 'Cloudflare dashboard', fields: { site: 'https://dash.cloudflare.com', username: 'alex@example.com', password: 'demo-not-a-real-password-3', totp: 'JBSWY3DPEHPK3PXP' }, tags: ['dns'] },
  { type: 'token', title: 'GitHub deploy token', fields: { service: 'GitHub', token: 'demo-not-a-real-github-token', kind: 'pat' }, tags: ['ci'] },
  { type: 'ssh_key', title: 'Homelab SSH key', fields: { host: 'homelab.example.com', user: 'alex', privateKey: 'demo placeholder, not a real key', publicKey: 'ssh-ed25519 AAAAdemo alex@laptop' }, tags: ['homelab'], project: 'Homelab' },
  { type: 'wifi', title: 'Office Wi-Fi', fields: { ssid: 'Moda-Cowork', password: 'demo-wifi-password', security: 'WPA3' }, tags: ['office'] },
  { type: 'license', title: 'JetBrains Mono Pro', fields: { product: 'Font license', key: 'DEMO-LICENSE-KEY-0000', email: 'alex@example.com', seats: '1' }, tags: ['tools'] },
  { type: 'oauth_client', title: 'Northwind Google sign-in', fields: { provider: 'Google', clientId: 'demo-client-id.apps.example.com', clientSecret: 'demo-client-secret', redirectUri: 'https://northwind.example.com/auth/callback' }, tags: ['auth'], project: 'Northwind' },
];

export const knowledge: KnowledgeInput[] = [
  {
    slug: 'deploy-checklist', title: 'Deploy checklist', kind: 'note', project: 'Acme Shop', tags: ['deploy', 'checklist'],
    description: 'Steps before and after every Acme Shop production deploy.',
    body: '# Deploy checklist\n\n1. All tests green on main.\n2. Database migration reviewed and backed up.\n3. Deploy through GitHub Actions, never by hand.\n4. Check the checkout flow on shop.example.com with a test card.\n5. Watch error rates for 15 minutes.\n\n> No deploys after 17:00 or on Fridays.',
  },
  {
    slug: 'ui-design-guide', title: 'UI design guide', kind: 'skill', tags: ['design', 'ui'],
    description: 'How Alex wants interfaces to look: spacing, type, colour and components.',
    body: '# UI design guide\n\n## Principles\n- Calm, content-first layouts; no decorative cards.\n- 8 px spacing grid, 16 px base font size.\n- One accent colour per product.\n\n## Components\n- Buttons: solid for the main action, ghost for the rest.\n- Forms: labels above inputs, inline validation.\n\n## Accessibility\n- WCAG AA contrast, visible focus rings, full keyboard support.',
  },
  {
    slug: 'code-review-rules', title: 'Code review rules', kind: 'memory', tags: ['rule', 'code'], toInstructions: true,
    description: 'Rules every assistant follows when writing or reviewing code.',
    body: '- Write a failing test before fixing a bug.\n- Keep functions small and names explicit.\n- Never commit secrets; reference the Vault entry by title.\n- Explain the why in the commit message, not the what.',
  },
  {
    slug: 'northwind-architecture', title: 'Northwind architecture', kind: 'note', project: 'Northwind', tags: ['architecture', 'mobile'],
    description: 'Overview of the Northwind app, backend and release pipeline.',
    body: '# Northwind architecture\n\n- **App:** Expo + React Native, TypeScript, Zustand for state.\n- **Backend:** Supabase (Postgres, auth, storage), edge functions for reminders.\n- **Analytics:** PostHog, session recording off.\n- **Release:** EAS Build on tags `v*`, EAS Submit to both stores.',
  },
  {
    slug: 'homelab-runbook', title: 'Homelab runbook', kind: 'note', project: 'Homelab', tags: ['homelab', 'runbook'],
    description: 'How to restart, update and restore the homelab services.',
    body: '# Homelab runbook\n\n## Update\n```bash\ncd /srv/stack && docker compose pull && docker compose up -d\n```\n\n## Restore from backup\n```bash\nrestic -r b2:homelab-backups restore latest --target /srv/restore\n```',
  },
];

export const apiSkill = {
  name: 'weather',
  title: 'Weather',
  description: 'Current weather and short forecast for a city, from a public weather API.',
  kind: 'http',
  instructions: 'Use weather_current for the weather now and weather_forecast for the next days. Cities can be given in any language.',
  http: { baseUrl: 'https://api.weather.example.com/v1', headers: { Authorization: 'Bearer ${WEATHER_KEY}' } },
  secrets: [{ key: 'WEATHER_KEY', label: 'Weather API key' }],
  tools: [
    { name: 'current', description: 'Current temperature, wind and conditions for a city.', readOnly: true, params: { city: { type: 'string', description: 'City name, e.g. Istanbul', required: true }, units: { type: 'string', description: 'metric or imperial', required: false } }, request: { method: 'GET', path: '/current', query: ['city', 'units'] } },
    { name: 'forecast', description: 'Daily forecast for up to 7 days.', readOnly: true, params: { city: { type: 'string', description: 'City name', required: true }, days: { type: 'integer', description: 'Number of days (1-7)', required: false } }, request: { method: 'GET', path: '/forecast', query: ['city', 'days'] } },
  ],
};

type Group = Pick<StoredTheme, 'id' | 'name' | 'summary' | 'members'>;

/** What the brain's model would write after organizing the entries above */
export const themes: Group[] = [
  { id: 'theme-working-style', name: 'How Alex works', summary: 'Alex is a freelance full-stack developer who wants short, command-first answers, works on weekdays until 18:00, uses pnpm, VS Code and squash merges, and blogs every two weeks.', members: ['alex-profile', 'answer-style', 'alex-working-hours', 'git-workflow', 'editor-setup', 'language-preference', 'package-manager', 'blog-stack', 'blog-schedule', 'blog-next-post', 'office-move', 'maya-designer'] },
  { id: 'theme-acme-operations', name: 'Shipping Acme Shop safely', summary: 'Acme Shop runs behind Cloudflare with a CDN for images; deploys go from main through CI with tests first and never on Fridays, and uptime is watched by Uptime Kuma.', members: ['acme-shop-address', 'acme-payments', 'insight-coffee', 'acme-newsletter', 'acme-image-cdn', 'dns-provider', 'deploy-policy', 'monitoring', 'testing-habit', 'insight-friday', 'acme-brand-guide'] },
  { id: 'theme-acme-core', name: 'Acme Shop core', summary: 'The Acme Coffee web shop: Next.js 15 on Postgres 17, Postgres full-text search, free shipping over 750 TRY, launched on 2026-10-14; Sam is the client contact.', members: ['acme-db-server', 'acme-shop-overview', 'acme-launch', 'acme-search-decision', 'acme-shipping-rule', 'acme-shop-gift-cards-launch', 'sam-client', 'vps-main'] },
  { id: 'theme-northwind', name: 'Northwind mobile app', summary: 'A habit-tracking Expo app on Supabase; 2.3.1 with the streak widget is in App Store review, builds run on EAS and analytics use PostHog without session recording.', members: ['northwind-overview', 'northwind-was-submitted-app-store', 'northwind-release', 'northwind-push', 'northwind-analytics', 'northwind-build', 'northwind-pricing'] },
  { id: 'theme-homelab', name: 'Homelab', summary: 'An N100 mini PC on Debian 13 runs Home Assistant, Jellyfin, Immich and invoicing behind Caddy, reachable only through Tailscale and backed up nightly to B2.', members: ['homelab-server', 'homelab-services', 'homelab-vpn', 'homelab-backup', 'invoice-tool'] },
];

const membersOf = (ids: string[]) => themes.filter((t) => ids.includes(t.id)).flatMap((t) => t.members);

export const areas: Array<Pick<StoredArea, 'id' | 'name' | 'summary' | 'members'>> = [
  { id: 'area-client-work', name: 'Client work and habits', summary: 'How Alex builds, ships and runs client projects, with Acme Shop as the main live product.', members: membersOf(['theme-working-style', 'theme-acme-operations', 'theme-acme-core']) },
  { id: 'area-products', name: 'Own products and infrastructure', summary: 'The Northwind app and the self-hosted homelab that supports the business.', members: membersOf(['theme-northwind', 'theme-homelab']) },
];

/** Clients that look connected, with the skills each was granted */
export const clients = [
  { name: 'Claude', skills: ['knowledge', 'vault', 'web', 'weather'] },
  { name: 'ChatGPT', skills: ['knowledge', 'web'] },
  { name: 'Claude Code', skills: ['knowledge', 'vault'] },
];

/** Tool calls for the audit log: [client, skill, tool, arguments, result, ms] */
export const calls: Array<[string, string, string, Record<string, unknown>, string, number]> = [
  ['Claude', 'knowledge', 'memory_ask', { question: 'Where does the Acme Shop database run?' }, 'acme-db-server: The Acme Shop database is Postgres 17 on db1.example.com, port 5432 …', 84],
  ['Claude', 'knowledge', 'memory_ask', { question: 'Can I deploy on Friday?' }, 'alex-working-hours: Alex works 09:30–18:00 on weekdays and does not want deploys after 17:00 or on Fridays.', 71],
  ['Claude', 'knowledge', 'memory_save', { text: 'Acme Shop gift cards launch on 2026-12-15 …', category: 'project', project: 'Acme Shop' }, 'saved: acme-shop-gift-cards-launch', 36],
  ['Claude', 'vault', 'search', { query: 'stripe' }, '1 record: Stripe (live) [api_key]', 9],
  ['Claude', 'knowledge', 'search', { query: 'deploy checklist' }, '1 document: deploy-checklist', 22],
  ['Claude', 'knowledge', 'memory_context', { query: 'Northwind release' }, '7 entries, 1 theme (1,412 characters)', 96],
  ['ChatGPT', 'knowledge', 'memory_ask', { question: 'Which font does the Acme brand use?' }, 'acme-brand-guide: The Acme brand colours are espresso brown #4B2E2B and cream #F5EBDD; the headline font is Fraunces.', 65],
  ['ChatGPT', 'knowledge', 'memory_list', { project: 'Northwind' }, '7 entries', 12],
  ['ChatGPT', 'knowledge', 'read', { slug: 'ui-design-guide' }, '# UI design guide …', 7],
  ['Claude Code', 'knowledge', 'memory_ask', { question: 'How are tests written in Alex projects?' }, 'testing-habit: New features get a Vitest test first; end-to-end tests use Playwright against the staging site.', 78],
  ['Claude Code', 'knowledge', 'memory_save', { text: 'Northwind 2.3.1 was submitted to the App Store on 2026-12-07.', category: 'project', project: 'Northwind' }, 'saved: northwind-was-submitted-app-store', 41],
  ['Claude Code', 'vault', 'search', { query: 'vps' }, '1 record: Main VPS [server]', 8],
];
