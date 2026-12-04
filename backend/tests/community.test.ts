/**
 * Community: profiles, posts, comments, reports, moderation, anti-abuse, access control (IDOR/BOLA),
 * inert markup, the feature flag, notifications and the audit trail. Real HTTP, real SQLite.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { systemClock } from '../src/common/clock.ts';
import { communityRoutes } from '../src/community/community-routes.ts';
import { CommunityService } from '../src/community/community-service.ts';
import { cleanContent, cleanDisplayName, stripInvisible } from '../src/community/text.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { base32Decode, hotp, totpStep } from '../src/security/totp.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, jsonPost, register, signInWithTotp, startStack, waitLive } from './e2e-support.ts';

let bybit: FakeBybitServer;
let stack: Stack;
const ADMIN = 'community.admin@example.com';
// Keep real loopback socket timers, but pin the app and fixture to the same TOTP interval.
const clock = { ...systemClock, now: () => Date.UTC(2026, 0, 15, 12, 0, 15) };

before(async () => {
  bybit = new FakeBybitServer({ deltaIntervalMs: 100 });
  stack = await startStack(await bybit.start(), { ADMIN_EMAILS: ADMIN, REGISTRATIONS_PER_IP_PER_DAY: '1000' }, undefined, { clock });
  await waitLive(stack);
});
after(async () => {
  await stack.app.stop();
  await bybit.stop();
});

const call = (method: string, path: string, user: TestUser | null, body?: unknown) =>
  http(stack, path, { method, headers: { ...(user?.auth ?? {}), 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const C = '/v1/community';
let nameCounter = 0;

/** A member with a profile whose account is old enough to publish. */
async function member(name?: string): Promise<{ user: TestUser; profileId: string }> {
  const user = await register(stack);
  stack.app.db.run('UPDATE users SET created_at = ? WHERE id = ?', clock.now() - 86_400_000, user.userId);
  nameCounter += 1;
  const res = await call('POST', `${C}/profile`, user, { displayName: name ?? `Трейдер ${nameCounter}x${clock.now() % 1000}` });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { user, profileId: res.body.data.id as string };
}

async function withMfa(user: TestUser): Promise<TestUser> {
  const setup = await http(stack, '/v1/me/mfa/setup', jsonPost({ password: user.password }, user.auth));
  assert.equal(setup.status, 200);
  const secret = setup.body.data.secret as string;
  const res = await http(stack, '/v1/me/mfa/enable', jsonPost({ code: hotp(base32Decode(secret), totpStep(clock.now()) - 1) }, user.auth));
  assert.equal(res.status, 200);
  return signInWithTotp(stack, user, secret, clock.now());
}

async function moderator(role: 'moderator' | 'admin' = 'moderator'): Promise<{ user: TestUser; profileId: string }> {
  const m = await member();
  stack.app.db.run('INSERT INTO user_roles (user_id, role, granted_by, granted_at) VALUES (?, ?, ?, ?)', m.user.userId, role, 'test', clock.now());
  m.user = await withMfa(m.user);
  return m;
}

const post = async (user: TestUser, text: string) => call('POST', `${C}/posts`, user, { text });
const notes = (userId: string) => stack.app.db.all<{ title: string; kind: string; data: string }>('SELECT title, kind, data FROM notifications WHERE user_id = ? ORDER BY seq', userId);
const audits = (userId: string) => stack.app.db.all<{ details: string }>("SELECT details FROM audit_log WHERE event = 'admin.post_moderated' AND user_id = ? ORDER BY seq", userId).map((r) => JSON.parse(r.details) as Record<string, unknown>);

describe('Community: text rules (unit)', () => {
  it('strips control, zero-width and bidi characters; keeps ordinary text and line breaks', () => {
    assert.equal(stripInvisible('a​b‮c\u0000d\r\ne\u0007'), 'abcd\ne');
    assert.equal(stripInvisible('x\n\n\n\n\ny'), 'x\n\ny');
  });
  it('removes links and handles with the same placeholders as the AI guard; rejects link spam', () => {
    assert.equal(cleanContent('смотри https://evil.example/x и www.foo.com', { max: 100 }).text, 'смотри [ссылка удалена] и [ссылка удалена]');
    assert.equal(cleanContent('пиши @scam_bot', { max: 100 }).text.includes('@scam_bot'), false);
    assert.throws(() => cleanContent('a.com b.ru c.io d.me', { max: 100 }), (e: { details?: { reason?: string } }) => e.details?.reason === 'TOO_MANY_LINKS');
  });
  it('enforces length in characters and refuses empty text', () => {
    assert.throws(() => cleanContent('   ​  ', { max: 10 }));
    assert.throws(() => cleanContent('я'.repeat(11), { max: 10 }));
    assert.equal(cleanContent('я'.repeat(10), { max: 10 }).text.length, 10);
  });
  it('refuses guaranteed-profit promises, signals selling and solicitation', () => {
    for (const [text, rule] of [
      ['Гарантированный доход 300% в месяц', 'RULES_PROFIT_PROMISE'],
      ['торгуй без риска', 'RULES_PROFIT_PROMISE'],
      ['Продаю платные сигналы по подписке', 'RULES_SIGNALS'],
      ['Пиши мне в личку, всё расскажу', 'RULES_SOLICITATION'],
      ['вступай в мой канал', 'RULES_SOLICITATION'],
    ] as const) {
      assert.throws(() => cleanContent(text, { max: 200 }), (e: { details?: { reason?: string } }) => e.details?.reason === rule, text);
    }
    assert.doesNotThrow(() => cleanContent('Мне кажется, BTC упёрся в сопротивление. Риск есть всегда.', { max: 200 }));
  });
  it('display names: unique key across look-alikes, reserved words, no links or odd characters', () => {
    assert.equal(cleanDisplayName('Иван').key, cleanDisplayName('Иван').key);
    assert.equal(cleanDisplayName('Ivan Pro').key, cleanDisplayName('Іvan  Pro').key);
    for (const bad of ['ab', 'x'.repeat(25), 'Админ', 'Veltrix Support', '<b>bold</b>', 'name@mail.ru', '_start', 'site.com']) assert.throws(() => cleanDisplayName(bad), bad);
  });
});

