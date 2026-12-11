# Finding 01 security regression tests

## Mocked route tests

From the repository root in PowerShell, run:

```powershell
Push-Location backend
try {
    npm.cmd exec -- vitest run tests/authRoute.test.ts
} finally {
    Pop-Location
}
```

Use the backend's installed development dependencies. The suite mocks configuration, the database, token signing, and external identity calls. Its existing setup-status tests remain in place. Its initialized-state test expects a conflict, no provisioning writes, and no session issuance. The F01 operator authorization requirement is a Vitest TODO. A TODO is pending coverage and provides no evidence that the requirement passes.

## Offline MongoDB integration

The three tests in `auth-setup-mongo.test.mjs` run only with `RUN_AUTH_SETUP_MONGO_TEST=1`. They check the read-only setup-status endpoint, a successful commit, and rollback after a duplicate-key conflict. The writes use synthetic fixtures. The database must start empty. Cleanup removes only collections created by the suite. This suite leaves first-time operator authorization, setup-specific atomicity, and concurrent setup requests for separate coverage.

Use a trusted local Linux base image containing Node.js 22, MongoDB, and mongosh. The example below uses the already prepared `timesheet-f01-lab:local` image and a locally staged official `node:22-bookworm-slim` build image. Building requires access to the approved npm registry for the lockfile dependencies. Keep dependency staging separate from the offline test runtime.

From the repository root, stage the current backend and tests into a fresh temporary build context. The explicit allowlist excludes environment files, local dependencies, coverage, and old builds.

```powershell
$engine = 'npipe:////./pipe/dockerDesktopLinuxEngine'
$stage = Join-Path $env:TEMP ('timesheet-f01-build-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $stage, "$stage/tests", "$stage/tests/support" | Out-Null
Copy-Item -LiteralPath backend/package.json,backend/package-lock.json,backend/tsconfig.json -Destination $stage
Copy-Item -LiteralPath backend/src -Destination $stage -Recurse
Copy-Item -LiteralPath backend/tests/auth-setup-mongo.test.mjs -Destination "$stage/tests"
Copy-Item -LiteralPath backend/tests/support/finding01Isolation.mjs -Destination "$stage/tests/support"
@'
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund
FROM timesheet-f01-lab:local
COPY --from=build /app/dist /app/dist
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/package.json /app/package.json
COPY tests /app/tests
'@ | docker --host $engine build --pull=false -t timesheet-f01-regression:local -f - $stage
if ($LASTEXITCODE -ne 0) { throw 'Build failed. Do not continue.' }
```

Start a new single-use container. The replica set and tests share its loopback interface. There are no published ports, host mounts, or inherited application environment variables. The data directories are temporary and disappear when the container stops.

```powershell
$lab = 'timesheet-f01-regression-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$localUri = 'mongodb://127.0.0.1:27017/?directConnection=true'
docker --host $engine run --detach --rm --name $lab --pull=never --network=none --read-only `
  --cap-drop=ALL --security-opt=no-new-privileges --user 65534:65534 `
  --tmpfs /work:rw,noexec,nosuid,nodev,mode=1777 --workdir /work `
  --tmpfs /tmp:rw,noexec,nosuid,nodev,mode=1777 `
  --tmpfs /data/db:rw,noexec,nosuid,nodev,uid=65534,gid=65534,mode=0700 `
  --tmpfs /data/configdb:rw,noexec,nosuid,nodev,uid=65534,gid=65534,mode=0700 `
  --entrypoint /usr/bin/env timesheet-f01-regression:local -i /usr/bin/mongod `
  --bind_ip 127.0.0.1 --port 27017 --replSet timesheet_f01 --dbpath /data/db --nounixsocket
if ($LASTEXITCODE -ne 0) { throw 'Disposable MongoDB could not start.' }
try {
    $state = docker --host $engine inspect $lab --format '{{.State.Running}} {{.HostConfig.NetworkMode}} {{len .HostConfig.PortBindings}} {{.HostConfig.ReadonlyRootfs}}'
    if ($LASTEXITCODE -ne 0 -or $state -ne 'true none 0 true') { throw 'Isolation check failed.' }

    'const r=rs.initiate({_id:"timesheet_f01",members:[{_id:0,host:"127.0.0.1:27017"}]}); if(r.ok!==1) quit(1);' |
      docker --host $engine exec -i $lab /usr/bin/env -i HOME=/work /usr/bin/mongosh --norc --quiet $localUri --file /dev/stdin
    if ($LASTEXITCODE -ne 0) { throw 'Replica initialization failed.' }
    'for(let i=0;i<20;i++){const h=db.hello();if(h.isWritablePrimary && h.setName==="timesheet_f01") quit(0);sleep(500);}quit(1);' |
      docker --host $engine exec -i $lab /usr/bin/env -i HOME=/work /usr/bin/mongosh --norc --quiet $localUri --file /dev/stdin
    if ($LASTEXITCODE -ne 0) { throw 'No writable primary.' }

    docker --host $engine exec $lab /usr/bin/env -i RUN_AUTH_SETUP_MONGO_TEST=1 `
      /usr/local/bin/node --test /app/tests/auth-setup-mongo.test.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Finding 01 integration checks failed.' }
} finally {
    docker --host $engine stop $lab | Out-Null
}
```

If initialization reports that MongoDB is still starting, stop the disposable container and retry with a fresh one after diagnosing startup. The test's own preflight runs before importing backend configuration. It verifies loopback-only networking, rejects non-loopback egress and inherited settings, fixes the database to the designated local test database, and disables LMS startup, LMS SSO, Keka, and optional AI integration.
