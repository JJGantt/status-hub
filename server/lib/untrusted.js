'use strict';
// Model-written HTML served from an origin already authenticated as the owner: a report (/report/:id/page)
// and a session's HTML tab (/tab/:id). These are the hub's Artifacts: a session writes a page, with scripts,
// and it is on his phone the moment the row is written, with no deploy.
//
// Script in that document must never act as the hub, so it is held off by two independent mechanisms:
//   - the CSP `sandbox` without `allow-same-origin` gives the document an OPAQUE origin, so it is
//     cross-site to the hub: the SameSite=Lax session cookie is not sent on its requests, it cannot read
//     any hub response, and it cannot reach into a hub page that frames it;
//   - `connect-src` names only the script CDNs, so a request to the hub is refused by the browser before
//     it is made. `'self'` is deliberately absent from every directive.
// Scripts load inline or from three CDNs (the same three a claude.ai Artifact may use). Each page carries
// PAGE_REPORTER, which hands its errors to the hub page framing it (public/pageframe.js), the only route out
// it has; that page reports them as its own (`/api/clientlog`, `ev: 'error'`).

const CDNS = 'https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com';

const PAGE_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation';

const PAGE_CSP = [
  `sandbox ${PAGE_SANDBOX}`,
  "default-src 'none'",
  `script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' ${CDNS}`,
  `style-src 'unsafe-inline' https://fonts.googleapis.com ${CDNS}`,
  `font-src data: https://fonts.gstatic.com ${CDNS}`,
  'img-src data: blob: https:',
  'media-src data: blob: https:',
  `connect-src data: blob: ${CDNS}`,
  'worker-src blob:',
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

// First in every page's <head>, before any of the page's own script, so an error in that script is caught.
// Load failures (a CDN 404) arrive as capture-phase `error` events on the element, and anything the policy
// refuses (a host not on the list) as `securitypolicyviolation`: both are the usual way a page written
// without being run comes out blank.
const PAGE_REPORTER = `<script>(function(){
function s(m,st){try{if(parent!==window)parent.postMessage({hubPageError:1,msg:String(m).slice(0,500),stack:st?String(st).slice(0,2000):''},'*')}catch(_){}}
addEventListener('error',function(e){var t=e.target;if(t&&t!==window&&(t.src||t.href)){s('failed to load '+(t.src||t.href));return}s(e.message||'error',e.error&&e.error.stack)},true);
addEventListener('unhandledrejection',function(e){var r=e.reason;s('unhandled rejection: '+((r&&r.message)||r),r&&r.stack)});
addEventListener('securitypolicyviolation',function(e){s('refused by the page policy: '+e.effectiveDirective+' '+e.blockedURI)});
})();</script>`;

// Deliberately plain and readable rather than styled to match the dashboard: a report is a document
// you read, not a control surface. Follows the phone's light/dark setting.
const REPORT_CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#18181b;--mut:#71717a;--line:#e4e4e7;--acc:#2563eb;--code:#f4f4f5}
@media (prefers-color-scheme:dark){:root{--bg:#0b0b0e;--fg:#e8e8ea;--mut:#a1a1aa;--line:#27272a;--acc:#7aa2f7;--code:#18181b}}
*{box-sizing:border-box}
body{margin:0;padding:22px 18px 64px;background:var(--bg);color:var(--fg);
 font:16px/1.62 -apple-system,BlinkMacSystemFont,'SF Pro Text',system-ui,sans-serif;
 -webkit-text-size-adjust:100%;overflow-wrap:anywhere}
header{border-bottom:1px solid var(--line);padding-bottom:14px;margin-bottom:22px}
h1{font-size:24px;line-height:1.25;margin:0 0 6px}
.meta{color:var(--mut);font-size:13px}
h2{font-size:19px;margin:32px 0 10px;line-height:1.3}
h3{font-size:16px;margin:22px 0 8px}
p,ul,ol{margin:0 0 14px}
ul,ol{padding-left:22px}
li{margin:4px 0}
a{color:var(--acc)}
code{background:var(--code);padding:1.5px 5px;border-radius:4px;font-size:13.5px;
 font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
pre{background:var(--code);padding:13px 14px;border-radius:9px;overflow-x:auto;font-size:13px;line-height:1.5}
pre code{background:none;padding:0;font-size:inherit}
table{border-collapse:collapse;width:auto;min-width:100%;margin:0 0 16px;font-size:14.5px;display:block;overflow-x:auto;-webkit-overflow-scrolling:touch}
th,td{border:1px solid var(--line);padding:7px 10px;text-align:left;vertical-align:top;min-width:92px}
th{background:var(--code);font-weight:600}
blockquote{margin:0 0 14px;padding-left:14px;border-left:3px solid var(--line);color:var(--mut)}
img,svg{max-width:100%;height:auto}
hr{border:0;border-top:1px solid var(--line);margin:26px 0}`;

const isDocument = (html) => /^\s*(<!--[\s\S]*?-->\s*)*<(!doctype|html|head)\b/i.test(html);

/** The page as served. A WHOLE DOCUMENT (it starts with a doctype, <html> or <head>) is served as written,
 * with only the reporter put first in its head: it brings its own styling, viewport and layout. Anything
 * else is a body fragment, wrapped in the plain report styling, with `header` (already escaped) above it. */
function pageDoc(html, { title = '', header = '' } = {}) {
  html = String(html || '');
  if (isDocument(html)) {
    if (/<head\b[^>]*>/i.test(html)) return html.replace(/<head\b[^>]*>/i, (m) => m + PAGE_REPORTER);
    if (/<html\b[^>]*>/i.test(html)) return html.replace(/<html\b[^>]*>/i, (m) => `${m}<head>${PAGE_REPORTER}</head>`);
    return html.replace(/<!doctype[^>]*>/i, (m) => m + PAGE_REPORTER);
  }
  return `<!doctype html><html><head><meta charset=utf-8>${PAGE_REPORTER}
<meta name=viewport content="width=device-width,initial-scale=1">
<title>${title}</title><style>${REPORT_CSS}</style></head><body>
${header}${html}
</body></html>`;
}

module.exports = { PAGE_CSP, PAGE_SANDBOX, PAGE_REPORTER, REPORT_CSS, pageDoc };
