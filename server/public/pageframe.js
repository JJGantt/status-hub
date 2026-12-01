// A frame for a page a session wrote (a report, an HTML session tab): lib/untrusted.js serves it sandboxed
// into an opaque origin with scripts allowed, so the only way its errors get out is a postMessage to the
// page framing it. This is that page's half: an error the frame posts is reported here as that page's
// (`web:/report/<id>`), which is how a page that came out blank reaches the responder.
import { reportPageError } from './shared.js';

// The same flags the page's own CSP gives it (PAGE_SANDBOX); a frame gets the intersection of the two.
const SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation';

const frames = new Map();   // iframe -> the path its errors are reported as

addEventListener('message', (e) => {
  const d = e.data;
  if (!e.source || !d || d.hubPageError !== 1) return;
  for (const [f, page] of frames) {
    if (!f.isConnected) { frames.delete(f); continue; }
    if (f.contentWindow !== e.source) continue;
    reportPageError(`page script: ${String(d.msg || 'error')}`, d.stack, page);
    return;
  }
});

/** An iframe on `src` whose errors are reported as `page`'s. */
export function pageFrame(src, page, cls, title) {
  const f = document.createElement('iframe');
  f.setAttribute('sandbox', SANDBOX);
  if (cls) f.className = cls;
  if (title) f.title = title;
  f.src = src;
  frames.set(f, page);
  return f;
}
