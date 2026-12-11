import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from './app.ts';
import { openStore } from './store.ts';

const password = 'test-only-password-at-least-24-characters';
const basic = `Basic ${Buffer.from(`fox:${password}`).toString('base64')}`;

test('one Basic sign-in remembers the device, and the cookie alone cannot write cross-origin or outlive sign-out', async () => {
  const store = openStore(':memory:');
  try {
    const app = createApp(store, password);
    assert.equal((await app.request('/api/v1/workspace')).status, 401);

    const api = await app.request('/api/v1/workspace', { headers: { authorization: basic } });
    assert.equal(api.headers.get('set-cookie'), null, 'scripted Basic calls do not mint device sessions');

    const signIn = await app.request('/', { headers: { authorization: basic, 'sec-fetch-dest': 'document' } });
    const setCookie = signIn.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /^__Host-fox_session=[\w-]{43};/);
    for (const flag of [/HttpOnly/, /Secure/, /SameSite=Strict/, /Path=\//, /Max-Age=15552000/]) assert.match(setCookie, flag);
    const cookie = setCookie.split(';')[0];

    assert.equal((await app.request('/api/v1/workspace', { headers: { cookie } })).status, 200);
    const write = (origin?: string) => app.request('/api/v1/integrations/todoist/sync', {
      method: 'POST', headers: { cookie, host: 'focus.example', ...(origin ? { origin } : {}) },
    });
    assert.equal((await write()).status, 403);
    assert.equal((await write('https://evil.example')).status, 403);
    assert.equal((await write('https://focus.example')).status, 404, 'a same-origin cookie write reaches the route');

    const rotated = createApp(store, 'a-different-password-at-least-24-chars');
    assert.equal((await rotated.request('/api/v1/workspace', { headers: { cookie } })).status, 401, 'a new password ends remembered devices');

    const logout = await app.request('/api/v1/session/logout', { method: 'POST', headers: { cookie, host: 'focus.example', origin: 'https://focus.example' } });
    assert.equal(logout.status, 204);
    assert.equal((await app.request('/api/v1/workspace', { headers: { cookie } })).status, 401);
  } finally { store.close(); }
});
