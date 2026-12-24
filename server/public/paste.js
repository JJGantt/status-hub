// PASTE ONTO THE MAC'S SCREEN: the phone's clipboard, typed into whatever has focus there (docs/SCREEN.md).
// What was read is never logged. A trailing line break (a copied line often carries one) would press Enter
// on the Mac, so it is dropped.

/** The clipboard's text. In the iPhone app the app reads it (apps/Sources/ClipboardRead.swift), because
 *  the page's own read is refused there with NotAllowedError; a browser, or an app build without that
 *  handler, reads it as a page, which must happen inside the tap itself. */
export function readClipboard(win) {
  const app = win.webkit && win.webkit.messageHandlers && win.webkit.messageHandlers.clipboard;
  return app ? app.postMessage(null) : win.navigator.clipboard.readText();
}

/** iOS did not hand the text over: the page's refusal, or the app's when he chose Don't Allow Paste. */
const refused = (e) => !!e && (e.name === 'NotAllowedError' || /not allowed/.test(e.message || ''));

export async function pasteText({ read, send, busy, occurrence, error }) {
  busy(true);
  try {
    const s = String((await read()) || '').replace(/[\r\n]+$/, '');
    if (s) send({ t: 'text', s });
    else occurrence('[screen] paste: the clipboard holds no text');
  } catch (e) {
    if (refused(e)) occurrence('[screen] paste: the clipboard was not allowed');
    else error(`[screen] paste failed: ${(e && (e.message || e.name)) || 'unknown'}`);
  } finally { busy(false); }
}
