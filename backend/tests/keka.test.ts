import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/config.js', () => ({
  config: { publicUrls: { api: 'https://api.example.com' } },
}));

// Every env var keka.ts reads. Cleared before each test so no value leaks in from the real
// backend/.env (loaded for every other test file) or from a previous test in this file.
const KEKA_ENV_KEYS = [
  'KEKA_COMPANY', 'KEKA_ENVIRONMENT', 'KEKA_SSO_AUTHORITY', 'KEKA_API_BASE_URL',
  'KEKA_SSO_CLIENT_ID', 'KEKA_SSO_CLIENT_SECRET', 'KEKA_SSO_SCOPE', 'KEKA_SSO_REDIRECT_URI',
  'KEKA_API_CLIENT_ID', 'KEKA_API_CLIENT_SECRET', 'KEKA_API_KEY', 'KEKA_API_GRANT_TYPE',
] as const;

const originalEnv = { ...process.env };

const SSO_ENV = { KEKA_COMPANY: 'Acme', KEKA_SSO_CLIENT_ID: 'sso-client-id' };
const API_ENV = { ...SSO_ENV, KEKA_API_CLIENT_ID: 'api-id', KEKA_API_CLIENT_SECRET: 'api-secret', KEKA_API_KEY: 'api-key' };

/** Loads a fresh copy of keka.ts under the given (exclusive) set of env vars, resetting its module-level apiToken cache too. */
async function loadKeka(env: Record<string, string | undefined> = {}) {
  for (const key of KEKA_ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.resetModules();
  return import('../src/keka.js');
}

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) } as Response;
}

