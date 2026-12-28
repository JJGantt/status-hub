'use strict';
// lib/clientfail.js: which watch log lines reach the ops responder. A false negative is a failure on the
// wrist nobody hears about; a false positive is a duplicate incident for one the hub already reported.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { clientFailure } = require('../lib/clientfail');

const w = (ev, fields = {}) => ({ src: 'watch', ev, t: '2026-11-27T23:00:00Z', build: '412', ...fields });

test('a line the watch marks as a failure is reported, whatever it is called', () => {
  const r = clientFailure(w('speak-stalled', { level: 'error', engine: false, player: false }));
  assert.equal(r.message, 'watch speak-stalled');
  assert.deepEqual(r.context.fields, { engine: false, player: false });
  assert.equal(clientFailure(w('set-report-failed', { level: 'error', page: 'watchset', reps: '8', error: 'HTTP 404' })).message,
    'watch set-report-failed (watchset): HTTP 404');
});

test('a line named as a failure is reported without being marked', () => {
  for (const ev of ['inbox-failed', 'alarm-feed-failed', 'live-broken', 'door-read-failed']) {
    assert.ok(clientFailure(w(ev, { error: 'URLError(-1001)' })), ev);
  }
});

test('ordinary lines are not failures', () => {
  for (const ev of ['record-start', 'speak-end', 'stream-error', 'heard-nothing', 'capture-upload-retry', 'failed-over']) {
    assert.equal(clientFailure(w(ev, { error: 'x' })), null, ev);
  }
});

test("the watch's error line is reported with its message", () => {
  assert.equal(clientFailure(w('error', { msg: 'workout hold: HealthKit unavailable', page: 'workout-hold' })).message,
    'watch: workout hold: HealthKit unavailable');
});

test('a failed request is one incident per route, with the whole path in context', () => {
  const r = clientFailure(w('request-failed', { level: 'error', method: 'POST', path: '/api/todos/complete?x=1', error: 'status(404)' }));
  assert.equal(r.message, 'watch request failed: POST /api/todos/complete: status(404)');
  assert.equal(r.context.path, '/api/todos/complete?x=1');
});

test('a failure already reported elsewhere is not reported again', () => {
  // The transport's request-failed line covers the call site's own line for the same error.
  assert.equal(clientFailure(w('send-failed', { error: 'status(404)', also: 'request-failed' })), null);
  // The hub reported its own 5xx when it answered it, as the watch and as Watchset spell it.
  assert.equal(clientFailure(w('request-failed', { level: 'error', path: '/api/door', error: 'status(502)' })), null);
  // The hub's "TV not connected" answer: its link probe has the Pi report a TV that is on (routes/tv.js).
  assert.equal(clientFailure(w('remote-failed', { level: 'error', op: 'volume', error: 'the TV is off, or its app is not connected to the hub' })), null);
  assert.ok(clientFailure(w('remote-failed', { level: 'error', op: 'volume', error: 'no answer' })));
  assert.equal(clientFailure(w('set-report-failed', { level: 'error', error: 'HTTP 503' })), null);
  assert.equal(clientFailure(w('live-broken', { id: 'c1', view: 'chat', error: 'status 502' })), null);
  // A 4xx is the hub refusing the watch, which only the watch sees.
  assert.ok(clientFailure(w('request-failed', { level: 'error', path: '/api/door', error: 'status(400)' })));
  assert.ok(clientFailure(w('live-broken', { id: 'c1', view: 'chat', error: 'status 409' })));
});

test('the established failures keep their wording', () => {
  assert.equal(clientFailure(w('send-failed', { view: 'session', error: 'timed out' })).message, 'watch follow-up send-failed: timed out');
  assert.equal(clientFailure(w('command-failed', { id: 'r1', error: 'worker gone' })).message, 'watch command command-failed: worker gone');
  assert.equal(clientFailure(w('door-set-failed', { via: 'control', level: 'error', error: 'noToken' })).message,
    'watch door control could not set the lock: noToken');
});

