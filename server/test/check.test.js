'use strict';
// `npm run check`: a name nothing defines fails it, in the pages and in the server; the code as it stands passes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { ESLint } = require('eslint');

const cwd = path.join(__dirname, '..');
const eslint = new ESLint({ cwd });
const errors = (rs) => rs.flatMap((r) => r.messages.map((m) => `${path.relative(cwd, r.filePath)}:${m.line} ${m.message}`));

test('every name used is defined', async () => {
  assert.deepEqual(errors(await eslint.lintFiles(['.'])), []);
});

test('a name only another file defines is an error, in a page and in the server', async () => {
  for (const f of ['public/x.js', 'lib/x.js']) {
    const got = errors(await eslint.lintText('function f() { return elsewhere(); }\nf();', { filePath: path.join(cwd, f) }));
    assert.deepEqual(got, [`${f}:1 'elsewhere' is not defined.`]);
  }
});
