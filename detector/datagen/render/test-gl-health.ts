#!/usr/bin/env bun
/**
 * The renderer must never write a sample it could not draw.
 *
 * A lost WebGL context does not throw. three.js logs a shader error and every
 * later frame comes out solid black, so a 10k render once produced ~4400 black
 * images paired with empty label files -- a dataset that teaches a detector to
 * call cards background. The CLI cannot watch for this over the console:
 * playwright delivers console events on the CDP message pump, so a message
 * logged while sample N rendered arrives after N's evaluate has resolved and
 * gets blamed on N+1. That race is why only 5 of those 4400 samples were
 * refused.
 *
 * The page therefore reports its own GL health, returned with every sample,
 * where nothing can race it. This test kills a context on purpose and asserts
 * the report flips.
 *
 *   bun datagen/render/test-gl-health.ts
 */
import { chromium } from 'playwright-core';
import { join } from 'node:path';
import { chromiumArgs, chromiumPath } from './src/chromium';

const ROOT = join(import.meta.dir, '../..');
const server = Bun.serve({
  port: 0,
  fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/') return new Response(Bun.file(join(ROOT, 'datagen/render/src/page/index.html')), { headers: { 'content-type': 'text/html' } });
    if (u.pathname === '/page.js') return new Response(Bun.file(join(ROOT, 'datagen/render/dist/page.js')), { headers: { 'content-type': 'text/javascript' } });
    return new Response(Bun.file(join(ROOT, decodeURIComponent(u.pathname).replace(/^\//, ''))));
  },
});

function fail(msg: string): never { console.error(`FAIL: ${msg}`); process.exit(1); }

const browser = await chromium.launch({ executablePath: chromiumPath(), headless: true, args: chromiumArgs() });
const page = await browser.newPage();
await page.goto(`http://localhost:${server.port}`, { waitUntil: 'load' });
await page.waitForFunction('!!window.CS', null, { timeout: 30000 });

const before = await page.evaluate('window.CS.glHealth()') as { glErrors: number; contextLost: boolean };
console.log('health before:', JSON.stringify(before));
if (before.contextLost) fail('context reported lost before the test touched it');
if (before.glErrors) fail(`${before.glErrors} GL error(s) logged during a clean startup`);

if (!(await page.evaluate('window.CS.__loseContextForTest()'))) fail('WEBGL_lose_context unavailable, cannot test the guard');
await page.waitForFunction('window.CS.glHealth().contextLost === true', null, { timeout: 5000 })
  .catch(() => fail('contextLost never became true after the context was killed'));

const after = await page.evaluate('window.CS.glHealth()') as { glErrors: number; contextLost: boolean };
console.log('health after: ', JSON.stringify(after));
if (!after.contextLost) fail('a dead context was not reported');

console.log('\nPASS: a dead context is reported synchronously through CS.glHealth()');
await browser.close();
server.stop(true);
process.exit(0);