test("the phone's failures are decided the same way, and named as the phone's", () => {
  const r = clientFailure({ src: 'phone', ev: 'nativerec-failed', error: 'no input' });
  assert.equal(r.service, 'phone');
  assert.equal(r.message, 'phone nativerec-failed: no input');
  assert.equal(clientFailure({ src: 'phone', ev: 'voice-send-fail' }), null);   // routes/voice.js words that one itself
});

test('only the watch, the phone and the TV app are decided here', () => {
  assert.equal(clientFailure({ src: 'web', ev: 'request-failed', level: 'error' }), null);
  assert.equal(clientFailure(null), null);
});

test('a line marked warn is counted, not raised; the same failure marked error is raised', () => {
  const fields = { method: 'GET', path: '/api/workout-now', error: 'Error Domain=NSURLErrorDomain Code=-1001' };
  const counted = clientFailure(w('request-failed', { ...fields, level: 'warn', background: true }));
  assert.equal(counted.occurrence, true);
  assert.equal(counted.message, 'watch request failed: GET /api/workout-now: Error Domain=NSURLErrorDomain Code=-1001');
  assert.equal(clientFailure(w('request-failed', { ...fields, level: 'error' })).occurrence, undefined);
});

test("the TV app's failures are decided the same way, and named as the TV's", () => {
  const tv = (ev, fields = {}) => ({ src: 'tv', ev, t: '2026-11-29T10:00:00.000Z', build: '2026-11-29T10:00', ...fields });
  const r = clientFailure(tv('answer-lost', { level: 'error', id: 'c1', error: 'java.net.UnknownHostException' }));
  assert.equal(r.service, 'tv');
  assert.equal(r.message, 'tv answer-lost: java.net.UnknownHostException');
  assert.deepEqual(r.context.fields, { id: 'c1' });
  assert.match(r.context.look, /src=tv/);
  // A dropped link with the screen on, or a play post held to resend: counted, not raised.
  assert.equal(clientFailure(tv('link-down', { level: 'warn', error: 'java.net.SocketTimeoutException' })).occurrence, true);
  assert.equal(clientFailure(tv('play-held', { level: 'warn', queued: 3, error: 'java.io.IOException' })).occurrence, true);
  // The link down in standby, and the link back: plain lines.
  assert.equal(clientFailure(tv('link-down', { error: 'x', screen: 'off' })), null);
  assert.equal(clientFailure(tv('link-restored', { down_s: 40 })), null);
  // The hub's own 5xx, as the app spells it, is the hub's to report.
  assert.equal(clientFailure(tv('guide-load-failed', { level: 'error', error: 'HTTP 502 https://hub/api/tv/guide' })), null);
  assert.ok(clientFailure(tv('guide-load-failed', { level: 'error', error: 'HTTP 401 https://hub/api/tv/guide' })));
  assert.equal(clientFailure(tv('wall-no-token', { level: 'error' })).message, 'tv wall-no-token');
});

test('the end listener losing its connection is counted; refused by the hub it is raised', () => {
  const l = (error) => clientFailure({ src: 'watch', ev: 'live-end-failed', level: 'error', id: 'c1', error });
  assert.equal(l('Error Domain=NSURLErrorDomain Code=-1005 "The network connection was lost."').occurrence, true);
  const refused = l('status(400)');
  assert.ok(refused && !refused.occurrence);
});

test('what the device knew goes with a failure, apart from its fields, and never with a counted one', () => {
  const diagnostic = { kind: 'crash', signal: 5 };
  const r = clientFailure(w('app-crash', { level: 'error', diagnostic }));
  assert.equal(r.message, 'watch app-crash');
  assert.deepEqual([r.diagnostic, r.trusted, r.context.fields], [diagnostic, true, undefined]);
  assert.equal(clientFailure(w('x-failed', { level: 'warn', diagnostic })).diagnostic, undefined);
  assert.equal(clientFailure({ src: 'tv', ev: 'app-crash', level: 'error', error: 'java.lang.Error', stack: 'at A.b(A.java:3)' }).stack, 'at A.b(A.java:3)');
});
