import { afterEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { COLLECTIONS, ensureMongoSchema, verifyActivityValidators } from '../src/mongoSchema.js';
import { TimesheetModel, TimesheetEvent, timesheetValidator, timesheetEventValidator } from '../src/models/timesheet.js';
import { Organisation, Department, SystemFlag } from '../src/models/organisation.js';

const originalDb = mongoose.connection.db;

function setDb(db: unknown): void {
  (mongoose.connection as unknown as { db: unknown }).db = db;
}

afterEach(() => {
  setDb(originalDb);
  vi.restoreAllMocks();
});

// -------------------------------------------------------------------------------- shared helpers

/** Spies on every real model's createIndexes (never let the test suite touch a live connection). */
function spyCreateIndexes() {
  const spies = new Map<string, ReturnType<typeof vi.spyOn>>();
  for (const { model } of COLLECTIONS) {
    spies.set(model.collection.collectionName, vi.spyOn(model, 'createIndexes').mockResolvedValue(undefined as never));
  }
  return spies;
}

/** A fake `db` handle supporting both `.toArray()` (ensureMongoSchema) and `.next()` (verifyActivityValidators). */
function makeFakeDb(options: {
  existingNames?: string[];
  createCollection?: ReturnType<typeof vi.fn>;
  command?: ReturnType<typeof vi.fn>;
} = {}) {
  const toArrayResult = (options.existingNames ?? []).map((name) => ({ name }));
  const listCollections = vi.fn(() => ({
    toArray: vi.fn().mockResolvedValue(toArrayResult),
    next: vi.fn().mockResolvedValue(null),
  }));
  return {
    listCollections,
    createCollection: options.createCollection ?? vi.fn().mockResolvedValue(undefined),
    command: options.command ?? vi.fn().mockResolvedValue(undefined),
  };
}

const allCollectionNames = COLLECTIONS.map(({ model }) => model.collection.collectionName);

// ====================================================================================================
// ensureMongoSchema
// ====================================================================================================

describe('ensureMongoSchema', () => {
  describe('database connection', () => {
    it('throws "Not connected to MongoDB." when mongoose.connection.db is undefined', async () => {
      setDb(undefined);
      await expect(ensureMongoSchema()).rejects.toThrow('Not connected to MongoDB.');
    });

    it('discovers collections via listCollections when the database is available', async () => {
      const fakeDb = makeFakeDb({ existingNames: allCollectionNames });
      setDb(fakeDb);
      spyCreateIndexes();

      await ensureMongoSchema();

      expect(fakeDb.listCollections).toHaveBeenCalledWith({}, { nameOnly: true });
    });
  });

  describe('collection discovery', () => {
    it('treats every collection as missing when listCollections returns an empty list', async () => {
      const fakeDb = makeFakeDb({ existingNames: [] });
      setDb(fakeDb);
      spyCreateIndexes();

      await ensureMongoSchema();

      expect(fakeDb.createCollection).toHaveBeenCalledTimes(COLLECTIONS.length);
      const createdNames = fakeDb.createCollection.mock.calls.map(([name]) => name);
      expect(createdNames).toEqual(allCollectionNames);
    });

    it('does not recreate a collection that listCollections reports as already existing', async () => {
      const fakeDb = makeFakeDb({ existingNames: ['organisations'] });
      setDb(fakeDb);
      spyCreateIndexes();

      await ensureMongoSchema();

      const createdNames = fakeDb.createCollection.mock.calls.map(([name]) => name);
      expect(createdNames).not.toContain('organisations');
      expect(createdNames).toContain('departments');
    });
  });

  describe('collection creation', () => {
    it('creates a missing collection with its validator, strict level and error action', async () => {
      const fakeDb = makeFakeDb({ existingNames: [] });
      setDb(fakeDb);
      spyCreateIndexes();

      await ensureMongoSchema();

      expect(fakeDb.createCollection).toHaveBeenCalledWith('organisations', {
        validator: COLLECTIONS.find((c) => c.model === Organisation)!.validator,
        validationLevel: 'strict',
        validationAction: 'error',
      });
    });

    it('creates a missing, validator-less collection with an empty options object', async () => {
      const fakeDb = makeFakeDb({ existingNames: [] });
      setDb(fakeDb);
      spyCreateIndexes();

      await ensureMongoSchema();

      expect(fakeDb.createCollection).toHaveBeenCalledWith(SystemFlag.collection.collectionName, {});
    });

    it('never calls createCollection for a collection that already exists', async () => {
      const fakeDb = makeFakeDb({ existingNames: allCollectionNames });
      setDb(fakeDb);
      spyCreateIndexes();

      await ensureMongoSchema();

      expect(fakeDb.createCollection).not.toHaveBeenCalled();
    });
  });

  describe('updating existing collection validators', () => {
    it('applies collMod with the validator, strict level and error action for an existing validated collection', async () => {
      const fakeDb = makeFakeDb({ existingNames: allCollectionNames });
      setDb(fakeDb);
      spyCreateIndexes();

      await ensureMongoSchema();

      expect(fakeDb.command).toHaveBeenCalledWith({
        collMod: 'organisations',
        validator: COLLECTIONS.find((c) => c.model === Organisation)!.validator,
        validationLevel: 'strict',
        validationAction: 'error',
      });
    });

    it('never calls collMod for an existing collection with no validator', async () => {
      const fakeDb = makeFakeDb({ existingNames: allCollectionNames });
      setDb(fakeDb);
      spyCreateIndexes();

      await ensureMongoSchema();

      const collModTargets = fakeDb.command.mock.calls.map(([arg]) => (arg as { collMod: string }).collMod);
      expect(collModTargets).not.toContain(SystemFlag.collection.collectionName);
    });

    it('processes every collection in COLLECTIONS (one createCollection-or-collMod outcome each)', async () => {
      const fakeDb = makeFakeDb({ existingNames: ['organisations'] });
      setDb(fakeDb);
      spyCreateIndexes();

      await ensureMongoSchema();

      const created = new Set(fakeDb.createCollection.mock.calls.map(([name]) => name));
      const modded = new Set(fakeDb.command.mock.calls.map(([arg]) => (arg as { collMod: string }).collMod));
      // Every collection either got created, or (since it already existed) got a collMod if it has a validator.
      for (const { model, validator } of COLLECTIONS) {
        const name = model.collection.collectionName;
        if (name === 'organisations') {
          expect(created.has(name)).toBe(false);
          if (validator) expect(modded.has(name)).toBe(true);
        } else {
          expect(created.has(name)).toBe(true);
        }
      }
    });
  });

  describe('index creation', () => {
    it('calls createIndexes for every model in COLLECTIONS', async () => {
      const fakeDb = makeFakeDb({ existingNames: [] });
      setDb(fakeDb);
      const spies = spyCreateIndexes();

      await ensureMongoSchema();

      for (const spy of spies.values()) expect(spy).toHaveBeenCalledTimes(1);
    });

    it('calls createIndexes whether the collection was just created or already existed', async () => {
      const fakeDb = makeFakeDb({ existingNames: ['organisations'] });
      setDb(fakeDb);
      const spies = spyCreateIndexes();

      await ensureMongoSchema();

      expect(spies.get('organisations')).toHaveBeenCalledTimes(1);
      expect(spies.get('departments')).toHaveBeenCalledTimes(1);
    });

    it('propagates an error thrown by createIndexes', async () => {
      const fakeDb = makeFakeDb({ existingNames: allCollectionNames });
      setDb(fakeDb);
      const spies = spyCreateIndexes();
      const failure = new Error('index build failed');
      spies.get('departments')!.mockRejectedValueOnce(failure);

      await expect(ensureMongoSchema()).rejects.toThrow('index build failed');
    });

    it('propagates an error thrown by createCollection', async () => {
      const failure = new Error('createCollection failed');
      const fakeDb = makeFakeDb({ existingNames: [], createCollection: vi.fn().mockRejectedValue(failure) });
      setDb(fakeDb);
      spyCreateIndexes();

      await expect(ensureMongoSchema()).rejects.toThrow('createCollection failed');
    });

    it('propagates an error thrown by collMod (db.command)', async () => {
      const failure = new Error('collMod failed');
      const fakeDb = makeFakeDb({ existingNames: allCollectionNames, command: vi.fn().mockRejectedValue(failure) });
      setDb(fakeDb);
      spyCreateIndexes();

      await expect(ensureMongoSchema()).rejects.toThrow('collMod failed');
    });
  });
});

// ====================================================================================================
// verifyActivityValidators
// ====================================================================================================

const TIMESHEETS = TimesheetModel.collection.collectionName; // 'timesheets'
const TIMESHEET_EVENTS = TimesheetEvent.collection.collectionName; // 'timesheet_events'

function passingOptions(validator: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return { validator, validationLevel: 'strict', validationAction: 'error', ...overrides };
}

/** A fake `db` whose `listCollections({name}).next()` resolves per-collection-name. */
function makeVerifyDb(responses: Record<string, unknown>) {
  const listCollections = vi.fn((filter: { name: string }) => ({
    next: vi.fn().mockResolvedValue(responses[filter.name] ?? null),
    toArray: vi.fn().mockResolvedValue([]),
  }));
  return { listCollections };
}

const PASSING_RESPONSES = {
  [TIMESHEETS]: { name: TIMESHEETS, options: passingOptions(timesheetValidator) },
  [TIMESHEET_EVENTS]: { name: TIMESHEET_EVENTS, options: passingOptions(timesheetEventValidator) },
};

describe('verifyActivityValidators', () => {
  describe('database connection', () => {
    it('throws "Not connected to MongoDB." when mongoose.connection.db is undefined', async () => {
      setDb(undefined);
      await expect(verifyActivityValidators()).rejects.toThrow('Not connected to MongoDB.');
    });
  });

  describe('correct validator verification', () => {
    it('resolves without error when both collections have the expected validator', async () => {
      setDb(makeVerifyDb(PASSING_RESPONSES));
      await expect(verifyActivityValidators()).resolves.toBeUndefined();
    });

    it('checks both the Timesheet and TimesheetEvent collections', async () => {
      const fakeDb = makeVerifyDb(PASSING_RESPONSES);
      setDb(fakeDb);

      await verifyActivityValidators();

      expect(fakeDb.listCollections).toHaveBeenCalledWith({ name: TIMESHEETS });
      expect(fakeDb.listCollections).toHaveBeenCalledWith({ name: TIMESHEET_EVENTS });
    });
  });

  describe('validator mismatch', () => {
    it('throws naming the Timesheet collection when its validator differs from timesheetValidator', async () => {
      setDb(makeVerifyDb({
        ...PASSING_RESPONSES,
        [TIMESHEETS]: { name: TIMESHEETS, options: passingOptions({ $jsonSchema: { bsonType: 'object', required: ['_id'] } }) },
      }));
      await expect(verifyActivityValidators()).rejects.toThrow(`The required validator is not active on ${TIMESHEETS}.`);
    });

    it('throws naming the TimesheetEvent collection when its validator differs from timesheetEventValidator', async () => {
      setDb(makeVerifyDb({
        ...PASSING_RESPONSES,
        [TIMESHEET_EVENTS]: { name: TIMESHEET_EVENTS, options: passingOptions({ $jsonSchema: { bsonType: 'object', required: ['_id'] } }) },
      }));
      await expect(verifyActivityValidators()).rejects.toThrow(`The required validator is not active on ${TIMESHEET_EVENTS}.`);
    });
  });

  describe('validation configuration', () => {
    it('passes with validationLevel "strict"', async () => {
      setDb(makeVerifyDb({ ...PASSING_RESPONSES, [TIMESHEETS]: { name: TIMESHEETS, options: passingOptions(timesheetValidator, { validationLevel: 'strict' }) } }));
      await expect(verifyActivityValidators()).resolves.toBeUndefined();
    });

    it('fails with validationLevel "moderate"', async () => {
      setDb(makeVerifyDb({ ...PASSING_RESPONSES, [TIMESHEETS]: { name: TIMESHEETS, options: passingOptions(timesheetValidator, { validationLevel: 'moderate' }) } }));
      await expect(verifyActivityValidators()).rejects.toThrow(`The required validator is not active on ${TIMESHEETS}.`);
    });

    it('defaults a missing validationLevel to "strict" and passes', async () => {
      const options = passingOptions(timesheetValidator);
      delete (options as { validationLevel?: string }).validationLevel;
      setDb(makeVerifyDb({ ...PASSING_RESPONSES, [TIMESHEETS]: { name: TIMESHEETS, options } }));
      await expect(verifyActivityValidators()).resolves.toBeUndefined();
    });

    it('passes with validationAction "error"', async () => {
      setDb(makeVerifyDb({ ...PASSING_RESPONSES, [TIMESHEETS]: { name: TIMESHEETS, options: passingOptions(timesheetValidator, { validationAction: 'error' }) } }));
      await expect(verifyActivityValidators()).resolves.toBeUndefined();
    });

    it('fails with validationAction "warn"', async () => {
      setDb(makeVerifyDb({ ...PASSING_RESPONSES, [TIMESHEETS]: { name: TIMESHEETS, options: passingOptions(timesheetValidator, { validationAction: 'warn' }) } }));
      await expect(verifyActivityValidators()).rejects.toThrow(`The required validator is not active on ${TIMESHEETS}.`);
    });

    it('defaults a missing validationAction to "error" and passes', async () => {
      const options = passingOptions(timesheetValidator);
      delete (options as { validationAction?: string }).validationAction;
      setDb(makeVerifyDb({ ...PASSING_RESPONSES, [TIMESHEETS]: { name: TIMESHEETS, options } }));
      await expect(verifyActivityValidators()).resolves.toBeUndefined();
    });
  });

  describe('missing collection and missing options', () => {
    it('throws the expected validator error when listCollections().next() returns null (collection missing)', async () => {
      setDb(makeVerifyDb({ ...PASSING_RESPONSES, [TIMESHEETS]: null }));
      await expect(verifyActivityValidators()).rejects.toThrow(`The required validator is not active on ${TIMESHEETS}.`);
    });

    it('throws the expected validator error when the collection exists but has no options', async () => {
      setDb(makeVerifyDb({ ...PASSING_RESPONSES, [TIMESHEETS]: { name: TIMESHEETS } }));
      await expect(verifyActivityValidators()).rejects.toThrow(`The required validator is not active on ${TIMESHEETS}.`);
    });

    it('throws the expected validator error when the collection exists but has no validator', async () => {
      setDb(makeVerifyDb({ ...PASSING_RESPONSES, [TIMESHEETS]: { name: TIMESHEETS, options: { validationLevel: 'strict', validationAction: 'error' } } }));
      await expect(verifyActivityValidators()).rejects.toThrow(`The required validator is not active on ${TIMESHEETS}.`);
    });
  });
});
