import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tokenize, tier, norm, baseTitle } from '../server/words.mjs';
import { createMatcher, exact } from '../server/match.mjs';
import { createStore } from '../server/store.mjs';
import { createApi } from '../server/api.mjs';
import { createSpotify } from '../server/spotify.mjs';
import { createMockFetch } from '../server/mock.mjs';

test('tokenize keeps the spelling for queries and normalises for comparing', () => {
  assert.deepEqual(
    tokenize("Don't stop me now, Spider-Man & Björk!").map((t) => [t.raw, t.norm]),
    [["Don't", 'dont'], ['stop', 'stop'], ['me', 'me'], ['now', 'now'], ['Spider', 'spider'], ['Man', 'man'], ['and', 'and'], ['Björk', 'bjork']],
  );
  assert.deepEqual(tokenize('  ...  '), []);
  assert.deepEqual(
    tokenize('Hi Sam, thank you - and goodbye. Spider-Man').flatMap((t, i) => (t.break ? [i] : [])),
    [1, 3, 5],
  );
});

test('a title says a phrase whole (tier 0) or without its version (tier 1)', () => {
  assert.equal(tier('Thank You', 'thank you'), 0);
  assert.equal(tier('Thank You - Remastered 2011', 'thank you'), 1);
  assert.equal(tier('Thank You (feat. Someone) [Live]', 'thank you'), 1);
  assert.equal(tier('Thank You Next', 'thank you'), null);
  assert.equal(tier("Don’t Stop Me Now", 'dont stop me now'), 0);
  assert.equal(tier('Me & You', 'me and you'), 0);
  assert.equal(norm('Für Elise'), 'fur elise');
  assert.equal(baseTitle('(Remastered)'), '');
});

test('exact() puts whole titles first and drops repeats of a title by the same artist', () => {
  const item = (name, artist) => ({ name, artists: [artist] });
  const found = exact([item('You - Live', 'A'), item('You', 'B'), item('Your Song', 'C'), item('You', 'B'), item('YOU', 'D')], 'you');
  assert.deepEqual(found.map((t) => [t.name, t.artists[0], t.tier]), [['You', 'B', 0], ['YOU', 'D', 0], ['You - Live', 'A', 1]]);
  const clean = exact([item('"You"', 'E'), item('You!', 'F'), item('You', 'G')], 'you');
  assert.deepEqual(clean.map((t) => t.name), ['You', '"You"', 'You!']);
});

/** A fake search over a fixed catalogue: 10 a page, titles containing the phrase. */
function fakeSearch(titles, { onlyWords = false } = {}) {
  const queries = [];
  const search = async (query, offset) => {
    queries.push(`${query}@${offset}`);
    const phrase = norm(query.match(/^(?:track:)?"(.*)"$/)[1]);
    if (onlyWords && phrase.includes(' ')) return { items: [] };
    const hits = titles
      .filter((title) => ` ${norm(title)} `.includes(` ${phrase} `))
      .map((title, k) => ({ id: `${norm(title).replace(/ /g, '')}${k}`, uri: 'spotify:track:x', name: title, artists: [{ name: `Artist ${k}` }], album: { name: 'A', images: [] } }));
    return { items: hits.slice(offset, offset + 10) };
  };
  return { search, queries };
}

async function runMatch(text, titles, { store = createStore(':memory:'), onlyWords = false } = {}) {
  const { search, queries } = fakeSearch(titles, { onlyWords });
  const events = [];
  await createMatcher({ store }).match(tokenize(text), { search, emit: (e) => events.push(e) });
  // The last event per span is its full list.
  const last = new Map(events.filter((e) => e.type === 'span').map((e) => [`${e.i}:${e.j}`, e.tracks[0].name]));
  const spans = [...last].map(([key, name]) => `${key} ${name}`).sort();
  return { spans, queries, events, store };
}

test('match finds every span a title says, and only extends spans that occur in titles', async () => {
  const titles = ['Happy', 'Happy Birthday', 'Birthday', 'Sam', 'Birthday Party', 'Thank You', 'You', 'Thank'];
  const { spans, queries, events } = await runMatch('happy birthday sam', titles);
  assert.deepEqual(spans, ['0:1 Happy', '0:2 Happy Birthday', '1:2 Birthday', '2:3 Sam']);
  // No title contains "birthday sam", so "happy birthday sam" is never searched.
  assert.ok(queries.includes('"birthday sam"@0'));
  assert.ok(!queries.some((q) => /happy birthday sam/.test(q)));
  // A word pages until a page comes back empty; a phrase tries the track: form when it found too little.
  assert.ok(queries.includes('"happy"@10') && !queries.includes('"happy"@20'));
  assert.ok(queries.includes('track:"birthday sam"@0'));
  const last = events.filter((e) => e.type === 'progress').at(-1);
  assert.deepEqual([last.done, last.total], [6, 6]);
});

