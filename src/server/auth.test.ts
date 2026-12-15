import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hashPassword,
  issueSessionToken,
  verifyPassword,
  verifySessionToken,
  verifyWebAdminPassword,
} from './auth.js';
import { normalizeSupabaseUrl } from './db.js';

test('hashPassword and verifyPassword use salted scrypt and reject wrong passwords', () => {
  const hash = hashPassword('sample-admin-pass-123!');
  assert.ok(hash.startsWith('scrypt$'));
  assert.equal(verifyPassword('sample-admin-pass-123!', hash), true);
  assert.equal(verifyPassword('wrong-password', hash), false);
});

test('verifyWebAdminPassword handles scrypt hashes and plain configured strings safely', () => {
  const orig = process.env.WEB_ADMIN_PASSWORD_HASH;
  try {
    process.env.WEB_ADMIN_PASSWORD_HASH = hashPassword('scrypt-secret-123');
    assert.equal(verifyWebAdminPassword('scrypt-secret-123'), true);
    assert.equal(verifyWebAdminPassword('wrong-secret'), false);

    process.env.WEB_ADMIN_PASSWORD_HASH = 'plain-configured-pass!';
    assert.equal(verifyWebAdminPassword('plain-configured-pass!'), true);
    assert.equal(verifyWebAdminPassword('wrong-pass'), false);

    process.env.WEB_ADMIN_PASSWORD_HASH = '';
    assert.equal(verifyWebAdminPassword('anything'), false);
  } finally {
    if (orig === undefined) delete process.env.WEB_ADMIN_PASSWORD_HASH;
    else process.env.WEB_ADMIN_PASSWORD_HASH = orig;
  }
});

test('issueSessionToken and verifySessionToken validate authentic tokens and reject tampered tokens', () => {
  const { token, expiresAt } = issueSessionToken();
  assert.ok(expiresAt > Date.now());
  assert.equal(verifySessionToken(token), true);
  assert.equal(verifySessionToken(`${token}tampered`), false);
  assert.equal(verifySessionToken(undefined), false);
});

test('normalizeSupabaseUrl strips /rest/v1 paths and converts dashboard URLs', () => {
  assert.equal(
    normalizeSupabaseUrl('https://abcdefghij.supabase.co/rest/v1/'),
    'https://abcdefghij.supabase.co'
  );
  assert.equal(
    normalizeSupabaseUrl('https://supabase.com/dashboard/project/abcdefghij/editor'),
    'https://abcdefghij.supabase.co'
  );
  assert.throws(() => normalizeSupabaseUrl('postgresql://postgres:pw@db.abc.supabase.co:5432/postgres'));
});