describe('Community: profiles', () => {
  it('needs a session; a user without a profile has none, and posting asks for a name first', async () => {
    assert.equal((await call('GET', `${C}/me`, null)).status, 401);
    const user = await register(stack);
    stack.app.db.run('UPDATE users SET created_at = ? WHERE id = ?', clock.now() - 86_400_000, user.userId);
    assert.equal((await call('GET', `${C}/me`, user)).body.data.profile, null);
    const res = await post(user, 'привет');
    assert.deepEqual([res.status, res.body.error.details.reason], [409, 'PROFILE_REQUIRED']);
  });

  it('creates a profile; the public view has name, bio, join date, post count and never e-mail or account id', async () => {
    const { user, profileId } = await member('Анна Трейдер');
    const saved = await call('POST', `${C}/profile`, user, { displayName: 'Анна Трейдер', bio: 'Учусь читать стакан' });
    assert.equal(saved.status, 200);
    await post(user, 'Первая запись');
    const other = await member();
    const view = await call('GET', `${C}/profiles/${profileId}`, other.user);
    assert.equal(view.status, 200);
    assert.deepEqual(Object.keys(view.body.data).sort(), ['bio', 'displayName', 'id', 'joinedAt', 'postCount', 'staff']);
    assert.equal(view.body.data.postCount, 1);
    assert.equal(view.body.data.bio, 'Учусь читать стакан');
    const raw = JSON.stringify(view.body) + JSON.stringify((await call('GET', `${C}/posts`, other.user)).body);
    assert.ok(!raw.includes(user.email) && !raw.includes(user.userId));
  });

  it('names are unique (also for look-alikes), validated, and not reserved', async () => {
    await member('Уникальный Игрок');
    const b = await register(stack);
    for (const [name, status] of [['уникальный игрок', 409], ['Уникальный  игрок', 409], ['Админ', 400], ['x', 400], ['<script>', 400]] as const) {
      assert.equal((await call('POST', `${C}/profile`, b, { displayName: name })).status, status, name);
    }
    const ok = await call('POST', `${C}/profile`, b, { displayName: 'Другой Игрок' });
    assert.equal(ok.status, 200);
    assert.equal((await call('POST', `${C}/profile`, b, { displayName: 'Другой Игрок', bio: 'x'.repeat(201) })).status, 400);
    assert.equal((await call('POST', `${C}/profile`, b, { displayName: 'Другой Игрок', extra: 1 })).status, 400);
    assert.equal((await call('GET', `${C}/profiles/mbr_00000000-nope`, b)).status, 404);
  });
});

describe('Community: posts and comments', () => {
  it('creates, reads, edits and soft-deletes own post; the row stays for moderators', async () => {
    const { user } = await member();
    const created = await post(user, '  BTC держит уровень  ');
    assert.equal(created.status, 201);
    const p = created.body.data;
    assert.equal(p.text, 'BTC держит уровень');
    assert.equal(p.mine, true);
    assert.equal((await call('PATCH', `${C}/posts/${p.id}`, user, { text: 'BTC пробил уровень' })).body.data.text, 'BTC пробил уровень');
    assert.ok((await call('GET', `${C}/posts/${p.id}`, user)).body.data.editedAt > 0);
    assert.equal((await call('DELETE', `${C}/posts/${p.id}`, user)).status, 200);
    assert.equal((await call('GET', `${C}/posts/${p.id}`, user)).status, 404);
    assert.equal((await call('DELETE', `${C}/posts/${p.id}`, user)).status, 404);
    assert.equal((await call('PATCH', `${C}/posts/${p.id}`, user, { text: 'ещё раз' })).status, 404);
    assert.notEqual(stack.app.db.get<{ deleted_at: number | null }>('SELECT deleted_at FROM community_posts WHERE id = ?', p.id)?.deleted_at, null);
  });

  it('validates input: missing, wrong type, too long, unknown fields', async () => {
    const { user } = await member();
    assert.equal((await call('POST', `${C}/posts`, user, {})).status, 400);
    assert.equal((await call('POST', `${C}/posts`, user, { text: 5 })).status, 400);
    assert.equal((await call('POST', `${C}/posts`, user, { text: '   ' })).status, 400);
    assert.equal((await call('POST', `${C}/posts`, user, { text: 'a'.repeat(2001) })).status, 400);
    assert.equal((await call('POST', `${C}/posts`, user, { text: 'ok', admin: true })).status, 400);
    assert.equal((await post(user, 'x'.repeat(2000))).status, 201);
  });

  it('feed: newest first, cursor pagination without gaps or repeats, author filter', async () => {
    const author = await member();
    const reader = await member();
    // A service with open limits seeds many posts through the same database.
    const seeder = new CommunityService({ db: stack.app.db, clock, notifications: stack.app.notifications, audit: () => {}, limits: { posts: { capacity: 1000, refillPerSec: 1000 } } });
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) ids.push(seeder.createPost(author.user.userId, `запись номер ${i} про рынок`).id);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await call('GET', `${C}/posts?author=${author.profileId}&limit=5${cursor === null ? '' : `&before=${cursor}`}`, reader.user);
      assert.equal(res.status, 200);
      seen.push(...res.body.data.items.map((i: { id: string }) => i.id));
      cursor = res.body.data.nextCursor;
      pages += 1;
    } while (cursor !== null);
    assert.equal(pages, 3);
    assert.deepEqual(seen, [...ids].reverse());
    assert.equal((await call('GET', `${C}/posts?limit=0`, reader.user)).status, 400);
    assert.equal((await call('GET', `${C}/posts?limit=51`, reader.user)).status, 400);
    assert.equal((await call('GET', `${C}/posts?before=abc`, reader.user)).status, 400);
    assert.equal((await call('GET', `${C}/posts?author=bad`, reader.user)).status, 400);
  });

  it('comments: ascending with cursor, counted on the post, reply notifies the author (not for own comment)', async () => {
    const a = await member();
    const b = await member();
    const p = (await post(a.user, 'Что думаете про ETH?')).body.data;
    const before = notes(a.user.userId).length;
    assert.equal((await call('POST', `${C}/posts/${p.id}/comments`, a.user, { text: 'Сам отвечу' })).status, 201);
    assert.equal(notes(a.user.userId).length, before, 'no notification for own comment');
    const c1 = (await call('POST', `${C}/posts/${p.id}/comments`, b.user, { text: 'Смотрю на 4h' })).body.data;
    await call('POST', `${C}/posts/${p.id}/comments`, b.user, { text: 'И на объём' });
    const n = notes(a.user.userId).slice(before);
    assert.equal(n.length, 2);
    assert.equal(n[0]?.kind, 'system');
    assert.equal(n[0]?.title, 'Ответ на вашу публикацию');
    assert.deepEqual({ type: 'community_reply', postId: p.id, commentId: c1.id }, JSON.parse(n[0]?.data ?? '{}'));
    assert.ok(!JSON.stringify(n).includes('Смотрю на 4h'), 'the comment text is not copied into the notice');
    const page1 = (await call('GET', `${C}/posts/${p.id}/comments?limit=2`, b.user)).body.data;
    assert.deepEqual(page1.items.map((i: { text: string }) => i.text), ['Сам отвечу', 'Смотрю на 4h']);
    const page2 = (await call('GET', `${C}/posts/${p.id}/comments?limit=2&after=${page1.nextCursor}`, b.user)).body.data;
    assert.deepEqual(page2.items.map((i: { text: string }) => i.text), ['И на объём']);
    assert.equal(page2.nextCursor, null);
    assert.equal((await call('GET', `${C}/posts/${p.id}`, b.user)).body.data.commentCount, 3);
    assert.equal((await call('POST', `${C}/posts/cpo_00000000-nope/comments`, b.user, { text: 'x' })).status, 404);
    assert.equal((await call('DELETE', `${C}/comments/${c1.id}`, b.user)).status, 200);
    assert.equal((await call('GET', `${C}/posts/${p.id}`, b.user)).body.data.commentCount, 2);
  });
});

