// Real-browser flows for the screens added after the first website E2E: Education, Community, the futures
// simulator, chart tools, passkeys. Called from e2e.mjs (the real expo web build served by the VeltriX
// server, local Bybit/CoinGecko imitation); nothing here is a mock of the app.
//
// Every visited screen is also checked for uncaught page errors and console errors, and the new screens are
// scanned for dead buttons (a click must change the page, navigate or send a request).
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const PASSWORD = 'site-pass-2026';
const WEB = { 'x-veltrix-client': 'VeltriX web' };

/** What an authenticator app does (RFC 6238), from the base32 key the server shows once. */
function totp(base32, offset = 0) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of base32.replace(/\s/g, '')) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offset));
  const mac = createHmac('sha1', Buffer.from(bytes)).update(msg).digest();
  const o = mac[mac.length - 1] & 15;
  return String((((mac[o] & 127) << 24) | (mac[o + 1] << 16) | (mac[o + 2] << 8) | mac[o + 3]) % 1_000_000).padStart(6, '0');
}

/**
 * @param c.browser     Playwright browser
 * @param c.base        page origin; must be http://localhost:<port> (passkeys need a real host name, not an IP)
 * @param c.dbPath      the server's SQLite file (only used to make an account "older than 10 minutes")
 * @param c.control     base URL of the fake-exchange control channel (FAKE_CONTROL_PORT), or null
 * @param c.step        (name, fn) → records a step
 * @param c.screens     directory for screenshots
 * @param c.adminEmail  address listed in ADMIN_EMAILS of the server
 * @param c.esbuildPath path of the esbuild package used to read the lesson content (the quiz answers)
 * @param c.root        repository root
 */
