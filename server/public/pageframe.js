// A frame for a page a session wrote (a report, an HTML session tab): lib/untrusted.js serves it sandboxed
// into an opaque origin with scripts allowed, so the only way its errors get out is a postMessage to the
// page framing it. This is that page's half: an error the frame posts is reported here as that page's
// (`web:/report/<id>`), which is how a page that came out blank reaches the responder. A picture tapped in
// the frame arrives the same way and opens in the full-screen viewer, where it can be zoomed, and so does a mark
// on a report (reportmarks.js).
import { reportPageError } from './shared.js';
import { openImage } from './imgview.js';
import { isMarkMessage, reportMarks } from './reportmarks.js';

// The same flags the page's own CSP gives it (PAGE_SANDBOX); a frame gets the intersection of the two.
const SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation';

const frames = new Map();   // iframe -> the path its errors are reported as
const marks = new Map();    // a report's iframe -> its marks handler

// Only a picture the hub page could load itself: an https address or an inline image, never a script URL.
export const openableSrc = (u) => typeof u === 'string' && /^(https:|data:image\/)/i.test(u);

addEventListener('message', (e) => {
  const d = e.data;
  if (!e.source || !d || (d.hubPageError !== 1 && d.hubOpenImage !== 1 && !isMarkMessage(d))) return;
  for (const [f, page] of frames) {
    if (!f.isConnected) { frames.delete(f); marks.delete(f); continue; }
    if (f.contentWindow !== e.source) continue;
    if (isMarkMessage(d)) { if (marks.has(f)) marks.get(f)(d); }
    else if (d.hubOpenImage === 1) { if (openableSrc(d.src)) openImage(d.src); }
    else reportPageError(`page script: ${String(d.msg || 'error')}`, d.stack, page);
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
  const report = /^\/report\/([^/?]+)$/.exec(page);
  if (report) marks.set(f, reportMarks(f, decodeURIComponent(report[1]), { failed: (e) => reportPageError(`report marks: ${e.message}`, e.stack, page) }));
  return f;
}