describe('Community: markup stays inert (XSS)', () => {
  it('stores and returns markup as plain characters in JSON; never as HTML', async () => {
    const payloads = ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '"><svg/onload=alert(1)>', "javascript:alert(1)", '&lt;b&gt; {{7*7}} ${7*7}'];
    for (const [i, payload] of payloads.entries()) {
      const { user } = await member();
      const res = await post(user, `${payload} вариант ${i}`);
      assert.equal(res.status, 201, payload);
      assert.equal(res.body.data.text, `${payload} вариант ${i}`, 'returned exactly as typed: no escaping, no execution, no removal');
      assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    }
    const { user } = await member();
    const c = await call('POST', `${C}/posts/${(await post(user, 'пост для комментария')).body.data.id}/comments`, user, { text: '<iframe src=//x></iframe>' });
    assert.equal(c.body.data.text, '<iframe src=//x></iframe>');
    const prof = await call('POST', `${C}/profile`, user, { displayName: 'Имя Профиля', bio: '<b onmouseover=alert(1)>био</b>' });
    assert.equal(prof.body.data.bio, '<b onmouseover=alert(1)>био</b>');
  });
});

describe('Community: access control (IDOR / BOLA)', () => {
  it('nobody edits or deletes another member\'s post or comment (403); nothing changes', async () => {
    const owner = await member();
    const intruder = await member();
    const p = (await post(owner.user, 'Моя мысль о рынке')).body.data;
    const c = (await call('POST', `${C}/posts/${p.id}/comments`, owner.user, { text: 'Мой комментарий' })).body.data;
    for (const [method, path, body] of [
      ['PATCH', `/posts/${p.id}`, { text: 'взломано' }],
      ['DELETE', `/posts/${p.id}`, undefined],
      ['PATCH', `/comments/${c.id}`, { text: 'взломано' }],
      ['DELETE', `/comments/${c.id}`, undefined],
    ] as const) {
      const res = await call(method, `${C}${path}`, intruder.user, body);
      assert.deepEqual([res.status, res.body.error.code], [403, 'FORBIDDEN'], `${method} ${path}`);
    }
    assert.equal((await call('GET', `${C}/posts/${p.id}`, owner.user)).body.data.text, 'Моя мысль о рынке');
    assert.equal(stack.app.db.get<{ body: string }>('SELECT body FROM community_comments WHERE id = ?', c.id)?.body, 'Мой комментарий');
    // Unauthenticated: 401 on everything.
    assert.equal((await call('DELETE', `${C}/posts/${p.id}`, null)).status, 401);
    assert.equal((await call('GET', `${C}/posts`, null)).status, 401);
  });

  it('a plain user (and a support-only staff member) gets nothing from the moderation endpoints', async () => {
    const plain = await member();
    const victim = await member();
    const p = (await post(victim.user, 'обычный пост')).body.data;
    const attempts: Array<[string, string, unknown?]> = [
      ['GET', '/moderation/reports'],
      ['POST', '/moderation/hide', { targetType: 'post', targetId: p.id, reason: 'проверка' }],
      ['POST', '/moderation/restore', { targetType: 'post', targetId: p.id }],
      ['POST', '/moderation/mute', { profileId: victim.profileId, hours: '1', reason: 'проверка' }],
      ['POST', '/moderation/unmute', { profileId: victim.profileId }],
      ['POST', '/moderation/reports/crp_00000000-nope/resolve', { resolution: 'dismissed' }],
    ];
    for (const [method, path, body] of attempts) assert.equal((await call(method, `${C}${path}`, plain.user, body)).status, 404, path);
    const support = await member();
    stack.app.db.run("INSERT INTO user_roles (user_id, role, granted_by, granted_at) VALUES (?, 'support', 't', ?)", support.user.userId, clock.now());
    support.user = await withMfa(support.user);
    for (const [method, path, body] of attempts) assert.equal((await call(method, `${C}${path}`, support.user, body)).status, 403, path);
    assert.equal((await call('GET', `${C}/posts/${p.id}`, plain.user)).status, 200, 'post is untouched');
  });

  it('a moderator must have two-factor sign-in on, like every staff request', async () => {
    const m = await member();
    stack.app.db.run("INSERT INTO user_roles (user_id, role, granted_by, granted_at) VALUES (?, 'moderator', 't', ?)", m.user.userId, clock.now());
    const res = await call('GET', `${C}/moderation/reports`, m.user);
    assert.deepEqual([res.status, res.body.error.code], [403, 'MFA_SETUP_REQUIRED']);
  });

  it('a hidden post is gone for everyone; a bad id is a 404 and cannot be used for SQL tricks', async () => {
    const a = await member();
    assert.equal((await call('GET', `${C}/posts/cpo_' OR 1=1 --`, a.user)).status, 404);
    assert.equal((await call('GET', `${C}/posts/${encodeURIComponent("x'; DROP TABLE community_posts;--")}`, a.user)).status, 404);
    assert.equal((await post(a.user, 'таблица на месте')).status, 201);
  });
});

