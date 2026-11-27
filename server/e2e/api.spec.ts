import { expect, request as apiRequest, test, type APIRequestContext } from '@playwright/test';

/**
 * Security-focused end-to-end suite.
 *
 * It talks to a real running API (default http://localhost:4000) backed by a real
 * Postgres + Redis, and provisions its own throw-away accounts through the public
 * registration + email-verification flow — no seeded or demo credentials are used.
 *
 * The suite drives the auth endpoints many times in a single run, so start the API
 * with E2E_DISABLE_THROTTLE=true to keep the rate limiter from masking auth logic:
 *
 *   $env:E2E_DISABLE_THROTTLE='true'
 *   npm run start:dev
 *   npm run test:e2e
 */

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:4000';
const PASSWORD = 'Str0ng-Pass-123!';
const NEW_PASSWORD = 'Ev3n-Str0nger-456!';

const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const accounts = {
  customer: `e2e.customer.${run}@example.com`,
  vendor: `e2e.vendor.${run}@example.com`,
  reset: `e2e.reset.${run}@example.com`,
  unverified: `e2e.unverified.${run}@example.com`,
};
const ghostEmail = `e2e.ghost.${run}@example.com`;

const registerPayload = (email: string, extra: Record<string, unknown> = {}) => ({
  name: 'E2E Tester',
  email,
  phone: '+91 90000 00000',
  city: 'Mumbai',
  password: PASSWORD,
  ...extra,
});

async function register(request: APIRequestContext, email: string, extra: Record<string, unknown> = {}) {
  return request.post('/api/auth/register', { data: registerPayload(email, extra) });
}

/** Registers, then consumes the emailed verification code (returned in non-production). */
async function registerAndVerify(request: APIRequestContext, email: string, extra: Record<string, unknown> = {}) {
  const created = await register(request, email, extra);
  expect(created.status(), `register ${email}`).toBe(201);
  const body = await created.json();
  const devCode: string | undefined = body?.data?.verification?.devCode;
  expect(devCode, 'verification code is exposed only outside production').toBeTruthy();

  const verified = await request.post('/api/auth/otp/verify', {
    data: { email, code: devCode, purpose: 'EMAIL_VERIFICATION' },
  });
  expect(verified.status(), `verify ${email}`).toBe(200);
}

function login(request: APIRequestContext, email: string, password = PASSWORD) {
  return request.post('/api/auth/login', { data: { email, password } });
}

