/**
 * Final release, admin panel: who may do what (least privilege, checked on the server for every
 * request), two-factor sign-in required for staff, the password again for critical actions,
 * reversible suspension, maintenance mode and flags, tickets, and the audit trail.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { base32Decode, hotp, totpStep } from '../src/security/totp.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, jsonPost, register, signInWithTotp, startStack, waitLive } from './e2e-support.ts';

const ADMIN = 'chief.admin@example.com';
let bybit: FakeBybitServer;
let stack: Stack;
/** The admin's seed, kept from the moment it was switched on (what the authenticator app holds). */
let adminSeed = '';

before(async () => {
  bybit = new FakeBybitServer({ deltaIntervalMs: 100 });
  stack = await startStack(await bybit.start(), { ADMIN_EMAILS: ` ${ADMIN.toUpperCase()} , nobody@example.com` });
  await waitLive(stack);
});
after(async () => {
  await stack.app.stop();
  await bybit.stop();
});

const req = (method: string, path: string, user: TestUser, body?: unknown) => http(stack, path, { method, headers: { ...user.auth, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

/** Switches two-factor sign-in on with the code of the previous 30 s step; returns the seed. */
async function withMfa(user: TestUser): Promise<string> {
  const setup = await http(stack, '/v1/me/mfa/setup', jsonPost({ password: user.password }, user.auth));
  const secret = setup.body.data.secret as string;
  const res = await http(stack, '/v1/me/mfa/enable', jsonPost({ code: hotp(base32Decode(secret), totpStep(Date.now()) - 1) }, user.auth));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return secret;
}

describe('Admin panel: access', () => {
  let admin: TestUser;
  let plain: TestUser;
  before(async () => {
    admin = await register(stack, { email: ADMIN });
    plain = await register(stack);
  });

  it('ADMIN_EMAILS gives the admin role on registration (case and spaces ignored); /v1/me shows roles', async () => {
    assert.deepEqual((await http(stack, '/v1/me', { headers: admin.auth })).body.data.roles, ['admin']);
    assert.deepEqual((await http(stack, '/v1/me', { headers: plain.auth })).body.data.roles, []);
  });

  it('a user without a role sees no admin panel at all (404, logged); without a session — 401', async () => {
    for (const path of ['/v1/admin/me', '/v1/admin/overview', '/v1/admin/users', '/v1/admin/flags', '/v1/admin/tickets', '/v1/admin/security-events']) {
      assert.equal((await req('GET', path, plain)).status, 404, path);
      assert.equal((await http(stack, path)).status, 401, path);
    }
    const denied = stack.app.db.all<{ details: string }>("SELECT details FROM audit_log WHERE event = 'admin.access_denied' AND user_id = ?", plain.userId);
    assert.ok(denied.length >= 6 && denied.every((d) => /"reason":"no_role"/.test(d.details)));
  });

  it('even an admin is refused until two-factor sign-in is on', async () => {
    const res = await req('GET', '/v1/admin/overview', admin);
    assert.deepEqual([res.status, res.body.error.code], [403, 'MFA_SETUP_REQUIRED']);
    adminSeed = await withMfa(admin);
    const denied = await req('GET', '/v1/admin/me', admin);
    assert.deepEqual([denied.status, denied.body.error.details.reason], [403, 'STRONG_AUTH_REQUIRED']);
    admin = await signInWithTotp(stack, admin, adminSeed);
    const ok = await req('GET', '/v1/admin/me', admin);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.data.roles, ['admin']);
    assert.ok(ok.body.data.permissions.includes('roles.manage'));
  });

  it('overview has real counts of this server', async () => {
    const o = (await req('GET', '/v1/admin/overview', admin)).body.data;
    assert.equal(o.users.total, Number(stack.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')?.n));
    assert.equal(o.users.withMfa, 1);
    assert.deepEqual(o.markets, [{ symbol: 'BTCUSDT', status: 'live' }]);
    assert.ok(o.flags.some((f: { key: string; enabled: boolean }) => f.key === 'maintenance' && f.enabled === false));
  });
});

describe('Admin panel: roles and least privilege', () => {
  let admin: TestUser;
  let agent: TestUser;
  let customer: TestUser;
  it('roles change only with the password; a support agent reads tickets and masked e-mails, nothing more', async () => {
    // The admin from the first suite signs in with the second factor.
    const login = await http(stack, '/v1/auth/login', jsonPost({ email: ADMIN, password: 'test-pass-1' }));
    assert.equal(login.body.error.code, 'MFA_REQUIRED');
    const done = await http(stack, '/v1/auth/mfa', jsonPost({ challenge: login.body.error.details.challenge, code: hotp(base32Decode(adminSeed), totpStep(Date.now()) + 1) }));
    assert.equal(done.status, 200, JSON.stringify(done.body));
    admin = { email: ADMIN, password: 'test-pass-1', token: done.body.data.session.token, userId: done.body.data.user.id, auth: { authorization: `Bearer ${done.body.data.session.token}` } };

    agent = await register(stack);
    customer = await register(stack);
    await http(stack, '/v1/support/tickets', jsonPost({ subject: 'Не приходит код', message: 'Не приходит код подтверждения на почту' }, customer.auth));

    assert.equal((await req('PATCH', `/v1/admin/users/${agent.userId}/roles`, admin, { roles: ['support'], password: 'wrong-pass-9' })).status, 401);
    const set = await req('PATCH', `/v1/admin/users/${agent.userId}/roles`, admin, { roles: ['support'], password: admin.password });
    assert.deepEqual([set.status, set.body.data.roles], [200, ['support']]);
    agent = await signInWithTotp(stack, agent, await withMfa(agent));

    const tickets = await req('GET', '/v1/admin/tickets', agent);
    assert.equal(tickets.status, 200);
    const ticket = tickets.body.data.items.find((t: { userId: string }) => t.userId === customer.userId);
    assert.ok(ticket !== undefined);
    assert.match(ticket.email, /^us…@example\.com$/, 'support sees a masked e-mail');
    assert.equal((await req('PATCH', `/v1/admin/tickets/${ticket.id}`, agent, { progress: 'in_progress', priority: 'urgent' })).status, 200);
    assert.deepEqual({ ...stack.app.db.get<{ progress: string; priority: string }>('SELECT progress, priority FROM support_tickets WHERE id = ?', ticket.id) }, { progress: 'in_progress', priority: 'urgent' });
    const reply = 'Проверьте папку со спамом и запросите новый код.';
    const ticketRoute = `/v1/admin/tickets/${ticket.id}`;
    assert.equal((await req('PATCH', ticketRoute, customer, { reply })).status, 404);
    assert.equal((await req('PATCH', ticketRoute, agent, { reply })).status, 200);
    assert.equal((await req('PATCH', ticketRoute, agent, { reply: 'Заменённый ответ' })).status, 409);
    const ownerTickets = await req('GET', '/v1/support/tickets', customer);
    assert.equal(ownerTickets.body.data.tickets.find((t: { id: string }) => t.id === ticket.id).staffReply, reply);
    const otherTickets = await req('GET', '/v1/support/tickets', agent);
    assert.ok(otherTickets.body.data.tickets.every((t: { id: string }) => t.id !== ticket.id));
    const users = (await req('GET', `/v1/admin/users?q=${encodeURIComponent(customer.email.slice(0, 6))}`, agent)).body.data.items;
    assert.ok(users.every((u: { email: string }) => u.email.includes('…')));

    // What support may NOT do — refused on the server, whatever the app shows.
    for (const [method, path, body] of [
      ['PATCH', `/v1/admin/users/${customer.userId}/roles`, { roles: ['admin'], password: agent.password }],
      ['POST', `/v1/admin/users/${customer.userId}/suspend`, { password: agent.password, reason: 'x' }],
      ['POST', `/v1/admin/users/${customer.userId}/sessions/revoke`, { password: agent.password }],
      ['PATCH', '/v1/admin/flags/maintenance', { enabled: true, password: agent.password }],
      ['GET', '/v1/admin/security-events', undefined],
    ] as const) {
      const res = await req(method, path, agent, body);
      assert.deepEqual([res.status, res.body.error.code], [403, 'FORBIDDEN'], `${method} ${path}`);
    }
    // A support agent can not make themselves admin either.
    assert.equal((await req('PATCH', `/v1/admin/users/${agent.userId}/roles`, agent, { roles: ['admin'], password: agent.password })).status, 403);
  });

  it('suspension is reversible: no sign-in, sessions end, data stays; restore brings sign-in back', async () => {
    const before = await http(stack, '/v1/demo/account', { headers: customer.auth });
    assert.equal(before.status, 200);
    assert.equal((await req('POST', `/v1/admin/users/${customer.userId}/suspend`, admin, { password: admin.password, reason: 'test of suspension' })).status, 200);
    assert.equal((await http(stack, '/v1/demo/account', { headers: customer.auth })).status, 401, 'the session ended');
    const login = await http(stack, '/v1/auth/login', jsonPost({ email: customer.email, password: customer.password }));
    assert.deepEqual([login.status, login.body.error.code], [403, 'ACCOUNT_SUSPENDED']);
    assert.equal(stack.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM demo_balances WHERE user_id = ?', customer.userId)?.n !== 0, true, 'the data stays');
    assert.equal((await req('POST', `/v1/admin/users/${customer.userId}/restore`, admin, { password: admin.password })).status, 200);
    assert.equal((await http(stack, '/v1/auth/login', jsonPost({ email: customer.email, password: customer.password }))).status, 200);
    // Self-protection and the last administrator.
    assert.equal((await req('POST', `/v1/admin/users/${admin.userId}/suspend`, admin, { password: admin.password, reason: 'x' })).status, 409);
    assert.equal((await req('PATCH', `/v1/admin/users/${admin.userId}/roles`, admin, { roles: [], password: admin.password })).status, 409);
  });

  it('maintenance mode: new orders, resets and registrations wait; reading and cancelling work; it is announced', async () => {
    const trader = await register(stack);
    const lim = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'adm-lim-0001', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', quantity: '0.001', limitPrice: '55000' }, trader.auth));
    assert.equal(lim.status, 201);
    assert.equal((await req('PATCH', '/v1/admin/flags/maintenance', admin, { enabled: true, password: admin.password })).status, 200);
    assert.equal((await http(stack, '/v1/config')).body.data.features.maintenance, true);
    const order = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'adm-buy-0001', symbol: 'BTCUSDT', side: 'BUY', quantity: '0.001' }, trader.auth));
    assert.deepEqual([order.status, order.body.error.code], [503, 'MAINTENANCE']);
    assert.equal((await http(stack, '/v1/demo/account/reset', { method: 'POST', headers: trader.auth })).status, 503);
    assert.equal((await http(stack, '/v1/auth/register', jsonPost({ email: `m${Date.now()}@example.com`, password: 'test-pass-1' }))).status, 503);
    assert.equal((await http(stack, '/v1/demo/account', { headers: trader.auth })).status, 200);
    assert.equal((await http(stack, `/v1/demo/orders/${lim.body.data.order.orderId}/cancel`, { method: 'POST', headers: trader.auth })).status, 200, 'cancelling works');
    assert.equal((await req('PATCH', '/v1/admin/flags/maintenance', admin, { enabled: false, password: admin.password })).status, 200);
    assert.equal((await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'adm-buy-0001', symbol: 'BTCUSDT', side: 'BUY', quantity: '0.001' }, trader.auth))).status, 201);
    // Registration off on its own.
    await req('PATCH', '/v1/admin/flags/registration', admin, { enabled: false, password: admin.password });
    assert.equal((await http(stack, '/v1/auth/register', jsonPost({ email: `r${Date.now()}@example.com`, password: 'test-pass-1' }))).body.error.code, 'FEATURE_DISABLED');
    await req('PATCH', '/v1/admin/flags/registration', admin, { enabled: true, password: admin.password });
    // AI off: the server refuses to call the provider (not just a hidden button).
    const conv = await http(stack, '/v1/ai/conversations', jsonPost({ product: 'assistant' }, trader.auth));
    assert.equal(conv.status, 201);
    await req('PATCH', '/v1/admin/flags/ai', admin, { enabled: false, password: admin.password });
    const sent = await http(stack, `/v1/ai/conversations/${conv.body.data.conversation.id}/messages`, jsonPost({ text: 'Что такое спред?' }, trader.auth));
    assert.deepEqual([sent.status, sent.body.error.code], [403, 'FEATURE_DISABLED']);
    assert.equal((await http(stack, '/v1/config')).body.data.features.aiAssistant, false);
    await req('PATCH', '/v1/admin/flags/ai', admin, { enabled: true, password: admin.password });
    assert.equal((await req('PATCH', '/v1/admin/flags/unknown', admin, { enabled: true, password: admin.password })).status, 404);
  });

  it('every staff action is in the security trail, visible to the admin, with no passwords or e-mails', async () => {
    const res = await req('GET', '/v1/admin/security-events?limit=500', admin);
    assert.equal(res.status, 200);
    const events = new Set(res.body.data.items.map((e: { event: string }) => e.event));
    for (const e of ['admin.role_changed', 'admin.ticket_updated', 'admin.user_suspended', 'admin.user_restored', 'admin.flag_changed', 'admin.access_denied', 'auth.login_suspended']) assert.ok(events.has(e), e);
    const text = JSON.stringify(res.body.data.items);
    assert.ok(!text.includes('test-pass-1') && !text.includes('@example.com'), 'no secrets or e-mails');
    assert.ok((await req('GET', '/v1/admin/security-events?event=admin.flag_changed', admin)).body.data.items.every((e: { event: string }) => e.event === 'admin.flag_changed'));
  });

  it('ending all sessions of a user from the panel', async () => {
    const target = await register(stack);
    const res = await req('POST', `/v1/admin/users/${target.userId}/sessions/revoke`, admin, { password: admin.password });
    assert.deepEqual([res.status, res.body.data.ended], [200, 1]);
    assert.equal((await http(stack, '/v1/me', { headers: target.auth })).status, 401);
  });
});
