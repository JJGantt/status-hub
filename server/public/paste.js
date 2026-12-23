// PASTE ONTO THE MAC'S SCREEN: the phone's clipboard, typed into whatever has focus there (docs/SCREEN.md).
// `read` must be called inside the tap itself: iOS refuses the clipboard to anything later. iOS then shows
// its own Paste bubble, and dismissing it rejects with NotAllowedError, which is him changing his mind.
// What was read is never logged. A trailing line break (a copied line often carries one) would press Enter
// on the Mac, so it is dropped.
export async function pasteText({ read, send, busy, occurrence, error }) {
  busy(true);
  try {
    const s = String((await read()) || '').replace(/[\r\n]+$/, '');
    if (s) send({ t: 'text', s });
    else occurrence('[screen] paste: the clipboard holds no text');
  } catch (e) {
    if (e && e.name === 'NotAllowedError') occurrence('[screen] paste: the clipboard was not allowed');
    else error(`[screen] paste failed: ${(e && (e.name || e.message)) || 'unknown'}`);
  } finally { busy(false); }
}
