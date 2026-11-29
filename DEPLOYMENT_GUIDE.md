# ShimentoX TimeTrack Pro — Deployment Guide

Target architecture:

| Service | Host | Notes |
|---|---|---|
| Frontend (React + Vite) | **Render** (Static Site) | Build-time env var points it at the backend |
| Backend (Node + Express) | **Google Cloud Run** | Container, reads `PORT` from the platform |
| LMS (Python) | **Google Cloud Run** (separate service) | Container, reads `PORT` from the platform |
| Database | **MongoDB Atlas** | Existing `project_timesheet` database — unchanged |

Nothing in this guide deletes data, runs a migration, or requires rewriting the app. The code changes needed to make this split deployment possible were already made (see "What changed in the code" below) and are verified — this guide is the remaining manual steps, which only you can do (they require your own Google Cloud, Render and GitHub accounts).

---

## What changed in the code (already done, already verified)

- `backend/src/config.ts` / `backend/src/server.ts`: `CORS_ORIGIN` now accepts a **comma-separated list** of allowed origins instead of one single string, e.g. `http://localhost:5032,http://localhost:5173`. In production you'll set this to your real Cloud Run + Render URLs.
- `backend/src/config.ts` / `backend/src/lmsProxy.ts`: the `/lms` proxy now forwards to `config.lms.upstreamUrl` (new `LMS_UPSTREAM_URL` env var) instead of being hard-coded to `127.0.0.1`. Locally this defaults to the loopback child process exactly as before; in production you point it at the LMS's own Cloud Run URL.
- `lms/backend/server.py`: default bind host changed from `127.0.0.1` to `0.0.0.0` (overridable via `HOST`) — required for Cloud Run. Local behavior is unaffected because the backend always passes `--host 127.0.0.1` explicitly when it spawns the LMS itself.
- Added `backend/Dockerfile` (already existed), `backend/.dockerignore` (already existed), **`lms/Dockerfile`** (new), **`lms/.dockerignore`** (new), and an `engines` field in `backend/package.json`.
- Frontend already resolves its API URL from `VITE_API_BASE_URL` (no code change needed) — you set this per-environment, not in code.

None of this touches authentication, MongoDB connection logic, or the timesheet/LMS feature code itself.

---

## 1. MongoDB Atlas (no changes needed here)

You're already using it. Just confirm, in the Atlas dashboard:
- **Network Access**: add `0.0.0.0/0` (allow from anywhere) or, if you prefer tighter security, add Cloud Run's egress IP ranges. Cloud Run's outbound IPs aren't static by default, so `0.0.0.0/0` combined with your existing strong DB user password is the common approach — Atlas access is still gated by the username/password in your connection string.
- Keep using the same `MONGODB_URI` / `MONGODB_DB_NAME` you already use locally. Nothing about the database changes.

---

## 2. Deploy the backend to Google Cloud Run

From the `backend/` directory (it already has a working `Dockerfile`):

1. Install the `gcloud` CLI if you haven't, then:
   ```
   gcloud auth login
   gcloud config set project <your-project-id>
   ```
