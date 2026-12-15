
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Loaded here (not in server.ts) because ES module imports are evaluated before the importing file's body.
// Resolved relative to this file (not process.cwd()), so backend/.env is found whether vitest/node is
// invoked from the project root, from backend/, or anywhere else — compiled dist/config.js sits at the
// same depth under backend/, so the relative path still lands on backend/.env either way.
const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env');
dotenv.config({ path: envPath, quiet: true });

const REQUIRED = ['MONGODB_URI', 'MONGODB_DB_NAME', 'JWT_SECRET'] as const;

const missing = REQUIRED.filter((key) => !process.env[key]);
if (missing.length > 0) {
  console.error(
    `[config] Missing required environment variables: ${missing.join(', ')}. Check backend/.env (see backend/.env.example).`
  );
  process.exit(1);
}

if (!/^mongodb(?:\+srv)?:\/\//.test(process.env.MONGODB_URI!)) {
  console.error('[config] MONGODB_URI must start with "mongodb://" or "mongodb+srv://". Check backend/.env.');
  process.exit(1);
}

if (process.env.JWT_SECRET!.length < 32) {
  console.error('[config] JWT_SECRET must be at least 32 characters long. Check backend/.env.');
  process.exit(1);
}

/** Typed configuration read from environment variables (backend/.env). */
const port = Number(process.env.PORT) || 5032;
/** CORS_ORIGIN may be a comma-separated list (e.g. the backend's own origin plus a standalone frontend dev server's). */
const corsOriginList = (process.env.CORS_ORIGIN || 'http://localhost:5032').split(',').map((o) => o.trim()).filter(Boolean);
/** The primary origin, used as a fallback base for APP_PUBLIC_URL/LMS_URL (never the full allow-list). */
const corsOrigin = corsOriginList[0] ?? 'http://localhost:5032';
const trimSlash = (url: string) => url.trim().replace(/\/+$/, '');

if (process.env.LMS_SSO_SECRET && process.env.LMS_SSO_SECRET.length < 32) {
  console.error('[config] LMS_SSO_SECRET must be at least 32 characters long. Check backend/.env.');
  process.exit(1);
}

export const config = {
  port,
  corsOrigin,
  /** Full allow-list for the cors() middleware — see corsOriginList above. */
  corsOrigins: corsOriginList,
  publicUrls: {
    /** Where the timesheet frontend is served (Keka sign-in returns the browser here). */
    app: trimSlash(process.env.APP_PUBLIC_URL || corsOrigin),

    /** Where this API is reachable from the browser (the Keka callback address). */
    api: trimSlash(process.env.API_PUBLIC_URL || `http://localhost:${port}`),
  },
  lms: {
    /** The LMS portal ("My LMS" in the sidebar). This server proxies it under /lms on its own port. */
    url: trimSlash(process.env.LMS_URL || `${trimSlash(process.env.APP_PUBLIC_URL || corsOrigin)}/lms`),

    /** Loopback-only port the Python LMS listens on behind the /lms proxy when this server starts it itself. */
    internalPort: Number(process.env.LMS_INTERNAL_PORT) || 5007,

    /**
     * Where the /lms proxy actually forwards requests. Defaults to the loopback child process this server
     * spawns itself; set LMS_UPSTREAM_URL (e.g. to the LMS's own Cloud Run URL) when it runs as a separate
     * deployment instead (together with LMS_AUTOSTART=0, since there is then no local process to start).
     */
    upstreamUrl: process.env.LMS_UPSTREAM_URL || `http://127.0.0.1:${Number(process.env.LMS_INTERNAL_PORT) || 5007}`,

    /** Start the Python LMS together with this server (LMS_AUTOSTART=0 when it is run separately). */
    autostart: process.env.LMS_AUTOSTART !== '0',

    /** Python interpreter used to start the LMS. */
    python: process.env.LMS_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),

    /** Shared with lms/backend/.env: signs the one-minute tickets that sign users in to the LMS. */
    ssoSecret: process.env.LMS_SSO_SECRET || '',
  },
  workProgress: {
    /** Allowed range for a timesheet task's hoursSpent (see routes/timesheets.ts's validateTasks). */
    minHours: Number(process.env.WORK_PROGRESS_MIN_HOURS) || 0,
    maxHours: Number(process.env.WORK_PROGRESS_MAX_HOURS) || 12,
  },
  jwt: {
    secret: process.env.JWT_SECRET!,
    /** Lifetime of a normal sign-in token (jsonwebtoken / ms format, e.g. "8h"). */
    expiresIn: process.env.JWT_EXPIRES_IN || '1h',
    /** Lifetime when the user ticks "Remember me". */
    rememberExpiresIn: process.env.JWT_REMEMBER_EXPIRES_IN || '7d',
  },
  mongo: {
    /** Full connection string including credentials. Never logged. */
    uri: process.env.MONGODB_URI!,
    dbName: process.env.MONGODB_DB_NAME!,
    /**
     * Connections per API instance. Budget it fleet-wide (DEPLOYMENT_GUIDE.md → "Connection budget"):
     * max instances × maxPoolSize must stay within ~80% of the Atlas tier's connection limit.
     */
    maxPoolSize: Math.min(Math.max(Math.trunc(Number(process.env.MONGODB_MAX_POOL_SIZE)) || 10, 1), 100),
  },
  /**
   * Legacy PostgreSQL settings. Only the data-migration script and the not-yet-migrated modules
   * read these; they are optional and are removed once the migration is verified.
   */
  db: {
    host: process.env.PGHOST ?? '',
    port: Number(process.env.PGPORT) || 5432,
    database: process.env.PGDATABASE ?? '',
    user: process.env.PGUSER ?? '',
    password: process.env.PGPASSWORD ?? '',
  },
};
