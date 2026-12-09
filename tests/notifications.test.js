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

function createHarness({
  user,
  emailNews = true,
  preferenceError = null,
  apiKey = 'test-resend-key',
  from = 'WARWORLD <test@example.invalid>',
  sendOk = true
}) {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set('GET ' + path, handlers); },
    post(path, ...handlers) { routes.set('POST ' + path, handlers); },
    put(path, ...handlers) { routes.set('PUT ' + path, handlers); }
  };
  const sent = [];
  const rateLimits = [];
  process.env.RESEND_API_KEY = apiKey;
  process.env.WARWORLD_EMAIL_FROM = from;

  globalThis.fetch = async (url, options) => {
    sent.push({ url, options });
    return {
      ok: sendOk,
      status: sendOk ? 200 : 422,
      json: async () => ({ id: 're_test_123', message: sendOk ? 'ok' : 'provider_rejected' })
    };
  };

  const supabase = {
    from(table) {
      assert.equal(table, 'ww_notification_preferences');
      return {
        select() { return this; },
        eq(column, value) {
          assert.equal(column, 'user_id');
          assert.equal(value, user.id);
          return this;
        },
        async maybeSingle() {
          return {
            data: emailNews === null ? null : { email_news: emailNews },
            error: preferenceError
          };
        }
      };
    }
  };

  const authenticatedUser = async () => user;
  const requireDeveloper = async () => null;
  const rateLimit = config => {
    rateLimits.push(config);
    return (_req, _res, next) => next?.();
  };

  registerNotificationRoutes(app, supabase, authenticatedUser, requireDeveloper, rateLimit);
  const handlers = routes.get('POST /api/player/notification-email-test');
  assert.ok(handlers, 'the single opt-in test-email endpoint must be registered');

  return {
    handler: handlers.at(-1),
    sent,
    rateLimits,
    async invoke(body = {}) {
      const req = { headers: { authorization: 'Bearer valid-session' }, body };
      const res = mockResponse();
      await handlers.at(-1)(req, res);
      return res;
    }
  };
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

test('opt-in test-email endpoint sends only to the verified signed-in account', async () => {
  const user = {
    id: '11111111-1111-4111-8111-111111111111',
    email: 'player@example.com',
    email_confirmed_at: '2026-12-01T10:00:00Z'
  };
  const harness = createHarness({ user, emailNews: true });
  const response = await harness.invoke({ email: 'attacker@example.com' });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body?.ok, true);
  assert.equal(response.headers['Cache-Control'], 'no-store');
  assert.equal(harness.sent.length, 1);
  assert.equal(harness.sent[0].url, 'https://api.resend.com/emails');
  const payload = JSON.parse(harness.sent[0].options.body);
  assert.deepEqual(payload.to, ['player@example.com']);
  assert.ok(harness.rateLimits.some(x => x.windowMs === 60 * 60 * 1000 && x.max === 3));
});

test('opt-in test-email endpoint rejects an account that has not confirmed its email', async () => {
  const user = {
    id: '22222222-2222-4222-8222-222222222222',
    email: 'player@example.com',
    email_confirmed_at: null
  };
  const harness = createHarness({ user, emailNews: true });
  const response = await harness.invoke();

  assert.equal(response.statusCode, 403);
  assert.equal(harness.sent.length, 0);
});

test('opt-in test-email endpoint rejects players who have disabled email news', async () => {
  const user = {
    id: '33333333-3333-4333-8333-333333333333',
    email: 'player@example.com',
    email_confirmed_at: '2026-12-01T10:00:00Z'
  };
  const harness = createHarness({ user, emailNews: false });
  const response = await harness.invoke();

  assert.equal(response.statusCode, 409);
  assert.equal(harness.sent.length, 0);
});

test('opt-in test-email endpoint reports missing email configuration', async () => {
  const user = {
    id: '44444444-4444-4444-8444-444444444444',
    email: 'player@example.com',
    email_confirmed_at: '2026-12-01T10:00:00Z'
  };
  const harness = createHarness({ user, emailNews: true, apiKey: '', from: '' });
  const response = await harness.invoke();

  assert.equal(response.statusCode, 503);
  assert.equal(harness.sent.length, 0);
});

test('opt-in test-email endpoint reports provider failures without claiming success', async () => {
  const user = {
    id: '55555555-5555-4555-8555-555555555555',
    email: 'player@example.com',
    email_confirmed_at: '2026-12-01T10:00:00Z'
  };
  const harness = createHarness({ user, emailNews: true, sendOk: false });
  const originalError = console.error;
  console.error = () => {};
  let response;
  try {
    response = await harness.invoke();
  } finally {
    console.error = originalError;
  }

  assert.equal(response.statusCode, 502);
  assert.notEqual(response.body?.ok, true);
});

test('opt-in test-email endpoint reports preference database failures', async () => {
  const user = {
    id: '66666666-6666-4666-8666-666666666666',
    email: 'player@example.com',
    email_confirmed_at: '2026-12-01T10:00:00Z'
  };
  const harness = createHarness({ user, preferenceError: new Error('database unavailable') });
  const originalError = console.error;
  console.error = () => {};
  let response;
  try {
    response = await harness.invoke();
  } finally {
    console.error = originalError;
  }

  assert.equal(response.statusCode, 500);
  assert.equal(harness.sent.length, 0);
});