test.describe('Servora authentication & authorization', () => {
  // Provisioning three verified accounts is slower than a single assertion, and
  // a Redis-less dev API adds a couple of seconds per notification fallback.
  test.describe.configure({ mode: 'serial', timeout: 90_000 });

  let api: APIRequestContext;
  let customerToken = '';
  let vendorToken = '';

  test.beforeAll(async () => {
    api = await apiRequest.newContext({
      baseURL: BASE_URL,
      extraHTTPHeaders: { Accept: 'application/json' },
    });

    await registerAndVerify(api, accounts.customer);
    await registerAndVerify(api, accounts.vendor, {
      role: 'VENDOR',
      businessName: `E2E Vendor ${run}`,
    });
    await registerAndVerify(api, accounts.reset);

    // Deliberately left unverified so sign-in can be blocked below.
    const pending = await register(api, accounts.unverified);
    expect(pending.status()).toBe(201);

    const customer = await login(api, accounts.customer);
    expect(customer.status()).toBe(200);
    customerToken = (await customer.json()).data.tokens.accessToken;
    expect(customerToken).toBeTruthy();

    const vendor = await login(api, accounts.vendor);
    expect(vendor.status()).toBe(200);
    vendorToken = (await vendor.json()).data.tokens.accessToken;
    expect(vendorToken).toBeTruthy();
  });

  test.afterAll(async () => {
    await api?.dispose();
  });

  // ---------------------------------------------------------------------------
  // 1. Credential checks
  // ---------------------------------------------------------------------------

  test('rejects random credentials', async () => {
    const response = await api.post('/api/auth/login', {
      data: { email: `nobody.${run}@example.com`, password: 'definitely-not-the-password' },
    });
    expect(response.status()).toBe(401);
    expect((await response.json()).success).toBe(false);
    expect(response.headers()['set-cookie']).toBeUndefined();
  });

  test('rejects an unregistered email without revealing it exists', async () => {
    const response = await login(api, ghostEmail);
    expect(response.status()).toBe(401);
    const body = await response.json();
    // Same generic message as a wrong password: no account enumeration.
    expect(body.error.message).toBe('Incorrect email or password.');
  });

  test('never creates an account because an email was typed on the login page', async () => {
    const first = await login(api, ghostEmail);
    expect(first.status()).toBe(401);
    // A second attempt still fails: the login route never provisions accounts.
    const second = await login(api, ghostEmail);
    expect(second.status()).toBe(401);
    expect(second.headers()['set-cookie']).toBeUndefined();
  });

  test('blocks sign-in until the email address is verified', async () => {
    const response = await login(api, accounts.unverified);
    expect(response.status()).toBe(403);
    const body = await response.json();
    expect(String(body.error.message)).toMatch(/verify your email/i);
  });

  test('rejects duplicate registrations for the same email', async () => {
    const response = await register(api, accounts.customer);
    expect(response.status()).toBe(409);
  });

  test('public registration cannot create an Admin account', async () => {
    for (const role of ['ADMIN', 'admin']) {
      const response = await register(api, `e2e.admin.${role.toLowerCase()}.${run}@example.com`, { role });
      expect(response.status(), `role=${role} must be rejected`).toBe(400);
    }
  });

  // ---------------------------------------------------------------------------
  // 4. Backend-enforced RBAC (not UI-only)
  // ---------------------------------------------------------------------------

  test('rejects unauthenticated access to protected APIs', async () => {
    for (const path of ['/api/vendor/dashboard', '/api/admin/dashboard', '/api/bookings']) {
      const response = await api.get(path);
      expect(response.status(), path).toBe(401);
    }
  });

  test('rejects invalid or tampered access tokens', async () => {
    const response = await api.get('/api/auth/me', {
      headers: { Authorization: 'Bearer not-a-real-token' },
    });
    expect(response.status()).toBe(401);
  });

  test('rejects invalid refresh tokens', async () => {
    const response = await api.post('/api/auth/refresh', { data: { refreshToken: 'deadbeef'.repeat(8) } });
    expect(response.status()).toBe(401);
  });

  test('a customer cannot call vendor APIs', async () => {
    const response = await api.get('/api/vendor/dashboard', {
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    expect(response.status()).toBe(403);
  });

  test('a customer cannot call admin APIs', async () => {
    const response = await api.get('/api/admin/dashboard', {
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    expect(response.status()).toBe(403);
  });

  test('a vendor cannot call admin APIs', async () => {
    const response = await api.get('/api/admin/dashboard', {
      headers: { Authorization: `Bearer ${vendorToken}` },
    });
    expect(response.status()).toBe(403);
  });

  test('backend enforces roles for direct API calls (vendor cannot create bookings)', async () => {
    const response = await api.post('/api/bookings', {
      headers: { Authorization: `Bearer ${vendorToken}` },
      data: {},
    });
    expect(response.status()).toBe(403);
  });

  // ---------------------------------------------------------------------------
  // 3. Google OAuth
  // ---------------------------------------------------------------------------

  test('Google sign-in rejects an invalid ID token', async () => {
    const response = await api.post('/api/auth/google', {
      data: { credential: 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJmYWtlIn0.' },
    });
    // 503 when Google is not configured in this environment; 400/401/403 when it is.
    expect([400, 401, 403, 503]).toContain(response.status());
    expect(response.headers()['set-cookie']).toBeUndefined();
  });

  test('Google sign-in never issues a session or default identity for bad tokens', async () => {
    const response = await api.post('/api/auth/google', { data: { credential: 'not-a-jwt' } });
    expect(response.ok()).toBeFalsy();
    const text = await response.text();
    expect(text).not.toContain('accessToken');
    expect(response.headers()['set-cookie']).toBeUndefined();
  });

  test('Google redirect flow uses state, nonce and PKCE (or is explicitly unavailable)', async () => {
    const response = await api.get('/api/auth/google/start');
    if (response.status() === 503) return; // Google not configured here
    expect(response.status()).toBe(200);
    const { data } = await response.json();
    expect(data.url).toContain('accounts.google.com');
    expect(data.url).toContain('code_challenge_method=S256');
    expect(data.url).toContain('nonce=');
    expect(data.state).toBeTruthy();
  });

  // ---------------------------------------------------------------------------
  // 5/6. Sessions & password reset
  // ---------------------------------------------------------------------------

  test('an existing verified user can sign in and read their profile', async () => {
    const response = await login(api, accounts.customer);
    expect(response.status()).toBe(200);
    const { data } = await response.json();
    expect(data.user.email).toBe(accounts.customer);
    expect(data.user.role).toBe('customer');
    expect(data.user.emailVerified).toBe(true);
    // The refresh token is cookie-only; it must never appear in the JSON body.
    expect(data.tokens.refreshToken).toBeUndefined();
    expect(JSON.stringify(data)).not.toContain('passwordHash');

    const me = await api.get('/api/auth/me', {
      headers: { Authorization: `Bearer ${data.tokens.accessToken}` },
    });
    expect(me.status()).toBe(200);
    const profile = await me.json();
    expect(profile.data.role).toBe('customer');
    expect(profile.data.email).toBe(accounts.customer);
  });

  test('refresh rotates the token and rejects the previous one', async () => {
    const session = await apiRequest.newContext({
      baseURL: BASE_URL,
      extraHTTPHeaders: { Accept: 'application/json' },
    });
    try {
      const signIn = await session.post('/api/auth/login', {
        data: { email: accounts.customer, password: PASSWORD },
      });
      expect(signIn.status()).toBe(200);

      const before = (await session.cookies()).find((cookie) => cookie.name === 'servora_rt');
      expect(before, 'refresh token is delivered as an httpOnly cookie').toBeTruthy();

      const rotated = await session.post('/api/auth/refresh');
      expect(rotated.status()).toBe(200);
      const after = (await session.cookies()).find((cookie) => cookie.name === 'servora_rt');
      expect(after?.value && after.value !== before!.value).toBeTruthy();

      // The rotated-out token must no longer work.
      const replay = await session.post('/api/auth/refresh', {
        data: { refreshToken: before!.value },
      });
      expect(replay.status()).toBe(401);
    } finally {
      await session.dispose();
    }
  });

  test('logout revokes the session', async () => {
    const session = await apiRequest.newContext({
      baseURL: BASE_URL,
      extraHTTPHeaders: { Accept: 'application/json' },
    });
    try {
      const signIn = await session.post('/api/auth/login', {
        data: { email: accounts.customer, password: PASSWORD },
      });
      expect(signIn.status()).toBe(200);

      const cookie = (await session.cookies()).find((entry) => entry.name === 'servora_rt');
      expect(cookie).toBeTruthy();

      const out = await session.post('/api/auth/logout');
      expect(out.status()).toBe(200);
      expect((await out.json()).data.loggedOut).toBe(true);

      // Replaying the revoked token — even via the body — must fail.
      const replay = await session.post('/api/auth/refresh', {
        data: { refreshToken: cookie!.value },
      });
      expect(replay.status()).toBe(401);
    } finally {
      await session.dispose();
    }
  });

  test('reset tokens are short-lived and single-use', async () => {
    const requested = await api.post('/api/auth/otp/request', {
      data: { email: accounts.reset, purpose: 'PASSWORD_RESET' },
    });
    expect(requested.status()).toBe(200);
    const devCode: string | undefined = (await requested.json()).data?.devCode;
    expect(devCode).toBeTruthy();

    const verified = await api.post('/api/auth/otp/verify', {
      data: { email: accounts.reset, code: devCode, purpose: 'PASSWORD_RESET' },
    });
    expect(verified.status()).toBe(200);
    const verifiedBody = await verified.json();
    const resetToken: string = verifiedBody.data.resetToken;
    expect(resetToken).toBeTruthy();
    // Persisted single-use token with a 15-minute lifetime.
    expect(verifiedBody.data.expiresInSeconds).toBeGreaterThan(0);
    expect(verifiedBody.data.expiresInSeconds).toBeLessThanOrEqual(900);

    const first = await api.post('/api/auth/reset-password', {
      data: { email: accounts.reset, token: resetToken, password: NEW_PASSWORD },
    });
    expect(first.status()).toBe(200);

    // Replaying the consumed token is rejected.
    const replay = await api.post('/api/auth/reset-password', {
      data: { email: accounts.reset, token: resetToken, password: PASSWORD },
    });
    expect(replay.status()).toBe(400);

    // The new password works; the old one no longer does.
    const withNew = await login(api, accounts.reset, NEW_PASSWORD);
    expect(withNew.status()).toBe(200);
    const withOld = await login(api, accounts.reset, PASSWORD);
    expect(withOld.status()).toBe(401);
  });

  // ---------------------------------------------------------------------------
  // Public catalogue / health smoke checks
  // ---------------------------------------------------------------------------

  test('health endpoint reports status', async () => {
    const response = await api.get('/health');
    expect(response.ok()).toBeTruthy();
    const body = await response.json();
    expect(body.data.status).toMatch(/ok|degraded/);
  });

  test('serves categories from the catalogue without authentication', async () => {
    const response = await api.get('/api/categories');
    expect(response.ok()).toBeTruthy();
    const body = await response.json();
    const categories = body.data ?? body;
    expect(Array.isArray(categories)).toBe(true);
  });
});
