import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hashPassword,
  issueSessionToken,
  verifyPassword,
  verifySessionToken,
} from './auth';

test('hashPassword and verifyPassword use salted scrypt and reject wrong passwords', () => {
  const hash = hashPassword('sample-admin-pass-123!');
  assert.ok(hash.startsWith('scrypt$'));
  assert.equal(verifyPassword('sample-admin-pass-123!', hash), true);
  assert.equal(verifyPassword('wrong-password', hash), false);
});

test('issueSessionToken and verifySessionToken validate authentic tokens and reject tampered tokens', () => {
  const { token, expiresAt } = issueSessionToken();
  assert.ok(expiresAt > Date.now());
  assert.equal(verifySessionToken(token), true);
  assert.equal(verifySessionToken(`${token}tampered`), false);
  assert.equal(verifySessionToken(undefined), false);
});
