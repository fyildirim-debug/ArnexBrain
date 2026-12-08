import { promises as dns } from 'node:dns';
import { redactSecrets } from '../redact.js';

/**
 * Collects observations for live verification. Domain and IP claims in a memory entry are tested
 * only against READ-ONLY sources: public DNS and the HTTPS response code. Nothing is changed.
 * Observations are stripped of secret values before they go to the model.
 */

export interface ProbeDeps {
  resolve4: (host: string) => Promise<string[]>;
  head: (url: string) => Promise<number>;
}

const defaultDeps: ProbeDeps = {
  resolve4: (host) => dns.resolve4(host),
  head: async (url) => (await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(8000) })).status,
};

const MULTI_TLD = new Set(['com.tr', 'org.tr', 'net.tr', 'gov.tr', 'edu.tr', 'gen.tr', 'co.uk']);
const DOMAIN = /\b((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com\.tr|org\.tr|net\.tr|gov\.tr|edu\.tr|gen\.tr|co\.uk|com|net|org|tech|codes|io|dev|app|ai|pro|me|co|xyz|site|online|cloud))\b/gi;
const IPV4 = /\b((?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3})\b/g;

/** Testable targets in the entry text (at most 3 domains, 3 IPs) */
export function extractTargets(text: string): { domains: string[]; ips: string[] } {
  const domains = [...new Set([...text.toLowerCase().matchAll(DOMAIN)].map((m) => m[1]!).filter((d) => !/\.(png|jpe?g|svg|json|ts|js|md|html?)$/.test(d)))].slice(0, 3);
  const ips = [...new Set([...text.matchAll(IPV4)].map((m) => m[1]!).filter((ip) => !/^(10|127|0)\./.test(ip) && !/^192\.168\./.test(ip)))].slice(0, 3);
  return { domains, ips };
}

/**
 * Third-party services everyone uses: their being up does not measure the claim in the entry (for entries such
 * as "the project is on GitHub" or "the document is on claude.ai", the observation only shows that the site is up).
 */
const THIRD_PARTY = /(?:^|\.)(?:github\.com|githubusercontent\.com|github\.io|gitlab\.com|claude\.ai|claude\.com|anthropic\.com|openai\.com|chatgpt\.com|google\.com|googleapis\.com|gstatic\.com|youtube\.com|microsoft\.com|live\.com|apple\.com|npmjs\.com|npmjs\.org|pypi\.org|docker\.com|docker\.io|cloudflare\.com|twitter\.com|x\.com|twimg\.com|instagram\.com|facebook\.com|telegram\.org|t\.me|discord\.com|opencode\.ai|jina\.ai|mapbox\.com)$/;
/** A claim about the address itself: that it is live/reachable, its DNS, where it redirects, where it is hosted */
const LIVE_CLAIM = /yayında|yayinda|canlıda|canlida|erişilebilir|erisilebilir|çözümlen|cozumlen|yönlen|yonlen|barındır|barindir|dns kayd|a kaydı|a kaydi|cname|dokploy|cloudflare|sunucu|\blive\b|\bonline\b|in production|published|deployed|reachable|accessible|resolves?\b|redirect|points? to|hosted|dns record|\ba record\b|server/i;

/** The owner's own domains (setting: comma-separated list); null when empty */
export function parseZones(output: string | null | undefined): Set<string> | null {
  if (!output) return null;
  const zones = new Set([...output.toLowerCase().matchAll(DOMAIN)].map((m) => m[1]!));
  return zones.size ? zones : null;
}

/**
 * Does the entry make a claim that can be measured against the live system (without calling a model). The
 * observations are only public DNS and the HTTPS response code; the claims they can measure:
 *  - a domain in one of the owner's own zones (ARNEX_OWN_DOMAINS),
 *  - a domain together with a public IP (the DNS result is compared with the IP),
 *  - a non-third-party domain plus a claim about the address itself (live, redirects, server …).
 * An entry that holds only an IP, or only mentions addresses such as GitHub/claude.ai, cannot be measured:
 * verification comes out "uncertain" and the model call is wasted.
 */
export function measurable(text: string, ownZones: Set<string> | null): boolean {
  const { domains, ips } = extractTargets(text);
  if (!domains.length) return false;
  if (ownZones && domains.some((d) => ownZones.has(zoneOf(d)))) return true;
  const outside = domains.filter((d) => !THIRD_PARTY.test(d));
  if (!outside.length) return false;
  return ips.length > 0 || LIVE_CLAIM.test(text);
}

/** Registrable domain (DNS zone): the last two labels, three for suffixes such as .com.tr or .co.uk */
export function zoneOf(domain: string): string {
  const parts = domain.split('.');
  const two = parts.slice(-2).join('.');
  return MULTI_TLD.has(two) ? parts.slice(-3).join('.') : two;
}

/** Null when there is no testable target; otherwise the observation text handed to the model */
export async function observe(text: string, deps: ProbeDeps = defaultDeps): Promise<string | null> {
  const { domains, ips } = extractTargets(text);
  if (!domains.length && !ips.length) return null;
  const lines: string[] = [];
  for (const domain of domains) {
    const a = await deps.resolve4(domain).then((r) => r.join(', '), (e: NodeJS.ErrnoException) => `could not be resolved (${e.code ?? e.message})`);
    lines.push(`Public DNS A ${domain}: ${a}`);
    const status = await deps.head(`https://${domain}`).then((s) => `HTTP ${s}`, (e: Error) => `could not connect (${e.message.slice(0, 80)})`);
    lines.push(`HTTPS https://${domain}: ${status}`);
  }
  for (const ip of ips) lines.push(`IP ${ip}: mentioned in the entry (compare with the DNS result of the domains)`);
  return redactSecrets(lines.join('\n')).text;
}
