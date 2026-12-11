import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';

export const replicaSet = 'timesheet_f01';
export const databaseName = 'timesheet_f01_disposable';
const mongoUri = `mongodb://127.0.0.1:27017/?replicaSet=${replicaSet}&directConnection=true`;
const optIn = 'RUN_AUTH_SETUP_MONGO_TEST';
const sensitiveSetting = /^(?:MONGO|PG|KEKA|LMS|ANTHROPIC|OPENAI|AWS_|AZURE_|GOOGLE_|GCLOUD_|(?:HTTPS?|ALL|NO)_PROXY$|NODE_OPTIONS$|NODE_PATH$|DOTENV|JWT_|TIMESHEET_|CORS_|(?:APP|API)_PUBLIC_URL$)/i;
const testSettings = Object.freeze({
  NODE_ENV: 'test',
  MONGODB_URI: mongoUri,
  MONGODB_DB_NAME: databaseName,
  TIMESHEET_NO_LISTEN: '1',
  LMS_AUTOSTART: '0',
  LMS_SSO_SECRET: '',
  LMS_UPSTREAM_URL: 'http://127.0.0.1:1',
  LMS_AI_ENABLED: '0',
  KEKA_SSO_CLIENT_ID: '',
  KEKA_SSO_CLIENT_SECRET: '',
  KEKA_API_CLIENT_ID: '',
  KEKA_API_CLIENT_SECRET: '',
  KEKA_API_KEY: '',
});

export const finding01OptedIn = process.env[optIn] === '1';

function verifyNoExternalRoute(host) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port: 443 });
    socket.setTimeout(1500, () => socket.destroy(new Error('Kernel rejection was not verified.')));
    socket.once('connect', () => {
      socket.destroy();
      reject(new Error('An unexpected non-loopback connection succeeded.'));
    });
    socket.once('error', error => {
      if (['ENETUNREACH', 'EHOSTUNREACH', 'EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) resolve();
      else reject(error);
    });
  });
}

export async function prepareFinding01Environment() {
  assert.ok(finding01OptedIn, 'Finding 01 integration tests require explicit opt-in.');
  assert.equal(process.platform, 'linux', 'Run inside the dedicated offline Linux container.');
  assert.deepEqual(readdirSync('/sys/class/net'), ['lo'], 'Only loopback is allowed.');
  const routes = readFileSync('/proc/net/route', 'utf8').trim().split(/\r?\n/);
  assert.ok(routes.length === 1 && routes[0].startsWith('Iface'), 'Unexpected IPv4 routes.');
  assert.ok(!readdirSync(process.cwd()).some(name => /^\.env(?:\.|$)/i.test(name)), 'Unexpected environment file.');
  for (const name of Object.keys(process.env)) {
    assert.ok(!sensitiveSetting.test(name), `Unexpected inherited setting: ${name}.`);
  }

  // Documentation-only addresses. No company or provider endpoint is used.
  await verifyNoExternalRoute('192.0.2.1');
  await verifyNoExternalRoute('2001:db8::1');
  Object.assign(process.env, testSettings, { JWT_SECRET: randomBytes(32).toString('hex') });
}

export function verifyFinding01Config(config) {
  // Boolean assertions deliberately avoid printing connection strings or secrets on failure.
  assert.ok(config.mongo.uri === mongoUri, 'Unexpected effective MongoDB URI.');
  assert.ok(config.mongo.dbName === databaseName, 'Unexpected effective database name.');
  assert.ok(!config.lms.autostart && !config.lms.ssoSecret, 'Unexpected LMS startup or SSO configuration.');
  assert.ok(config.lms.upstreamUrl === testSettings.LMS_UPSTREAM_URL, 'Unexpected LMS upstream.');
}