2. Build and deploy directly from source (Cloud Run can build the Dockerfile itself):
   ```
   gcloud run deploy shimentox-backend --source backend --region <your-region> --allow-unauthenticated
   ```
   (`--allow-unauthenticated` is required since the app does its own login/JWT auth — Cloud Run's own IAM auth would block normal users.)
3. When prompted for environment variables, or afterwards via **Cloud Run → your service → Edit & Deploy New Revision → Variables & Secrets**, set:

   | Variable | Value |
   |---|---|
   | `MONGODB_URI` | your existing Atlas connection string (mark as **Secret**, not plain env var) |
   | `MONGODB_DB_NAME` | `project_timesheet` |
   | `JWT_SECRET` | your existing secret (mark as **Secret**) |
   | `CORS_ORIGIN` | `https://<your-render-site>.onrender.com` (add more, comma-separated, if you also want the Cloud Run backend's own URL or a custom domain) |
   | `LMS_AUTOSTART` | `0` (critical — stops it trying to spawn a local Python process, which doesn't exist in this container) |
   | `LMS_UPSTREAM_URL` | the LMS Cloud Run service's URL (set this **after** step 3 below, then redeploy this revision) |
   | `LMS_URL` | same as `LMS_UPSTREAM_URL` is fine, or your own custom domain if you have one — this one only affects a link shown in the UI, not the proxy itself |
   | `LMS_SSO_SECRET` | your existing secret (mark as **Secret**) — must be identical on the LMS service too |
   | `APP_PUBLIC_URL` | your Render frontend URL |
   | `API_PUBLIC_URL` | this backend's own Cloud Run URL |

   Do **not** set `PORT` — Cloud Run injects it automatically and the app already reads `process.env.PORT`.

Cloud Run's free tier covers light usage (2 million requests/month, generous CPU/memory-seconds) — you will not be charged unless you exceed it, but Google still requires a billing account attached to the project. Don't attach one until you're ready to actually deploy.

---

## 3. Deploy the LMS to Google Cloud Run (separate service)

From the `lms/` directory (it now has a `Dockerfile`):

```
gcloud run deploy shimentox-lms --source lms --region <your-region> --allow-unauthenticated
```

Environment variables for **this** service:

| Variable | Value |
|---|---|
| `LMS_MONGODB_URI` (or reuse `MONGODB_URI`) | same Atlas connection string (**Secret**) |
| `LMS_MONGODB_DB` (or reuse `MONGODB_DB_NAME`) | `project_timesheet` |
| `LMS_SSO_SECRET` | identical value to the backend's `LMS_SSO_SECRET` (**Secret**) |
| `LMS_PUBLIC_BASE_URL` | this LMS service's own Cloud Run URL |
| `TIMESHEET_URL` | the backend's Cloud Run URL |
| `LMS_BASE_PATH` | `/lms` |

Again, do not set `PORT` manually — Cloud Run supplies it.

After this deploys, copy its URL and go back to the backend service's `LMS_UPSTREAM_URL` variable (step 2) and redeploy the backend so it actually points at this LMS URL.

---

## 4. Deploy the frontend to Render

1. In Render: **New → Static Site**, connect your GitHub repo.
2. **Root directory**: `frontend`
3. **Build command**: `npm run build`
4. **Publish directory**: `dist`
5. Environment variables (these are available at *build* time for a static site, which is what matters — Vite bakes them into the built JS):

   | Variable | Value |
   |---|---|
   | `VITE_API_MODE` | `api` |
   | `VITE_API_BASE_URL` | `https://<your-backend-cloud-run-url>/api` |

6. Deploy. Once you have the real Render URL, go back to the backend's `CORS_ORIGIN` (step 2) and make sure it includes this exact URL, then redeploy the backend.

---

## 5. Testing the complete application

1. Open the Render URL. Log in (this exercises JWT auth + MongoDB).
2. Open a timesheet, confirm it loads and saves (exercises MongoDB read/write).
3. Open **My LMS** from the sidebar — this should load through the backend's `/lms` proxy, which now forwards to the separately-deployed LMS service.
4. Check the backend's Cloud Run logs for `[lms] LMS_AUTOSTART=0: forwarding /lms/ to https://...` to confirm it's using the right upstream.
5. If anything 502s on `/lms/*`, it means `LMS_UPSTREAM_URL` on the backend doesn't match the LMS's actual Cloud Run URL, or the LMS service isn't up.

---

## Final checklist

- [ ] Atlas network access allows Cloud Run
- [ ] Backend deployed, env vars set (`CORS_ORIGIN` includes the real Render URL, `LMS_AUTOSTART=0`, `LMS_UPSTREAM_URL` set to the LMS's real URL)
- [ ] LMS deployed, env vars set (shares `LMS_SSO_SECRET` with the backend)
- [ ] Frontend deployed on Render with `VITE_API_BASE_URL` pointing at the real backend URL
- [ ] Login, timesheet save, and LMS page all tested against the live deployment
- [ ] No secrets committed to GitHub (already confirmed — `.env` files are gitignored and excluded from both Docker images)
