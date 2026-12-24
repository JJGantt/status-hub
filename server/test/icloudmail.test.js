'use strict';
// The iCloud mail watch when it cannot connect: it says why, and does not keep trying a refused password.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { failure, retryWait } = require('../routes/icloudmail');

const refused = Object.assign(new Error('Command failed'), { authenticationFailed: true, responseText: 'Authentication Failed' });

test('a refused password is named, and any other failure keeps what the server said', () => {
  assert.match(failure(refused), /password/);
  assert.equal(failure(Object.assign(new Error('Command failed'), { responseText: 'Mailbox busy' })), 'Command failed: Mailbox busy');
  assert.equal(failure(new Error('connect ETIMEDOUT')), 'connect ETIMEDOUT');
});

test('a refused password is tried hourly after three tries; a dropped connection within 5 minutes', () => {
  assert.ok(retryWait(2, failure(refused)) < 60e3);
  assert.equal(retryWait(3, failure(refused)), 3600e3);
  assert.equal(retryWait(50, failure(refused)), 3600e3);
  assert.ok(retryWait(3, 'closed') < 60e3);
  assert.equal(retryWait(50, 'closed'), 300e3);
});
