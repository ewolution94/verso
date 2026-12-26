// What Folio's browser-test runner needs to know about Verso (folio/e2e/README.md). From development/:
//   node folio/e2e/run.mjs verso            [--grep words] [--browser webkit]
// Local only, never in CI. The server runs with its stand-in Spotify (server/mock.mjs): no account, no playlist.
import assert from 'node:assert/strict';
import path from 'node:path';

const MESSAGE = 'Happy birthday Sam, thank you for everything';
const DONE = '.playlist[aria-busy=false] ol li';

/** Logged in (the stand-in's login is a redirect), the playlist for `text` on screen. */
async function app(t, options = {}, text = null) {
  const page = await t.page({ ...t.DESK, ...options });
  await page.goto(`${t.base}/auth/login`);
  await page.locator('#message').waitFor();
  if (text) {
    await page.locator('#message').fill(text);
    await page.locator('#message').press('Enter');
    await page.locator(DONE).first().waitFor();
  }
  return page;
}
const counted = async (page, route) => {
  const seen = [];
  page.on('request', (r) => r.url().endsWith(route) && seen.push(r.postData()));
  return seen;
};

export default {
  start: {
    env: ({ port, data }) => ({ PORT: String(port), VERSO_MOCK: '1', VERSO_ORIGIN: `http://localhost:${port}`, VERSO_DATA: path.join(data, 'verso') }),
  },
  align: ['.bar .inner', 'main'],
  pages: [
    // The same address is the app once someone is logged in, as after going Back from it.
    { name: 'login', align: 'this page has no header', path: '/', ready: 'a.primary, #message' },
    { name: 'app', path: '/auth/login', ready: '#message', offline: false },
    {
      name: 'playlist',
      path: '/auth/login',
      ready: '#message',
      offline: false,
      then: async (page) => {
        await page.locator('#message').fill(MESSAGE);
        await page.locator('#message').press('Enter');
        await page.locator(DONE).first().waitFor();
      },
    },
  ],
  storage: [
    { key: 'verso:settings', value: { language: 'de', theme: 'dark' } },
    { key: 'verso:draft', value: 'Happy birthday', page: 'app' },
    { key: 'verso:mode', value: 'more', page: 'app' },
  ],
  // Not logged in is an answer, too.
  quiet: [/status of 401.*\/api\/me/],
  // The message field has no ring on purpose: its caret, as large as the message, is the focus.
  skip: { 'keyboard: every stop': 'the message field shows its caret only' },
  sheets: [
    { name: 'settings', page: 'app', opener: (page) => page.locator('ewo-settings-button button') },
    { name: 'alternatives', page: 'playlist', opener: (page) => page.locator('button.row:not(:disabled)').first() },
  ],
  // The app's name, and titles and artists, which are Spotify's.
  sameWords: /^(Verso|Mock|E|\d+ min|.*(Happy|Birthday|Sam|Thank|You|For|Everything).*|Neon Harbor|The Paper Kites|Mira Lune|Velvet Static|Jonah Reyes|Saltwater|Ada Moss|Golden Hour Club|Kavi|Lowlands|Ivy & The Engines|Marlowe|Mock Listener|M)$/,

  tests: {
    'a held Enter searches once': async (t) => {
      const page = await app(t);
      const asked = await counted(page, '/api/match');
      await page.locator('#message').fill(MESSAGE);
      for (let i = 0; i < 5; i++) await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      await page.locator(DONE).first().waitFor();
      assert.equal(asked.length, 1);
    },
    'searching without a connection says so': async (t) => {
      const page = await app(t);
      t.quiet(/Failed to load resource|Load failed|access control/);
      await page.route('**/api/match', (route) => route.abort());
      await page.locator('#message').fill(MESSAGE);
      await page.locator('#message').press('Enter');
      await page.getByText('No connection. Check it and try again.').waitFor();
    },
    'a search the server broke off doesn’t pass for a whole one': async (t) => {
      const page = await app(t);
      const words = { type: 'words', words: ['Hi'], breaks: [] };
      await page.route('**/api/match', (route) => route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify(words)}\n\n` }));
      await page.locator('#message').fill('Hi');
      await page.locator('#message').press('Enter');
      await page.getByText('Something went wrong on the server. Try again.').waitFor();
    },
    'after saving, another cut can be saved too': async (t) => {
      const page = await app(t, {}, MESSAGE);
      const create = page.getByRole('button', { name: 'Create playlist' });
      await create.click();
      await page.getByText('Saved to your Spotify.').waitFor();
      await page.getByRole('radio', { name: 'More' }).click();
      await create.waitFor();
      await create.click();
      await page.getByText('Saved to your Spotify.').waitFor();
      await page.getByRole('button', { name: 'Shuffle' }).click();
      await create.waitFor();
    },
    'a playlist saved for the last message isn’t shown as this one’s': async (t) => {
      const page = await app(t, {}, MESSAGE);
      let release;
      const held = new Promise((done) => (release = done));
      await page.route('**/api/playlists', async (route) => {
        await held;
        await route.continue();
      });
      await page.getByRole('button', { name: 'Create playlist' }).click();
      await page.locator('#message').fill('Good morning');
      await page.locator('#message').press('Enter');
      await page.locator(DONE).first().waitFor();
      release();
      await page.waitForTimeout(500);
      assert.equal(await page.getByText('Saved to your Spotify.').count(), 0);
    },
    'a picked song stays the picked one while more come in': async (t) => {
      const page = await app(t);
      const song = (id, artist) => ({ id, uri: `spotify:track:${id}`, name: 'Hi', artists: [artist], album: null, image: null, explicit: false, ms: 1000, tier: 0 });
      // The stream is answered by hand, so its second half comes after the pick.
      await page.evaluate(() => {
        const real = window.fetch;
        window.fetch = (url, init) => {
          if (!String(url).endsWith('/api/match')) return real(url, init);
          const stream = new ReadableStream({ start: (c) => (window.say = (event) => (event ? c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)) : c.close())) });
          return Promise.resolve(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }));
        };
      });
      await page.locator('#message').fill('Hi');
      await page.locator('#message').press('Enter');
      const say = (event) => page.evaluate((e) => window.say(e), event);
      await say({ type: 'words', words: ['Hi'], breaks: [] });
      await say({ type: 'span', i: 0, j: 1, tracks: [song('a', 'First'), song('b', 'Second')] });
      await page.locator('button.row').click();
      await page.locator('.option', { hasText: 'Second' }).click();
      await say({ type: 'span', i: 0, j: 1, tracks: [song('c', 'New'), song('a', 'First'), song('b', 'Second')] });
      await say({ type: 'done', failed: 0 });
      await page.waitForTimeout(300);
      assert.match(await page.locator('button.row .sub').innerText(), /Second/);
    },
    'logging out without a connection says that it didn’t': async (t) => {
      const page = await app(t);
      t.quiet(/Failed to load resource|Load failed|access control/);
      await page.route('**/auth/logout', (route) => route.abort());
      await page.locator('.avatar').click();
      await page.getByRole('menuitem').click();
      await page.getByText('No connection: you’re still logged in.').waitFor();
      await page.unroute('**/auth/logout');
      await page.getByRole('menuitem').click();
      await page.locator('a.primary').waitFor();
      await page.reload();
      await page.locator('a.primary').waitFor();
    },
    'Escape gives the keyboard back to the account’s button': async (t) => {
      const page = await app(t);
      await page.locator('.avatar').click();
      await page.getByRole('menuitem').focus();
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.activeElement?.className.includes('avatar')), true);
    },
    'opened without a connection, it’s there once the connection is': async (t) => {
      const page = await app(t);
      t.quiet(/Failed to load resource|Load failed|access control/);
      await page.route('**/api/me', (route) => route.abort());
      await page.goto(t.base);
      await page.getByText('Verso can’t be reached right now.').waitFor();
      await page.unroute('**/api/me');
      await page.evaluate(() => dispatchEvent(new Event('online')));
      await page.locator('#message').waitFor();
    },
    'the message is whole after the window got narrower': async (t) => {
      const page = await app(t);
      await page.locator('#message').fill('A message long enough to need several lines on a narrow screen, and more of them the narrower it gets');
      await page.setViewportSize({ width: 390, height: 800 });
      await page.waitForTimeout(200);
      const cut = await page.locator('#message').evaluate((el) => el.scrollHeight - el.clientHeight);
      assert.ok(cut <= 1, `${cut} px cut off`);
    },
    'two tabs keep both settings': async (t) => {
      const a = await app(t);
      const b = await a.context().newPage();
      await b.goto(t.base);
      await b.locator('#message').waitFor();
      const set = (page, name) => page.locator('ewo-settings-button button').click().then(() => page.getByRole('radio', { name }).click());
      await set(a, 'Dark');
      await t.until(() => b.evaluate(() => document.documentElement.dataset.theme === 'dark'), 'the theme in the other tab');
      await set(b, 'Deutsch');
      await b.waitForTimeout(600);
      assert.deepEqual(await a.evaluate(() => JSON.parse(localStorage.getItem('verso:settings'))), { theme: 'dark', language: 'de' });
    },
  },
};
