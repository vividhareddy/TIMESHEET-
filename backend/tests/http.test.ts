import { describe, expect, it } from 'vitest';
import {
  HttpError, assertId, assertValid, isDbUnavailable, isISODate, isUuid, passwordProblem, str, uniqueViolation,
} from '../src/http.js';

// ====================================================================================================
// HttpError
// ====================================================================================================

describe('HttpError', () => {
  it('stores the status and message', () => {
    const err = new HttpError(400, 'Bad request');
    expect(err.status).toBe(400);
    expect(err.message).toBe('Bad request');
  });

  it('stores fieldErrors when given', () => {
    const err = new HttpError(400, 'Bad request', { email: 'Required' });
    expect(err.fieldErrors).toEqual({ email: 'Required' });
  });

  it('leaves fieldErrors undefined when not given', () => {
    const err = new HttpError(404, 'Not found');
    expect(err.fieldErrors).toBeUndefined();
  });

  it('is an instance of Error and of HttpError', () => {
    const err = new HttpError(500, 'Boom');
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(HttpError);
  });

  it('keeps the default Error name (the class never overrides it)', () => {
    const err = new HttpError(500, 'Boom');
    expect(err.name).toBe('Error');
  });

  it('has a stack trace', () => {
    const err = new HttpError(500, 'Boom');
    expect(typeof err.stack).toBe('string');
    expect(err.stack!.length).toBeGreaterThan(0);
  });
});

// ====================================================================================================
// assertValid
// ====================================================================================================

