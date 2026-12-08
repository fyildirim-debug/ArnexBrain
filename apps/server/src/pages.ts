/**
 * Server-rendered pages (OAuth consent screen, error pages).
 * Design language: ink/paper, Anton + IBM Plex Mono, a single coral accent, no cards.
 */

export const escapeHtml = (s: unknown): string =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const css = `
:root{--vx-ink:#0a0a0b;--vx-ink-2:#0e0e10;--vx-ink-3:#17171b;--vx-paper:#f2f0ec;--vx:oklch(0.72 0.19 25);
--vx-border:color-mix(in oklab,var(--vx) 45%,transparent);--vx-soft:color-mix(in oklab,var(--vx) 18%,transparent);
--t-1:var(--vx-paper);--t-2:rgba(242,240,236,.86);--t-3:rgba(242,240,236,.62);--t-body:rgba(242,240,236,.55);--t-4:rgba(242,240,236,.45);--t-5:rgba(242,240,236,.40);
--hair:rgba(255,255,255,.12);--hair-soft:rgba(255,255,255,.08);--hair-strong:rgba(255,255,255,.16);--hair-btn:rgba(255,255,255,.18);
--font-display:"Anton",Impact,sans-serif;--font-mono:"IBM Plex Mono",ui-monospace,monospace;--ease:cubic-bezier(.16,1,.3,1);--gutter:clamp(16px,4vw,44px)}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--vx-ink);color:var(--vx-paper);font:300 13px/1.65 var(--font-mono);min-height:100svh;display:flex;flex-direction:column}
::selection{background:var(--vx);color:var(--vx-ink)}
a{color:inherit}a:hover{color:var(--vx)}
.nav{display:flex;align-items:center;justify-content:space-between;padding:clamp(16px,2.4vw,26px) var(--gutter)}
.logo{font:400 15px/1 var(--font-display);letter-spacing:.12em;text-transform:uppercase;text-decoration:none}
.logo b{color:var(--vx);font-weight:400}
.meta{font-size:10px;letter-spacing:.24em;text-transform:uppercase;color:var(--t-5)}
main{flex:1;padding:clamp(40px,8vh,96px) var(--gutter) clamp(28px,5vh,56px);max-width:1200px;width:100%}
.eyebrow{display:flex;align-items:center;gap:14px;font-size:10px;letter-spacing:.3em;text-transform:uppercase;color:var(--t-5)}
.eyebrow i{width:34px;height:1px;background:rgba(242,240,236,.30)}
h1{font:400 clamp(40px,8vw,132px)/.9 var(--font-display);text-transform:uppercase;letter-spacing:-.01em;margin:clamp(18px,3vh,32px) 0 0;padding-top:.18em;text-wrap:balance;max-width:16ch}
h1 b{color:var(--vx);font-weight:400}
.lead{margin:clamp(20px,3vh,32px) 0 0;max-width:46ch;color:var(--t-body);font-size:clamp(12px,1.05vw,15px);line-height:1.7;text-wrap:pretty}
.lead strong{font-weight:400;color:var(--t-1)}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));border-top:1px solid var(--hair);margin-top:clamp(36px,6vh,72px);max-width:1200px}
.col{display:flex;flex-direction:column;gap:12px;padding:clamp(16px,2.4vh,26px) clamp(16px,2vw,28px) 0 0}
.col+.col{border-left:1px solid var(--hair);padding-left:clamp(16px,2vw,28px)}
.col .label{font-size:10px;letter-spacing:.24em;text-transform:uppercase;color:var(--t-5)}
.col .value{font-size:clamp(14px,1.3vw,18px);font-weight:400;color:var(--t-1);word-break:break-all}
.col .note{font-size:11px;color:var(--t-4)}
.list{list-style:none;margin:0;padding:0;border-top:1px solid var(--hair)}
.list li{display:grid;grid-template-columns:24px minmax(0,1fr);gap:14px;align-items:start;padding:14px 0;border-bottom:1px solid var(--hair)}
.list label{display:contents;cursor:pointer}
.list .name{font:400 clamp(19px,2.3vw,30px)/1 var(--font-display);text-transform:uppercase;letter-spacing:-.01em;color:var(--t-2)}
.list .desc{font-size:12px;color:var(--t-body);margin-top:6px;max-width:60ch;text-wrap:pretty}
.check{appearance:none;width:14px;height:14px;border:1px solid var(--hair-strong);background:transparent;margin:6px 0 0;cursor:pointer;position:relative;flex:none}
.check:checked{background:var(--vx);border-color:var(--vx)}
.check:checked::after{content:"";position:absolute;left:4px;top:1px;width:4px;height:8px;border:solid var(--vx-ink);border-width:0 1.5px 1.5px 0;transform:rotate(45deg)}
.check:focus-visible{outline:1px solid var(--vx);outline-offset:4px}
.actions{display:flex;flex-wrap:wrap;gap:14px;align-items:center;border-top:1px solid var(--hair);padding-top:clamp(18px,2.6vh,30px);margin-top:clamp(28px,5vh,64px)}
.btn{display:inline-flex;align-items:center;gap:12px;background:var(--vx-paper);color:var(--vx-ink);padding:14px 26px;border-radius:999px;border:0;font:400 12px/1 var(--font-mono);letter-spacing:.16em;text-transform:uppercase;cursor:pointer;text-decoration:none;min-height:44px}
.btn .g{font-family:var(--font-display);font-size:14px}
.btn-alt{display:inline-flex;align-items:center;gap:10px;background:transparent;color:var(--t-2);padding:13px 22px;border:1px solid var(--hair-btn);border-radius:999px;font:400 11px/1 var(--font-mono);letter-spacing:.16em;text-transform:uppercase;cursor:pointer;text-decoration:none;min-height:44px;transition:color .25s var(--ease),border-color .25s var(--ease)}
.btn-alt:hover{color:var(--vx);border-color:var(--vx-border)}
.btn:focus-visible,.btn-alt:focus-visible{outline:1px solid var(--vx);outline-offset:4px}
.alert{border-top:1px solid var(--vx);background:var(--vx-ink-2);padding:14px 18px;display:flex;gap:18px;align-items:baseline;margin-top:clamp(20px,3vh,32px);max-width:640px}
.alert b{font-weight:400;font-size:10px;letter-spacing:.24em;text-transform:uppercase;color:var(--vx);flex:none}
.alert span{font-size:12px;color:var(--t-2)}
.dest{display:flex;flex-direction:column;gap:8px;margin-top:clamp(28px,5vh,56px);padding-top:clamp(14px,2vh,20px);border-top:1px solid var(--hair)}
.dest .label{font-size:10px;letter-spacing:.24em;text-transform:uppercase;color:var(--t-5)}
.dest .host{font:400 clamp(24px,3.4vw,44px)/1 var(--font-display);letter-spacing:.01em;color:var(--t-1);word-break:break-all}
.dest.unknown .host{color:var(--vx)}
.dest .note{font-size:11px;color:var(--t-4);word-break:break-all}
.warn{color:var(--vx)}
code{font-family:var(--font-mono);color:var(--t-2);font-size:12px}
footer{display:flex;flex-wrap:wrap;justify-content:space-between;gap:12px 20px;padding:20px var(--gutter);font-size:10px;letter-spacing:.22em;text-transform:uppercase;color:var(--t-5)}
@media(max-width:860px){.col+.col{border-left:0;padding-left:0;border-top:1px solid var(--hair)}}
@media(max-width:560px){.actions .btn,.actions .btn-alt{flex:1 1 auto;justify-content:center}}
@media(prefers-reduced-motion:reduce){*{transition:none!important}}
`;

