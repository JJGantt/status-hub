// A report's marks: what Jared tapped on a page a session wrote, kept in `report_marks` so a reload shows it and the
// session can read it (docs/HUB-INTERNALS.md § Marks on a page). The page is sandboxed off the hub, so it posts its
// marks to the hub page framing it, and this is that page's half. Only for the report in the frame: the id comes from
// the framing page, never from the message.
//   page -> hub   {hubMarksGet: 1}                    asks for every mark
//                 {hubMark: 1, key, value}            saves one ('' clears it)
//   hub -> page   {hubMarks: {key: value}}            the answer
//                 {hubMarkSaved: 1, key, value} | {hubMarkFailed: 1, key, value}
export const isMarkMessage = (d) => !!d && (d.hubMarksGet === 1 || d.hubMark === 1);

export function reportMarks(frame, id, { fetch: get = (...a) => fetch(...a), failed = () => {} } = {}) {
  const url = `/api/report/${encodeURIComponent(id)}/marks`;
  const last = new Map();   // key -> its latest save, so two quick taps on one control land in order
  const post = (m) => { if (frame.contentWindow) frame.contentWindow.postMessage(m, '*'); };   // an opaque origin has no name
  const send = async () => {
    try {
      const r = await get(url);
      if (!r.ok) throw new Error(`marks read -> ${r.status}`);
      post({ hubMarks: (await r.json()).marks });
    } catch (e) { failed(e); }
  };
  const save = (key, value) => {
    const run = (last.get(key) || Promise.resolve()).then(async () => {
      try {
        const r = await get(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key, value }), keepalive: true });
        if (!r.ok) throw new Error(`mark save -> ${r.status}`);
        post({ hubMarkSaved: 1, key, value });
      } catch (e) { failed(e); post({ hubMarkFailed: 1, key, value }); }
    });
    last.set(key, run);
    return run;
  };
  return (d) => (d.hubMarksGet === 1 ? send() : save(String(d.key), String(d.value == null ? '' : d.value)));
}