test('a title found by any search counts for every span it says', async () => {
  // Spotify answers nothing for phrases here; "Thank You For Everything" still turns up via "thank".
  const { spans } = await runMatch('thank you for everything', ['Thank You For Everything', 'Thank', 'You', 'For', 'Everything'], { onlyWords: true });
  assert.ok(spans.includes('0:4 Thank You For Everything'));
  assert.ok(spans.includes('3:4 Everything'));
});

test('lookups are cached by phrase', async () => {
  const store = createStore(':memory:');
  const first = await runMatch('thank you', ['Thank You'], { store });
  assert.ok(first.queries.length > 0);
  const second = await runMatch('Thank you!', ['Thank You'], { store });
  assert.deepEqual(second.queries, []);
  assert.deepEqual(second.spans, first.spans);
});

test('a 429 pauses every call until Retry-After, then retries', async () => {
  let calls = 0;
  const fetch = async () => {
    calls++;
    if (calls === 1) return new Response('{}', { status: 429, headers: { 'retry-after': '1' } });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const spotify = createSpotify({ clientId: 'x', fetch, log: {} });
  const started = Date.now();
  assert.deepEqual(await spotify.call('t', 'GET', '/me'), { ok: true });
  assert.equal(calls, 2);
  assert.ok(Date.now() - started >= 950);
});

// --- The whole flow against the mock Spotify --------------------------------------------------

async function startServer() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'verso-test-'));
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = createApi({ origin, dataDir, mock: true, log: { warn() {}, error() {} } });
  server.on('request', (req, res) => api(req, res, () => res.writeHead(404).end()));
  return {
    origin,
    close: () => {
      server.closeAllConnections();
      server.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('login, match and create a playlist (mock Spotify)', async () => {
  const { origin, close } = await startServer();
  try {
    assert.equal((await fetch(`${origin}/api/me`)).status, 401);

    // /auth/login sets the PKCE cookie and (in mock mode) goes straight to the callback.
    const login = await fetch(`${origin}/auth/login`, { redirect: 'manual' });
    assert.equal(login.status, 302);
    const pkce = login.headers.getSetCookie().find((c) => c.startsWith('verso_pkce='));
    assert.match(pkce, /HttpOnly; SameSite=Lax/);
    const callback = await fetch(origin + login.headers.get('location'), { redirect: 'manual', headers: { cookie: pkce.split(';')[0] } });
    assert.equal(callback.headers.get('location'), '/');
    const session = callback.headers.getSetCookie().find((c) => c.startsWith('verso_session=')).split(';')[0];

    // A forged state is refused.
    const forged = await fetch(`${origin}/auth/callback?code=x&state=nope`, { redirect: 'manual', headers: { cookie: pkce.split(';')[0] } });
    assert.equal(forged.headers.get('location'), '/?login=failed');

    const me = await (await fetch(`${origin}/api/me`, { headers: { cookie: session } })).json();
    assert.equal(me.name, 'Mock Listener');

    // Only JSON is accepted on POST routes.
    const form = await fetch(`${origin}/api/match`, { method: 'POST', headers: { cookie: session, 'content-type': 'text/plain' }, body: 'text=hi' });
    assert.equal(form.status, 415);

    const stream = await fetch(`${origin}/api/match`, {
      method: 'POST',
      headers: { cookie: session, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Happy birthday, thank you for everything' }),
    });
    assert.equal(stream.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const events = (await stream.text()).split('\n\n').filter(Boolean).map((chunk) => JSON.parse(chunk.replace(/^data: /, '')));
    assert.deepEqual(events[0], { type: 'words', words: ['Happy', 'birthday', 'thank', 'you', 'for', 'everything'], breaks: [1] });
    assert.equal(events.at(-1).type, 'done');
    const spans = events.filter((e) => e.type === 'span');
    assert.ok(spans.some((e) => e.i === 0 && e.j === 2), 'finds "happy birthday"');
    const uris = spans.filter((e) => e.j - e.i === 1).map((e) => e.tracks[0].uri);

    const bad = await fetch(`${origin}/api/playlists`, {
      method: 'POST',
      headers: { cookie: session, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x', uris: ['spotify:album:nope'] }),
    });
    assert.equal(bad.status, 400);

    const created = await fetch(`${origin}/api/playlists`, {
      method: 'POST',
      headers: { cookie: session, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Happy birthday', public: true, uris }),
    });
    assert.equal(created.status, 201);
    const playlist = await created.json();
    assert.match(playlist.url, /^https:\/\/open\.spotify\.com\/playlist\//);
    assert.equal(playlist.public, true);

    const logout = await fetch(`${origin}/auth/logout`, { method: 'POST', headers: { cookie: session } });
    assert.equal(logout.status, 204);
    assert.equal((await fetch(`${origin}/api/me`, { headers: { cookie: session } })).status, 401);
  } finally {
    close();
  }
});

/** The API over a Spotify of the test's own; `answer` may take a request before the mock does. */
async function serverWith(answer = () => null) {
  const calls = [];
  const mock = createMockFetch({ calls });
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'verso-test-'));
  const fetchLike = async (url, init) => (await answer(new URL(String(url)), init)) ?? mock(url, init);
  const api = createApi({ clientId: 'x', origin, dataDir, fetch: fetchLike, log: { warn() {}, error() {} } });
  server.on('request', (req, res) => api(req, res, () => res.writeHead(404).end()));
  const login = await fetch(`${origin}/auth/login`, { redirect: 'manual' });
  const pkce = login.headers.getSetCookie()[0].split(';')[0];
  const callback = await fetch(`${origin}/auth/callback?code=c&state=${pkce.split('=')[1].split('.')[0]}`, { redirect: 'manual', headers: { cookie: pkce } });
  const cookie = callback.headers.getSetCookie().find((c) => c.startsWith('verso_session=')).split(';')[0];
  const post = (route, body) => fetch(origin + route, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const close = () => (server.closeAllConnections(), server.close(), rmSync(dataDir, { recursive: true, force: true }));
  return { origin, cookie, post, calls, close };
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const TRACK = `spotify:track:${'a'.repeat(22)}`;

test('another app’s broken cookie doesn’t log anyone out', async (t) => {
  const { origin, cookie, close } = await serverWith();
  t.after(close);
  assert.equal((await fetch(`${origin}/api/me`, { headers: { cookie: `other=%E0%A4%A; ${cookie}` } })).status, 200);
});

test('a playlist Spotify didn’t fill is filled by the next try, not made twice', async (t) => {
  let refuse = true;
  const { post, calls, close } = await serverWith((url) => (refuse && url.pathname.endsWith('/items') ? json(502, {}) : null));
  t.after(close);
  assert.equal((await post('/api/playlists', { name: 'Hi', public: true, uris: [TRACK] })).status, 502);
  refuse = false;
  assert.equal((await post('/api/playlists', { name: 'Hi', public: true, uris: [TRACK] })).status, 201);
  assert.equal(calls.filter((c) => c.url.endsWith('/me/playlists')).length, 1);
  // Done: the same name again is a new playlist.
  assert.equal((await post('/api/playlists', { name: 'Hi', public: true, uris: [TRACK] })).status, 201);
  assert.equal(calls.filter((c) => c.url.endsWith('/me/playlists')).length, 2);
});

test('a write Spotify answers with 5xx isn’t sent again by itself', async () => {
  let calls = 0;
  const spotify = createSpotify({ clientId: 'x', fetch: async () => (calls++, json(503, {})), log: {} });
  await assert.rejects(spotify.call('t', 'POST', '/me/playlists', { body: {} }));
  assert.equal(calls, 1);
});

test('a refresh token is used once, also by a request that read the session before', async (t) => {
  let valid = 'mock-refresh';
  let n = 0;
  const { origin, cookie, post, close } = await serverWith((url, init) => {
    if (url.pathname !== '/api/token') return null;
    const params = new URLSearchParams(String(init.body));
    if (params.get('grant_type') !== 'refresh_token') return json(200, { access_token: 'a0', expires_in: 1, refresh_token: valid });
    if (params.get('refresh_token') !== valid) return json(400, { error: 'invalid_grant' });
    valid = `r${++n}`;
    return json(200, { access_token: `a${n}`, expires_in: 3600, refresh_token: valid });
  });
  t.after(close);
  // The slow request has read its session, but its body is still on the way while the other one refreshes.
  let send;
  const body = new ReadableStream({ start: (c) => (send = (text) => (c.enqueue(new TextEncoder().encode(text)), c.close())) });
  const slow = fetch(`${origin}/api/playlists`, { method: 'POST', duplex: 'half', headers: { cookie, 'content-type': 'application/json' }, body });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await post('/api/playlists', { name: 'One', uris: [TRACK] })).status, 201);
  send(JSON.stringify({ name: 'Two', uris: [TRACK] }));
  assert.equal((await slow).status, 201);
  assert.equal(n, 1);
});

test('a search someone else started and lost is asked again', async () => {
  const store = createStore(':memory:');
  const matcher = createMatcher({ store });
  const { search } = fakeSearch(['Hello']);
  let fail;
  const lost = matcher.match(tokenize('hello'), { search: () => new Promise((_, no) => (fail = no)), emit() {} });
  const events = [];
  const mine = matcher.match(tokenize('hello'), { search, emit: (e) => events.push(e) });
  fail(new Error('login gone'));
  assert.equal((await lost).failures.length, 1);
  assert.equal((await mine).failures.length, 0);
  assert.ok(events.some((e) => e.type === 'span'));
});