describe('assertValid', () => {
  it('does not throw, and returns undefined, for an empty errors object', () => {
    expect(assertValid({})).toBeUndefined();
  });

  it('throws an HttpError for one field error', () => {
    expect(() => assertValid({ email: 'Required' })).toThrow(HttpError);
  });

  it('throws an HttpError for multiple field errors', () => {
    expect(() => assertValid({ email: 'Required', name: 'Required' })).toThrow(HttpError);
  });

  it('throws with status 400 and the standard message', () => {
    try {
      assertValid({ email: 'Required' });
      expect.unreachable('assertValid should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(400);
      expect((err as HttpError).message).toBe('Please correct the highlighted fields.');
    }
  });

  it('preserves every supplied field error', () => {
    const errors = { email: 'Required', name: 'Too short', password: 'Weak' };
    try {
      assertValid(errors);
      expect.unreachable('assertValid should have thrown');
    } catch (err) {
      expect((err as HttpError).fieldErrors).toEqual(errors);
    }
  });
});

// ====================================================================================================
// str
// ====================================================================================================

describe('str', () => {
  it('returns a normal string unchanged', () => expect(str('hello')).toBe('hello'));
  it('trims leading and trailing spaces', () => expect(str('  hello  ')).toBe('hello'));
  it('returns an empty string for an empty string', () => expect(str('')).toBe(''));
  it('returns an empty string for a string of only spaces', () => expect(str('    ')).toBe(''));
  it('returns an empty string for a number', () => expect(str(123)).toBe(''));
  it('returns an empty string for a boolean', () => {
    expect(str(true)).toBe('');
    expect(str(false)).toBe('');
  });
  it('returns an empty string for null', () => expect(str(null)).toBe(''));
  it('returns an empty string for undefined', () => expect(str(undefined)).toBe(''));
  it('returns an empty string for an object', () => expect(str({ a: 1 })).toBe(''));
  it('returns an empty string for an array', () => expect(str(['a', 'b'])).toBe(''));
});

// ====================================================================================================
// isUuid
// ====================================================================================================

describe('isUuid', () => {
  const VALID = 'd449db7b-ad12-45cd-8664-581c145da723';

  it('accepts a valid lowercase UUID', () => expect(isUuid(VALID)).toBe(true));
  it('accepts a valid uppercase UUID', () => expect(isUuid(VALID.toUpperCase())).toBe(true));
  it('accepts a valid mixed-case UUID', () => expect(isUuid('D449db7b-AD12-45cd-8664-581C145da723')).toBe(true));

  it('rejects a UUID with the wrong length', () => {
    expect(isUuid(VALID.slice(0, -1))).toBe(false);
    expect(isUuid(`${VALID}0`)).toBe(false);
  });

  it('rejects a UUID missing hyphens', () => expect(isUuid(VALID.replace(/-/g, ''))).toBe(false));
  it('rejects a UUID with extra trailing characters', () => expect(isUuid(`${VALID}-extra`)).toBe(false));
  it('rejects a UUID containing non-hexadecimal characters', () => expect(isUuid('g449db7b-ad12-45cd-8664-581c145da723')).toBe(false));
  it('rejects an empty string', () => expect(isUuid('')).toBe(false));
  it('rejects a number', () => expect(isUuid(123)).toBe(false));
  it('rejects null', () => expect(isUuid(null)).toBe(false));
  it('rejects undefined', () => expect(isUuid(undefined)).toBe(false));
  it('rejects an array', () => expect(isUuid([VALID])).toBe(false));
});

// ====================================================================================================
// isISODate
// ====================================================================================================

describe('isISODate', () => {
  it('accepts a valid YYYY-MM-DD date', () => expect(isISODate('2026-01-15')).toBe(true));
  it('accepts a valid leap-year date (Feb 29 of a leap year)', () => expect(isISODate('2024-02-29')).toBe(true));
  it('accepts the last day of a month', () => expect(isISODate('2026-01-31')).toBe(true));
  it('rejects an invalid month', () => expect(isISODate('2026-13-01')).toBe(false));
  it('rejects an invalid day', () => expect(isISODate('2026-01-32')).toBe(false));
  it('rejects Feb 29 of a non-leap year', () => expect(isISODate('2025-02-29')).toBe(false));
  it('rejects a date in the wrong format', () => {
    expect(isISODate('15-01-2026')).toBe(false);
    expect(isISODate('2026/01/15')).toBe(false);
  });
  it('rejects a date with a time appended', () => expect(isISODate('2026-01-15T10:00:00')).toBe(false));
  it('rejects an empty string', () => expect(isISODate('')).toBe(false));
  it('rejects a number', () => expect(isISODate(20260115)).toBe(false));
  it('rejects null', () => expect(isISODate(null)).toBe(false));
  it('rejects undefined', () => expect(isISODate(undefined)).toBe(false));

  it('rejects a calendar date that JavaScript would otherwise normalize (e.g. Feb 30)', () => {
    // new Date('2026-02-30T00:00:00Z') rolls over to March 2 — the result no longer starts with the input.
    expect(isISODate('2026-02-30')).toBe(false);
  });
});

// ====================================================================================================
// passwordProblem
// ====================================================================================================

describe('passwordProblem', () => {
  it('requires a password', () => expect(passwordProblem('')).toBe('Password is required.'));

  it('rejects a password shorter than 8 characters', () => expect(passwordProblem('Ab1!567')).toBe('Use at least 8 characters.'));

  it('accepts a password with exactly 8 characters', () => expect(passwordProblem('Ab1!5678')).toBeNull());

  it('accepts a normal acceptable password', () => expect(passwordProblem('Sunshine123')).toBeNull());

  it('accepts a password with exactly 72 UTF-8 bytes', () => {
    const password = 'A'.repeat(72);
    expect(Buffer.byteLength(password, 'utf8')).toBe(72);
    expect(passwordProblem(password)).toBeNull();
  });

  it('rejects a password exceeding 72 UTF-8 bytes', () => {
    const password = 'A'.repeat(73);
    expect(Buffer.byteLength(password, 'utf8')).toBe(73);
    expect(passwordProblem(password)).toBe('Use at most 72 bytes.');
  });

  it('accepts a multibyte Unicode password within the byte limit', () => {
    // '€' is 3 UTF-8 bytes; 24 of them is exactly 72 bytes.
    const password = '€'.repeat(24);
    expect(Buffer.byteLength(password, 'utf8')).toBe(72);
    expect(passwordProblem(password)).toBeNull();
  });

  it('rejects a multibyte Unicode password exceeding the byte limit', () => {
    // 25 '€' is 75 bytes — over the limit, even though the string is only 25 characters long.
    const password = '€'.repeat(25);
    expect(Buffer.byteLength(password, 'utf8')).toBe(75);
    expect(passwordProblem(password)).toBe('Use at most 72 bytes.');
  });

  it('accepts a password containing spaces', () => expect(passwordProblem('pass word 123')).toBeNull());

  it('accepts a password containing special characters', () => expect(passwordProblem('P@ssw0rd!#$%')).toBeNull());
});

// ====================================================================================================
// assertId
// ====================================================================================================

describe('assertId', () => {
  const VALID = 'd449db7b-ad12-45cd-8664-581c145da723';

  it('returns the id unchanged when it is a valid UUID', () => expect(assertId(VALID, 'Employee')).toBe(VALID));

  it('throws an HttpError for an invalid UUID', () => expect(() => assertId('not-a-uuid', 'Employee')).toThrow(HttpError));

  it('throws an HttpError for an undefined id', () => expect(() => assertId(undefined, 'Employee')).toThrow(HttpError));

  it('throws an HttpError for an array id', () => expect(() => assertId([VALID], 'Employee')).toThrow(HttpError));

  it('throws an HttpError for an empty string id', () => expect(() => assertId('', 'Employee')).toThrow(HttpError));

  it('throws an HttpError for a malformed UUID (wrong segment lengths)', () => expect(() => assertId('d449db7b-ad12-45cd-8664-581c145da72', 'Employee')).toThrow(HttpError));

  it('throws with status 404', () => {
    try {
      assertId('not-a-uuid', 'Employee');
      expect.unreachable('assertId should have thrown');
    } catch (err) {
      expect((err as HttpError).status).toBe(404);
    }
  });

  it('builds the message as "${what} not found."', () => {
    try {
      assertId('not-a-uuid', 'Project');
      expect.unreachable('assertId should have thrown');
    } catch (err) {
      expect((err as HttpError).message).toBe('Project not found.');
    }
  });

  it('uses the given "what" for different resource names', () => {
    expect(() => assertId(undefined, 'Employee')).toThrow('Employee not found.');
    expect(() => assertId(undefined, 'Calendar')).toThrow('Calendar not found.');
  });
});

// ====================================================================================================
// Re-exported database helpers (real implementations from mongo.ts — not currently tested elsewhere)
// ====================================================================================================

describe('isDbUnavailable (re-exported from mongo.ts)', () => {
  it.each([
    'MongoServerSelectionError', 'MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoNotConnectedError',
    'MongoTopologyClosedError', 'MongoPoolClearedError', 'MongooseServerSelectionError',
  ])('treats a %s as unavailable', (name) => {
    expect(isDbUnavailable({ name })).toBe(true);
  });

  it('treats MongoDB auth-failure codes (18, 8000) as unavailable', () => {
    expect(isDbUnavailable({ code: 18 })).toBe(true);
    expect(isDbUnavailable({ code: 8000 })).toBe(true);
  });

  it.each([
    'Operation buffering timed out after 10000ms',
    'Model.find() buffering timed out',
    'connect ECONNREFUSED 127.0.0.1:27017',
    'getaddrinfo ENOTFOUND cluster0.mongodb.net',
    'connect ETIMEDOUT',
    'bufferCommands = false and query buffered before connection',
  ])('treats the connectivity message "%s" as unavailable', (message) => {
    expect(isDbUnavailable({ message })).toBe(true);
  });

  it('does not treat an unrelated error as unavailable', () => {
    expect(isDbUnavailable({ name: 'ValidationError', message: 'name is required' })).toBe(false);
  });

  it('returns false for null or undefined', () => {
    expect(isDbUnavailable(null)).toBe(false);
    expect(isDbUnavailable(undefined)).toBe(false);
  });
});

describe('uniqueViolation (re-exported from mongo.ts)', () => {
  it('extracts the index name from a duplicate-key error message', () => {
    expect(uniqueViolation({ code: 11000, message: 'E11000 duplicate key error collection: db.employees index: employees_email_key dup key: { email: "a@b.com" }' })).toBe('employees_email_key');
  });

  it('extracts a different index name for a different collection', () => {
    expect(uniqueViolation({ code: 11000, message: 'E11000 duplicate key error index: organisations_name_key dup key: { name: "Acme" }' })).toBe('organisations_name_key');
  });

  it('falls back to the keyPattern fields (joined by "_") when the message has no index name', () => {
    expect(uniqueViolation({ code: 11000, message: 'E11000 duplicate key error', keyPattern: { organisationId: 1, name: 1 } })).toBe('organisationId_name');
  });

  it('returns an empty string when neither an index name nor a keyPattern is available', () => {
    expect(uniqueViolation({ code: 11000 })).toBe('');
  });

  it('returns null for a non-duplicate-key error code', () => {
    expect(uniqueViolation({ code: 11001, message: 'some other error' })).toBeNull();
  });

  it('returns null when there is no error code at all', () => {
    expect(uniqueViolation({ message: 'some other error' })).toBeNull();
  });

  it('returns null for null or undefined', () => {
    expect(uniqueViolation(null)).toBeNull();
    expect(uniqueViolation(undefined)).toBeNull();
  });
});