function emptyResponse(status = 200): Response {
  return { ok: status >= 200 && status < 300, status, text: async () => '' } as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  process.env = { ...originalEnv };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('KekaSignInError', () => {
  it('carries the error code as both its code property and its message', async () => {
    const { KekaSignInError } = await loadKeka();
    const err = new KekaSignInError('keka-inactive');
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('keka-inactive');
    expect(err.message).toBe('keka-inactive');
  });
});

describe('kekaSettings()', () => {
  it('lower-cases the company and environment, and derives the authority/apiBase/redirectUri', async () => {
    const { kekaSettings } = await loadKeka({ KEKA_COMPANY: 'ACME', KEKA_ENVIRONMENT: 'KEKA' });
    const s = kekaSettings();
    expect(s.company).toBe('acme');
    expect(s.authority).toBe('https://login.keka.com');
    expect(s.apiBase).toBe('https://acme.keka.com/api/v1');
    expect(s.redirectUri).toBe('https://api.example.com/api/auth/keka/callback');
    expect(s.ssoScope).toBe('openid');
    expect(s.apiGrantType).toBe('kekaapi');
  });

  it('defaults to the "keka" environment and derives a kekademo authority when overridden', async () => {
    const { kekaSettings } = await loadKeka({ KEKA_COMPANY: 'acme', KEKA_ENVIRONMENT: 'kekademo' });
    const s = kekaSettings();
    expect(s.authority).toBe('https://login.kekademo.com');
    expect(s.apiBase).toBe('https://acme.kekademo.com/api/v1');
  });

  it('leaves apiBase empty when no company is configured', async () => {
    const { kekaSettings } = await loadKeka({});
    expect(kekaSettings().apiBase).toBe('');
  });

  it('prefers explicit KEKA_SSO_AUTHORITY and KEKA_API_BASE_URL, trimming trailing slashes', async () => {
    const { kekaSettings } = await loadKeka({
      KEKA_COMPANY: 'acme',
      KEKA_SSO_AUTHORITY: 'https://custom.authority.test///',
      KEKA_API_BASE_URL: 'https://custom.api.test/v2//',
    });
    const s = kekaSettings();
    expect(s.authority).toBe('https://custom.authority.test');
    expect(s.apiBase).toBe('https://custom.api.test/v2');
  });

  it('uses KEKA_SSO_REDIRECT_URI when explicitly set, instead of deriving one', async () => {
    const { kekaSettings } = await loadKeka({ KEKA_SSO_REDIRECT_URI: 'https://custom.redirect/cb' });
    expect(kekaSettings().redirectUri).toBe('https://custom.redirect/cb');
  });

  it('passes through SSO and API credentials verbatim, trimmed', async () => {
    const { kekaSettings } = await loadKeka({
      KEKA_SSO_CLIENT_ID: '  sso-id  ',
      KEKA_SSO_CLIENT_SECRET: 'sso-secret',
      KEKA_SSO_SCOPE: 'openid profile',
      KEKA_API_CLIENT_ID: 'api-id',
      KEKA_API_CLIENT_SECRET: 'api-secret',
      KEKA_API_KEY: 'api-key',
      KEKA_API_GRANT_TYPE: 'custom-grant',
    });
    const s = kekaSettings();
    expect(s.ssoClientId).toBe('sso-id');
    expect(s.ssoClientSecret).toBe('sso-secret');
    expect(s.ssoScope).toBe('openid profile');
    expect(s.apiClientId).toBe('api-id');
    expect(s.apiClientSecret).toBe('api-secret');
    expect(s.apiKey).toBe('api-key');
    expect(s.apiGrantType).toBe('custom-grant');
  });
});

describe('kekaSsoReady()', () => {
  it('is false with no company and no SSO client id configured', async () => {
    const { kekaSsoReady, kekaSettings } = await loadKeka({});
    expect(kekaSsoReady(kekaSettings())).toBe(false);
  });

  it('is false when the company is missing', async () => {
    const { kekaSsoReady, kekaSettings } = await loadKeka({ KEKA_SSO_CLIENT_ID: 'id' });
    expect(kekaSsoReady(kekaSettings())).toBe(false);
  });

  it('is false when the SSO client id is missing', async () => {
    const { kekaSsoReady, kekaSettings } = await loadKeka({ KEKA_COMPANY: 'acme' });
    expect(kekaSsoReady(kekaSettings())).toBe(false);
  });

  it('is true once both the company and SSO client id are configured', async () => {
    const { kekaSsoReady, kekaSettings } = await loadKeka(SSO_ENV);
    expect(kekaSsoReady(kekaSettings())).toBe(true);
  });
});

describe('kekaAuthorizeUrl()', () => {
  it('builds the Keka authorize URL with the authorization-code flow parameters', async () => {
    const { kekaAuthorizeUrl } = await loadKeka(SSO_ENV);
    const url = new URL(kekaAuthorizeUrl('state-123', 'nonce-456'));
    expect(url.origin + url.pathname).toBe('https://login.keka.com/connect/authorize');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('sso-client-id');
    expect(url.searchParams.get('redirect_uri')).toBe('https://api.example.com/api/auth/keka/callback');
    expect(url.searchParams.get('scope')).toBe('openid');
    expect(url.searchParams.get('state')).toBe('state-123');
    expect(url.searchParams.get('nonce')).toBe('nonce-456');
  });
});

describe('kekaVerifiedEmail()', () => {
  it('throws keka-not-configured when SSO is not ready', async () => {
    const { kekaVerifiedEmail, KekaSignInError } = await loadKeka({});
    await expect(kekaVerifiedEmail('some-code')).rejects.toThrow(KekaSignInError);
    await expect(kekaVerifiedEmail('some-code')).rejects.toMatchObject({ code: 'keka-not-configured' });
  });

  it('throws keka-failed for an empty authorization code, without calling Keka', async () => {
    const { kekaVerifiedEmail } = await loadKeka(SSO_ENV);
    await expect(kekaVerifiedEmail('')).rejects.toMatchObject({ code: 'keka-failed' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('exchanges the code for a token using a form POST with the configured client id/secret', async () => {
    const { kekaVerifiedEmail } = await loadKeka({ ...SSO_ENV, KEKA_SSO_CLIENT_SECRET: 'sso-secret' });
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'sso-access-token' }))
      .mockResolvedValueOnce(jsonResponse({ subdomain: 'acme', email: 'Person@Acme.test' }));

    const email = await kekaVerifiedEmail('auth-code-1');

    expect(email).toBe('person@acme.test');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [tokenUrl, tokenInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(tokenUrl).toBe('https://login.keka.com/connect/token');
    expect(tokenInit.method).toBe('POST');
    expect(tokenInit.headers).toMatchObject({ 'Content-Type': 'application/x-www-form-urlencoded' });
    const form = new URLSearchParams(tokenInit.body as string);
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe('auth-code-1');
    expect(form.get('client_id')).toBe('sso-client-id');
    expect(form.get('client_secret')).toBe('sso-secret');

    const [userinfoUrl, userinfoInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(userinfoUrl).toBe('https://login.keka.com/connect/userinfo');
    expect(userinfoInit.method).toBe('GET');
    expect((userinfoInit.headers as Record<string, string>).Authorization).toBe('Bearer sso-access-token');
  });

  it('omits client_secret from the token form when none is configured', async () => {
    const { kekaVerifiedEmail } = await loadKeka(SSO_ENV);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'tok' }))
      .mockResolvedValueOnce(jsonResponse({ subdomain: 'acme', email: 'a@acme.test' }));
    await kekaVerifiedEmail('code');
    const [, tokenInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const form = new URLSearchParams(tokenInit.body as string);
    expect(form.has('client_secret')).toBe(false);
  });

  it('throws keka-unreachable when the network request itself fails', async () => {
    const { kekaVerifiedEmail } = await loadKeka(SSO_ENV);
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'));
    await expect(kekaVerifiedEmail('code')).rejects.toMatchObject({ code: 'keka-unreachable' });
  });

  it('throws keka-unreachable when Keka responds with a non-OK status', async () => {
    const { kekaVerifiedEmail } = await loadKeka(SSO_ENV);
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'invalid_grant' }, 400));
    await expect(kekaVerifiedEmail('code')).rejects.toMatchObject({ code: 'keka-unreachable' });
  });

  it('throws keka-failed when the token response has no access_token', async () => {
    const { kekaVerifiedEmail } = await loadKeka(SSO_ENV);
    fetchMock.mockResolvedValueOnce(emptyResponse());
    await expect(kekaVerifiedEmail('code')).rejects.toMatchObject({ code: 'keka-failed' });
    expect(fetchMock).toHaveBeenCalledTimes(1); // never reaches /connect/userinfo
  });

  it('throws keka-failed when access_token is present but not a string', async () => {
    const { kekaVerifiedEmail } = await loadKeka(SSO_ENV);
    fetchMock.mockResolvedValueOnce(jsonResponse({ access_token: 12345 }));
    await expect(kekaVerifiedEmail('code')).rejects.toMatchObject({ code: 'keka-failed' });
  });

  it('throws keka-other-company when the userinfo subdomain does not match the configured company', async () => {
    const { kekaVerifiedEmail } = await loadKeka(SSO_ENV);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'tok' }))
      .mockResolvedValueOnce(jsonResponse({ subdomain: 'someone-else', email: 'a@acme.test' }));
    await expect(kekaVerifiedEmail('code')).rejects.toMatchObject({ code: 'keka-other-company' });
  });

  it('throws keka-failed when the verified email is not a valid-looking address', async () => {
    const { kekaVerifiedEmail } = await loadKeka(SSO_ENV);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'tok' }))
      .mockResolvedValueOnce(jsonResponse({ subdomain: 'acme', email: 'not-an-email' }));
    await expect(kekaVerifiedEmail('code')).rejects.toMatchObject({ code: 'keka-failed' });
  });

  it('throws keka-failed when userinfo has no email at all', async () => {
    const { kekaVerifiedEmail } = await loadKeka(SSO_ENV);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'tok' }))
      .mockResolvedValueOnce(jsonResponse({ subdomain: 'acme' }));
    await expect(kekaVerifiedEmail('code')).rejects.toMatchObject({ code: 'keka-failed' });
  });

  describe('when HRIS API credentials are also configured', () => {
    it('returns the email once the matching employee is found and marked Working (string status)', async () => {
      const { kekaVerifiedEmail } = await loadKeka(API_ENV);
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ access_token: 'sso-tok' })) // sso token
        .mockResolvedValueOnce(jsonResponse({ subdomain: 'acme', email: 'person@acme.test' })) // userinfo
        .mockResolvedValueOnce(jsonResponse({ access_token: 'api-tok', expires_in: 3600 })) // hris api token
        .mockResolvedValueOnce(jsonResponse({ data: [{ email: 'Person@Acme.test', employmentStatus: 'Working' }] })); // employees

      await expect(kekaVerifiedEmail('code')).resolves.toBe('person@acme.test');
      expect(fetchMock).toHaveBeenCalledTimes(4);
      const [employeesUrl, employeesInit] = fetchMock.mock.calls[3] as [string, RequestInit];
      expect(employeesUrl).toContain('/hris/employees?');
      expect(employeesUrl).toContain('searchKey=person%40acme.test');
      expect((employeesInit.headers as Record<string, string>).Authorization).toBe('Bearer api-tok');
    });

    it('treats employmentStatus 0 as Working too', async () => {
      const { kekaVerifiedEmail } = await loadKeka(API_ENV);
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ access_token: 'sso-tok' }))
        .mockResolvedValueOnce(jsonResponse({ subdomain: 'acme', email: 'person@acme.test' }))
        .mockResolvedValueOnce(jsonResponse({ access_token: 'api-tok' }))
        .mockResolvedValueOnce(jsonResponse({ data: [{ email: 'person@acme.test', employmentStatus: 0 }] }));
      await expect(kekaVerifiedEmail('code')).resolves.toBe('person@acme.test');
    });

    it('throws keka-inactive when the matching employee is not Working', async () => {
      const { kekaVerifiedEmail } = await loadKeka(API_ENV);
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ access_token: 'sso-tok' }))
        .mockResolvedValueOnce(jsonResponse({ subdomain: 'acme', email: 'person@acme.test' }))
        .mockResolvedValueOnce(jsonResponse({ access_token: 'api-tok' }))
        .mockResolvedValueOnce(jsonResponse({ data: [{ email: 'person@acme.test', employmentStatus: 'Terminated' }] }));
      await expect(kekaVerifiedEmail('code')).rejects.toMatchObject({ code: 'keka-inactive' });
    });

    it('throws keka-not-employee when no HRIS record matches the verified email', async () => {
      const { kekaVerifiedEmail } = await loadKeka(API_ENV);
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ access_token: 'sso-tok' }))
        .mockResolvedValueOnce(jsonResponse({ subdomain: 'acme', email: 'person@acme.test' }))
        .mockResolvedValueOnce(jsonResponse({ access_token: 'api-tok' }))
        .mockResolvedValueOnce(jsonResponse({ data: [{ email: 'someone-else@acme.test', employmentStatus: 'Working' }] }));
      await expect(kekaVerifiedEmail('code')).rejects.toMatchObject({ code: 'keka-not-employee' });
    });

    it('treats a non-array data field as no employees found', async () => {
      const { kekaVerifiedEmail } = await loadKeka(API_ENV);
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ access_token: 'sso-tok' }))
        .mockResolvedValueOnce(jsonResponse({ subdomain: 'acme', email: 'person@acme.test' }))
        .mockResolvedValueOnce(jsonResponse({ access_token: 'api-tok' }))
        .mockResolvedValueOnce(jsonResponse({ data: null }));
      await expect(kekaVerifiedEmail('code')).rejects.toMatchObject({ code: 'keka-not-employee' });
    });

    it('throws keka-unreachable when the HRIS API token request returns no access_token', async () => {
      const { kekaVerifiedEmail } = await loadKeka(API_ENV);
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ access_token: 'sso-tok' }))
        .mockResolvedValueOnce(jsonResponse({ subdomain: 'acme', email: 'person@acme.test' }))
        .mockResolvedValueOnce(emptyResponse());
      await expect(kekaVerifiedEmail('code')).rejects.toMatchObject({ code: 'keka-unreachable' });
    });

    it('caches the HRIS API token across sign-ins and only refetches once it is near expiry', async () => {
      vi.useFakeTimers();
      try {
        const { kekaVerifiedEmail } = await loadKeka(API_ENV);
        const ssoAndEmployeeResponses = () =>
          fetchMock
            .mockResolvedValueOnce(jsonResponse({ access_token: 'sso-tok' }))
            .mockResolvedValueOnce(jsonResponse({ subdomain: 'acme', email: 'person@acme.test' }));

        ssoAndEmployeeResponses()
          .mockResolvedValueOnce(jsonResponse({ access_token: 'api-tok-1', expires_in: 3600 }))
          .mockResolvedValueOnce(jsonResponse({ data: [{ email: 'person@acme.test', employmentStatus: 'Working' }] }));
        await kekaVerifiedEmail('code-1');
        expect(fetchMock).toHaveBeenCalledTimes(4);

        // Well within the cached token's lifetime: no new /connect/token call for the API token.
        ssoAndEmployeeResponses().mockResolvedValueOnce(jsonResponse({ data: [{ email: 'person@acme.test', employmentStatus: 'Working' }] }));
        await kekaVerifiedEmail('code-2');
        expect(fetchMock).toHaveBeenCalledTimes(4 + 3);

        // Advance past expiry (minus the 60s safety margin the implementation applies): must refetch.
        vi.setSystemTime(Date.now() + 3600 * 1000);
        ssoAndEmployeeResponses()
          .mockResolvedValueOnce(jsonResponse({ access_token: 'api-tok-2', expires_in: 3600 }))
          .mockResolvedValueOnce(jsonResponse({ data: [{ email: 'person@acme.test', employmentStatus: 'Working' }] }));
        await kekaVerifiedEmail('code-3');
        expect(fetchMock).toHaveBeenCalledTimes(4 + 3 + 4);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
