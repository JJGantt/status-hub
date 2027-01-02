// THE MAC'S SCREEN, LIVE (docs/SCREEN.md): the whole display streamed over WebRTC from the Mac's
// screenshare helper, with his touches sent back on a data channel as clicks, scrolls and keys. In the
// phone app it lives in a session TAB (cards/repos.js), opened from the session bar or by a Mac handoff's
// push. It is the only view of the Mac: a handoff adds nothing to it, and his input reaches the whole screen.
//
// Gestures: ONE FINGER ACTS ON THE MAC, TWO MOVE THE PICTURE. A tap clicks there; one finger dragging scrolls
// whatever it started on; held still first, it drags on the Mac, or right-clicks if it lifts where it is; two
// fingers zoom and pan the picture.
//
// THE CONTROLS ARE ONE SLIM ROW, and typing is the phone's own keyboard: nothing it already has (delete,
// return) is drawn again, and the picture is fitted into what the keyboard leaves.

import { noteWake, reportPageOccurrence } from './shared.js';
import { pasteText, readClipboard } from './paste.js';

const h = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

/** How long to wait for the picture before offering Retry. */
const CONNECT_MS = 25_000;
/** How long a share that was showing may stay disconnected before a new one is opened. A blip mends itself
 *  inside this; the phone moving to another network does not, since the new network has no path in the old
 *  share's offer. */
const LINK_DOWN_MS = 2500;
/** The longest a closed view keeps its connection for its `bye` to arrive. */
const BYE_MS = 2000;