export function layout(title: string, body: string, opts: { user?: string } = {}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · ArnexBrain</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Anton&family=IBM+Plex+Mono:ital,wght@0,300;0,400;0,500;1,300&display=swap">
<style>${css}</style>
</head>
<body>
<nav class="nav"><a class="logo" href="/">ARNEX<b>.</b>BRAIN</a><span class="meta">${opts.user ? escapeHtml(opts.user) : 'MCP · OAuth 2.1'}</span></nav>
<main>${body}</main>
<footer><span>© ${new Date().getFullYear()} ArnexBrain</span></footer>
</body>
</html>`;
}

export function errorPage(title: string, message: string, status = 400): { html: string; status: number } {
  const body = `
<div class="eyebrow"><i></i><span>Error ${status}</span></div>
<h1>${escapeHtml(title)}<b>.</b></h1>
<p class="lead">${escapeHtml(message)}</p>
<div class="actions"><a class="btn-alt" href="/">Back to the panel</a></div>`;
  return { html: layout(title, body), status };
}

export interface ConsentView {
  user: { email: string; name: string };
  clientName: string;
  clientId: string;
  redirectUri: string;
  resource: string;
  skills: { name: string; title: string; description: string; ready: boolean; missing: string[] }[];
  /** If a single skill was requested with resource=/mcp/<skill>, its name: it comes pre-selected even if sensitive */
  requestedSkill?: string | null;
  hidden: Record<string, string>;
  csrf: string;
}

/** Skills that carry passwords/secret values and persistent memory: they must be selected deliberately on the consent screen */
export const SENSITIVE_SKILLS: ReadonlySet<string> = new Set(['vault', 'knowledge']);

/** Redirect domains of known clients (with their subdomains); local apps redirect to loopback */
const KNOWN_CLIENT_DOMAINS = ['claude.ai', 'claude.com', 'chatgpt.com', 'openai.com'];

/** Whether redirect_uri belongs to a known client (Claude, ChatGPT or a local CLI) */
export function isKnownClientRedirect(redirectUri: string): boolean {
  try {
    const u = new URL(redirectUri);
    const h = u.hostname.toLowerCase();
    if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]') return true;
    return u.protocol === 'https:' && KNOWN_CLIENT_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

export function consentPage(v: ConsentView): string {
  const host = (() => {
    try {
      return new URL(v.redirectUri).host;
    } catch {
      return v.redirectUri;
    }
  })();
  const known = isKnownClientRedirect(v.redirectUri);
  const hidden = Object.entries(v.hidden)
    .filter(([, val]) => val !== undefined && val !== '')
    .map(([k, val]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(val)}">`)
    .join('\n');
  const skills = v.skills
    .map((s) => {
      const sensitive = SENSITIVE_SKILLS.has(s.name);
      // If the link is opened for this skill alone (a Vault or Knowledge connector), the single box must not come
      // unchecked and make "Approve" deny access; the sensitivity warning is still shown
      const sole = v.requestedSkill === s.name;
      const notes = [
        sensitive ? ` <span class="warn">— sensitive: contains passwords or persistent memory, tick it only if needed</span>` : '',
        s.ready ? '' : ` <span class="warn">— missing setting: ${escapeHtml(s.missing.join(', '))}</span>`,
      ].join('');
      return `<li>
  <label><input class="check" type="checkbox" name="skills" value="${escapeHtml(s.name)}" ${s.ready && (!sensitive || sole) ? 'checked' : ''}>
  <div><div class="name">${escapeHtml(s.title)}</div>
  <div class="desc">${escapeHtml(s.description)}${notes}</div></div></label>
</li>`;
    })
    .join('\n');
  const body = `
<div class="eyebrow"><i></i><span>Connection request</span></div>
<h1>${escapeHtml(v.clientName)} wants access<b>.</b></h1>
<p class="lead"><strong>${escapeHtml(v.clientName)}</strong> will be able to call the tools of the skills you select on your behalf. Your API keys are never handed to the client; calls run on this server and are logged.</p>
<div class="dest${known ? '' : ' unknown'}">
  <span class="label">Address the access code will be sent to after approval</span>
  <span class="host">${escapeHtml(host)}</span>
  <span class="note">${escapeHtml(v.redirectUri)}</span>
</div>
${
  known
    ? ''
    : `<div class="alert"><b>Warning</b><span>This address does not belong to a known client (Claude, ChatGPT or an app on this computer). If you did not start this connection or you do not recognize the address, deny it: if you approve, access is granted to this address.</span></div>`
}
<div class="cols">
  <div class="col"><span class="label">Signed in as</span><span class="value">${escapeHtml(v.user.email)}</span><span class="note">${escapeHtml(v.user.name)}</span></div>
  <div class="col"><span class="label">Client</span><span class="value">${escapeHtml(v.clientName)}</span><span class="note">returns to: ${escapeHtml(host)}</span></div>
  <div class="col"><span class="label">Resource</span><span class="value">${escapeHtml(v.resource)}</span><span class="note">client_id ${escapeHtml(v.clientId.slice(0, 12))}…</span></div>
</div>
<form method="post" action="/oauth/authorize">
  ${hidden}
  <input type="hidden" name="csrf" value="${escapeHtml(v.csrf)}">
  <div class="eyebrow" style="margin-top:clamp(36px,6vh,72px)"><i></i><span>Skill scope</span></div>
  <ul class="list" style="margin-top:16px">${skills}</ul>
  <div class="actions">
    <button class="btn" type="submit" name="decision" value="approve">Allow connection <span class="g">↗</span></button>
    <button class="btn-alt" type="submit" name="decision" value="deny">Deny</button>
  </div>
</form>`;
  return layout('Connection request', body, { user: v.user.email });
}