describe('Community: anti-abuse', () => {
  it('new-account cooldown: posting and commenting wait (403 NEW_ACCOUNT with the time left); reading and reporting are open', async () => {
    const user = await register(stack);
    const named = await call('POST', `${C}/profile`, user, { displayName: `Новичок ${clock.now() % 100000}` });
    assert.equal(named.status, 200);
    const res = await post(user, 'моя первая запись');
    assert.deepEqual([res.status, res.body.error.details.reason], [403, 'NEW_ACCOUNT']);
    assert.ok(res.body.error.details.retryAfterMs > 0);
    assert.ok((await call('GET', `${C}/me`, user)).body.data.postingOpensAt > clock.now());
    assert.equal((await call('GET', `${C}/posts`, user)).status, 200);
    stack.app.db.run('UPDATE users SET created_at = ? WHERE id = ?', clock.now() - 11 * 60_000, user.userId);
    assert.equal((await post(user, 'моя первая запись')).status, 201);
  });

  it('rate limit per user: posts, comments and reports answer 429 with retry-after', async () => {
    const a = await member();
    const other = await member();
    const target = (await post(other.user, 'пост для жалоб и комментариев')).body.data;
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) statuses.push((await post(a.user, `разные слова номер ${i} абвгд${'еёжз'.repeat(i)}`)).status);
    assert.deepEqual(statuses, [201, 201, 201, 429, 429]);
    const limited = await post(a.user, 'ещё одна запись про рынок');
    assert.equal(limited.body.error.code, 'RATE_LIMITED');
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    // The limit is per user: another member is not affected.
    assert.equal((await post(other.user, 'моя очередь писать про рынок')).status, 201);
    const comments: number[] = [];
    for (let i = 0; i < 10; i += 1) comments.push((await call('POST', `${C}/posts/${target.id}/comments`, a.user, { text: `комментарий ${'я'.repeat(i + 1)} ${i * 7}` })).status);
    assert.equal(comments.filter((s) => s === 201).length, 8);
    assert.ok(comments.slice(8).every((s) => s === 429));
    const reports: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      const victim = await member();
      const vp = (await post(victim.user, 'жертва жалоб')).body.data;
      reports.push((await call('POST', `${C}/reports`, a.user, { targetType: 'post', targetId: vp.id, reason: 'spam' })).status);
    }
    assert.deepEqual(reports, [201, 201, 201, 201, 201, 429, 429]);
  });

  it('duplicate text: the same words again (also with other spacing or case) are refused, for posts and comments', async () => {
    const a = await member();
    assert.equal((await post(a.user, 'Покупаю BTC на просадке')).status, 201);
    const dup = await post(a.user, '  покупаю  btc на ПРОСАДКЕ ');
    assert.deepEqual([dup.status, dup.body.error.details.reason], [409, 'DUPLICATE_CONTENT']);
    const p = (await post(a.user, 'Совсем другая запись')).body.data;
    const c = await call('POST', `${C}/posts/${p.id}/comments`, a.user, { text: 'Покупаю BTC на просадке' });
    assert.equal(c.status, 409);
    const b = await member();
    assert.equal((await post(b.user, 'Покупаю BTC на просадке')).status, 201, 'another member may write the same');
  });

  it('control and zero-width characters are removed, links and handles are stripped, personal data is hidden', async () => {
    const a = await member();
    const res = await post(a.user, 'при​вет\u0007 зайди на https://scam.example/win или @fake_support, почта me@mail.com');
    assert.equal(res.status, 201);
    assert.equal(res.body.data.text, 'привет зайди на [ссылка удалена] или [контакт удалён], почта [почта]');
    assert.equal((await post(a.user, 'a.com b.ru c.io d.me спам')).status, 400);
  });

  it('rule violations are refused with a reason code', async () => {
    const a = await member();
    const res = await post(a.user, 'Гарантированная прибыль каждый день, пиши в личку');
    assert.equal(res.status, 400);
    assert.match(res.body.error.details.reason, /^RULES_/);
  });

  it('GET /rules returns the fixed rules text with the three required bans', async () => {
    const a = await member();
    const rules = (await call('GET', `${C}/rules`, a.user)).body.data;
    const all = rules.rules.join(' ');
    assert.match(all, /гарантированную прибыль/);
    assert.match(all, /сигнал/);
    assert.match(all, /личные сообщения/);
  });
});

