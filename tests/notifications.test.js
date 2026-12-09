import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerNotificationRoutes } from '../notifications.js';

const originalFetch = globalThis.fetch;
const originalApiKey = process.env.RESEND_API_KEY;
const originalFrom = process.env.WARWORLD_EMAIL_FROM;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalApiKey === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = originalApiKey;
  if (originalFrom === undefined) delete process.env.WARWORLD_EMAIL_FROM;
  else process.env.WARWORLD_EMAIL_FROM = originalFrom;
});

function createHarness({ user, account, apiKey = 'test-resend-key', from = 'WARWORLD <test@example.invalid>', sendOk = true }) {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set('GET ' + path, handlers); },
    post(path, ...handlers) { routes.set('POST ' + path, handlers); },
    put(path, ...handlers) { routes.set('PUT ' + path, handlers); }
  };
  const sent = [];
  let accountLookupCount = 0;
  process.env.RESEND_API_KEY = apiKey;
  process.env.WARWORLD_EMAIL_FROM = from;
  globalThis.fetch = async (url, options) => {
    sent.push({ url, options });
    return { ok: sendOk, status: sendOk ? 200 : 422, json: async () => ({ id: 're_test_123' }) };
  };
  const supabase = {
    auth: {
      admin: {
        async getUserById(id) {
          accountLookupCount++;
          assert.equal(id, user.id);
          return { data: { user: account }, error: null };
        }
      }
    }
  };
  const authenticatedUser = async () => user;
  const requireDeveloper = async () => null;
  const rateLimit = () => (_req, _res, next) => next?.();
  registerNotificationRoutes(app, supabase, authenticatedUser, requireDeveloper, rateLimit);
  const handlers = routes.get('POST /api/player/notifications/test-email');
  assert.ok(handlers, 'test-email endpoint must be registered');
  return { handler: handlers.at(-1), sent, get accountLookupCount() { return accountLookupCount; } };
}

function mockResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; }
  };
}

test('test-email endpoint sends only to the verified signed-in account', async () => {
  const user = { id: '11111111-1111-4111-8111-111111111111', email: 'player@example.com', email_confirmed_at: '2026-12-01T10:00:00Z' };
  const harness = createHarness({ user, account: user });
  const response = mockResponse();

  await harness.handler({ headers: { authorization: 'Bearer valid-session' }, body: { email: 'attacker@example.com' } }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body?.ok, true);
  assert.equal(response.headers['Cache-Control'], 'no-store');
  assert.equal(harness.accountLookupCount, 1);
  assert.equal(harness.sent.length, 1);
  assert.equal(harness.sent[0].url, 'https://api.resend.com/emails');
  const payload = JSON.parse(harness.sent[0].options.body);
  assert.deepEqual(payload.to, ['player@example.com']);
});

test('test-email endpoint rejects unverified accounts without sending email', async () => {
  const user = { id: '22222222-2222-4222-8222-222222222222', email: 'player@example.com', email_confirmed_at: null };
  const harness = createHarness({ user, account: user });
  const response = mockResponse();

  await harness.handler({ headers: {}, body: {} }, response);

  assert.equal(response.statusCode, 403);
  assert.equal(harness.sent.length, 0);
  assert.equal(harness.accountLookupCount, 0);
});

test('test-email endpoint rejects a mismatched account email', async () => {
  const user = { id: '33333333-3333-4333-8333-333333333333', email: 'player@example.com', email_confirmed_at: '2026-12-01T10:00:00Z' };
  const account = { ...user, email: 'other@example.com' };
  const harness = createHarness({ user, account });
  const response = mockResponse();

  await harness.handler({ headers: {}, body: {} }, response);

  assert.equal(response.statusCode, 404);
  assert.equal(harness.sent.length, 0);
});

test('test-email endpoint reports missing email configuration', async () => {
  const user = { id: '44444444-4444-4444-8444-444444444444', email: 'player@example.com', email_confirmed_at: '2026-12-01T10:00:00Z' };
  const harness = createHarness({ user, account: user, apiKey: '', from: '' });
  const response = mockResponse();

  await harness.handler({ headers: {}, body: {} }, response);

  assert.equal(response.statusCode, 503);
  assert.equal(harness.sent.length, 0);
});

test('test-email endpoint reports provider failures without claiming success', async () => {
  const user = { id: '55555555-5555-4555-8555-555555555555', email: 'player@example.com', email_confirmed_at: '2026-12-01T10:00:00Z' };
  const harness = createHarness({ user, account: user, sendOk: false });
  const response = mockResponse();
  const originalError = console.error;
  console.error = () => {};
  try {
    await harness.handler({ headers: {}, body: {} }, response);
  } finally {
    console.error = originalError;
  }

  assert.equal(response.statusCode, 502);
  assert.notEqual(response.body?.ok, true);
});
