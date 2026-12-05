import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createBrowserTokenStore } from '../browserTokenStore';
import { createMemoryTokenStore, WEB_COOKIE_SESSION } from '../client';

test('the website persists the cookie marker and deletes legacy bearer values', async () => {
  const storage = createMemoryTokenStore('legacy-preview-bearer');
  const website = createBrowserTokenStore(storage, true);

  assert.equal(await website.load(), null);
  assert.equal(await storage.load(), null);
  await website.save(WEB_COOKIE_SESSION);
  assert.equal(await createBrowserTokenStore(storage, true).load(), WEB_COOKIE_SESSION);
  await website.save('unexpected-bearer');
  assert.equal(await storage.load(), null);
  await website.save(WEB_COOKIE_SESSION);
  await website.clear();
  assert.equal(await storage.load(), null);
});

test('the browser preview deletes an old bearer and keeps a new bearer in the current page only', async () => {
  const storage = createMemoryTokenStore('legacy-preview-bearer');
  const preview = createBrowserTokenStore(storage, false);

  assert.equal(await preview.load(), null);
  assert.equal(await storage.load(), null);
  await preview.save('new-preview-bearer');
  assert.equal(await preview.load(), 'new-preview-bearer');
  assert.equal(await storage.load(), null);
  assert.equal(await createBrowserTokenStore(storage, false).load(), null);
  await preview.clear();
  assert.equal(await preview.load(), null);
});

test('preview sign-in and sign-out preserve a website cookie marker', async () => {
  const storage = createMemoryTokenStore(WEB_COOKIE_SESSION);
  const preview = createBrowserTokenStore(storage, false);

  assert.equal(await preview.load(), null);
  await preview.save('new-preview-bearer');
  await preview.clear();
  assert.equal(await storage.load(), WEB_COOKIE_SESSION);
});

test('the browser preview can sign in even when browser storage is unavailable', async () => {
  const unavailable = async () => { throw new Error('Storage unavailable'); };
  const preview = createBrowserTokenStore({ load: unavailable, save: unavailable, clear: unavailable }, false);

  await preview.save('new-preview-bearer');
  assert.equal(await preview.load(), 'new-preview-bearer');
  await preview.clear();
  assert.equal(await preview.load(), null);
});
