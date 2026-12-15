import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

// Irreversible salted scrypt hash for default web admin access.
// Can be overridden via process.env.WEB_ADMIN_PASSWORD_HASH.
const DEFAULT_ADMIN_SCRYPT_HASH =
  'scrypt$80fd0dbba9235ee2471adb2e696d68fe$235445a2b8d3ba778cf84d50865e3f3d52e9e91d6ee4b8e5eb9b47c1141085097979739d1bd302c76216da9a98391549f299f13e14147e643983f772ecc5ff77';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

function getSigningKey(): Buffer {
  const configured = (process.env.SESSION_SECRET || '').trim();
  if (configured.length >= 16) {
    return crypto.createHash('sha256').update(configured).digest();
  }
  const anchor = [
    (process.env.WEB_ADMIN_PASSWORD_HASH || '').trim() || DEFAULT_ADMIN_SCRYPT_HASH,
    (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim(),
    (process.env.DISCORD_PUBLIC_KEY || '').trim(),
  ].join('|');
  return crypto
    .createHmac('sha256', 'harborcord-vercel-session-v1')
    .update(anchor)
    .digest();
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !/^[0-9a-f]{128}$/i.test(expectedHex)) return false;

  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function verifyWebAdminPassword(password: string): boolean {
  if (!password) return false;
  const configuredHash = (process.env.WEB_ADMIN_PASSWORD_HASH || '').trim();
  const targetHash = configuredHash || DEFAULT_ADMIN_SCRYPT_HASH;
  if (targetHash.startsWith('scrypt$')) {
    return verifyPassword(password, targetHash);
  }
  const providedDigest = crypto.createHash('sha256').update(password).digest();
  const expectedDigest = crypto.createHash('sha256').update(targetHash).digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

export function issueSessionToken(): { token: string; expiresAt: number } {
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const payload = Buffer.from(
    JSON.stringify({
      sub: 'web-admin',
      exp: expiresAt,
      nonce: crypto.randomBytes(8).toString('hex'),
    })
  ).toString('base64url');

  const sig = crypto
    .createHmac('sha256', getSigningKey())
    .update(payload)
    .digest('base64url');

  return { token: `${payload}.${sig}`, expiresAt };
}

export function verifySessionToken(token: string | undefined): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return false;

  try {
    const expectedSig = crypto
      .createHmac('sha256', getSigningKey())
      .update(payloadB64)
      .digest();
    const providedSig = Buffer.from(sigB64, 'base64url');
    if (expectedSig.length !== providedSig.length) return false;
    if (!crypto.timingSafeEqual(expectedSig, providedSig)) return false;

    const decoded = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8')
    ) as { sub?: string; exp?: number };
    if (decoded.sub !== 'web-admin') return false;
    if (typeof decoded.exp !== 'number' || decoded.exp < Date.now()) return false;
    return true;
  } catch {
    return false;
  }
}

export function requireWebAdminAuth(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const authHeader = req.header('Authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!verifySessionToken(token)) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  next();
}
