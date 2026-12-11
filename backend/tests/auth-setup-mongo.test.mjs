import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  databaseName, finding01OptedIn, prepareFinding01Environment, replicaSet, verifyFinding01Config,
} from './support/finding01Isolation.mjs';

test('F01 defensive setup controls on disposable MongoDB', {
  skip: !finding01OptedIn && 'Set RUN_AUTH_SETUP_MONGO_TEST=1 in the offline replica-set container.',
}, async t => {
  await prepareFinding01Environment();
  const { config } = await import('../dist/config.js');
  verifyFinding01Config(config);
  const { default: mongoose } = await import('mongoose');
  const { connectMongo, disconnectMongo, withTransaction } = await import('../dist/mongo.js');
  const { app } = await import('../dist/server.js');
  const ownedCollections = [];
  let listener;
  let db;

  async function createFixtureCollection(name) {
    const collection = await db.createCollection(name);
    ownedCollections.push(collection);
    return collection;
  }

  try {
    await connectMongo();
    db = mongoose.connection.db;
    assert.equal(db.databaseName, databaseName);
    const hello = await db.command({ hello: 1 });
    assert.equal(hello.setName, replicaSet);
    assert.equal(hello.isWritablePrimary, true);
    assert.equal((await db.listCollections({}, { nameOnly: true }).toArray()).length, 0, 'Test database must be empty.');

    await t.test('setup status reflects whether an organisation exists', async () => {
      listener = await new Promise((resolve, reject) => {
        const server = app.listen(0, '127.0.0.1', () => resolve(server));
        server.once('error', reject);
      });
      const url = `http://127.0.0.1:${listener.address().port}/api/auth/setup-status`;
      async function checkStatus(needsSetup) {
        const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.needsSetup, needsSetup);
        assert.equal(body.kekaSignIn, false);
      }
      await checkStatus(true);
      const organisations = await createFixtureCollection('organisations');
      await organisations.insertOne({ _id: randomUUID(), name: 'Synthetic setup status fixture' });
      await checkStatus(false);
    });

    await t.test('the transaction helper commits both synthetic writes', async () => {
      const markers = await createFixtureCollection('f01_commit_markers');
      const records = await createFixtureCollection('f01_commit_records');
      const key = randomUUID();
      await withTransaction(async session => {
        await markers.insertOne({ _id: key }, { session });
        await records.insertOne({ _id: key }, { session });
      });
      assert.equal(await markers.countDocuments({ _id: key }), 1);
      assert.equal(await records.countDocuments({ _id: key }), 1);
    });

    await t.test('a duplicate marker conflict rolls back the earlier write', async () => {
      const markers = await createFixtureCollection('f01_rollback_markers');
      const records = await createFixtureCollection('f01_rollback_records');
      const existing = randomUUID();
      const pending = randomUUID();
      await markers.insertOne({ _id: existing });
      await records.insertOne({ _id: existing });
      await assert.rejects(withTransaction(async session => {
        await records.insertOne({ _id: pending }, { session });
        await markers.insertOne({ _id: existing }, { session });
      }), { code: 11000 });
      assert.equal(await records.countDocuments({ _id: pending }), 0);
      assert.equal(await records.countDocuments({ _id: existing }), 1);
      assert.equal(await markers.countDocuments({ _id: existing }), 1);
    });
  } finally {
    const cleanup = [];
    if (listener) cleanup.push(new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve())));
    for (const collection of ownedCollections) cleanup.push(collection.drop());
    const results = await Promise.allSettled(cleanup);
    await disconnectMongo();
    const failures = results.filter(result => result.status === 'rejected');
    assert.equal(failures.length, 0, 'Disposable fixture cleanup failed.');
  }
});
