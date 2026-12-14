import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { KekaSignInError, kekaAuthorizeUrl, kekaSsoReady, kekaVerifiedEmail } from '../keka.js';
import { withTransaction } from '../mongo.js';
import { assertHandoffSession, currentUser, requireAuth, revokeToken, signToken } from '../auth.js';
import { EMAIL_RE, HttpError, assertValid, passwordProblem, str, uniqueViolation } from '../http.js';
import { EmployeeModel, employeeFromDoc, type EmployeeLean } from '../models/employee.js';
import { Organisation, SystemFlag } from '../models/organisation.js';
import { KekaSignInCode } from '../models/requests.js';

/** bcrypt work factor. 12 ≈ a few hundred ms per hash on current hardware. */
export const BCRYPT_ROUNDS = 12;

// ------------------------------------------------- failed-login throttling

const MAX_FAILURES = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const failures = new Map<string, { count: number; first: number }>();

function throttleKey(ip: string | undefined, email: string) {
  return `${ip ?? ''}|${email}`;
}

function assertNotLockedOut(key: string): void {
  const entry = failures.get(key);
  if (!entry) return;
  const elapsed = Date.now() - entry.first;
  if (elapsed > LOCKOUT_MS) {
    failures.delete(key);
    return;
  }
  if (entry.count >= MAX_FAILURES) {
    const minutes = Math.ceil((LOCKOUT_MS - elapsed) / 60_000);
    throw new HttpError(429, `Too many failed sign-in attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`);
  }
}

/**
 * Counts an attempt *before* the password is checked. The lockout check and this increment run in the
 * same synchronous step, so parallel requests cannot all slip past the limit while bcrypt runs.
 * A successful sign-in clears the count again. Expired entries were already removed by assertNotLockedOut.
 */
function recordAttempt(key: string): void {
  const entry = failures.get(key);
  if (entry) entry.count += 1;
  else failures.set(key, { count: 1, first: Date.now() });
}

// A real hash to compare against when the email is unknown, so response time does not reveal which emails exist.
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser-not-a-password', BCRYPT_ROUNDS);

// ------------------------------------------------------------------ setup

interface SetupInput {
  organisationName: string;
  name: string;
  email: string;
  password: string;
}

function validateSetup(body: unknown): SetupInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const input = {
    organisationName: str(b.organisationName),
    name: str(b.name),
    email: str(b.email).toLowerCase(),
    password: typeof b.password === 'string' ? b.password : '',
  };
  const errors: Record<string, string> = {};

  if (!input.organisationName) errors.organisationName = 'Organisation name is required.';
  else if (input.organisationName.length < 2 || input.organisationName.length > 150) errors.organisationName = 'Use between 2 and 150 characters.';

  if (!input.name) errors.name = 'Full name is required.';
  else if (input.name.length < 2 || input.name.length > 100) errors.name = 'Use between 2 and 100 characters.';

  if (!input.email) errors.email = 'Work email is required.';
  else if (input.email.length > 254 || !EMAIL_RE.test(input.email)) errors.email = 'Enter a valid email address.';

  const pw = passwordProblem(input.password);
  if (pw) errors.password = pw;

  assertValid(errors);
  return input;
}

// ------------------------------------------------------------------ routes

export const authRouter = Router();

/** GET /api/auth/setup-status — true until the organisation and first administrator exist. */
authRouter.get('/setup-status', async (_req, res) => {
  res.json({ needsSetup: !(await Organisation.exists({})), kekaSignIn: kekaSsoReady() });
});

// ------------------------------------------------------- Sign in with Keka

const KEKA_COOKIE = 'ts_keka_state';
const KEKA_COOKIE_PATH = '/api/auth/keka';
/** How long a one-time Keka sign-in code stays valid. Codes live in MongoDB (models/requests.ts → KekaSignInCode)
 * so the exchange works on any instance behind a load balancer and survives a restart mid-login. */
const KEKA_CODE_TTL_MS = 60_000;
const kekaCodeKey = (code: string) => createHash('sha256').update(code).digest('base64url');

