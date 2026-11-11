/**
 * Dry run of tools/android-e2e/flow.yaml on the web build of the SAME React Native screens (390 px,
 * phone layout), with the same local server (FAKE_AI=1). It interprets the Maestro commands the flow
 * uses with Maestro's matching rule (a selector is a regex that must match the WHOLE text or the
 * accessibility text). It catches outdated labels in minutes instead of an emulator cycle; it does NOT
 * replace the emulator run (native alerts, keyboard and the APK itself are only tested there).
 *   node tools/web-preview/build.mjs && node tools/android-e2e/simulate.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(join(dirname(fileURLToPath(import.meta.url)), '../web-preview/package.json'));
const { chromium } = require('playwright');
const here = dirname(fileURLToPath(import.meta.url));
const PAGE_PORT = 8098;

// --- a tiny parser for the subset of YAML the flow uses ---
function parseFlow(text) {
  const body = text.split(/^---$/m)[1];
  const lines = body.split('\n').filter((l) => l.trim() !== '' && !l.trim().startsWith('#'));
  const out = [];
  const unq = (v) => {
    v = v.trim();
    if (v.startsWith('"') && v.endsWith('"')) return JSON.parse(v);
    return v;
  };
  for (let i = 0; i < lines.length; i++) {
    const m = /^- (\w+):?\s*(.*)$/.exec(lines[i]);
    if (m === null) continue;
    const [, cmd, rest] = m;
    if (rest !== '') {
      out.push({ cmd, arg: unq(rest) });
      continue;
    }
    const opts = {};
    let sub = null;
    let itemIndent = -1;
    while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
      i++;
      const indent = /^\s*/.exec(lines[i])[0].length;
      const kv = /^\s+(\w+):\s*(.*)$/.exec(lines[i]);
      const item = /^\s+- (\w+):\s*(.*)$/.exec(lines[i]);
      if (item !== null) {
        (sub ??= []).push({ cmd: item[1], arg: item[2] === '' ? {} : unq(item[2]) });
        itemIndent = indent;
      } else if (kv !== null && kv[2] !== '') {
        const last = sub?.at(-1);
        if (last !== undefined && indent > itemIndent + 2 && typeof last.arg === 'object') last.arg[kv[1]] = unq(kv[2]);
        else opts[kv[1]] = unq(kv[2]);
      }
    }
    out.push({ cmd, arg: opts, sub });
  }
  return out;
}

const flow = parseFlow(readFileSync(join(here, 'flow.yaml'), 'utf8'));

const backend = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', 'src/dev/run-fake.ts'], {
  cwd: join(here, '../../backend'),
  env: { ...process.env, PORT: '8080', HOST: '127.0.0.1', LOG_LEVEL: 'warn', DATABASE_PATH: join(mkdtempSync(join(tmpdir(), 'vx-sim-')), 'sim.db'), EMAIL_VERIFICATION: 'off', FAKE_AI: '1', PASSWORD_SCRYPT_COST: '14', CORS_ALLOWED_ORIGINS: `http://127.0.0.1:${PAGE_PORT}`, WS_ALLOWED_ORIGINS: `http://127.0.0.1:${PAGE_PORT}` },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((resolve) => backend.stdout.on('data', (d) => String(d).includes('Press Ctrl+C') && resolve()));
const html = readFileSync(join(here, '../web-preview/dist/index.html'));
const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html)).listen(PAGE_PORT, '127.0.0.1');

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
await page.goto(`http://127.0.0.1:${PAGE_PORT}/`);

