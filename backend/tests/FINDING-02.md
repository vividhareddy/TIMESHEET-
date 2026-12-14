# Finding 02 — LMS SSO URL exposure

The Timesheet backend uses Vitest for TypeScript route tests and a separate Node test runner. The frontend has no configured test runner. The LMS uses Python unittest. Some existing LMS integration fixtures use MongoDB, so this finding uses a separate isolated module.

| Check | Coverage | Secure expectation |
|---|---|---|
| F02-T01 | Current exposure. A signed credential appears in the launch URL query. | Pending TODO. Keep bearer authentication credentials out of URLs. |
| F02-T02 | Current exposure. Synthetic workforce fields are readable without a key. Existing control. The launch excludes the password hash, organisation ID and phone. | Pending TODO. Keep workforce claims out of the browser-visible handoff and transfer only fields the LMS needs. |
| F02-T03 | Current exposure. With logging enabled, the LMS emits a harmless query marker. Quiet mode suppresses that request log. | Pending skipped test. Keep the endpoint visible in access logs while redacting sensitive values. |
| F02-T04 | Existing control. The LMS verifies the signature, issuer, audience, and expiry. The fixture accepts through 90 seconds and rejects at 91 seconds, including the 30-second clock allowance. | Reject invalid or expired tickets. Replay belongs to Finding 03. |
| F02-T05 | Existing controls. The LMS redirects without the ticket, sends no-store and same-origin referrer headers, and sets a scoped HttpOnly, SameSite=Lax cookie on success. Secure depends on configuration. | Preserve clean redirects and no-store. Verify HTTPS and Secure cookies in deployment. Suppress sensitive callback referrers, including same-origin referrers, while the URL contains a credential. |

A passing current-exposure test reproduces a gap with synthetic values. TODO and skipped entries record unresolved requirements. When a gap is fixed, update the characterization and activate its secure expectation.

## Run in PowerShell from the workspace root

Use the installed backend dependencies and Python 3.11 or later with the LMS requirements installed.

```powershell
Push-Location .\TIMESHEET-\backend
try {
    npm test -- tests/lmsRoute.test.ts
} finally {
    Pop-Location
}

Push-Location .\TIMESHEET-\lms\backend
try {
    python -B -m unittest discover -s tests -p test_finding_02.py -v
} finally {
    Pop-Location
}
```

The Vitest suite uses a loopback-only listener and mocked authentication, configuration, and database models. Its HTTP client refuses redirects. The LMS module uses in-memory response handling and a fake database. It blocks sockets and DNS during tests and imports the source handler without the launcher that reads the LMS environment file. Docker is unnecessary. Use the targeted commands because broader suites have different infrastructure requirements.

The tests cover the Timesheet issuer and LMS receiver separately. They do not establish actual browser history, referrer transmission, production TLS and cookie settings, or retention by hosting logs. The callback tests stub session creation.