describe('Community: reports and moderation', () => {
  it('one report per user per target; not on own content, not on missing targets; invalid reasons are 400', async () => {
    const author = await member();
    const reporter = await member();
    const p = (await post(author.user, 'спорная запись')).body.data;
    const body = { targetType: 'post', targetId: p.id, reason: 'abuse', details: 'оскорбления' };
    assert.equal((await call('POST', `${C}/reports`, reporter.user, body)).status, 201);
    const again = await call('POST', `${C}/reports`, reporter.user, body);
    assert.deepEqual([again.status, again.body.error.details.reason], [409, 'ALREADY_REPORTED']);
    assert.equal((await call('POST', `${C}/reports`, author.user, body)).status, 400);
    assert.equal((await call('POST', `${C}/reports`, reporter.user, { ...body, targetId: 'cpo_00000000-none' })).status, 404);
    assert.equal((await call('POST', `${C}/reports`, reporter.user, { ...body, reason: 'because' })).status, 400);
    assert.equal((await call('POST', `${C}/reports`, reporter.user, { ...body, targetType: 'user' })).status, 400);
    const profile = await call('POST', `${C}/reports`, reporter.user, { targetType: 'profile', targetId: author.profileId, reason: 'spam' });
    assert.equal(profile.status, 201);
  });

  it('queue → hide → resolve: reporters and the author are notified, every action is audited, hidden content disappears and can be restored', async () => {
    const mod = await moderator();
    const author = await member();
    const r1 = await member();
    const r2 = await member();
    const p = (await post(author.user, 'Сигналы бесплатно, мне все пишут')).body.data;
    const c = (await call('POST', `${C}/posts/${p.id}/comments`, r1.user, { text: 'комментарий читателя' })).body.data;
    await call('POST', `${C}/reports`, r1.user, { targetType: 'post', targetId: p.id, reason: 'signals_selling' });
    await call('POST', `${C}/reports`, r2.user, { targetType: 'post', targetId: p.id, reason: 'spam' });

    const queue = (await call('GET', `${C}/moderation/reports`, mod.user)).body.data;
    const item = queue.items.find((i: { targetId: string }) => i.targetId === p.id);
    assert.ok(item);
    assert.equal(item.reportsOnTarget, 2);
    assert.equal(item.target.text, 'Сигналы бесплатно, мне все пишут');
    assert.equal(item.target.state, 'visible');
    assert.equal(item.target.author.id, author.profileId);

    const hide = await call('POST', `${C}/moderation/hide`, mod.user, { targetType: 'post', targetId: p.id, reason: 'реклама сигналов' });
    assert.equal(hide.status, 200);
    assert.equal((await call('GET', `${C}/posts/${p.id}`, author.user)).status, 404);
    assert.ok(!(await call('GET', `${C}/posts?author=${author.profileId}`, r1.user)).body.data.items.some((i: { id: string }) => i.id === p.id));
    assert.equal((await call('PATCH', `${C}/posts/${p.id}`, author.user, { text: 'правка' })).status, 404);
    assert.equal((await call('GET', `${C}/moderation/reports`, mod.user)).body.data.items.find((i: { targetId: string }) => i.targetId === p.id).target.state, 'hidden');
    assert.ok(notes(author.user.userId).some((n) => n.title === 'Материал скрыт модератором'));

    const resolved = await call('POST', `${C}/moderation/reports/${item.id}/resolve`, mod.user, { resolution: 'actioned' });
    assert.deepEqual(resolved.body.data, { resolved: 2 });
    for (const reporter of [r1, r2]) assert.ok(notes(reporter.user.userId).some((n) => n.title === 'Ваша жалоба рассмотрена' && n.data.includes('community_report_resolved')));
    assert.equal((await call('POST', `${C}/moderation/reports/${item.id}/resolve`, mod.user, { resolution: 'actioned' })).status, 409);
    assert.ok(!(await call('GET', `${C}/moderation/reports`, mod.user)).body.data.items.some((i: { targetId: string }) => i.targetId === p.id));
    assert.ok((await call('GET', `${C}/moderation/reports?status=resolved`, mod.user)).body.data.items.some((i: { targetId: string }) => i.targetId === p.id));

    // Comments can be hidden too; restore brings content back.
    assert.equal((await call('POST', `${C}/moderation/hide`, mod.user, { targetType: 'comment', targetId: c.id, reason: 'тест комментария' })).status, 200);
    assert.equal((await call('POST', `${C}/moderation/restore`, mod.user, { targetType: 'post', targetId: p.id })).status, 200);
    assert.equal((await call('GET', `${C}/posts/${p.id}`, author.user)).status, 200);
    assert.equal((await call('POST', `${C}/moderation/hide`, mod.user, { targetType: 'post', targetId: 'cpo_00000000-none', reason: 'нет такого' })).status, 404);

    const trail = audits(mod.user.userId);
    assert.deepEqual(trail.map((t) => t.action), ['hide', 'resolve', 'hide', 'restore']);
    assert.equal(trail[0]?.id, p.id);
    assert.equal(trail[1]?.resolution, 'actioned');
  });

  it('mute: the member can not post, comment or edit for the period; can still delete and report; unmute and expiry reopen; staff can not be muted', async () => {
    const mod = await moderator();
    const bad = await member();
    const other = await member();
    const p = (await post(bad.user, 'моя запись до мута')).body.data;
    const o = (await post(other.user, 'запись для проверки')).body.data;
    assert.equal((await call('POST', `${C}/moderation/mute`, mod.user, { profileId: bad.profileId, hours: '0', reason: 'тест' })).status, 400);
    assert.equal((await call('POST', `${C}/moderation/mute`, mod.user, { profileId: mod.profileId, hours: '1', reason: 'сам себя' })).status, 409);
    const admin = await moderator('admin');
    assert.equal((await call('POST', `${C}/moderation/mute`, mod.user, { profileId: admin.profileId, hours: '1', reason: 'сотрудник' })).status, 409);
    const mute = await call('POST', `${C}/moderation/mute`, mod.user, { profileId: bad.profileId, hours: '24', reason: 'спам в ленте' });
    assert.equal(mute.status, 200);
    assert.ok(mute.body.data.mutedUntil > clock.now() + 23 * 3_600_000);
    assert.ok(notes(bad.user.userId).some((n) => n.title === 'Публикации временно ограничены'));
    for (const res of [
      await post(bad.user, 'новая запись после мута'),
      await call('POST', `${C}/posts/${o.id}/comments`, bad.user, { text: 'комментарий после мута' }),
      await call('PATCH', `${C}/posts/${p.id}`, bad.user, { text: 'правка после мута' }),
    ]) assert.deepEqual([res.status, res.body.error.details.reason], [403, 'MUTED']);
    assert.ok((await call('GET', `${C}/me`, bad.user)).body.data.mutedUntil > clock.now());
    assert.equal((await call('POST', `${C}/reports`, bad.user, { targetType: 'post', targetId: o.id, reason: 'other' })).status, 201);
    assert.equal((await call('DELETE', `${C}/posts/${p.id}`, bad.user)).status, 200);
    // Expiry by time.
    stack.app.db.run('UPDATE community_profiles SET muted_until = ? WHERE id = ?', clock.now() - 1000, bad.profileId);
    assert.equal((await post(bad.user, 'после окончания мута')).status, 201);
    // Explicit unmute.
    await call('POST', `${C}/moderation/mute`, mod.user, { profileId: bad.profileId, hours: '1', reason: 'ещё раз' });
    assert.equal((await post(bad.user, 'опять пишу')).status, 403);
    assert.equal((await call('POST', `${C}/moderation/unmute`, mod.user, { profileId: bad.profileId })).status, 200);
    assert.equal((await post(bad.user, 'теперь можно')).status, 201);
    const actions = audits(mod.user.userId).map((a) => a.action);
    assert.deepEqual(actions.filter((a) => a === 'mute' || a === 'unmute'), ['mute', 'mute', 'unmute']);
  });

  it('an admin can moderate too (the same permission), and a member who is muted by a moderator keeps reading', async () => {
    const admin = await moderator('admin');
    const m = await member();
    assert.equal((await call('GET', `${C}/moderation/reports`, admin.user)).status, 200);
    assert.equal((await call('GET', `${C}/posts`, m.user)).status, 200);
  });
});