/** Elements whose whole text or accessibility text matches (Maestro rule), visible in the viewport. */
async function find(selector, { onScreen = true } = {}) {
  return page.evaluate(
    ([src, onScreen]) => {
      const re = new RegExp(`^(?:${src})$`, 's');
      const hits = [];
      for (const el of document.querySelectorAll('body *')) {
        const label = el.getAttribute('aria-label');
        const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
        const text = own !== '' ? own : el.children.length === 0 ? (el.textContent ?? '').trim() : '';
        const value = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : '';
        if (!((label !== null && re.test(label)) || (text !== '' && re.test(text)) || (value !== '' && re.test(value)) || (el.getAttribute('placeholder') !== null && re.test(el.getAttribute('placeholder'))))) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (getComputedStyle(el).visibility === 'hidden') continue;
        if (onScreen && (r.bottom <= 0 || r.top >= window.innerHeight)) continue;
        // Covered by something else (a sticky banner, a docked panel): not tappable, so not «visible».
        if (onScreen) {
          const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
          const host = (n) => n.closest('[role=button],[role=tab],[role=radio],[role=link],button,a,input,textarea');
          if (top === null || !(el.contains(top) || top.contains(el) || (host(el) !== null && host(el) === host(top)))) continue;
        }
        const interactive = el.matches('input, textarea, button, [role=button], [role=tab], [role=link], a, [tabindex]') ? 0 : 1;
        hits.push({ x: r.x + r.width / 2, y: r.y + r.height / 2, interactive, top: r.top });
      }
      return hits.sort((a, b) => a.interactive - b.interactive || a.top - b.top);
    },
    [selector, onScreen],
  );
}
async function waitVisible(selector, timeout) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if ((await find(selector)).length > 0) return;
    await page.waitForTimeout(250);
  }
  throw new Error(`"${selector}" is not visible (after ${timeout} ms)`);
}
async function tap(selector, index = 0, optional = false) {
  const end = Date.now() + 7_000;
  while (Date.now() < end) {
    const hits = await find(selector);
    if (hits.length > index) {
      if (process.env.SIM_DEBUG) console.log(`      tap "${selector}" at ${Math.round(hits[index].x)},${Math.round(hits[index].y)} (${hits.length} hits)`);
      await page.mouse.click(hits[index].x, hits[index].y);
      await page.waitForTimeout(400);
      return;
    }
    await page.waitForTimeout(250);
  }
  if (!optional) throw new Error(`tapOn "${selector}": no such element on screen`);
}
async function scrollUntilVisible(selector, direction, center = false) {
  for (let i = 0; i < 20; i++) {
    const hits = await find(selector);
    if (hits.length > 0) {
      // centerElement: the element is brought to the middle of the screen (Maestro does the same).
      if (center && Math.abs(hits[0].y - 422) > 60) {
        await page.mouse.move(195, 420);
        await page.mouse.wheel(0, hits[0].y - 422);
        await page.waitForTimeout(300);
      }
      return;
    }
    await page.mouse.move(195, 420);
    await page.mouse.wheel(0, direction === 'UP' ? -500 : 500);
    await page.waitForTimeout(300);
  }
  throw new Error(`scrollUntilVisible "${selector}" (${direction}): not found`);
}

const env = { EMAIL: `sim.${Date.now()}@example.com` };
const sub = (v) => (typeof v === 'string' ? v.replace(/\$\{(\w+)\}/g, (_, k) => env[k] ?? '') : v);
let n = 0;
async function run(cmds) {
  for (const { cmd, arg, sub: inner } of cmds) {
    n++;
    const a = sub(typeof arg === 'string' ? arg : arg.text ?? arg.visible ?? arg.element ?? arg.id ?? '');
    const label = `${String(n).padStart(3)} ${cmd} ${a}`;
    try {
      switch (cmd) {
        case 'launchApp':
        case 'stopApp':
          if (cmd === 'launchApp' && n > 1) await page.reload();
          break;
        case 'tapOn':
          if (typeof arg === 'object' && arg.id !== undefined) {
            const el = page.locator(`[data-testid="${arg.id}"]`).first();
            await el.waitFor({ timeout: 7_000 });
            await el.click();
            break;
          }
          await tap(a, Number(arg.index ?? 0), arg.optional === 'true');
          break;
        case 'extendedWaitUntil':
          await waitVisible(a, Number(arg.timeout ?? 10_000));
          break;
        case 'assertVisible':
          await waitVisible(a, 7_000);
          break;
        case 'inputText':
          await page.keyboard.type(a);
          break;
        case 'hideKeyboard':
        case 'waitForAnimationToEnd':
          break;
        case 'swipe': {
          // "50%,45%" → "50%,20%": the page under the finger scrolls by the distance of the drag.
          const pt = (v) => String(v).split(',').map((n, i) => (parseFloat(n) / 100) * (i === 0 ? 390 : 844));
          const [x0, y0] = pt(arg.start);
          const [, y1] = pt(arg.end);
          await page.mouse.move(x0, y0);
          await page.mouse.wheel(0, y0 - y1);
          await page.waitForTimeout(400);
          break;
        }
        case 'retry':
          await run(inner);
          n -= inner.length;
          break;
        case 'back':
          await tap('Назад');
          break;
        case 'scrollUntilVisible':
          await scrollUntilVisible(a, arg.direction ?? 'DOWN', arg.centerElement === 'true');
          break;
        case 'repeat':
          for (let i = 0; i < Number(arg.times); i++) await run(inner);
          n -= inner.length * Number(arg.times);
          break;
        case 'takeScreenshot':
          await page.screenshot({ path: join(here, `sim-${a.replace(/\W+/g, '_')}.png`) });
          break;
        default:
          throw new Error(`unknown command ${cmd}`);
      }
      if (cmd !== 'repeat' && cmd !== 'retry') console.log(`  ✔ ${label}`);
    } catch (error) {
      console.log(`  ✖ ${label}: ${error.message}`);
      await page.screenshot({ path: join(here, 'sim-failed.png') });
      throw error;
    }
  }
}
let ok = true;
try {
  await run(flow);
} catch {
  ok = false;
}
await browser.close();
server.close();
backend.kill();
console.log(ok ? 'SIMULATION PASSED' : 'SIMULATION FAILED');
process.exit(ok ? 0 : 1);
