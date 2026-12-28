'use strict';
// A page's error stack, read back to the source. The pages run minified bundles (build.js), whose frames all say
// `/dist/index.js:1:48213`; each one becomes `public/voiceagent.js:812:9 (send)` by the bundle's own source map.
// `build` is the id the page was built with: a page still running an older bundle than this server has keeps its
// raw frames, because this server's map would name the wrong lines.
const fs = require('node:fs');
const path = require('node:path');
const { SourceMap } = require('node:module');

const FRAME = /(?:https?:\/\/[^\s/()]+)?\/dist\/([\w-]+\.js):(\d+):(\d+)/g;

function createWebStack(dir = path.join(__dirname, '..', 'public', 'dist')) {
  const read = new Map();   // a stack already read -> its text (a map is about 1 MB, so none is kept)
  const running = () => { try { return fs.readFileSync(path.join(dir, 'build.id'), 'utf8').trim(); } catch (_) { return null; } };

  /** Generated places `[file, line, column]` → source places, null for one the map does not hold. */
  function places(list) {
    const maps = new Map();
    return list.map(([file, line, col]) => {
      if (!maps.has(file)) {
        let m = null;
        try { m = new SourceMap(JSON.parse(fs.readFileSync(path.join(dir, `${file}.map`), 'utf8'))); }
        catch (e) { if (e.code !== 'ENOENT') console.error(`[webstack] the map of ${file} could not be read:`, e.message); }
        maps.set(file, m);
      }
      const e = maps.get(file) && maps.get(file).findEntry(line - 1, Math.max(0, col - 1));
      if (!e || e.originalSource == null) return null;
      const source = path.posix.normalize(path.posix.join('public/dist', e.originalSource));
      return `${source}:${e.originalLine + 1}:${e.originalColumn + 1}${e.name ? ` (${e.name})` : ''}`;
    });
  }

  function resolve(stack, build) {
    const text = String(stack || '');
    const found = [...text.matchAll(FRAME)];
    if (!found.length) return text;
    if (build !== running()) return `${text}\n(the page ran build ${String(build || 'unknown').slice(0, 20)}, not the one this server has, so its frames are the bundle's)`;
    if (read.has(text)) return read.get(text);
    const at = places(found.map((m) => [m[1], +m[2], +m[3]]));
    let i = 0;
    const out = text.replace(FRAME, (raw) => at[i++] || raw);
    read.set(text, out);
    if (read.size > 100) read.delete(read.keys().next().value);
    return out;
  }
  return { resolve, places };
}

module.exports = { createWebStack };
