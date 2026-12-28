'use strict';
// lib/webstack.js: a minified frame reads back to its source line, and only for the build this server has.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('esbuild');
const { createWebStack } = require('../lib/webstack');

let dir, stack;
before(() => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'webstack-')));
  dir = path.join(root, 'dist');
  fs.writeFileSync(path.join(root, 'thing.js'), '// one\n// two\nexport function breakIt(value) {\n  if (value) throw new Error("no " + value);\n}\n');
  fs.mkdirSync(path.join(root, 'pages'));
  fs.writeFileSync(path.join(root, 'pages', 'p.js'), 'import { breakIt } from "../thing.js";\nglobalThis.breakIt = breakIt;\n');
  esbuild.buildSync({ entryPoints: [path.join(root, 'pages', 'p.js')], outdir: dir, bundle: true, minify: true, sourcemap: true, logLevel: 'silent' });
  fs.writeFileSync(path.join(dir, 'build.id'), 'b1');
  const code = fs.readFileSync(path.join(dir, 'p.js'), 'utf8');
  const [before] = code.split('new Error');
  stack = `Error: no 1\n    at x (https://hub.example/dist/p.js:${before.split('\n').length}:${before.split('\n').pop().length + 1})\n    at y (https://hub.example/other.js:1:2)`;
});

test('a frame of the bundle becomes its source line, and any other frame stays', () => {
  assert.match(createWebStack(dir).resolve(stack, 'b1'), /at x \(public\/thing\.js:4:\d+.*\)\n    at y \(https:\/\/hub\.example\/other\.js:1:2\)/);
});

test('a page from another build keeps its raw frames and says so', () => {
  const out = createWebStack(dir).resolve(stack, 'b0');
  assert.ok(out.startsWith(stack));
  assert.match(out, /ran build b0/);
});

test('a bundle with no map, and a stack with no bundle in it, come back as they were', () => {
  assert.equal(createWebStack(dir).resolve('at /dist/gone.js:1:2', 'b1'), 'at /dist/gone.js:1:2');
  assert.equal(createWebStack(dir).resolve('at a (native)', 'b1'), 'at a (native)');
});