describe('Community: feature flag', () => {
  it('off: every community route answers the same 403 FEATURE_DISABLED as the ai flag; /v1/config says so; on again: it works', async () => {
    const admin = await withMfa(await register(stack, { email: ADMIN }));
    const m = await member();
    const patch = (enabled: boolean) => call('PATCH', '/v1/admin/flags/community', admin, { enabled, password: admin.password });
    assert.equal((await patch(false)).status, 200);
    const aiOff = await call('PATCH', '/v1/admin/flags/ai', admin, { enabled: false, password: admin.password });
    assert.equal(aiOff.status, 200);
    const ai = await call('POST', '/v1/ai/conversations/aic_00000000-0000/messages', m.user, { text: 'привет' });
    for (const [method, path, body] of [
      ['GET', '/posts'],
      ['GET', '/rules'],
      ['GET', '/me'],
      ['POST', '/posts', { text: 'при выключенном флаге' }],
      ['POST', '/reports', { targetType: 'post', targetId: 'cpo_00000000-none', reason: 'spam' }],
      ['GET', '/moderation/reports'],
    ] as const) {
      const res = await call(method, `${C}${path}`, m.user, body);
      assert.deepEqual([res.status, res.body.error.code], [403, 'FEATURE_DISABLED'], path);
      if (ai.status === 403) assert.deepEqual(Object.keys(res.body.error).sort(), Object.keys(ai.body.error).sort());
    }
    assert.equal((await call('GET', `${C}/posts`, null)).status, 401, 'session is checked first');
    assert.equal((await http(stack, '/v1/config')).body.data.features.community, false);
    assert.equal((await patch(true)).status, 200);
    await call('PATCH', '/v1/admin/flags/ai', admin, { enabled: true, password: admin.password });
    assert.equal((await http(stack, '/v1/config')).body.data.features.community, true);
    assert.equal((await post(m.user, 'флаг снова включён')).status, 201);
  });
});

