// All browser requests are mocked. Run with:
// PLAYWRIGHT_MODULE=/path/to/playwright node scripts/sync-onboarding-browser-smoke.cjs
// Firefox: PLAYWRIGHT_BROWSER=firefox PLAYWRIGHT_MODULE=/path/to/playwright node scripts/sync-onboarding-browser-smoke.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, firefox } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const root = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const scripts = manifest.content_scripts[0].js;
const recentDate = new Date().toISOString();
const sampleChats = [
  { id: 'chat-one', title: 'A synced chat', update_time: recentDate },
  { id: 'chat-two', title: 'Another synced chat', update_time: recentDate }
];

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

(async () => {
  const engine = process.env.PLAYWRIGHT_BROWSER === 'firefox' ? firefox : chromium;
  const browser = await engine.launch({ headless: true });
  let syncMode = 'success';
  let heldSync = null;
  let heldResponse = null;
  let libraryMode = 'success';

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.isNavigationRequest()) {
        return route.fulfill({ contentType: 'text/html', body: `
          <html><body><nav><a href="/c/chat-one">A visible chat</a></nav><main>Mock ChatGPT</main></body></html>` });
      }
      if (url.pathname === '/api/auth/session') {
        return route.fulfill({ json: { accessToken: 'mock-token', user: { id: 'account-a' } } });
      }
      if (url.pathname === '/backend-api/conversations') {
        const limit = url.searchParams.get('limit');
        if (limit === '1') return route.fulfill({ json: { items: sampleChats.slice(0, 1) } });
        if (syncMode === 'hold') {
          heldSync.resolve();
          await heldResponse.promise;
        }
        if (syncMode === 'fail') return route.fulfill({ status: 400, body: 'Mock sync failure' });
        return route.fulfill({ json: { items: sampleChats } });
      }
      if (url.pathname === '/backend-api/files/library/nodes') {
        if (libraryMode === 'fail') return route.fulfill({ status: 400, body: 'Mock library failure' });
        return route.fulfill({ json: { items: [], cursor: null } });
      }
      return route.fulfill({ status: 404, body: '' });
    });

    async function boot(cache = null) {
      const page = await context.newPage();
      await page.goto('https://chatgpt.com/c/home');
      await page.evaluate(({ initialCache, version }) => {
        const stored = {};
        window.chrome = {
          runtime: { getManifest: () => ({ version }), getURL: file => `https://chatgpt.com/${file}`, onMessage: { addListener() {} } },
          storage: { local: {
            get: async () => ({ ...stored }),
            set: async update => Object.assign(stored, update),
            remove: async key => { delete stored[key]; }
          }, onChanged: { addListener() {} } }
        };
        localStorage.removeItem('gptbd-conversation-cache-v1');
        if (initialCache) localStorage.setItem('gptbd-conversation-cache-v1', JSON.stringify(initialCache));
      }, { initialCache: cache, version: manifest.version });
      await page.addStyleTag({ path: path.join(root, 'styles.css') });
      for (const script of scripts) await page.addScriptTag({ path: path.join(root, script) });
      await page.waitForFunction(() => document.getElementById('gpt-bulk-delete-root'));
      return page;
    }

    // First install: make the actual load wait so users see the clear progress state.
    syncMode = 'hold';
    const firstGate = deferred();
    heldSync = { resolve: firstGate.resolve };
    heldResponse = deferred();
    const first = await boot();
    const onboarding = first.locator('[data-role="onboarding-chat-sync"]');
    await onboarding.waitFor();
    assert.equal(await onboarding.getAttribute('data-state'), 'first');
    assert.match(await onboarding.innerText(), /Start here[\s\S]*Load my chats/);
    assert.equal(await first.locator('[data-role="search"]').isDisabled(), true, 'search must wait for the initial load');
    assert.equal(await first.locator('[data-action="toggle-exact"]').isDisabled(), true, 'filters must wait for the initial load');
    assert.equal(await first.locator('[data-action="select-all"]').isDisabled(), true, 'selection must wait for the initial load');
    await first.screenshot({ path: '/tmp/sync-onboarding-first-wide.png' });
    await first.setViewportSize({ width: 390, height: 900 });
    await first.screenshot({ path: '/tmp/sync-onboarding-first-narrow.png' });
    await first.setViewportSize({ width: 1440, height: 1000 });
    await onboarding.locator('[data-action="onboarding-sync"]').click();
    await firstGate.promise;
    await first.waitForFunction(() => document.querySelector('[data-role="onboarding-chat-sync"]')?.dataset.state === 'loading');
    assert.match(await onboarding.innerText(), /Loading your chats|Loading your conversation list/);
    heldResponse.resolve();
    await first.waitForFunction(() => document.querySelector('[data-role="onboarding-chat-sync"]')?.hidden === true);
    await first.waitForFunction(() => document.querySelector('[data-role="cache-count"]')?.textContent === '2 cached');
    await first.waitForFunction(() => !document.querySelector('[data-action="sync-all"]')?.disabled);
    assert.equal(await first.locator('[data-role="search"]').isDisabled(), false, 'search must unlock after a successful load');
    assert.equal(await first.locator('[data-role="chats-results"]').getAttribute('data-visible'), 'true', 'successful load must open the results list');
    assert.equal(await first.locator('[data-role="sync-label"]').innerText(), 'Refresh chat list');
    await first.screenshot({ path: '/tmp/sync-onboarding-wide.png' });

    // A valid empty account is loaded, not treated as a first-time setup forever.
    syncMode = 'success';
    sampleChats.length = 0;
    const empty = await boot();
    await empty.locator('[data-role="onboarding-chat-sync"] [data-action="onboarding-sync"]').click();
    await empty.waitForFunction(() => document.querySelector('[data-role="onboarding-chat-sync"]')?.hidden === true);
    assert.equal(await empty.locator('[data-role="sync-label"]').innerText(), 'Refresh chat list');
    assert.equal(await empty.locator('[data-role="search"]').isDisabled(), false, 'an empty but completed load must unlock filters');
    sampleChats.push(
      { id: 'chat-one', title: 'A synced chat', update_time: recentDate },
      { id: 'chat-two', title: 'Another synced chat', update_time: recentDate }
    );

    // An initial failure leaves a visible retry action; a retry can recover.
    syncMode = 'fail';
    const failed = await boot();
    await failed.locator('[data-role="onboarding-chat-sync"] [data-action="onboarding-sync"]').click();
    await failed.waitForFunction(() => document.querySelector('[data-role="onboarding-chat-sync"]')?.dataset.state === 'error');
    assert.match(await failed.locator('[data-role="onboarding-chat-sync"]').innerText(), /Couldn’t load your chats[\s\S]*Try again/);
    syncMode = 'success';
    await failed.locator('[data-role="onboarding-chat-sync"][data-state="error"] [data-action="onboarding-sync"]').click();
    await failed.waitForFunction(() => document.querySelector('[data-role="onboarding-chat-sync"]')?.hidden === true);

    // An old cache remains usable but points users to refresh it.
    const stale = await boot({ conversations: sampleChats, loadedAt: Date.now() - 25 * 60 * 60 * 1000 });
    await stale.waitForFunction(() => document.querySelector('[data-role="onboarding-chat-sync"]')?.dataset.state === 'stale');
    assert.match(await stale.locator('[data-role="onboarding-chat-sync"]').innerText(), /Missing recent chats[\s\S]*Refresh chat list/);
    assert.equal(await stale.locator('[data-role="search"]').isDisabled(), false, 'an old cache must stay usable');
    assert.equal(await stale.locator('[data-action="sync-all"]').getAttribute('data-attention'), 'true');
    await stale.setViewportSize({ width: 390, height: 900 });
    await stale.screenshot({ path: '/tmp/sync-onboarding-narrow.png' });

    // Library communicates automatic loading and exposes a plain retry after a failure.
    libraryMode = 'fail';
    const library = await boot();
    await library.locator('[data-action="set-mode"][data-mode="library"]').click();
    await library.waitForFunction(() => /try again/i.test(document.querySelector('[data-role="library-status"]')?.textContent || '') || /try again/i.test(document.querySelector('[data-role="library-sync-label"]')?.textContent || ''));
    assert.match(await library.locator('[data-role="library-status"]').innerText(), /try again/i);
    libraryMode = 'success';
    await library.locator('[data-action="library-sync"]').click();
    await library.waitForFunction(() => document.querySelector('[data-role="library-count"]')?.textContent === '0 files');

    assert.deepEqual(errors, []);
    console.log('Sync onboarding smoke passed: first load, progress, empty account, retry, stale refresh, and Library retry guidance.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