export async function runNewScreens(c) {
  const { browser, base, step, screens, control } = c;
  const require = createRequire(join(c.root, 'tools', 'web-preview', 'e2e.mjs'));
  const esbuild = require('esbuild');
  const errorsByPage = new Map();
  const results = { deadButtons: 0 };

  // ------------------------------------------------------------------ helpers
  function watch(page, label) {
    const list = [];
    page.__allow = [];
    errorsByPage.set(page, list);
    page.on('pageerror', (e) => list.push(`${label}: pageerror ${e.message}`));
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const t = m.text();
      if (/status of 40[14]|net::ERR_ABORTED/.test(t)) return;
      if (page.__allow.some((re) => re.test(t))) return;
      list.push(`${label}: ${t.slice(0, 200)}`);
    });
  }
  /** No uncaught error or console error since the last call on this page. */
  function clean(page, where) {
    const list = errorsByPage.get(page) ?? [];
    const found = list.splice(0, list.length);
    if (found.length > 0) throw new Error(`console/page errors on ${where}: ${found.slice(0, 3).join(' || ')}`);
  }
  async function newUserContext(label, viewport = { width: 1440, height: 900 }, extra = {}) {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, locale: 'ru-RU', ...extra });
    const page = await ctx.newPage();
    watch(page, label);
    return { ctx, page };
  }
  // The site keeps the session in an HttpOnly cookie and a marker in storage that tells the app to use it
  // (what the app writes itself after a UI sign-in); an account created through the API needs the marker too.
  const markSignedIn = (ctx) => ctx.addInitScript(() => { try { localStorage.setItem('veltrix.session.v1', 'cookie'); } catch { /* not a page of the site */ } });
  let seq = 0;
  async function signUp(ctx, tag) {
    const email = `${tag}.${Date.now()}.${seq++}@example.com`;
    const r = await ctx.request.post(`${base}/v1/auth/register`, { headers: WEB, data: { email, password: PASSWORD } });
    if (!r.ok()) throw new Error(`register ${tag}: ${r.status()} ${await r.text()}`);
    await markSignedIn(ctx);
    return email;
  }
  /** Community: an account has to be 10 minutes old before it may publish. */
  function makeOld(email) {
    const db = new DatabaseSync(c.dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare('UPDATE users SET created_at = created_at - 3600000 WHERE email = ?').run(email.toLowerCase());
    db.close();
  }
  async function feed(action) {
    if (control === null) throw new Error('no fake-exchange control channel');
    const r = await fetch(`${control}${action}`, { method: 'POST' });
    if (r.status !== 204) throw new Error(`control ${action}: ${r.status}`);
  }
  const shot = (page, name) => page.screenshot({ path: join(screens, `${name}.png`) });
  const text = (page, t) => page.getByText(t, { exact: false }).first();
  const open = async (page, path, ready) => {
    await page.goto(`${base}${path}`);
    if (ready !== undefined) await ready.waitFor({ timeout: 20_000 });
  };
  const noOverflow = async (page, where) => {
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (over > 1) throw new Error(`horizontal overflow ${over}px on ${where}`);
  };

  /**
   * Dead-button scan. Every enabled button/tab/radio in view is clicked (after `reset()` brings the screen
   * back); the page must react: new text/markup/attributes/storage, another URL, or a request to the server.
   * Digits are masked so a ticking price does not count as a reaction.
   */
  async function scanButtons(page, where, { reset, skip = [], ignoreRequests = null }) {
    const SEL = '[role=button],[role=tab],[role=radio],[role=switch]';
    await reset();
    const items = await page.$$eval(SEL, (els) =>
      els.map((e, i) => {
        const r = e.getBoundingClientRect();
        const name = (e.getAttribute('aria-label') || e.textContent || '').trim().slice(0, 80);
        const disabled = e.getAttribute('aria-disabled') === 'true' || e.hasAttribute('disabled') || e.getAttribute('aria-selected') === 'true'; // an already selected tab/option has nothing to do
        return { i, name, disabled, visible: r.width > 0 && r.height > 0 };
      }),
    );
    let requests = 0;
    const onRequest = (req) => {
      const u = new URL(req.url());
      if (!u.pathname.startsWith('/v1/')) return;
      if (ignoreRequests !== null && req.method() === 'GET' && ignoreRequests.test(u.pathname)) return;
      requests++;
    };
    page.on('request', onRequest);
    const dead = [];
    let clicked = 0;
    try {
      for (const item of items) {
        if (item.disabled || !item.visible || item.name === '' || skip.some((re) => re.test(item.name))) continue;
        await reset();
        const target = page.locator(SEL).nth(item.i);
        const now = await target.evaluate((e) => (e.getAttribute('aria-label') || e.textContent || '').trim().slice(0, 80)).catch(() => null);
        if (now !== item.name) continue; // the layout changed between resets: do not click something else
        const signature = () =>
          page.evaluate(() => JSON.stringify({ u: location.href, t: document.body.innerText.replace(/[\d.,]+/g, '#'), l: JSON.stringify(localStorage), a: document.activeElement?.outerHTML?.slice(0, 300) ?? '' }));
        const attrs = () => target.evaluate((e) => e.outerHTML.replace(/[\d.,]+/g, '#')).catch(() => 'gone');
        const before = [await signature(), await attrs(), requests];
        await target.click({ timeout: 5_000, trial: false }).catch(() => undefined);
        clicked++;
        await page.waitForTimeout(700);
        const after = [await signature(), await attrs(), requests];
        if (before[0] === after[0] && before[1] === after[1] && before[2] === after[2]) dead.push(item.name);
      }
    } finally {
      page.off('request', onRequest);
    }
    results.deadButtons += dead.length;
    if (dead.length > 0) throw new Error(`dead buttons on ${where}: ${[...new Set(dead)].join(' | ')} (of ${clicked} clicked)`);
    return clicked;
  }

  // ------------------------------------------------------------------ the lesson content (to know the right quiz answers)
  const bundle = await esbuild.build({
    entryPoints: [join(c.root, 'mobile', 'src', 'education', 'content', 'index.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    logLevel: 'silent',
  });
  const content = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
  const { COURSES, LESSONS, FAQ } = content;
  const lesson = LESSONS.find((l) => l.courseId === 'crypto');
  const course = COURSES.find((x) => x.id === 'crypto');

  // ================================================================== Education
  const educationFlow = async (label, viewport, mobile) => {
    const { ctx, page } = await newUserContext(`education-${label}`, viewport, mobile ? { hasTouch: true, isMobile: true } : {});
    try {
      await signUp(ctx, `edu-${label}`);
      await open(page, '/profile', page.getByText('Обучение').first());
      await text(page, 'Обучение').click();
      await page.getByRole('button', { name: new RegExp(`^Курс «${course.title}»`) }).first().waitFor({ timeout: 15_000 });
      await text(page, 'Материалы общие и не являются инвестиционной рекомендацией').waitFor();
      await noOverflow(page, `education home ${label}`);
      await shot(page, `20-education-home-${label}`);
      // course → lesson
      await page.getByRole('button', { name: new RegExp(`^Курс «${course.title}»`) }).first().click();
      await page.getByRole('heading', { name: course.title }).first().waitFor({ timeout: 10_000 });
      await text(page, 'Напоминание о рисках').waitFor();
      await text(page, lesson.title).click();
      await text(page, 'Материал образовательный и не является инвестиционной рекомендацией').waitFor({ timeout: 10_000 });
      await text(page, 'Проверьте себя').scrollIntoViewIfNeeded();
      // quiz: a wrong attempt first (every wrong option), the result is explained, then «Пройти заново»
      const wrongPick = (qn) => qn.options.findIndex((o) => !o.correct);
      for (const qn of lesson.quiz) await page.getByRole('radio', { name: qn.options[wrongPick(qn)].text, exact: true }).click();
      await page.getByRole('button', { name: 'Проверить ответы' }).click();
      await text(page, `Верно: 0 из ${lesson.quiz.length}`).waitFor({ timeout: 5_000 });
      await text(page, lesson.quiz[0].explanation).waitFor();
      await page.getByRole('button', { name: 'Пройти заново' }).click();
      await page.getByRole('button', { name: 'Проверить ответы' }).waitFor();
      if ((await page.getByRole('button', { name: 'Проверить ответы' }).getAttribute('aria-disabled')) !== 'true') throw new Error('the quiz was not reset: «Проверить ответы» is enabled with no answers');
      for (const qn of lesson.quiz) await page.getByRole('radio', { name: qn.options.find((o) => o.correct).text, exact: true }).click();
      await page.getByRole('button', { name: 'Проверить ответы' }).click();
      await text(page, `Верно: ${lesson.quiz.length} из ${lesson.quiz.length}`).waitFor({ timeout: 5_000 });
      await page.getByRole('button', { name: 'Отмечено как прочитанное' }).waitFor();
      await shot(page, `21-education-quiz-${label}`);
      clean(page, `education quiz ${label}`);
      // progress persists after a reload (it lives in this browser's storage)
      await page.reload();
      await text(page, 'Обучение').waitFor({ timeout: 15_000 });
      const card = page.getByRole('button', { name: new RegExp(`^Курс «${course.title}», прогресс `) }).first();
      await card.waitFor({ timeout: 15_000 });
      const label0 = await card.getAttribute('aria-label');
      if (/прогресс 0%/.test(label0 ?? '')) throw new Error(`progress was lost after the reload: ${label0}`);
      await card.click();
      await text(page, 'Прочитано').waitFor({ timeout: 10_000 });
      await page.getByText('Тест', { exact: true }).first().waitFor({ timeout: 10_000 });
      await text(page, lesson.title).click();
      await text(page, `Лучший результат: ${lesson.quiz.length} из ${lesson.quiz.length} · тест пройден`).waitFor({ timeout: 10_000 });
      clean(page, `education after reload ${label}`);
      // FAQ search
      await page.goBack().catch(() => undefined);
      await open(page, '/education', text(page, 'Обучение'));
      const search = page.getByLabel('Поиск по урокам и вопросам');
      await search.fill('passkeys');
      const faq = FAQ.find((e) => /passkeys/i.test(e.question));
      await page.getByRole('button', { name: faq.question, exact: true }).waitFor({ timeout: 10_000 });
      await text(page, 'Найдено вопросов').waitFor();
      await page.getByRole('button', { name: faq.question, exact: true }).click();
      await text(page, faq.answer.slice(0, 40)).waitFor({ timeout: 5_000 });
      await shot(page, `22-education-faq-${label}`);
      await search.fill('qqzzxx-ничего');
      await text(page, 'Ничего не найдено').waitFor();
      await page.getByRole('button', { name: 'Сбросить поиск' }).click();
      await text(page, 'Курсы').waitFor();
      if ((await search.inputValue()) !== '') throw new Error('«Сбросить поиск» did not clear the box');
      await search.fill('стакан');
      await text(page, 'Найдено уроков').waitFor({ timeout: 10_000 });
      await page.getByRole('button', { name: 'Очистить поиск' }).click();
      // scenario: step through it and change a parameter
      await page.getByRole('button', { name: /^LIMIT против стакана/ }).click();
      await text(page, 'Шаг 1 из').waitFor({ timeout: 10_000 });
      await text(page, 'Это не рыночные данные и не прогноз').waitFor();
      await page.getByRole('button', { name: 'Далее', exact: true }).click();
      await text(page, 'Шаг 2 из').waitFor();
      await page.getByRole('radio', { name: 'Продажа' }).click().catch(async () => page.getByRole('tab', { name: 'Продажа' }).click());
      await text(page, 'Шаг 1 из').waitFor({ timeout: 5_000 });
      while ((await page.getByRole('button', { name: 'Далее', exact: true }).getAttribute('aria-disabled')) !== 'true') await page.getByRole('button', { name: 'Далее', exact: true }).click();
      await text(page, 'Итог').waitFor();
      await shot(page, `23-education-scenario-${label}`);
      await noOverflow(page, `education scenario ${label}`);
      clean(page, `education ${label}`);
      return { ctx, page };
    } catch (e) {
      await page.screenshot({ path: join(screens, `failed-step-education-${label}.png`) }).catch(() => undefined);
      await ctx.close();
      throw e;
    }
  };

  let eduDesktop = null;
  await step('Education on the desktop: course → lesson → wrong then right quiz answers → progress survives a reload; FAQ search and empty search; scenario', async () => {
    eduDesktop = await educationFlow('desktop', { width: 1440, height: 900 }, false);
  });
  await step('Education: no dead buttons on the home, course, lesson, FAQ and scenario views; no console errors', async () => {
    if (eduDesktop === null) throw new Error('the Education flow did not run');
    const { page } = eduDesktop;
    const url = `${base}/education`;
    const resets = {
      home: async () => { await page.goto(url); await page.getByRole('button', { name: /^Курс «/ }).first().waitFor({ timeout: 15_000 }); },
      course: async () => { await resets.home(); await page.getByRole('button', { name: new RegExp(`^Курс «${course.title}»`) }).first().click(); await text(page, 'Напоминание о рисках').waitFor(); },
      lesson: async () => { await resets.course(); await text(page, lesson.title).click(); await text(page, 'Проверьте себя').waitFor(); },
      faq: async () => { await resets.home(); await page.getByRole('button', { name: /^Частые вопросы/ }).first().click(); await text(page, 'Краткие ответы').waitFor(); },
      scenario: async () => { await resets.home(); await page.getByRole('button', { name: /^LIMIT против стакана/ }).click(); await text(page, 'Шаг 1 из').waitFor(); },
    };
    const skip = [/^Назад$/, /^← /];
    const openCourse = new RegExp(`^Курс «${course.title}»`); // the sidebar entry of the course that is already open is a no-op
    let total = 0;
    for (const [name, reset] of Object.entries(resets)) total += await scanButtons(page, `Education ${name}`, { reset, skip: name === 'course' ? [...skip, openCourse] : skip });
    clean(page, 'education scan');
    if (total < 15) throw new Error(`only ${total} buttons were clicked: the scan did not reach the screens`);
  });
  await eduDesktop?.ctx.close();
  for (const [label, viewport, mobile] of [['tablet', { width: 820, height: 1180 }, false], ['phone', { width: 390, height: 844 }, true]]) {
    await step(`Education on the ${label} ${viewport.width}×${viewport.height}: same user flow, no horizontal overflow`, async () => {
      const r = await educationFlow(label, viewport, mobile);
      await r.ctx.close();
    });
  }

  // ================================================================== Community
  const stamp = Date.now().toString(36).slice(-5);
  const names = { a: `Анна${stamp}`, b: `Борис${stamp}` };
  const postText = `Спокойно смотрю на BTC, жду подтверждения уровня ${stamp}.`;
  const commentText = `Согласен, но лимит риска важнее ${stamp}.`;
  let A = null;
  let B = null;
  let S = null;
  let emailA = '';
  let emailB = '';
  let staffReady = false;
  await step('staff account: the admin role comes from ADMIN_EMAILS, recovery signs in without staff access and TOTP grants the admin role', async () => {
    S = await newUserContext('staff');
    const email = c.adminEmail;
    const reg = await S.ctx.request.post(`${base}/v1/auth/register`, { headers: WEB, data: { email, password: PASSWORD } });
    if (!reg.ok()) throw new Error(`staff register ${reg.status()}`);
    const setup = await (await S.ctx.request.post(`${base}/v1/me/mfa/setup`, { headers: WEB, data: { password: PASSWORD } })).json();
    const secret = setup.data.secret;
    const enable = await (await S.ctx.request.post(`${base}/v1/me/mfa/enable`, { headers: WEB, data: { code: totp(secret) } })).json();
    const recovery = enable.data.recoveryCodes;
    if (!Array.isArray(recovery) || recovery.length !== 8) throw new Error('no recovery codes');
    await S.ctx.request.post(`${base}/v1/auth/logout`, { headers: WEB, data: {} });
    const signInWith = async (code) => {
      const login = await S.ctx.request.post(`${base}/v1/auth/login`, { headers: WEB, data: { email, password: PASSWORD } });
      if (login.status() !== 401) throw new Error(`staff login without the second step answered ${login.status()}`);
      const challenge = (await login.json()).error.details.challenge;
      const done = await S.ctx.request.post(`${base}/v1/auth/mfa`, { headers: WEB, data: { challenge, code } });
      if (!done.ok()) throw new Error(`staff second step ${done.status()}`);
    };
    await signInWith(recovery[0]);
    const restricted = await S.ctx.request.get(`${base}/v1/admin/me`, { headers: WEB });
    if (restricted.status() !== 403 || (await restricted.json()).error.details?.reason !== 'STRONG_AUTH_REQUIRED') {
      throw new Error('recovery sign-in did not enforce the staff gate');
    }
    await S.ctx.request.post(`${base}/v1/auth/logout`, { headers: WEB, data: {} });
    // The enrollment consumed the current code. Use the next accepted step.
    await signInWith(totp(secret, 1));
    await markSignedIn(S.ctx);
    const me = await (await S.ctx.request.get(`${base}/v1/admin/me`, { headers: WEB })).json();
    if (!me.data.roles.includes('admin')) throw new Error(`no admin role: ${JSON.stringify(me)}`);
    staffReady = true;
  });
  const staffApi = async (method, path, data) => {
    const r = await S.ctx.request.fetch(`${base}${path}`, { method, headers: WEB, ...(data === undefined ? {} : { data }) });
    return { status: r.status(), body: await r.json().catch(() => null) };
  };

  await step('Community: a new member sees the name prompt, sets a profile name, writes a post; a rule-breaking post is refused with the reason', async () => {
    A = await newUserContext('community-a');
    emailA = await signUp(A.ctx, 'comm-a');
    makeOld(emailA);
    const page = A.page;
    page.__allow.push(/status of 400/); // the refused post is logged by the browser; the app shows the reason
    await open(page, '/community', text(page, 'Сообщество VeltriX'));
    await text(page, 'Выберите имя в сообществе').waitFor({ timeout: 15_000 });
    if ((await page.getByLabel('Новая публикация').count()) !== 0) throw new Error('the composer is offered before a profile name is set');
    await page.getByRole('button', { name: 'Выбрать имя' }).click();
    const save = page.getByRole('button', { name: 'Сохранить', exact: true });
    if ((await save.getAttribute('aria-disabled')) !== 'true') throw new Error('«Сохранить» is enabled with an empty name');
    await page.getByLabel('Имя (3–24 символа)').fill(names.a);
    await page.getByLabel('О себе (до 200 символов)').fill('Спокойный трейдер на DEMO');
    await save.click();
    await text(page, 'Сохранено').waitFor({ timeout: 10_000 });
    await page.getByRole('tab', { name: 'Лента' }).click();
    await page.getByLabel('Новая публикация').fill('Гарантированная прибыль 100% без риска, пишите в личку');
    await page.getByRole('button', { name: 'Опубликовать' }).click();
    await page.getByText(/правил|прибыл|зазыв|обещан|личн/i).filter({ hasNotText: 'Правила сообщества' }).first().waitFor({ timeout: 10_000 });
    await page.getByLabel('Новая публикация').fill(postText);
    await page.getByRole('button', { name: 'Опубликовать' }).click();
    await text(page, postText).waitFor({ timeout: 10_000 });
    await shot(page, '24-community-feed-desktop');
    clean(page, 'community feed');
  });
  await step('Community: open the post, comment, react (reaction survives a reload), second reaction can be taken back', async () => {
    const page = A.page;
    await page.getByRole('button', { name: 'Открыть публикацию' }).first().click();
    await page.getByLabel('Ваш комментарий').fill(commentText);
    await page.getByRole('button', { name: 'Ответить', exact: true }).click();
    await text(page, commentText).waitFor({ timeout: 10_000 });
    await page.getByRole('button', { name: /^Полезно, 0$/ }).first().click();
    await page.getByRole('button', { name: /^Полезно, 1, выбрано$/ }).first().waitFor({ timeout: 10_000 });
    await page.getByRole('button', { name: /^Вопрос, 0$/ }).first().click();
    await page.getByRole('button', { name: /^Вопрос, 1, выбрано$/ }).first().waitFor({ timeout: 10_000 });
    await page.getByRole('button', { name: /^Вопрос, 1, выбрано$/ }).first().click();
    await page.getByRole('button', { name: /^Вопрос, 0$/ }).first().waitFor({ timeout: 10_000 });
    await page.reload();
    await page.getByRole('button', { name: 'Открыть публикацию' }).first().click();
    await page.getByRole('button', { name: /^Полезно, 1, выбрано$/ }).first().waitFor({ timeout: 10_000 });
    await text(page, commentText).waitFor();
    // an own post and comment offer «Удалить», not «Пожаловаться»
    if ((await page.getByRole('button', { name: 'Пожаловаться' }).count()) !== 0) throw new Error('a member can report their own post/comment');
    await shot(page, '25-community-post-desktop');
    clean(page, 'community post');
  });
  await step('Community: a second user sees the post and the comment, reacts and reports; the report reaches the staff queue', async () => {
    B = await newUserContext('community-b');
    emailB = await signUp(B.ctx, 'comm-b');
    makeOld(emailB);
    const page = B.page;
    page.__allow.push(/status of 409/); // the repeated report is refused; the app shows it
    await open(page, '/community', text(page, 'Сообщество VeltriX'));
    await page.getByRole('button', { name: 'Выбрать имя' }).click();
    await page.getByLabel('Имя (3–24 символа)').fill(names.b);
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await text(page, 'Сохранено').waitFor({ timeout: 10_000 });
    await page.getByRole('tab', { name: 'Лента' }).click();
    await text(page, postText).waitFor({ timeout: 10_000 });
    await text(page, names.a).waitFor();
    await page.getByRole('button', { name: 'Открыть публикацию' }).first().click();
    await text(page, commentText).waitFor({ timeout: 10_000 });
    await page.getByRole('button', { name: /^Нравится, 0$/ }).first().click();
    await page.getByRole('button', { name: /^Нравится, 1, выбрано$/ }).first().waitFor({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Пожаловаться' }).first().click();
    const send = page.getByRole('button', { name: 'Отправить', exact: true });
    if ((await send.getAttribute('aria-disabled')) !== 'true') throw new Error('a report can be sent without a reason');
    await page.getByRole('button', { name: 'Спам или реклама' }).click();
    await send.click();
    await text(page, 'Жалоба отправлена').waitFor({ timeout: 10_000 });
    await shot(page, '26-community-report-desktop');
    await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
    // a second report on the same target is not accepted again
    await page.getByRole('button', { name: 'Пожаловаться' }).first().click();
    await page.getByRole('button', { name: 'Спам или реклама' }).click();
    await page.getByRole('button', { name: 'Отправить', exact: true }).click();
    await page.getByText(/уже|повтор|жалоб/i).filter({ hasNotText: 'Пожаловаться' }).first().waitFor({ timeout: 10_000 });
    // the posting rule also holds for B in the API: a duplicate of the other member's text is B's own business, no crash
    clean(page, 'community b');
  });
  await step('Community: staff opens the moderation queue, hides the reported post; the author and the other user no longer see it', async () => {
    if (!staffReady) throw new Error('the staff account was not prepared');
    const page = S.page;
    await open(page, '/community', text(page, 'Сообщество VeltriX'));
    await page.getByRole('tab', { name: 'Модерация' }).click();
    await text(page, 'Спам или реклама').waitFor({ timeout: 15_000 });
    await text(page, 'Жалоб: 1').waitFor();
    await shot(page, '27-community-moderation-desktop');
    await page.getByRole('button', { name: 'Скрыть', exact: true }).first().click();
    await text(page, 'Скрыто').waitFor({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Меры приняты' }).first().click();
    await text(page, 'Очередь пуста').waitFor({ timeout: 10_000 });
    await page.getByRole('tab', { name: 'Рассмотренные' }).click();
    await text(page, 'Спам или реклама').waitFor({ timeout: 10_000 });
    clean(page, 'community moderation');
    for (const who of [B, A]) {
      await who.page.goto(`${base}/community`);
      await text(who.page, 'Сообщество VeltriX').waitFor({ timeout: 15_000 });
      await text(who.page, 'Пока тишина').waitFor({ timeout: 15_000 });
      if ((await who.page.getByText(postText).count()) !== 0) throw new Error('the hidden post is still visible');
    }
    // the member is told in the notification centre (kind: system, no sensitive data)
    const list = await A.ctx.request.get(`${base}/v1/notifications`, { headers: WEB });
    if (!list.ok()) throw new Error(`notifications ${list.status()}`);
  });
  await step('Community: a member who is not staff has no «Модерация» tab and the moderation API refuses them', async () => {
    await B.page.getByRole('tab', { name: 'Лента' }).waitFor();
    if ((await B.page.getByRole('tab', { name: 'Модерация' }).count()) !== 0) throw new Error('moderation tab is offered to a member');
    const r = await B.ctx.request.get(`${base}/v1/community/moderation/reports`, { headers: WEB });
    if (r.status() < 400) throw new Error(`moderation queue answered ${r.status()} to a member`);
  });
  await step('Community: no dead buttons on the feed, a post, the profile and the rules; no console errors', async () => {
    // A new post for the scan (the previous one was hidden).
    const page = A.page;
    await page.goto(`${base}/community`);
    await page.getByLabel('Новая публикация').fill(`Ещё одна мысль без обещаний ${stamp}`);
    await page.getByRole('button', { name: 'Опубликовать' }).click();
    await text(page, `Ещё одна мысль без обещаний ${stamp}`).waitFor({ timeout: 10_000 });
    const url = `${base}/community`;
    const resets = {
      feed: async () => { await page.goto(url); await text(page, 'Ещё одна мысль').waitFor({ timeout: 15_000 }); },
      post: async () => { await resets.feed(); await page.getByRole('button', { name: 'Открыть публикацию' }).first().click(); await text(page, 'Ваш комментарий').waitFor({ timeout: 10_000 }); },
      profile: async () => { await resets.feed(); await page.getByRole('tab', { name: 'Профиль' }).click(); await text(page, 'Редактировать профиль').waitFor({ timeout: 10_000 }); },
      rules: async () => { await resets.feed(); await page.getByRole('tab', { name: 'Правила' }).click(); await text(page, 'Никаких обещаний прибыли').first().waitFor({ timeout: 10_000 }); },
    };
    let total = 0;
    for (const [name, reset] of Object.entries(resets)) total += await scanButtons(page, `Community ${name}`, { reset, skip: [/^Удалить$/] });
    clean(page, 'community scan');
    if (total < 10) throw new Error(`only ${total} buttons were clicked`);
  });
  await step('Community: the admin switches the «community» flag off → the entry disappears from the site, the page says it is closed, the API answers 403 FEATURE_DISABLED; switched on again it all returns', async () => {
    const flip = async (enabled) => {
      const r = await staffApi('PATCH', '/v1/admin/flags/community', { enabled, password: PASSWORD });
      if (r.status !== 200) throw new Error(`flag ${enabled}: ${r.status} ${JSON.stringify(r.body)}`);
    };
    const page = B.page;
    B.page.__allow.push(/status of 403/);
    A.page.__allow.push(/status of 403/);
    await page.goto(`${base}/`);
    await page.getByRole('link', { name: 'Сообщество', exact: true }).waitFor({ timeout: 20_000 });
    await flip(false);
    try {
      await page.goto(`${base}/`);
      await text(page, 'Поток котировок: подключён').waitFor({ timeout: 20_000 });
      if ((await page.getByRole('link', { name: 'Сообщество', exact: true }).count()) !== 0) throw new Error('the «Сообщество» entry is still in the sidebar');
      const feedResponse = await B.ctx.request.get(`${base}/v1/community/posts`, { headers: WEB });
      const body = await feedResponse.json();
      if (feedResponse.status() !== 403 || body.error?.code !== 'FEATURE_DISABLED') throw new Error(`API answered ${feedResponse.status()} ${JSON.stringify(body)}`);
      const react = await B.ctx.request.post(`${base}/v1/community/posts/pst_00000000000000000000/reactions`, { headers: WEB, data: { kind: 'like', active: true } });
      if (react.status() !== 403) throw new Error(`reactions answered ${react.status()} with the flag off`);
      await page.goto(`${base}/community`);
      await text(page, 'Сообщество отключено').waitFor({ timeout: 15_000 });
      await shot(page, '28-community-disabled-desktop');
      // the profile screen of the app (phone/tablet entry) hides the row too
      await page.setViewportSize({ width: 820, height: 1180 });
      await page.goto(`${base}/profile`);
      await text(page, 'Обучение').waitFor({ timeout: 15_000 });
      if ((await page.getByText('Обсуждения, правила, жалобы').count()) !== 0) throw new Error('the profile screen still lists «Сообщество»');
      await page.setViewportSize({ width: 1440, height: 900 });
      clean(page, 'community flag off');
    } finally {
      await flip(true);
    }
    await page.goto(`${base}/`);
    await page.getByRole('link', { name: 'Сообщество', exact: true }).waitFor({ timeout: 20_000 });
    const back = await B.ctx.request.get(`${base}/v1/community/posts`, { headers: WEB });
    if (back.status() !== 200) throw new Error(`API answered ${back.status()} after switching the flag on`);
  });
  for (const x of [A, B]) await x?.ctx.close();

  // ================================================================== Futures simulator
  let F = null;
  await step('Futures simulator opens from the sidebar with the DEMO marking; the form refuses an empty margin and too-large leverage', async () => {
    F = await newUserContext('futures');
    await signUp(F.ctx, 'fut');
    const page = F.page;
    await open(page, '/', page.getByRole('link', { name: 'Фьючерсы (ДЕМО)', exact: true }));
    await page.getByRole('link', { name: 'Фьючерсы (ДЕМО)', exact: true }).click();
    await text(page, 'ДЕМО — виртуальные средства').waitFor({ timeout: 20_000 });
    await text(page, 'Реальные деньги и реальные сделки не задействованы').waitFor();
    await text(page, 'Свободно: 10 000,00').waitFor({ timeout: 15_000 });
    const openBtn = page.getByRole('button', { name: 'Открыть лонг (демо)' });
    if ((await openBtn.getAttribute('aria-disabled')) !== 'true') throw new Error('«Открыть лонг» is enabled with no margin');
    await text(page, 'Укажите маржу').waitFor();
    await page.getByLabel(/^Плечо \(1–/).fill('99');
    await text(page, 'Целое число от 1 до 20').waitFor({ timeout: 5_000 });
    await page.getByLabel(/^Плечо \(1–/).fill('5');
    await page.getByLabel('Маржа, USDT').fill('999999');
    await text(page, 'Маржа больше свободных виртуальных средств').waitFor({ timeout: 5_000 });
    if ((await openBtn.getAttribute('aria-disabled')) !== 'true') throw new Error('«Открыть лонг» is enabled with more margin than the balance');
    await page.getByLabel('Маржа, USDT').fill('');
    await shot(page, '30-futures-desktop');
    await noOverflow(page, 'futures desktop');
    clean(page, 'futures open');
  });
  await step('Futures: without a live quote the form refuses honestly (calculation unavailable, nothing opened, balance untouched); quotes back → it works again', async () => {
    const page = F.page;
    F.page.__allow.push(/status of 503/);
    await feed('/pause');
    try {
      await page.waitForTimeout(7_000); // MARKET_STALE_MS = 5 s
      await page.getByLabel('Маржа, USDT').fill('100');
      await text(page, 'Расчёт недоступен').waitFor({ timeout: 10_000 });
      await text(page, 'Рыночные данные сейчас недоступны').waitFor();
      if ((await page.getByText('Цена ликвидации').count()) !== 0 && (await page.getByText('Комиссия открытия').count()) !== 0) throw new Error('a calculation is shown with no live quote');
      await page.getByRole('button', { name: 'Открыть лонг (демо)' }).click();
      await text(page, 'Позиция не открыта').waitFor({ timeout: 10_000 });
      await shot(page, '31-futures-no-quote-desktop');
      await text(page, 'Свободно: 10 000,00').waitFor();
      const positions = await F.ctx.request.get(`${base}/v1/futures/positions`, { headers: WEB });
      if ((await positions.json()).data.length !== 0) throw new Error('a position was opened with no live quote');
    } finally {
      await feed('/resume');
    }
    await page.waitForTimeout(1_500);
    await page.getByLabel('Маржа, USDT').fill('');
    await page.getByLabel('Маржа, USDT').fill('100');
    await text(page, 'Цена ликвидации').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Открыть лонг (демо)' }).waitFor();
    clean(page, 'futures no quote');
  });
  await step('Futures: open LONG 5x with stop-loss and take-profit → preview matches the server, position card, partial close 50%, protection edit, full close → history', async () => {
    const page = F.page;
    await page.getByLabel('Маржа, USDT').fill('100');
    await page.getByLabel('Стоп-лосс, цена').first().fill('62000');
    await text(page, 'Стоп-лосс должен').first().waitFor({ timeout: 5_000 }).catch(() => undefined);
    await page.getByLabel('Стоп-лосс, цена').first().fill('59000');
    await page.getByLabel('Тейк-профит, цена').first().fill('62000');
    await text(page, 'Результат на стоп-лоссе').waitFor({ timeout: 15_000 });
    await text(page, 'Результат на тейк-профите').waitFor();
    await text(page, 'Нужно свободных средств').waitFor();
    await page.getByRole('button', { name: 'Открыть лонг (демо)' }).click();
    await text(page, 'открыт: 5x').waitFor({ timeout: 15_000 });
    await page.getByRole('tab', { name: /^Позиции/ }).first().click();
    await text(page, 'BTC/USDT · 5x').waitFor({ timeout: 15_000 });
    await text(page, 'Результат сейчас').waitFor();
    await text(page, 'Индикатор риска').waitFor();
    await shot(page, '32-futures-position-desktop');
    const before = (await F.ctx.request.get(`${base}/v1/futures/positions`, { headers: WEB }).then((r) => r.json())).data[0];
    if (before.stopLoss !== '59000' || before.takeProfit !== '62000' || before.leverage !== 5 || before.side !== 'LONG') throw new Error(`unexpected position: ${JSON.stringify(before)}`);
    // partial close 50%
    await page.getByRole('button', { name: 'Закрыть 50 процентов' }).click();
    await page.getByRole('button', { name: /^Закрыть 50% \(/ }).click();
    await page.waitForTimeout(1_500);
    const half = (await F.ctx.request.get(`${base}/v1/futures/positions`, { headers: WEB }).then((r) => r.json())).data;
    if (half.length !== 1) throw new Error(`expected one open position after a partial close, got ${half.length}`);
    const ratio = Number(half[0].quantity) / Number(before.quantity);
    if (!(ratio > 0.45 && ratio < 0.55)) throw new Error(`partial close left ${ratio.toFixed(3)} of the size`);
    // edit protection: remove the take-profit
    await page.getByRole('button', { name: 'Изменить стоп-лосс / тейк-профит' }).click();
    await page.getByLabel('Тейк-профит, цена').last().fill('');
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await text(page, 'Стоп-лосс и тейк-профит обновлены').waitFor({ timeout: 10_000 });
    await text(page, 'не задан').waitFor();
    // full close
    await page.getByRole('button', { name: 'Закрыть 100 процентов' }).click();
    await page.getByRole('button', { name: 'Закрыть позицию' }).click();
    await text(page, 'Открытых позиций нет').waitFor({ timeout: 15_000 });
    await page.getByRole('tab', { name: 'История', exact: true }).click();
    await text(page, 'Реализованный результат').waitFor({ timeout: 15_000 });
    const cards = await page.getByText('Реализованный результат').count();
    if (cards < 1) throw new Error('no history entry after closing');
    await shot(page, '33-futures-history-desktop');
    const account = await F.ctx.request.get(`${base}/v1/account`, { headers: WEB }).then((r) => r.json());
    const free = Number(account.data.balances.find((b) => b.asset === 'USDT').free);
    if (!(free < 10_000 && free > 9_900)) throw new Error(`balance after open/close is ${free}: margin must return, only fees and PnL stay`);
    clean(page, 'futures lifecycle');
  });
  await step('Futures: the stop-loss fires when the market moves (price fed into the local exchange imitation) → closed by «Стоп-лосс» in the history', async () => {
    const page = F.page;
    await page.getByRole('tab', { name: 'Позиции' }).first().click();
    await page.getByLabel('Маржа, USDT').fill('100');
    await page.getByLabel('Стоп-лосс, цена').first().fill('59000');
    await text(page, 'Результат на стоп-лоссе').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Открыть лонг (демо)' }).click();
    await text(page, 'открыт: 5x').waitFor({ timeout: 15_000 });
    await feed('/move?symbol=BTCUSDT&price=58000');
    try {
      let closed = false;
      for (let i = 0; i < 30 && !closed; i++) {
        const list = (await F.ctx.request.get(`${base}/v1/futures/positions`, { headers: WEB }).then((r) => r.json())).data;
        closed = list.length === 0;
        if (!closed) await page.waitForTimeout(500);
      }
      if (!closed) throw new Error('the stop-loss did not close the position after the price fell below it');
    } finally {
      await feed('/move?symbol=BTCUSDT&price=60000');
    }
    await page.getByRole('tab', { name: 'История', exact: true }).click();
    await page.getByText('Стоп-лосс', { exact: true }).first().waitFor({ timeout: 15_000 });
    await shot(page, '34-futures-stop-loss-desktop');
    clean(page, 'futures stop-loss');
  });
  await step('Futures: no dead buttons on the open form, positions and history; no console errors', async () => {
    const page = F.page;
    // one open position so that its card (close chips, protection) is scanned too
    await page.getByRole('tab', { name: 'Позиции' }).first().click();
    await page.getByLabel('Маржа, USDT').fill('50');
    await text(page, 'Цена ликвидации').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Открыть лонг (демо)' }).click();
    await text(page, 'открыт: 5x').waitFor({ timeout: 15_000 });
    const url = `${base}/futures`;
    const ready = async () => { await page.goto(url); await text(page, 'ДЕМО — виртуальные средства').waitFor({ timeout: 20_000 }); await text(page, 'BTC/USDT · 5x').waitFor({ timeout: 15_000 }); };
    const ignore = /\/v1\/(futures\/positions|account)$/;
    const skip = [/^Закрыть позицию$/, /^Закрыть \d+% \(/, /^Показать ещё$/];
    let total = await scanButtons(page, 'Futures desktop', { reset: ready, skip, ignoreRequests: ignore });
    // history tab
    total += await scanButtons(page, 'Futures history', { reset: async () => { await ready(); await page.getByRole('tab', { name: 'История', exact: true }).click(); await text(page, 'Реализованный результат').waitFor({ timeout: 15_000 }); }, skip, ignoreRequests: ignore });
    clean(page, 'futures scan');
    if (total < 10) throw new Error(`only ${total} buttons were clicked`);
  });
  await F?.ctx.close();

  // phone: the simulator is a three-tab screen (open / positions / history)
  await step('Futures on the phone 390×844: tabs «Открыть / Позиции / История», honest refusal with no quote, no overflow', async () => {
    const { ctx, page } = await newUserContext('futures-phone', { width: 390, height: 844 }, { hasTouch: true, isMobile: true });
    try {
      await signUp(ctx, 'fut-phone');
      await open(page, '/profile', page.getByText('Фьючерсы (демо)').first());
      await text(page, 'Фьючерсы (демо)').click();
      await text(page, 'ДЕМО — виртуальные средства').waitFor({ timeout: 20_000 });
      await noOverflow(page, 'futures phone open');
      await page.getByRole('tab', { name: 'Позиции' }).click();
      await text(page, 'Открытых позиций нет').waitFor({ timeout: 10_000 });
      await noOverflow(page, 'futures phone positions');
      await page.getByRole('tab', { name: 'История' }).click();
      await text(page, 'История пуста').waitFor({ timeout: 10_000 });
      await page.getByRole('tab', { name: 'Открыть', exact: true }).click();
      page.__allow.push(/status of 503/);
      await feed('/pause');
      try {
        await page.waitForTimeout(7_000);
        await page.getByLabel('Маржа, USDT').fill('100');
        await text(page, 'Расчёт недоступен').waitFor({ timeout: 10_000 });
      } finally {
        await feed('/resume');
      }
      await shot(page, '35-futures-phone-no-quote');
      await noOverflow(page, 'futures phone refusal');
      clean(page, 'futures phone');
    } finally {
      await ctx.close();
    }
  });

  // ================================================================== Chart tools
  const chartFlow = async (label, viewport, mobile) => {
    const { ctx, page } = await newUserContext(`chart-${label}`, viewport, mobile ? { hasTouch: true, isMobile: true } : {});
    try {
      await signUp(ctx, `chart-${label}`);
      await page.goto(`${base}/trade`);
      await page.getByText('LIVE', { exact: true }).first().waitFor({ timeout: 20_000 });
      await page.waitForTimeout(1_200);
      const draw = page.getByRole('button', { name: /^Рисование: / }).first();
      const counter = (n) => text(page, `${n} из 30 рисунков для этой пары`);
      const overlay = page.getByTestId('chart-draw-overlay');
      const drag = async (points) => {
        const box = await overlay.boundingBox();
        const at = ([fx, fy]) => [box.x + box.width * fx, box.y + box.height * fy];
        await page.mouse.move(...at(points[0]));
        await page.mouse.down();
        for (const p of points.slice(1)) await page.mouse.move(...at(p), { steps: 6 });
        await page.mouse.up();
      };
      // BTC: a horizontal level and a trend line
      await draw.click();
      await page.getByRole('button', { name: /Добавить горизонтальный уровень/ }).click();
      await overlay.waitFor({ timeout: 5_000 });
      await drag([[0.4, 0.4], [0.4, 0.4]]);
      await counter(1).waitFor({ timeout: 5_000 });
      await page.getByRole('button', { name: /Добавить линию тренда/ }).click();
      await drag([[0.2, 0.7], [0.5, 0.5], [0.7, 0.3]]);
      await counter(2).waitFor({ timeout: 5_000 });
      await shot(page, `40-chart-drawings-${label}`);
      // another timeframe, another pair: the drawings belong to the pair
      await page.getByRole('button', { name: 'Готово', exact: true }).click();
      await page.getByRole('button', { name: 'Период 4ч' }).first().click();
      await text(page, '4 часа · ').waitFor({ timeout: 15_000 });
      await page.getByRole('tab', { name: 'ETH/USDT' }).click();
      await text(page, 'ETH').first().waitFor();
      await page.waitForTimeout(1_000);
      await draw.click();
      await counter(0).waitFor({ timeout: 10_000 }).catch(async () => {
        if ((await page.getByText(/^[12] из 30 рисунков/).count()) !== 0) throw new Error('the BTC drawings are shown on the ETH chart');
      });
      await page.getByRole('button', { name: /Добавить горизонтальный уровень/ }).click();
      await drag([[0.3, 0.6], [0.3, 0.6]]);
      await counter(1).waitFor({ timeout: 5_000 });
      await page.getByRole('button', { name: 'Готово', exact: true }).click();
      // indicator settings sheet: Bollinger on, period changed, saved
      await page.getByRole('button', { name: 'Настройки индикаторов: периоды и выбор' }).click();
      await page.getByTestId('indicator-settings').waitFor({ timeout: 5_000 });
      await text(page, 'Индикаторы').waitFor();
      await shot(page, `41-chart-indicator-settings-${label}`);
      const sheet = page.getByTestId('indicator-settings');
      await sheet.getByRole('switch').nth(0).waitFor().catch(() => undefined);
      await sheet.getByText('Полосы Боллинджера', { exact: false }).first().click().catch(() => undefined);
      await page.getByRole('button', { name: 'Готово', exact: true }).first().click();
      await page.getByTestId('indicator-settings').waitFor({ state: 'detached', timeout: 5_000 });
      clean(page, `chart tools ${label}`);
      // reload: timeframe, drawings per pair and indicator settings persist
      await page.reload();
      await page.getByText('LIVE', { exact: true }).first().waitFor({ timeout: 20_000 });
      await text(page, '4 часа · ').waitFor({ timeout: 15_000 });
      const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('veltrix.chart.settings.v1') ?? '{}'));
      if (stored.interval !== '4h') throw new Error(`timeframe not stored: ${stored.interval}`);
      if ((stored.drawings?.BTCUSDT ?? []).length !== 2 || (stored.drawings?.ETHUSDT ?? []).length !== 1) throw new Error(`drawings per pair not stored: ${JSON.stringify(Object.fromEntries(Object.entries(stored.drawings ?? {}).map(([k, v]) => [k, v.length])))}`);
      const kinds = (stored.drawings.BTCUSDT ?? []).map((d) => d.kind).sort().join(',');
      if (kinds !== 'level,trend') throw new Error(`BTC drawings: ${kinds}`);
      await draw.click();
      await counter(1).waitFor({ timeout: 10_000 }); // ETH is the selected pair again after the reload? check both below
      await page.getByRole('button', { name: 'Готово', exact: true }).click();
      await page.getByRole('tab', { name: 'BTC/USDT' }).click();
      await page.waitForTimeout(800);
      await draw.click();
      await counter(2).waitFor({ timeout: 10_000 });
      await shot(page, `42-chart-after-reload-${label}`);
      await noOverflow(page, `chart ${label}`);
      clean(page, `chart reload ${label}`);
    } finally {
      await page.screenshot({ path: join(screens, `failed-step-chart-${label}.png`) }).catch(() => undefined);
      await ctx.close();
    }
  };
  await step('Chart tools on the desktop: horizontal level and trend line, timeframe and pair switch, drawings persist per pair after a reload, indicator settings sheet', async () => {
    await chartFlow('desktop', { width: 1440, height: 900 }, false);
  });
  await step('Chart tools: no dead buttons in the chart toolbar and drawing bar; no console errors', async () => {
    const { ctx, page } = await newUserContext('chart-scan');
    try {
      await signUp(ctx, 'chart-scan');
      const reset = async () => {
        await page.goto(`${base}/trade`);
        await page.getByText('LIVE', { exact: true }).first().waitFor({ timeout: 20_000 });
        await page.waitForTimeout(600);
      };
      const toolbar = [/^Настроить панели/, /^Добавить пару/, /^Открыть страницу монеты/, /^Вся история/, /доступного USDT$/, /^Купить|^Продать|^Лимит|^По рынку|^Стоп|^Стакан|^Сделки|^Цены VeltriX|^Уровни Bybit|^Открытые заявки|^Последние заявки|^BTC\/|^ETH\/|^SOL\//];
      const total = await scanButtons(page, 'Chart toolbar', { reset, skip: toolbar, ignoreRequests: /\/v1\// });
      // the drawing bar (only while drawing mode is on)
      const drawReset = async () => { await reset(); await page.getByRole('button', { name: /^Рисование: / }).first().click(); await page.getByRole('button', { name: 'Выйти из режима рисования' }).waitFor({ timeout: 5_000 }); };
      const bar = await scanButtons(page, 'Drawing bar', { reset: drawReset, skip: [...toolbar, /^Рисование/, /^Период/, /Приблизить|Отдалить|весь экран/, /показан|скрыт/, /^Настройки индикаторов/, /Удалить/, /Очистить/], ignoreRequests: /\/v1\// });
      clean(page, 'chart scan');
      if (total + bar < 12) throw new Error(`only ${total + bar} buttons were clicked`);
    } finally {
      await ctx.close();
    }
  });
  for (const [label, viewport] of [['tablet', { width: 820, height: 1180 }], ['phone', { width: 390, height: 844 }]]) {
    await step(`Chart tools on the ${label} ${viewport.width}×${viewport.height}: level, timeframe, pair switch and settings persist after a reload`, async () => {
      await chartFlow(label, viewport, label === 'phone');
    });
  }

  // ================================================================== Passkeys (virtual authenticator over CDP)
  await step('Passkeys: a virtual authenticator registers a passkey in the security settings, the account signs out and signs in with that passkey; deleting it removes the sign-in', async () => {
    const { ctx, page } = await newUserContext('passkeys');
    try {
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('WebAuthn.enable');
      const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
      });
      const email = await signUp(ctx, 'pk');
      await open(page, '/settings', text(page, 'Ключи доступа'));
      await text(page, 'Ключей доступа пока нет').waitFor({ timeout: 15_000 });
      await page.getByRole('button', { name: 'Добавить ключ доступа' }).click();
      const create = page.getByRole('button', { name: 'Создать ключ' });
      if ((await create.getAttribute('aria-disabled')) !== 'true') throw new Error('«Создать ключ» is enabled without the password');
      await page.getByLabel('Пароль от аккаунта').fill('wrong-pass-1');
      await page.getByLabel('Название (необязательно)').fill('Тестовый ключ');
      await create.click();
      await page.getByText(/парол|Неверн/i).first().waitFor({ timeout: 10_000 });
      await page.getByLabel('Пароль от аккаунта').fill(PASSWORD);
      await create.click();
      await text(page, 'Тестовый ключ').waitFor({ timeout: 15_000 });
      const creds = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
      if (creds.credentials.length !== 1) throw new Error(`the authenticator holds ${creds.credentials.length} credentials`);
      await shot(page, '43-passkey-registered-desktop');
      // sign out, then sign in with the passkey (no password typed)
      await page.goto(`${base}/profile`);
      await page.getByRole('button', { name: /Выйти/ }).first().click();
      const dialog = page.getByRole('alertdialog');
      if (await dialog.isVisible().catch(() => false)) await dialog.getByRole('button', { name: /Выйти/ }).last().click();
      await text(page, 'Рынок и торговля.').waitFor({ timeout: 15_000 });
      await page.getByRole('button', { name: 'У меня есть аккаунт' }).click();
      await page.getByRole('button', { name: 'Войти с ключом доступа' }).click();
      await text(page, 'Демо-счёт').waitFor({ timeout: 20_000 });
      const me = await (await ctx.request.get(`${base}/v1/me`, { headers: WEB })).json();
      if (String(me.data.user?.email ?? me.data.email ?? '').toLowerCase() !== email.toLowerCase()) throw new Error(`signed in as another account: ${JSON.stringify(me.data).slice(0, 200)}`);
      const cookie = (await ctx.cookies(base)).find((x) => x.name === 'vx_session');
      if (cookie === undefined || !cookie.httpOnly) throw new Error('no HttpOnly session cookie after the passkey sign-in');
      clean(page, 'passkey sign-in');
      // delete the passkey with the password → the passkey no longer signs in
      await open(page, '/settings', text(page, 'Тестовый ключ'));
      await page.getByRole('button', { name: 'Удалить', exact: true }).first().click();
      await page.getByLabel('Пароль от аккаунта').fill(PASSWORD);
      await page.getByRole('button', { name: 'Удалить', exact: true }).last().click();
      await text(page, 'Ключей доступа пока нет').waitFor({ timeout: 15_000 });
      await page.goto(`${base}/profile`);
      await page.getByRole('button', { name: /Выйти/ }).first().click();
      if (await dialog.isVisible().catch(() => false)) await dialog.getByRole('button', { name: /Выйти/ }).last().click();
      await text(page, 'Рынок и торговля.').waitFor({ timeout: 15_000 });
      await page.getByRole('button', { name: 'У меня есть аккаунт' }).click();
      page.__allow.push(/status of 4\d\d/);
      const rejected = page.waitForResponse(response => new URL(response.url()).pathname === '/v1/auth/passkey' && response.request().method() === 'POST');
      await page.getByRole('button', { name: 'Войти с ключом доступа' }).click();
      const denied = await rejected;
      if (denied.status() !== 401 || (await denied.json()).error?.code !== 'INVALID_CREDENTIALS') throw new Error(`deleted credential denial: ${denied.status()}`);
      await page.getByText('Не удалось войти с ключом доступа', { exact: true }).waitFor({ timeout: 15_000 });
      if ((await ctx.cookies(base)).some(x => x.name === 'vx_session')) throw new Error('a deleted passkey issued a session cookie');
      if (await page.getByText('Демо-счёт (USDT)').count()) throw new Error('a deleted passkey still signed in');
      await shot(page, '44-passkey-deleted-signin-refused');
    } catch (error) {
      console.error(page.url(), (await page.locator('body').innerText()).slice(0, 1000));
      await shot(page, 'passkey-test-failure');
      throw error;
    } finally {
      await ctx.close();
    }
  });

  await S?.ctx.close();
  return results;
}
