import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { signToken } from '../src/auth.js';
import { EMAIL_RE, passwordProblem } from '../src/http.js';

describe('signToken', () => {
  it('signs a token carrying the employee id as subject', () => {
    const employeeId = randomUUID();
    const { token } = signToken(employeeId, false);
    const claims = jwt.verify(token, config.jwt.secret, { algorithms: ['HS256'], issuer: 'timesheet-api' }) as jwt.JwtPayload;
    expect(claims.sub).toBe(employeeId);
    expect(typeof claims.jti).toBe('string');
    expect(claims.jti).not.toBe('');
  });

  it('gives each token a unique id', () => {
    const employeeId = randomUUID();
    const a = signToken(employeeId, false);
    const b = signToken(employeeId, false);
    expect(a.token).not.toBe(b.token);
  });

  it('rejects a token signed with the wrong secret', () => {
    const { token } = signToken(randomUUID(), false);
    expect(() => jwt.verify(token, 'a-completely-different-secret')).toThrow();
  });

  it('rejects a token with the wrong issuer', () => {
    const { token } = signToken(randomUUID(), false);
    expect(() => jwt.verify(token, config.jwt.secret, { issuer: 'someone-else' })).toThrow();
  });

  it('grants a longer expiry for "remember me" than a normal sign-in', () => {
    const normal = signToken(randomUUID(), false);
    const remembered = signToken(randomUUID(), true);
    expect(Date.parse(remembered.expiresAt)).toBeGreaterThan(Date.parse(normal.expiresAt));
  });
});

describe('EMAIL_RE', () => {
  it('accepts well-formed email addresses', () => {
    expect(EMAIL_RE.test('person@example.com')).toBe(true);
    expect(EMAIL_RE.test('first.last@sub.example.co')).toBe(true);
  });

  it('rejects addresses without an @ or a domain dot', () => {
    expect(EMAIL_RE.test('not-an-email')).toBe(false);
    expect(EMAIL_RE.test('person@example')).toBe(false);
    expect(EMAIL_RE.test('@example.com')).toBe(false);
    expect(EMAIL_RE.test('person @example.com')).toBe(false);
  });
});

describe('passwordProblem', () => {
  it('requires a password', () => {
    expect(passwordProblem('')).toBe('Password is required.');
  });

  it('rejects passwords shorter than 8 characters', () => {
    expect(passwordProblem('short1')).toBe('Use at least 8 characters.');
  });

  it('rejects passwords longer than 72 bytes', () => {
    expect(passwordProblem('a'.repeat(73))).toBe('Use at most 72 bytes.');
  });

  it('accepts a password within the allowed range', () => {
    expect(passwordProblem('a-valid-password')).toBeNull();
  });

  it('counts bytes rather than characters for multi-byte passwords', () => {
    // '€' is 3 bytes in UTF-8, so 25 of them are 75 bytes, over the 72-byte limit.
    expect(passwordProblem('€'.repeat(25))).toBe('Use at most 72 bytes.');
  });
});