// `mount`: the pane to draw into. `onEnd`: called once he closes it. Returns `close`.
export function openScreen({ mount, session = null, onEnd = null }) {
  const ov = h('div', 'ho ho-inline scr');
  const stage = h('div', 'ho-stage');
  const wrap = h('div', 'ho-wrap');
  const video = h('video', 'scr-video');
  Object.assign(video, { autoplay: true, muted: true, playsInline: true });
  video.setAttribute('playsinline', '');
  const mark = h('div', 'ho-mark');
  wrap.append(video, mark); stage.append(wrap);
  const veil = h('div', 'scr-veil');
  const spin = h('div', 'scr-spin');
  const retry = h('button', 'ho-btn scr-retry', 'Retry');
  veil.append(spin, retry); stage.append(veil);
  const bar = h('div', 'ho-bar');
  const btn = (label, fn, cls = '') => { const b = h('button', `ho-btn ${cls}`, label); b.type = 'button'; b.onclick = fn; return b; };
  const state = h('div', 'ho-state');
  // What the phone's keyboard types into. Never seen, since each character goes to the Mac as it is typed.
  const input = h('input', 'scr-input');
  Object.assign(input, { type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: false });
  input.setAttribute('autocorrect', 'off');
  ov.append(stage, bar, input);
  mount.append(ov);

  let inputsSent = 0, inputsDropped = 0;
  let alive = true, pc = null, dc = null, shareId = null, askedAt = 0, firstAt = 0, timer = null, ended = false, frozen = 0, replaced = false;
  let linkDown = 0, linkTimer = null, linkDrops = 0;   // since when the connection has been down, and how often it went
  let disp = { w: 0, h: 0 };          // the Mac display in points, from the helper
  let cmd = false;

  // ---- the picture: scale s and offset (tx, ty) of the video's own pixels within the stage ----------
  let s = 1, tx = 0, ty = 0, W = 0, H = 0;
  let framed = true;                  // the whole picture is fitted to the stage, and stays so as the stage changes size
  let last = null;                    // the last thing he tapped, which is what he is typing into
  // THE PICTURE NEVER LEAVES THE STAGE. A one-finger drag pans it, and nothing else brings it back, so
  // an unbounded pan (a stray drag with something in the other hand) leaves him a black box
  // over a share that is still live. Larger than the stage, its edges stop at the stage's edges; smaller,
  // it stays wholly inside.
  const bound = () => {
    if (!W || !stage.clientWidth || !stage.clientHeight) return;
    const pw = W * s, ph = H * s, sw = stage.clientWidth, sh = stage.clientHeight;
    tx = pw <= sw ? Math.min(Math.max(tx, 0), sw - pw) : Math.min(Math.max(tx, sw - pw), 0);
    ty = ph <= sh ? Math.min(Math.max(ty, 0), sh - ph) : Math.min(Math.max(ty, sh - ph), 0);
  };
  const apply = () => {
    bound();
    wrap.style.transform = `translate(${tx}px,${ty}px) scale(${s})`;
    mark.style.transform = `translate(-50%,-50%) scale(${1 / s})`;
  };
  const fitScale = () => Math.min(stage.clientWidth / W, stage.clientHeight / H);
  const clampScale = (v) => Math.min(Math.max(v, fitScale() * 0.8), 6);
  function reframe(on) { framed = on; fitBtn.hidden = on; }
  // Zoomed in with the stage gone short (the keyboard opening): what he last tapped stays in view.
  function keepLast() {
    if (last && W) {
      const x = tx + last.x * W * s, y = ty + last.y * H * s, sw = stage.clientWidth, sh = stage.clientHeight;
      if (x < 0 || x > sw) tx += sw / 2 - x;
      if (y < 30 || y > sh - 30) ty += sh / 2 - y;
    }
    apply();
  }
  function fit() {
    reframe(true);
    if (!W || !stage.clientWidth || !stage.clientHeight) return;
    s = fitScale();
    tx = (stage.clientWidth - W * s) / 2;
    ty = (stage.clientHeight - H * s) / 2;
    apply();
  }
  video.addEventListener('resize', () => {
    W = video.videoWidth; H = video.videoHeight;
    wrap.style.width = `${W}px`; wrap.style.height = `${H}px`;
    if (framed) fit(); else apply();
  });
  // A video started while its pane was hidden (a tab mounted behind the conversation) keeps decoding
  // frames on iOS but draws them BLACK once shown. So whenever the stage goes from no size to a size, the
  // stream is re-attached and played again.
  // `shownAt`: when the pane was first on screen for this share. A share that reconnects while its pane is
  // mounted behind the conversation (back from the background on another tab) draws nothing until he opens
  // that tab, so the first picture is timed from whichever came later, the ask or the pane showing, and
  // the wait for the pane is reported apart as `unshown_ms`.
  let sized = false, shownAt = 0;
  new ResizeObserver(() => {
    const now = stage.clientWidth > 0 && stage.clientHeight > 0;
    if (now && !sized && video.srcObject) { const m = video.srcObject; video.srcObject = null; video.srcObject = m; play('shown'); }
    if (now && !sized && askedAt && !shownAt) shownAt = Date.now();
    sized = now;
    if (framed) fit(); else if (now) keepLast();
  }).observe(stage);
  // An AbortError is a play() a newer load interrupted (the stream re-attached on 'shown', a reconnect's
  // new track), and that newer load plays in its place. It is counted, not raised: a picture that never
  // comes is still caught by the no-picture and black-picture checks.
  function play(why) {
    video.play().catch((e) => {
      const text = `[screen] the live picture would not play (${why}): ${e.message || e}`;
      if (e && e.name === 'AbortError') reportPageOccurrence(text);
      else console.error(text);
    });
  }

  // A BLACK PICTURE IS NEVER ALL HE SEES. Frames can arrive and be drawn black (above, or anything else that
  // breaks the picture without breaking the stream), which every other check here reads as working. So a
  // frame is sampled every 2 s, and a picture that has stayed black for BLACK_MS while visible falls back
  // to a reconnect, and then to Retry.
  const BLACK_MS = 6000;
  const probe = document.createElement('canvas'); probe.width = 16; probe.height = 10;
  let blackSince = 0;
  const blackCheck = setInterval(() => {
    if (!alive || !firstAt || !sized || video.readyState < 2) { blackSince = 0; return; }
    let black;
    try {
      const g = probe.getContext('2d', { willReadFrequently: true });
      g.drawImage(video, 0, 0, 16, 10);
      const d = g.getImageData(0, 0, 16, 10).data;
      black = true;
      for (let i = 0; i < d.length; i += 4) if (d[i] > 10 || d[i + 1] > 10 || d[i + 2] > 10) { black = false; break; }
    } catch (_) { return; }   // a frame that cannot be read says nothing either way
    if (!black) { blackSince = 0; blackTries = 0; return; }
    blackSince ||= Date.now();
    if (Date.now() - blackSince < BLACK_MS) return;
    blackSince = 0;
    // The video is the mode: a black picture is answered with a fresh share first, and only a fresh share
    // that is black too falls back to the screenshot tap screen, as the net under it.
    if (blackTries++ < 1) {
      console.error(`[screen] the live picture stayed black for ${BLACK_MS / 1000}s while frames arrived; reconnecting`);
      teardown('black'); ended = false; connect();
      return;
    }
    console.error('[screen] the live picture was black again after reconnecting');
    clearInterval(blackCheck);
    lost('black picture');
  }, 2000);
  let blackTries = 0;

  // A point on the stage as fractions of the Mac's display, or null off the picture.
  const at = (cx, cy) => {
    if (!W) return null;
    const r = stage.getBoundingClientRect();
    const x = (cx - r.left - tx) / (s * W), y = (cy - r.top - ty) / (s * H);
    return x < 0 || x > 1 || y < 0 || y > 1 ? null : { x, y };
  };
  // His input goes only over the data channel. One that cannot be sent is reported once per connection
  // and counted, and both counts go in the end report, which the Mac compares with what it received
  // (data-layer screenAgent.ts inputsLost): a tap that shows its mark and goes nowhere is otherwise silent.
  // While the connection is down the channel still reads `open` and would queue his taps, to land late and
  // blind if it came back, so none is sent: the veil over the picture shows it is not live.
  const send = (m) => {
    if (linkDown) { inputsDropped++; return; }
    if (dc && dc.readyState === 'open') { dc.send(JSON.stringify(m)); inputsSent++; return; }
    if (inputsDropped++ === 0) console.error(`[screen] his ${m.t} was not sent: the input channel is ${dc ? dc.readyState : 'missing'}`);
  };
  const showMark = (p) => {
    mark.style.left = `${p.x * 100}%`; mark.style.top = `${p.y * 100}%`;
    mark.classList.remove('on'); void mark.offsetWidth; mark.classList.add('on');
  };

  const fitBtn = btn('Fit', fit);
  fitBtn.hidden = true;

  // ---- touches -----------------------------------------------------------------------------------
  const pts = new Map();
  let tapAt = null, press = null, two = null, held = null, dragging = null, scroll = null, lastScroll = null;
  // A touch on the picture or a button must not take the focus from the box, which would close the keyboard
  // each time he taps another field on the Mac.
  const keepFocus = (e) => { if (!(e.target.closest && e.target.closest('button'))) e.preventDefault(); };
  stage.addEventListener('touchstart', keepFocus, { passive: false });
  stage.addEventListener('mousedown', keepFocus);
  bar.addEventListener('mousedown', (e) => e.preventDefault());
  stage.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    stage.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    clearTimeout(press);
    if (pts.size === 1) {
      tapAt = { x: e.clientX, y: e.clientY, t: Date.now() };
      press = setTimeout(() => {   // held still: moving now drags on the Mac, lifting right-clicks
        const p = tapAt && at(tapAt.x, tapAt.y);
        if (p) { held = { p, x: tapAt.x, y: tapAt.y }; showMark(p); mark.classList.add('held'); }
        tapAt = null;
      }, 550);
    } else { tapAt = null; unhold(); endDrag(); endScroll(); startTwo(); }
  });
  const spread = () => { const [a, b] = [...pts.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 }; };
  function startTwo() {
    if (two) endTwo();
    two = { ...spread(), s, tx, ty, far: 0, moved: false };
  }
  function endTwo() {
    if (two.far > 24) worked('pan', two.moved);
    two = null;
  }
  function unhold() { held = null; mark.classList.remove('held'); }
  // `dragging`: the last point of the drag on the picture, which is where a finger that ends off it lets go.
  function endDrag() {
    if (!dragging) return;
    send({ t: 'up', ...dragging });
    dragging = null;
  }

  // ---- scrolling: a finger's distance on the phone, in the Mac's points, sent once a frame.
  // EVERY STEP GOES TO WHERE THE FINGER STARTED, not to where it is now: the Mac scrolls what is under its
  // pointer, and a finger scrolling a small list (a dropdown) leaves that list at once, which would hand the
  // rest of the swipe to the page behind it. A finger that starts off the picture scrolls what the pointer
  // is already on, the last thing he tapped. It keeps to the direction it set off in, so a swipe down a
  // list does not also slide it sideways.
  function startScroll(x, y, dx, dy) {
    const from = at(x, y);
    scroll = lastScroll = { from, over: '', first: true, up: Math.abs(dy) >= Math.abs(dx), dx: 0, dy: 0, sent: { x: 0, y: 0 }, due: false, before: from && look(from) };
    if (from) showMark(from);
  }
  function addScroll(dx, dy) {
    const g = scroll, k = (disp.w || W) / (s * W);
    if (!W) return;
    if (g.up) g.dy += dy * k; else g.dx += dx * k;
    if (g.due) return;
    g.due = true;
    requestAnimationFrame(() => {
      g.due = false;
      // What rounding leaves over stays for the next step: zoomed in, a slow finger moves under half a
      // point a frame, and dropping that would scroll nothing at all.
      const x = Math.round(g.dx), y = Math.round(g.dy);
      g.dx -= x; g.dy -= y;
      g.sent.x += x; g.sent.y += y;
      // The first step asks the Mac what it is over, which comes back as `over`.
      if (x || y) { send({ t: 'scroll', ...(g.from || {}), dx: x, dy: y, ...(g.first ? { first: true } : {}) }); g.first = false; }
    });
  }
  function endScroll() {
    const g = scroll; scroll = null;
    if (!g) return;
    if (!g.before) { did.scroll++; return; }   // nowhere to look: counted, not judged
    const id = shareId;
    setTimeout(() => {
      const after = alive && id === shareId && !linkDown && look(g.from);
      if (after) worked('scroll', differs(g.before, after), `scroll ${g.sent.x},${g.sent.y} at ${g.from.x.toFixed(2)},${g.from.y.toFixed(2)}${g.over && ` over ${g.over}`}`);
    }, LOOK_MS);
  }

  // ---- did it work: A GESTURE THAT CHANGES NOTHING IS OTHERWISE SILENT, since every message was sent and
  // received. A scroll is judged by the Mac's own picture around the finger, before and after; two fingers
  // by whether the picture moved. One that does nothing is ordinary (the end of a list), so all are counted
  // in the end report and only STILL_MAX in a row, him trying again and again, is raised.
  const LOOK_MS = 900, LOOK_W = 160, LOOK_H = 120, STILL_MAX = 3;
  const lens = document.createElement('canvas'); lens.width = LOOK_W; lens.height = LOOK_H;
  let did, stillRun, stillTold, stills;
  function resetDid() { did = { scroll: 0, scroll_still: 0, pan: 0, pan_still: 0 }; stillRun = 0; stillTold = false; stills = []; }
  resetDid();
  // `how` is what a still gesture was: three the same way near an edge are the end of a page, three in the
  // middle of one that scrolls are a fault. It goes on the report's second line, since the first groups incidents.
  function worked(kind, yes, how = kind) {
    did[kind]++;
    if (yes) { stillRun = 0; stills = []; return; }
    stills.push(how);
    did[`${kind}_still`]++;
    if (++stillRun < STILL_MAX || stillTold) return;
    stillTold = true;
    console.error(`[screen] ${stillRun} gestures in a row changed nothing, the last a ${kind}: ${JSON.stringify(did)}, zoom ${(s / fitScale()).toFixed(2)}, share ${shareId}\n${stills.join('; ')} (points scrolled, at the fraction of the screen)`);
  }
  // The Mac's picture in the 320x240 pixels around a point, at half size.
  function look(p) {
    try {
      const g = lens.getContext('2d', { willReadFrequently: true });
      const x = Math.min(Math.max(p.x * W - LOOK_W, 0), Math.max(W - 2 * LOOK_W, 0));
      const y = Math.min(Math.max(p.y * H - LOOK_H, 0), Math.max(H - 2 * LOOK_H, 0));
      g.drawImage(video, x, y, 2 * LOOK_W, 2 * LOOK_H, 0, 0, LOOK_W, LOOK_H);
      return g.getImageData(0, 0, LOOK_W, LOOK_H).data;
    } catch (_) { return null; }   // no frame to read says nothing either way
  }
  // Scrolling changes the picture all the way down; the pointer arriving and the row it lights up change a
  // strip or two. So it is judged by how many of 15 strips changed.
  function differs(a, b) {
    const strips = new Set();
    for (let i = 0; i < a.length; i += 4) {
      if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 90) strips.add(Math.floor(i / 4 / LOOK_W / 8));
    }
    return strips.size > 5;
  }

  stage.addEventListener('pointermove', (e) => {
    const p = pts.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    if (two) {
      // Zoom and pan are one gesture: the point of the picture that was between the fingers stays there.
      const r = stage.getBoundingClientRect(), { d, mx, my } = spread(), was = [s, tx, ty];
      s = clampScale(two.s * d / two.d);
      const px = (two.mx - r.left - two.tx) / two.s, py = (two.my - r.top - two.ty) / two.s;
      tx = mx - r.left - px * s; ty = my - r.top - py * s;
      apply();
      two.far = Math.max(two.far, Math.abs(d - two.d), Math.hypot(mx - two.mx, my - two.my));
      if (Math.abs(s / was[0] - 1) > 0.001 || Math.hypot(tx - was[1], ty - was[2]) > 0.5) { two.moved = true; reframe(false); }
      return;
    }
    if (pts.size !== 1) return;
    if (tapAt) {
      const gx = e.clientX - tapAt.x, gy = e.clientY - tapAt.y;
      if (Math.hypot(gx, gy) <= 8) return;
      clearTimeout(press);
      startScroll(tapAt.x, tapAt.y, gx, gy); addScroll(gx, gy);
      tapAt = null;
    } else if (scroll) addScroll(dx, dy);
    else if (held && Math.hypot(e.clientX - held.x, e.clientY - held.y) > 8) {
      dragging = held.p; unhold();
      send({ t: 'down', ...dragging });
    }
    if (dragging) { const q = at(e.clientX, e.clientY); if (q) { dragging = q; send({ t: 'move', ...q }); } }
  });
  const lift = (e) => {
    if (!pts.delete(e.pointerId)) return;
    clearTimeout(press);
    if (two) { endTwo(); if (pts.size >= 2) startTwo(); }   // the finger left behind does nothing
    if (e.type === 'pointerup' && pts.size === 0 && tapAt) {
      const p = at(e.clientX, e.clientY);
      if (p) { last = p; showMark(p); send({ t: 'click', ...p }); }
    }
    if (e.type === 'pointerup' && held) send({ t: 'click', ...held.p, button: 'right' });
    if (pts.size === 0) { tapAt = null; unhold(); endDrag(); endScroll(); }
  };
  stage.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
  stage.addEventListener('pointerup', lift);
  stage.addEventListener('pointercancel', lift);
  stage.addEventListener('wheel', (e) => {   // a browser: the wheel scrolls the Mac, ctrl-wheel zooms
    e.preventDefault();
    const r = stage.getBoundingClientRect();
    if (e.ctrlKey) {
      const px = (e.clientX - r.left - tx) / s, py = (e.clientY - r.top - ty) / s;
      s = clampScale(s * Math.exp(-e.deltaY / 200));
      tx = e.clientX - r.left - px * s; ty = e.clientY - r.top - py * s;
      reframe(false); apply();
    } else send({ t: 'scroll', ...(at(e.clientX, e.clientY) || {}), dx: Math.round(-e.deltaX), dy: Math.round(-e.deltaY) });
  }, { passive: false });

  // ---- keys --------------------------------------------------------------------------------------
  const cmdBtn = btn('⌘', () => { cmd = !cmd; cmdBtn.classList.toggle('on', cmd); });
  const key = (k) => { send({ t: 'key', k, ...(cmd ? { mods: ['cmd'] } : {}) }); if (cmd) { cmd = false; cmdBtn.classList.remove('on'); } };
  // The keys a phone keyboard lacks, in the row's own place while ⋯ is on.
  const keys = h('div', 'scr-keys');
  keys.append(cmdBtn, btn('esc', () => key('escape')), btn('tab', () => key('tab')),
    btn('←', () => key('left')), btn('↑', () => key('up')), btn('↓', () => key('down')), btn('→', () => key('right')));
  // Each character goes as it is typed, and the box is reset behind it, so it never holds what he typed.
  // It is reset to ONE INVISIBLE CHARACTER, not to empty: iOS sends nothing at all for the delete key in
  // an empty box, so an empty box is a backspace that never reaches the Mac. With the character there, a
  // delete always has something to remove, and removing it is the backspace.
  const ZW = '\u200b';
  const reset = () => { input.value = ZW; try { input.setSelectionRange(1, 1); } catch (_) {} };
  input.addEventListener('focus', reset);
  input.addEventListener('beforeinput', (e) => {
    if (e.inputType === 'deleteContentBackward') { e.preventDefault(); key('backspace'); reset(); return; }
    if (e.inputType === 'insertLineBreak') { e.preventDefault(); key('enter'); return; }
  });
  input.addEventListener('input', () => {
    const v = input.value;
    reset();
    if (!v) { key('backspace'); return; }       // the invisible character itself was deleted
    const typed = v.split(ZW).join('');
    if (!typed) return;
    if (cmd && typed.length === 1) key(typed);
    else send({ t: 'text', s: typed });
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); key('enter'); } });
  const pasteBtn = btn('Paste', () => pasteText({
    read: () => readClipboard(window), send,
    busy: (on) => pasteBtn.classList.toggle('on', on),
    occurrence: reportPageOccurrence, error: (m) => console.error(m),
  }));
  const kbBtn = btn('', () => { if (document.activeElement === input) input.blur(); else input.focus({ preventScroll: true }); }, 'scr-kb');
  kbBtn.setAttribute('aria-label', 'Keyboard');
  kbBtn.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2.5"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 12h.01M10 12h.01M14 12h.01M18 12h.01M8 15.5h8"/></svg>';
  const moreBtn = btn('⋯', () => more(!ov.classList.contains('more')), 'scr-more');
  moreBtn.setAttribute('aria-label', 'More keys');
  const closeBtn = btn('×', () => { close(); if (onEnd) onEnd(); }, 'scr-close');
  closeBtn.setAttribute('aria-label', 'Close');
  function more(on) {
    ov.classList.toggle('more', on); moreBtn.classList.toggle('on', on);
    if (!on) { cmd = false; cmdBtn.classList.remove('on'); }
  }
  bar.append(kbBtn, moreBtn, keys, pasteBtn, fitBtn, state, closeBtn);

  // ---- the phone's keyboard covers the page rather than resizing it, so while it is up the view is padded
  // to the part still showing, and the picture refits into that.
  const vv = window.visualViewport;
  let roomTimer = null;
  function room() {
    const up = vv && ov.classList.contains('typing');
    const r = up && ov.getBoundingClientRect();
    ov.style.paddingTop = up ? `${Math.max(0, vv.offsetTop - r.top)}px` : '';
    ov.style.paddingBottom = up ? `${Math.max(0, r.bottom - vv.offsetTop - vv.height)}px` : '';
  }
  function typing(on) {
    ov.classList.toggle('typing', on); kbBtn.classList.toggle('on', on);
    if (!on) more(false);
    room();
    clearTimeout(roomTimer);
    // Once the keyboard has settled, the picture must still be there to type into.
    if (on) roomTimer = setTimeout(() => {
      const r = stage.getBoundingClientRect();
      const seen = Math.min(r.bottom, vv ? vv.offsetTop + vv.height : innerHeight) - Math.max(r.top, vv ? vv.offsetTop : 0);
      if (seen < 100) console.error(`[screen] the keyboard leaves ${Math.round(seen)}px of the picture: stage ${Math.round(r.top)}-${Math.round(r.bottom)}, showing ${vv ? `${Math.round(vv.offsetTop)}+${Math.round(vv.height)}` : 'unknown'} of ${innerHeight}`);
    }, 1000);
  }
  input.addEventListener('focus', () => typing(true));
  input.addEventListener('blur', () => typing(false));
  if (vv) { vv.addEventListener('resize', room); vv.addEventListener('scroll', room); }

  // ---- the connection ----------------------------------------------------------------------------
  function setState(text) { state.textContent = text; }
  function waiting(on) { veil.classList.toggle('on', on); retry.hidden = true; }

  // WHILE THE APP RECORDS (`window.__nativeRec`, voiceagent.js) NO CONNECTION IS OPENED. WebKit starts
  // its own audio as a peer connection comes up, about a second in, and that interrupts the app's
  // recording, which then sits paused for good. A share already showing does no harm, so only one still
  // connecting is dropped when a recording starts, and either way it connects once the recording ends.
  let afterRec = false;
  const onNativeActive = (e) => {
    if (!alive) return;
    if (e.detail && e.detail.on) {
      if (pc && !firstAt) { ended = true; teardown('recording'); afterRec = true; waiting(true); }
    } else if (afterRec) { afterRec = false; ended = false; connect(); }
  };
  document.addEventListener('hub:nativeactive', onNativeActive);

  async function connect() {
    if (window.__nativeRec) { teardown('recording'); afterRec = true; waiting(true); return; }
    teardown('reconnect');
    waiting(true);
    setState('');
    let mine = null;               // this start's own connection, whatever `pc` has become since
    const sid = crypto.randomUUID();   // chosen here, so a start whose reply never comes can still be reported on
    askedAt = Date.now(); firstAt = 0; ended = false; shownAt = sized ? askedAt : 0; inputsSent = 0; inputsDropped = 0; linkDrops = 0; resetDid(); steps = {}; atFirst = null;
    try {
      const ice = await (await fetch('/api/screen/ice', { signal: AbortSignal.timeout(8000) })).json();
      mine = pc = new RTCPeerConnection({ iceServers: ice.iceServers || [] });
      const tr = pc.addTransceiver('video', { direction: 'recvonly' });
      // H.264 first: the phone decodes it in hardware, and the Mac encodes it in hardware.
      if (tr.setCodecPreferences && window.RTCRtpReceiver && RTCRtpReceiver.getCapabilities) {
        const cs = RTCRtpReceiver.getCapabilities('video').codecs;
        const isH = (c) => /h264/i.test(c.mimeType);
        tr.setCodecPreferences([...cs.filter(isH), ...cs.filter((c) => !isH(c))]);
      }
      dc = pc.createDataChannel('input', { ordered: true });
      // `end`: the Mac's helper is ending this share. Without it the last picture stays up until the
      // connection times out (about 15 s), and every tap in that time goes nowhere.
      dc.onmessage = (e) => {
        let m; try { m = JSON.parse(e.data); } catch (_) { return; }
        if (m.t === 'display') disp = { w: m.w, h: m.h };
        else if (m.t === 'over') { if (lastScroll) lastScroll.over = m.menu ? `a menu of ${m.app}` : m.app; }
        else if (m.t === 'end' && mine === pc) {
          if (m.why === 'replaced') { frozen = 0; replaced = true; lost('replaced'); }
          else if (m.why === 'stopped') checkReplaced(m.why);
          else lost(String(m.why || 'ended'));
        }
      };
      pc.ontrack = (e) => { video.srcObject = new MediaStream([e.track]); play('track'); };
      pc.onconnectionstatechange = () => {
        if (!pc) return;
        if (mine !== pc) return;
        const st = pc.connectionState;
        if (st === 'failed') checkReplaced('failed');
        else if (st === 'connected') { step('connected'); linkUp(); }
        else if (st === 'disconnected' && firstAt && !linkDown) {
          linkDown = Date.now(); linkDrops++;
          waiting(true);
          linkTimer = setTimeout(() => { if (mine === pc && linkDown) checkReplaced('disconnected'); }, LINK_DOWN_MS);
        }
      };
      await pc.setLocalDescription(await pc.createOffer());
      // No trickle: the offer goes once. It waits for the relay candidate (one round trip to the TURN
      // server) and no longer: what is still gathering after it (TCP relays, other interfaces) is not
      // worth holding the offer for. At most 2 s, with whatever there is.
      await new Promise((ok) => {
        if (mine.iceGatheringState === 'complete') return ok();
        mine.addEventListener('icegatheringstatechange', () => mine.iceGatheringState === 'complete' && ok());
        mine.addEventListener('icecandidate', (e) => { if (e.candidate && / typ relay/.test(e.candidate.candidate)) setTimeout(ok, 150); });
        setTimeout(ok, 2000);
      });
      if (mine !== pc) return;
      shareId = sid;
      step('asked');
      const r = await fetch('/api/screen', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: sid, offer: pc.localDescription.sdp, session }) });
      if (!r.ok) throw new Error(`start ${r.status}`);
      // Torn down while the start was in flight (closed, backgrounded, a recording began): teardown's report
      // may have reached the hub before the share's row did, so it is sent again now that the row is there.
      if (mine !== pc) { report(sid, gone.get(mine) || 'closed', 0, mine); return; }
      // A timer that fires well past its time means iOS froze the page (it stays `visible`, so nothing
      // else says so): the viewer was not running, so the share could not connect. That is the phone, not
      // the share, and it is counted rather than raised.
      const due = Date.now() + CONNECT_MS;
      timer = setTimeout(() => {
        if (firstAt) return;
        const late = Date.now() - due;
        if (late > 2000) { noteWake(late); frozen = late; }
        lost('no picture');
      }, CONNECT_MS);
      const id = shareId;
      // Held until the Mac answers; asked again only if a request ends with no answer yet.
      while (alive && id === shareId) {
        const v = await (await fetch(`/api/screen/${id}?wait=20`)).json();
        // A page frozen while this request was out thaws with its connect timer and this reply both due:
        // the timer runs first and tears the share down, and the answer is for a connection that is gone.
        if (id !== shareId || mine !== pc) return;
        if (v.answer) { step('answered'); await pc.setRemoteDescription({ type: 'answer', sdp: v.answer }); break; }
        // `stopped`: the screen agent ended it on purpose, for a newer share from this same device.
        if (v.status === 'ended' && v.ended_reason === 'stopped') { frozen = 0; replaced = true; lost('replaced'); return; }
        if (v.status === 'failed' || v.status === 'ended') { lost(v.error || v.status); return; }
        if (Date.now() - askedAt > CONNECT_MS) return;
      }
    } catch (e) {
      // The same, with the reply cut (iOS suspended the page): the share may well have started. Whatever is
      // connecting by now is another start's, and this failure is not its own.
      if (mine !== pc) { if (mine) report(sid, gone.get(mine) || 'closed', 0, mine); return; }
      if (shown && drops < 3) reportPageOccurrence(`[screen] could not reconnect: ${e.message || e}`);
      else console.error(`[screen] could not connect: ${e.message || e}`);
      lost(String(e.message || e));
    }
  }

  function linkUp() {
    clearTimeout(linkTimer); linkTimer = null;
    if (!linkDown) return;
    linkDown = 0;
    if (firstAt) waiting(false);
  }

  // A connection that fails, before its first picture or after, may be one the screen agent ended on
  // purpose for a newer share from this device: the row says so.
  async function checkReplaced(why) {
    const id = shareId;
    if (id) {
      try {
        // Bounded: on a network that has just gone, a request can hang far longer than he should wait.
        const v = await (await fetch(`/api/screen/${id}`, { signal: AbortSignal.timeout(2000) })).json();
        if (id !== shareId) return;
        if (v.status === 'ended' && v.ended_reason === 'stopped') { frozen = 0; replaced = true; lost('replaced'); return; }
      } catch (_) {}
      if (id !== shareId) return;
      if (why === 'disconnected' && !linkDown) return;   // it came back while the row was read
    }
    lost(why);
  }

  // WHERE THE TIME TO THE FIRST PICTURE WENT, for the report of a slow one: when each step was reached, in ms
  // from the ask, and what had arrived by the first picture. Many frames decoded by then means they came and
  // were not drawn (the phone); one or two, that the first one was slow to arrive (the network).
  let steps = {}, atFirst = null;
  const step = (k) => { steps[k] ??= Date.now() - askedAt; };
  async function countFirst(conn) {
    try {
      const st = await conn.getStats();
      if (conn !== pc) return;
      st.forEach((x) => { if (x.type === 'inbound-rtp' && x.kind === 'video') atFirst = { frames: x.framesDecoded, bytes: x.bytesReceived, lost: x.packetsLost }; });
    } catch (_) {}   // a connection closed under it: the steps still go
  }

  // The first frame on glass.
  const onFrame = () => {
    if (!alive) return;
    if (!firstAt) {
      firstAt = Date.now(); clearTimeout(timer); waiting(false);
      drops = 0; shown = true;
      countFirst(pc);
    }
    video.requestVideoFrameCallback(onFrame);
  };
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(onFrame);
  else video.addEventListener('playing', () => { if (!firstAt) { firstAt = Date.now(); clearTimeout(timer); waiting(false); drops = 0; shown = true; } });

  // The phone's receiving counters, once, at the end: they are cumulative, so one read is the whole share.
  // `frozen_ms`: how long iOS held this page frozen while it stayed visible. The Mac sees that as a dead
  // peer and ends the share `failed`; it reads this to count that end rather than raise it (data-layer
  // screenAgent.ts), since this page has already counted the freeze.
  async function report(id, why, froze, conn = pc) {
    if (!conn || !id) return;
    const from = Math.max(askedAt, shownAt || 0);
    const out = { why, first_picture_ms: firstAt ? Math.max(0, firstAt - from) : null, unshown_ms: shownAt > askedAt ? shownAt - askedAt : (shownAt ? 0 : null), secs: Math.round((Date.now() - askedAt) / 1000),
      frozen_ms: froze > 0 ? froze : null, inputs_sent: inputsSent, inputs_dropped: inputsDropped, gestures: { ...did }, steps: { ...steps }, at_first: atFirst, link_drops: linkDrops, link_down_ms: linkDown ? Date.now() - linkDown : null, input_channel: dc ? dc.readyState : null };
    try {
      const st = await conn.getStats();
      st.forEach((x) => {
        if (x.type === 'inbound-rtp' && x.kind === 'video') {
          Object.assign(out, { frames: x.framesDecoded, dropped: x.framesDropped, bytes: x.bytesReceived, w: x.frameWidth, h: x.frameHeight,
            jitter_buffer_ms: x.jitterBufferEmittedCount ? Math.round(1000 * x.jitterBufferDelay / x.jitterBufferEmittedCount) : null,
            decode_ms: x.framesDecoded ? Math.round(1000 * x.totalDecodeTime / x.framesDecoded) : null,
            freezes: x.freezeCount, decoder: x.decoderImplementation, packets_lost: x.packetsLost });
          const c = x.codecId && st.get(x.codecId);
          if (c) out.codec = c.mimeType;
        }
        if (x.type === 'candidate-pair' && x.nominated && x.state === 'succeeded') {
          out.rtt_ms = x.currentRoundTripTime != null ? Math.round(x.currentRoundTripTime * 1000) : null;
          const l = st.get(x.localCandidateId), r = st.get(x.remoteCandidateId);
          out.path = `${l && l.candidateType}/${r && r.candidateType}`;
        }
      });
      if (out.frames && out.secs) { out.fps = +(out.frames / out.secs).toFixed(1); out.kbps = Math.round(out.bytes * 8 / out.secs / 1000); }
    } catch (_) {}
    fetch(`/api/screen/${id}/stats`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(out) }).catch(() => {});
  }

  // A `bye` lost on the way is sent again only while the connection is open, so it stays open until the Mac
  // has ended its side, or BYE_MS where that never shows.
  const byeHeard = (ch) => new Promise((ok) => { ch.onclose = ok; setTimeout(ok, BYE_MS); });

  const gone = new WeakMap();   // connection -> why it was torn down, for one whose start was still in flight
  function teardown(why, froze) {
    clearTimeout(timer); clearTimeout(linkTimer);
    const id = shareId; shareId = null;
    if (pc) {
      const p = pc, ch = dc;
      gone.set(p, why);
      let told = Promise.resolve();
      if (ch && ch.readyState === 'open') {
        try { ch.send(JSON.stringify({ t: 'bye' })); if (why !== 'recording') told = byeHeard(ch); } catch (_) {}
      }
      report(id, why, froze).finally(() => told).finally(() => { try { p.close(); } catch (_) {} });
    }
    pc = null; dc = null; linkDown = 0;
  }

  function lost(why) {
    if (!alive || ended) return;
    ended = true;
    const again = shown && drops < 3 && !replaced;
    if (!firstAt && replaced) reportPageOccurrence('[screen] no picture from the Mac: replaced by a newer share from this device');
    else if (replaced) reportPageOccurrence('[screen] a live share was replaced by a newer share from this device');
    else if (!firstAt && frozen) reportPageOccurrence(`[screen] no picture from the Mac: the page was frozen ${Math.round(frozen / 1000)}s`);
    else if (!firstAt && again) reportPageOccurrence(`[screen] reconnecting got no picture, trying again: ${why}`);
    else if (!firstAt) console.error(`[screen] no picture from the Mac: ${why}`);
    const froze = frozen;
    frozen = 0; replaced = false;
    teardown(why, froze);
    // A share that was showing and dropped (the Mac's agent restarted, the network blinked) comes back by
    // itself: a few attempts a few seconds apart, and only then the Retry button. One replaced by a newer
    // share from this device is not asked again: two viewers on one phone would otherwise take the share
    // from each other every few seconds, each dropping the taps sent to it in between.
    if (again) {
      drops++;
      setState(why);
      waiting(true);
      setTimeout(() => { if (alive && ended) { ended = false; connect(); } }, 1500 * drops);
      return;
    }
    veil.classList.add('on'); retry.hidden = false;
    setState(why);
  }
  let drops = 0, shown = false;   // reconnects since the last picture; whether this view ever had one
  retry.onclick = () => { shown = false; connect(); };

  // Into the background: iOS freezes the page without a pagehide, so the Mac would see a dead peer and end
  // the share `failed`. The share is ended with `bye` here instead. Back from the background: a connection
  // that is gone comes back without being asked.
  const onVis = () => {
    if (!alive || !ov.isConnected) return;
    if (document.visibilityState === 'hidden') { if (pc) teardown('hidden'); return; }
    if (document.visibilityState !== 'visible') return;
    if (!pc || ['failed', 'closed', 'disconnected'].includes(pc.connectionState)) { ended = false; connect(); }
  };
  document.addEventListener('visibilitychange', onVis);
  // A reload (a deploy's safeReload) or the app closing tears the page down without Close: the Mac is told
  // the viewer has gone, so its helper ends the share as `bye` instead of waiting out a dead connection.
  const onHide = (e) => { if (e.persisted) return; if (dc && dc.readyState === 'open') { try { dc.send(JSON.stringify({ t: 'bye' })); } catch (_) {} } };
  addEventListener('pagehide', onHide);

  function close() {
    if (!alive) return;
    alive = false;
    clearInterval(blackCheck); clearTimeout(roomTimer);
    if (vv) { vv.removeEventListener('resize', room); vv.removeEventListener('scroll', room); }
    document.removeEventListener('visibilitychange', onVis);
    removeEventListener('pagehide', onHide);
    document.removeEventListener('hub:nativeactive', onNativeActive);
    teardown('closed');
    ov.remove();
  }
  connect();
  return close;
}