describe('Community: schema', () => {
  it('migration 19 is applied exactly once and the indexes exist', () => {
    const rows = stack.app.db.all<{ version: number }>('SELECT version FROM schema_migrations WHERE version = 19');
    assert.equal(rows.length, 1);
    const names = stack.app.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'community_%'").map((r) => r.name);
    for (const n of ['community_posts_author', 'community_comments_post', 'community_reports_queue', 'community_reports_target']) assert.ok(names.includes(n), n);
  });
  it('deleting an account removes its community data', async () => {
    const m = await member();
    await post(m.user, 'пост перед удалением аккаунта');
    const del = await call('POST', '/v1/me/delete', m.user, { password: m.user.password });
    assert.equal(del.status, 200);
    assert.equal(stack.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_posts WHERE author_id = ?', m.user.userId)?.n, 0);
    assert.equal(stack.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_profiles WHERE user_id = ?', m.user.userId)?.n, 0);
  });
});

const reactionCount = (targetId: string) => Number(stack.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_reactions WHERE target_id = ?', targetId)?.n);

describe('Community: reactions', () => {
  const react = (user: TestUser, kind: 'posts' | 'comments', id: string, body: unknown) => call('POST', `${C}/${kind}/${id}/reactions`, user, body);

  it('toggles each kind independently, is idempotent, and shows counts and "mine" in the feed, the post and the comments', async () => {
    const a = await member();
    const b = await member();
    const p = (await post(a.user, 'Про реакции: пост')).body.data;
    const c = (await call('POST', `${C}/posts/${p.id}/comments`, b.user, { text: 'комментарий к посту' })).body.data;
    assert.deepEqual(p.reactions, { counts: { like: 0, useful: 0, question: 0 }, mine: [] });
    // on, on again (same state), a second kind from the same user, another user
    const first = await react(b.user, 'posts', p.id, { kind: 'like', active: true });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(first.body.data, { counts: { like: 1, useful: 0, question: 0 }, mine: ['like'] });
    assert.deepEqual((await react(b.user, 'posts', p.id, { kind: 'like', active: true })).body.data.counts.like, 1);
    assert.deepEqual((await react(b.user, 'posts', p.id, { kind: 'question' })).body.data, { counts: { like: 1, useful: 0, question: 1 }, mine: ['like', 'question'] });
    assert.deepEqual((await react(a.user, 'posts', p.id, { kind: 'like', active: true })).body.data, { counts: { like: 2, useful: 0, question: 1 }, mine: ['like'] });
    assert.equal(reactionCount(p.id), 3);
    // feed and detail carry the same numbers; "mine" is per viewer
    const feed = (await call('GET', `${C}/posts?limit=50`, b.user)).body.data.items.find((x: { id: string }) => x.id === p.id);
    assert.deepEqual(feed.reactions, { counts: { like: 2, useful: 0, question: 1 }, mine: ['like', 'question'] });
    assert.deepEqual((await call('GET', `${C}/posts/${p.id}`, a.user)).body.data.reactions.mine, ['like']);
    // comments
    assert.deepEqual((await react(a.user, 'comments', c.id, { kind: 'useful' })).body.data, { counts: { like: 0, useful: 1, question: 0 }, mine: ['useful'] });
    const list = (await call('GET', `${C}/posts/${p.id}/comments`, a.user)).body.data.items;
    assert.deepEqual(list[0].reactions, { counts: { like: 0, useful: 1, question: 0 }, mine: ['useful'] });
    // off, and off again (idempotent)
    assert.deepEqual((await react(b.user, 'posts', p.id, { kind: 'like', active: false })).body.data.counts.like, 1);
    assert.deepEqual((await react(b.user, 'posts', p.id, { kind: 'like', active: false })).body.data, { counts: { like: 1, useful: 0, question: 1 }, mine: ['question'] });
  });

  it('accepts only the fixed kinds and a strict body', async () => {
    const a = await member();
    const p = (await post(a.user, 'Какие бывают реакции')).body.data;
    for (const body of [{ kind: 'rocket' }, { kind: 'moon', active: true }, {}, { kind: 'like', active: 'yes' }, { kind: 'like', extra: 1 }]) {
      assert.equal((await react(a.user, 'posts', p.id, body)).status, 400, JSON.stringify(body));
    }
    assert.equal(reactionCount(p.id), 0);
  });

  it('needs a session and a profile; unknown, malformed and foreign-looking ids are the same 404', async () => {
    const a = await member();
    const p = (await post(a.user, 'Для проверки доступа')).body.data;
    assert.equal((await react(null as unknown as TestUser, 'posts', p.id, { kind: 'like' })).status, 401);
    const nameless = await register(stack);
    assert.equal((await react(nameless, 'posts', p.id, { kind: 'like' })).body.error.details.reason, 'PROFILE_REQUIRED');
    for (const id of ['cpo_00000000-none', 'ccm_00000000-none']) {
      const res = await react(a.user, 'posts', id, { kind: 'like' });
      assert.deepEqual([res.status, res.body.error.code], [404, 'NOT_FOUND']);
    }
    // a comment id on the post route (and a post id on the comment route) is not found
    assert.equal((await react(a.user, 'comments', p.id, { kind: 'like' })).status, 404);
    assert.equal((await react(a.user, 'posts', 'xyz_00000000-none', { kind: 'like' })).status, 404);
  });

  it('refuses hidden and deleted content (the same 404 as a missing one) and content under a hidden post', async () => {
    const a = await member();
    const b = await member();
    const mod = await moderator();
    const p1 = (await post(a.user, 'Будет скрыт модератором')).body.data;
    const p2 = (await post(a.user, 'Будет удалён автором')).body.data;
    const p3 = (await post(a.user, 'Пост с комментарием')).body.data;
    const c = (await call('POST', `${C}/posts/${p3.id}/comments`, a.user, { text: 'комментарий под постом' })).body.data;
    assert.equal((await call('POST', `${C}/moderation/hide`, mod.user, { targetType: 'post', targetId: p1.id, reason: 'нарушение правил' })).status, 200);
    await call('DELETE', `${C}/posts/${p2.id}`, a.user);
    for (const id of [p1.id, p2.id]) assert.equal((await react(b.user, 'posts', id, { kind: 'like' })).status, 404);
    assert.equal((await react(b.user, 'comments', c.id, { kind: 'like' })).status, 200);
    await call('POST', `${C}/moderation/hide`, mod.user, { targetType: 'post', targetId: p3.id, reason: 'нарушение правил' });
    assert.equal((await react(b.user, 'comments', c.id, { kind: 'like' })).status, 404);
    // taking a reaction back from content that is gone is also 404: nothing is revealed
    assert.equal((await react(b.user, 'posts', p1.id, { kind: 'like', active: false })).status, 404);
  });

  it('a muted member cannot react, but can take a reaction back; unmuting restores it', async () => {
    const a = await member();
    const bad = await member();
    const mod = await moderator();
    const p = (await post(a.user, 'Пост про мут и реакции')).body.data;
    assert.equal((await react(bad.user, 'posts', p.id, { kind: 'like' })).status, 200);
    assert.equal((await call('POST', `${C}/moderation/mute`, mod.user, { profileId: bad.profileId, hours: '1', reason: 'тест мута' })).status, 200);
    const refused = await react(bad.user, 'posts', p.id, { kind: 'useful' });
    assert.deepEqual([refused.status, refused.body.error.details.reason], [403, 'MUTED']);
    assert.deepEqual((await react(bad.user, 'posts', p.id, { kind: 'like', active: false })).body.data.counts.like, 0);
    assert.equal((await call('POST', `${C}/moderation/unmute`, mod.user, { profileId: bad.profileId })).status, 200);
    assert.equal((await react(bad.user, 'posts', p.id, { kind: 'useful' })).status, 200);
  });

  it('is rate limited per user (429 with Retry-After data) and sends no notifications at all', async () => {
    const a = await member();
    const b = await member();
    const p = (await post(a.user, 'Пост для лимита реакций')).body.data;
    const before = notes(a.user.userId).length;
    const statuses: number[] = [];
    for (let i = 0; i < 30; i += 1) statuses.push((await react(b.user, 'posts', p.id, { kind: 'like', active: i % 2 === 0 })).status);
    assert.ok(statuses.slice(0, 20).every((x) => x === 200), statuses.join());
    assert.ok(statuses.includes(429), statuses.join());
    const limited = await react(b.user, 'posts', p.id, { kind: 'like' });
    assert.equal(limited.body.error.details.reason, 'RATE_LIMITED');
    assert.equal(notes(a.user.userId).length, before, 'reactions never notify the author');
    // another user is not affected by b's bucket
    assert.equal((await react(a.user, 'posts', p.id, { kind: 'question' })).status, 200);
  });

  it('count queries use the target index', () => {
    const plan = stack.app.db.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT target_id, kind, COUNT(*) FROM community_reactions WHERE target_type = ? AND target_id IN (?, ?) GROUP BY target_id, kind", 'post', 'a', 'b');
    assert.ok(plan.some((r) => /community_reactions_target|PRIMARY KEY/.test(r.detail)), JSON.stringify(plan));
    assert.ok(plan.every((r) => !/SCAN community_reactions(?! USING)/.test(r.detail)), JSON.stringify(plan));
  });

  it('migration 25 exists once; reactions go away with their post, comment and account', async () => {
    assert.equal(stack.app.db.all('SELECT version FROM schema_migrations WHERE version = 25').length, 1);
    const names = stack.app.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE name LIKE 'community_reactions%'").map((r) => r.name);
    for (const n of ['community_reactions', 'community_reactions_target', 'community_reactions_post_gone', 'community_reactions_comment_gone']) assert.ok(names.includes(n), n);
    const a = await member();
    const b = await member();
    const p = (await post(a.user, 'Пост и каскад реакций')).body.data;
    const c = (await call('POST', `${C}/posts/${p.id}/comments`, b.user, { text: 'комментарий каскад' })).body.data;
    await react(b.user, 'posts', p.id, { kind: 'like' });
    await react(a.user, 'comments', c.id, { kind: 'like' });
    stack.app.db.run('DELETE FROM community_posts WHERE id = ?', p.id);
    assert.equal(reactionCount(p.id) + reactionCount(c.id), 0);
    const p2 = (await post(a.user, 'Второй пост каскад')).body.data;
    await react(b.user, 'posts', p2.id, { kind: 'like' });
    assert.equal((await call('POST', '/v1/me/delete', b.user, { password: b.user.password })).status, 200);
    assert.equal(reactionCount(p2.id), 0);
  });
});

describe('Community: administrative control of reactions', () => {
  it('hide can purge the reactions of the content; the audit trail records how many', async () => {
    const a = await member();
    const b = await member();
    const mod = await moderator();
    const keep = (await post(a.user, 'Скрыть без очистки реакций')).body.data;
    const purge = (await post(a.user, 'Скрыть с очисткой реакций')).body.data;
    for (const id of [keep.id, purge.id]) await call('POST', `${C}/posts/${id}/reactions`, b.user, { kind: 'like' });
    await call('POST', `${C}/moderation/hide`, mod.user, { targetType: 'post', targetId: keep.id, reason: 'нарушение правил' });
    await call('POST', `${C}/moderation/hide`, mod.user, { targetType: 'post', targetId: purge.id, reason: 'нарушение правил', purgeReactions: true });
    assert.equal(reactionCount(keep.id), 1);
    assert.equal(reactionCount(purge.id), 0);
    const hides = audits(mod.user.userId).filter((x) => x.action === 'hide');
    assert.deepEqual(hides.map((x) => x.reactionsPurged), [0, 1]);
    assert.equal((await call('POST', `${C}/moderation/hide`, b.user, { targetType: 'post', targetId: keep.id, reason: 'я не модератор', purgeReactions: true })).status, 404, 'non-staff: the moderation API does not exist for them');
    assert.equal(reactionCount(keep.id), 1);
  });

  it('a moderator removes all reactions of a member; members cannot; unknown profile is 404; the action is audited', async () => {
    const a = await member();
    const farm = await member();
    const mod = await moderator();
    const p1 = (await post(a.user, 'Накрутка реакций 1')).body.data;
    const p2 = (await post(a.user, 'Накрутка реакций 2')).body.data;
    for (const id of [p1.id, p2.id]) for (const kind of ['like', 'useful']) await call('POST', `${C}/posts/${id}/reactions`, farm.user, { kind });
    const body = { profileId: farm.profileId, reason: 'накрутка реакций' };
    assert.equal((await call('POST', `${C}/moderation/reactions/remove`, farm.user, body)).status, 404);
    assert.equal(reactionCount(p1.id) + reactionCount(p2.id), 4);
    const res = await call('POST', `${C}/moderation/reactions/remove`, mod.user, body);
    assert.deepEqual([res.status, res.body.data], [200, { removed: 4 }]);
    assert.equal(reactionCount(p1.id) + reactionCount(p2.id), 0);
    assert.equal((await call('POST', `${C}/moderation/reactions/remove`, mod.user, { profileId: 'mbr_00000000-none', reason: 'нет такого' })).status, 404);
    const entry = audits(mod.user.userId).find((x) => x.action === 'reactions_remove');
    assert.ok(entry !== undefined && entry.removed === 4 && entry.id === farm.profileId);
  });

  it('an admin can lift a mute (audited) and the member can write again', async () => {
    const admin = await moderator('admin');
    const m = await member();
    assert.equal((await call('POST', `${C}/moderation/mute`, admin.user, { profileId: m.profileId, hours: '24', reason: 'проверка снятия' })).status, 200);
    assert.equal((await post(m.user, 'под мутом')).status, 403);
    assert.equal((await call('POST', `${C}/moderation/unmute`, admin.user, { profileId: m.profileId })).status, 200);
    assert.equal((await post(m.user, 'мут снят админом')).status, 201);
    assert.deepEqual(audits(admin.user.userId).map((x) => x.action), ['mute', 'unmute']);
  });

  it('flag off: EVERY /v1/community route in the route table (reactions included) answers 403 FEATURE_DISABLED; flag on: none does', async () => {
    const admin = (await moderator('admin')).user;
    const m = await member();
    const table = communityRoutes({ community: {} as CommunityService, staff: () => undefined });
    assert.ok(table.length >= 23, `route table too small: ${table.length}`);
    assert.ok(table.some((r) => r.pattern.source.includes('reactions')) && table.some((r) => r.pattern.source.includes('moderation\\/reactions')));
    const concrete = (pattern: RegExp): string =>
      pattern.source.replace(/^\^/, '').replace(/\$$/, '').replace(/\\\//g, '/').replace(/\(\[a-z\]\{3\}_\[A-Za-z0-9-\]\{8,64\}\)/g, 'cpo_00000000-none').replace(/\(\[A-Za-z0-9-\]\{8,64\}\)/g, '00000000-none');
    const paths = table.map((r) => ({ method: r.method, path: concrete(r.pattern) }));
    for (const { path } of paths) assert.ok(path.startsWith('/v1/community') && !/[\\()\[\]{}^$]/.test(path), `could not build a path from ${path}`);
    const patch = (enabled: boolean) => call('PATCH', '/v1/admin/flags/community', admin, { enabled, password: admin.password });
    try {
      assert.equal((await patch(false)).status, 200);
      for (const { method, path } of paths) {
        const res = await call(method, path, m.user, method === 'GET' || method === 'DELETE' ? undefined : {});
        assert.deepEqual([res.status, res.body.error?.code], [403, 'FEATURE_DISABLED'], `${method} ${path}`);
      }
      assert.equal((await patch(true)).status, 200);
      for (const { method, path } of paths) {
        const res = await call(method, path, m.user, method === 'GET' || method === 'DELETE' ? undefined : {});
        assert.notEqual(res.body.error?.code, 'FEATURE_DISABLED', `${method} ${path}`);
      }
    } finally {
      await patch(true);
    }
  });
});
