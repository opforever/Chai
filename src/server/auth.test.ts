import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hashPassword,
  issueSessionToken,
  verifyPassword,
  verifySessionToken,
} from './auth.js';
import { normalizeSupabaseUrl } from './db.js';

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