function kekaStateCookie(value: string, maxAgeSeconds: number): string {
  const secure = config.publicUrls.api.startsWith('https://') ? '; Secure' : '';
  return `${KEKA_COOKIE}=${value}; Path=${KEKA_COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

function cookieValue(header: string | undefined, name: string): string {
  for (const part of (header ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return '';
}

const backToLogin = (query: Record<string, string>) => `${config.publicUrls.app}/?${new URLSearchParams(query)}`;

/** GET /api/auth/keka/start — sends the browser to Keka's sign-in page. */
authRouter.get('/keka/start', (_req, res) => {
  if (!kekaSsoReady()) return res.redirect(302, backToLogin({ signin_error: 'keka-not-configured' }));
  const state = randomBytes(24).toString('base64url');
  res.setHeader('Set-Cookie', kekaStateCookie(state, 600));
  res.setHeader('Cache-Control', 'no-store');
  res.redirect(302, kekaAuthorizeUrl(state, randomBytes(24).toString('base64url')));
});

/** GET /api/auth/keka/callback — Keka returns here; the matching active employee is signed in. */
authRouter.get('/keka/callback', async (req, res) => {
  res.setHeader('Set-Cookie', kekaStateCookie('', 0));
  res.setHeader('Cache-Control', 'no-store');
  const query = req.query as Record<string, unknown>;
  try {
    if (query.error) throw new KekaSignInError('keka-cancelled');
    const expected = Buffer.from(cookieValue(req.headers.cookie, KEKA_COOKIE));
    const state = Buffer.from(typeof query.state === 'string' ? query.state : '');
    // Compare byte lengths, not string lengths: timingSafeEqual throws on buffers of different sizes,
    // which a non-ASCII state of the same character count would otherwise trigger.
    const matches = expected.length > 0 && state.length === expected.length && timingSafeEqual(state, expected);
    if (!matches) throw new KekaSignInError('keka-expired');
    const email = await kekaVerifiedEmail(typeof query.code === 'string' ? query.code : '');
    // Keka confirms who the person is; the timesheet account (created by the administrator) decides what they can do.
    const row = await EmployeeModel.findOne({ email }).lean<EmployeeLean>();
    if (!row) throw new KekaSignInError('keka-not-employee');
    if (row.status !== 'active') throw new KekaSignInError('keka-inactive');
    await EmployeeModel.updateOne({ _id: row._id }, { $set: { lastLoginAt: new Date() } }, { timestamps: false });
    const { token, expiresAt } = signToken(row._id, false, row.sessionVersion);
    const code = randomBytes(32).toString('base64url');
    await KekaSignInCode.create({ _id: kekaCodeKey(code), employeeId: row._id, token, tokenExpiresAt: expiresAt, expiresAt: new Date(Date.now() + KEKA_CODE_TTL_MS) });
    res.redirect(302, backToLogin({ keka_code: code }));
  } catch (err) {
    const code = err instanceof KekaSignInError ? err.code : 'keka-failed';
    if (!(err instanceof KekaSignInError)) console.error('[auth] Keka sign-in failed:', err);
    res.redirect(302, backToLogin({ signin_error: code }));
  }
});

// ------------------------------------------------------- Sign in from the LMS

/** Tickets the LMS signs (lms/backend/src/timesheet_sso.py → launch_ticket) for its "Timesheet" link. */
const LMS_LAUNCH_ISSUER = 'shimentox-lms';
const LMS_LAUNCH_AUDIENCE = 'timesheet-api';

/**
 * GET /api/auth/lms/callback?ticket=<JWT> — the LMS's "Timesheet" link: the person is already signed in to the LMS,
 * which vouches for their email with a one-minute HS256 ticket signed with LMS_SSO_SECRET. The matching active
 * employee gets a timesheet session, handed to the page with the same one-time code as a Keka sign-in, so it
 * works in any tab (the timesheet token otherwise lives in the tab where the person signed in).
 */
authRouter.get('/lms/callback', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (!config.lms.ssoSecret) throw new KekaSignInError('lms-not-configured');
    let claims: jwt.JwtPayload;
    try {
      claims = jwt.verify(typeof req.query.ticket === 'string' ? req.query.ticket : '', config.lms.ssoSecret, {
        algorithms: ['HS256'], issuer: LMS_LAUNCH_ISSUER, audience: LMS_LAUNCH_AUDIENCE, clockTolerance: 30,
      }) as jwt.JwtPayload;
    } catch {
      throw new KekaSignInError('lms-expired');
    }
    const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
    if (!email || typeof claims.jti !== 'string' || typeof claims.exp !== 'number') throw new KekaSignInError('lms-expired');
    const row = await EmployeeModel.findOne({ email }).lean<EmployeeLean>();
    if (!row) throw new KekaSignInError('lms-not-employee');
    if (row.status !== 'active') throw new KekaSignInError('keka-inactive');
    const { token, expiresAt } = signToken(row._id, false, row.sessionVersion);
    // Single use: the ticket's id is recorded until it expires, so a copied link cannot open a second session.
    // The "lms-ticket:" prefix keeps this marker out of reach of /keka/exchange, whose keys are bare hashes.
    try {
      await KekaSignInCode.create({
        _id: `lms-ticket:${kekaCodeKey(claims.jti)}`, employeeId: row._id, token: 'used', tokenExpiresAt: expiresAt,
        expiresAt: new Date((claims.exp + 60) * 1000),
      });
    } catch (err) {
      if (uniqueViolation(err)) throw new KekaSignInError('lms-expired');
      throw err;
    }
    await EmployeeModel.updateOne({ _id: row._id }, { $set: { lastLoginAt: new Date() } }, { timestamps: false });
    const code = randomBytes(32).toString('base64url');
    await KekaSignInCode.create({ _id: kekaCodeKey(code), employeeId: row._id, token, tokenExpiresAt: expiresAt, expiresAt: new Date(Date.now() + KEKA_CODE_TTL_MS) });
    res.redirect(302, backToLogin({ keka_code: code }));
  } catch (err) {
    const code = err instanceof KekaSignInError ? err.code : 'lms-failed';
    if (!(err instanceof KekaSignInError)) console.error('[auth] Sign-in from the LMS failed:', err);
    res.redirect(302, backToLogin({ signin_error: code }));
  }
});

/** POST /api/auth/keka/exchange — { code } → { token, expiresAt, user }. Each code works once, for one minute. */
authRouter.post('/keka/exchange', async (req, res) => {
  const code = str(req.body?.code);
  // Atomic consume: only one request — on any instance — can ever receive a given code's token.
  // The expiry is checked here too, because the TTL monitor only deletes expired documents periodically.
  const entry = code
    ? await KekaSignInCode.findOneAndDelete({ _id: kekaCodeKey(code), expiresAt: { $gt: new Date() } })
      .lean<{ employeeId: string; token: string; tokenExpiresAt: string }>()
    : null;
  if (!entry) throw new HttpError(401, 'Your Keka sign-in has expired. Please sign in again.');
  const row = await EmployeeModel.findById(entry.employeeId).lean<EmployeeLean>();
  if (!row) throw new HttpError(401, 'Your Keka sign-in has expired. Please sign in again.');
  if (row.status !== 'active') throw new HttpError(403, 'Your account is inactive. Contact your administrator.');
  assertHandoffSession(entry.token, row);
  res.json({ token: entry.token, expiresAt: entry.tokenExpiresAt, user: employeeFromDoc(row) });
});

/**
 * POST /api/auth/setup — creates the organisation and its first administrator, then signs them in.
 * Only works while the database has no organisation: this is the single way an administrator is
 * created without an existing administrator, so nobody can register themselves as Admin later.
 */
authRouter.post('/setup', async (req, res) => {
  const input = validateSetup(req.body);
  // Hash before opening the transaction so it is not held open during the slow bcrypt step.
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);

  try {
    const { organisation, admin } = await withTransaction(async (session) => {
      if (await Organisation.exists({}).session(session)) throw new HttpError(409, 'Setup has already been completed. Please sign in.');
      // The fixed-id marker makes two concurrent first-run submissions conflict, so only one can commit.
      await SystemFlag.create([{ _id: 'setup' }], { session });
      const [org] = await Organisation.create([{ name: input.organisationName }], { session });
      const [emp] = await EmployeeModel.create(
        [{
          organisationId: org!._id, employeeCode: 'EMP0001', name: input.name, email: input.email, passwordHash,
          designation: 'Administrator', systemRole: 'admin', lastLoginAt: new Date(),
        }],
        { session },
      );
      return { organisation: { id: org!._id, name: org!.name }, admin: emp!.toObject() as unknown as EmployeeLean };
    });
    console.log(`[auth] Organisation "${organisation.name}" created with administrator ${admin.email}.`);
    const { token, expiresAt } = signToken(admin._id, false, admin.sessionVersion);
    res.status(201).json({ token, expiresAt, user: employeeFromDoc(admin), organisation });
  } catch (err) {
    const index = uniqueViolation(err);
    if (index === null) throw err;
    if (index === 'employees_email_key') throw new HttpError(409, 'An account with this email already exists.', { email: 'This email is already registered.' });
    if (index === 'organisations_name_key') throw new HttpError(409, 'This organisation is already registered.', { organisationName: 'This organisation is already registered.' });
    // The setup marker (or the first employee code) already exists: another setup request won.
    throw new HttpError(409, 'Setup has already been completed. Please sign in.');
  }
});

/** POST /api/auth/login — { email, password, rememberMe? } → { token, expiresAt, user } */
authRouter.post('/login', async (req, res) => {
  const email = str(req.body?.email).toLowerCase();
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const rememberMe = req.body?.rememberMe === true;

  const errors: Record<string, string> = {};
  if (!email) errors.email = 'Work email is required.';
  else if (!EMAIL_RE.test(email)) errors.email = 'Enter a valid email address.';
  if (!password) errors.password = 'Password is required.';
  assertValid(errors);

  const key = throttleKey(req.ip, email);
  assertNotLockedOut(key);
  recordAttempt(key);

  // Emails are stored lower-case, so this exact match is case-insensitive.
  const row = await EmployeeModel.findOne({ email }).lean<EmployeeLean>();
  const valid = await bcrypt.compare(password, row?.passwordHash ?? DUMMY_HASH);
  if (!row || !valid) throw new HttpError(401, 'Invalid email or password.');
  failures.delete(key);
  // Only revealed after the correct password, so it does not leak which accounts exist.
  if (row.status !== 'active') throw new HttpError(403, 'Your account is inactive. Contact your administrator.');

  await EmployeeModel.updateOne({ _id: row._id }, { $set: { lastLoginAt: new Date() } }, { timestamps: false });
  const { token, expiresAt } = signToken(row._id, rememberMe, row.sessionVersion);
  res.json({ token, expiresAt, user: employeeFromDoc(row) });
});

/** GET /api/auth/me — the signed-in employee. */
authRouter.get('/me', requireAuth, (_req, res) => {
  const { organisationId: _org, ...user } = currentUser(res);
  res.json(user);
});

/** POST /api/auth/logout — revokes the current token. */
authRouter.post('/logout', async (req, res) => {
  await revokeToken(req);
  res.status(204).end();
});
