'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp, MAX_BODY_BYTES } = require('../src/app');
const { MAX_URL_LENGTH, MAX_TITLE_LENGTH } = require('../src/validate');

let app;
let base;
let counter = 0;
let me; // every test gets its own user id so they don't share bookmarks

before(async () => {
  app = createApp({ quiet: true });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
});

after(() => app.close());

beforeEach(() => {
  counter += 1;
  me = `user-${counter}`;
});

// small wrapper around fetch so the tests read cleanly.
// pass user: null to send no X-User-Id header at all.
async function call(method, route, { user = me, body, json, headers = {} } = {}) {
  const h = { ...headers };
  if (user !== null) h['X-User-Id'] = user;

  let payload = body;
  if (json !== undefined) {
    payload = JSON.stringify(json);
    h['Content-Type'] = 'application/json';
  } else if (body !== undefined && !h['Content-Type']) {
    h['Content-Type'] = 'application/json';
  }
  // fetch throws if a GET has a body, and some fuzz cases pass one
  if (method === 'GET' || method === 'HEAD') payload = undefined;

  const res = await fetch(base + route, { method, headers: h, body: payload });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers };
}

const post = (json, opts) => call('POST', '/bookmarks', { json, ...opts });

// how many bookmarks does this user have right now?
async function count(user = me) {
  const res = await call('GET', '/bookmarks', { user });
  return res.data.total;
}

// ---- the basics ----

test('creating a bookmark gives 201, the row and a Location header', async () => {
  const res = await post({ url: 'https://example.com/a', title: '  Example  ' });

  assert.equal(res.status, 201);
  assert.equal(res.data.url, 'https://example.com/a');
  assert.equal(res.data.title, 'Example'); // spaces trimmed
  assert.match(res.data.id, /^[0-9a-f-]{36}$/);
  assert.ok(!Number.isNaN(Date.parse(res.data.created_at)));
  assert.equal(res.headers.get('location'), `/bookmarks/${res.data.id}`);

  // internal columns must not leak out
  assert.equal(res.data.user_id, undefined);
  assert.equal(res.data.url_key, undefined);
});

test('title is optional', async () => {
  const res = await post({ url: 'https://example.com/no-title' });
  assert.equal(res.status, 201);
  assert.equal(res.data.title, null);
});

test('list only shows my bookmarks, newest first', async () => {
  await post({ url: 'https://example.com/1' });
  await post({ url: 'https://example.com/2' });
  await post({ url: 'https://example.com/not-mine' }, { user: 'someone-else' });

  const res = await call('GET', '/bookmarks');
  assert.equal(res.status, 200);
  assert.equal(res.data.total, 2);
  assert.deepEqual(
    res.data.bookmarks.map((b) => b.url),
    ['https://example.com/2', 'https://example.com/1']
  );
});

test('get by id: 200 for mine, 404 for unknown, junk or someone else\'s', async () => {
  const { data: saved } = await post({ url: 'https://example.com/x' });

  const found = await call('GET', `/bookmarks/${saved.id}`);
  assert.equal(found.status, 200);
  assert.deepEqual(found.data, saved);

  const ids = ['00000000-0000-4000-8000-000000000000', 'nope', '%00', '1%27%20OR%201=1'];
  for (const id of ids) {
    const res = await call('GET', `/bookmarks/${id}`);
    assert.equal(res.status, 404, `id ${id}`);
    assert.equal(res.data.error.code, 'not_found');
  }

  const other = await call('GET', `/bookmarks/${saved.id}`, { user: 'mallory' });
  assert.equal(other.status, 404);
});

test('delete gives 204, then 404 the second time', async () => {
  const { data: saved } = await post({ url: 'https://example.com/del' });

  // someone else can't delete it
  const other = await call('DELETE', `/bookmarks/${saved.id}`, { user: 'mallory' });
  assert.equal(other.status, 404);
  assert.equal(await count(), 1);

  const del = await call('DELETE', `/bookmarks/${saved.id}`);
  assert.equal(del.status, 204);
  assert.equal(del.data, undefined);

  assert.equal((await call('GET', `/bookmarks/${saved.id}`)).status, 404);
  assert.equal((await call('DELETE', `/bookmarks/${saved.id}`)).status, 404);
  assert.equal(await count(), 0);
});

test('after deleting, the same url can be saved again', async () => {
  const first = await post({ url: 'https://example.com/again' });
  await call('DELETE', `/bookmarks/${first.data.id}`);

  const second = await post({ url: 'https://example.com/again' });
  assert.equal(second.status, 201);
  assert.notEqual(second.data.id, first.data.id);
});

test('health check needs no user', async () => {
  const res = await call('GET', '/health', { user: null });
  assert.equal(res.status, 200);
});

// ---- bad urls ----

// [label, value sent as url, text the error message should contain]
const BAD_URLS = [
  ['empty string', '', 'must not be empty'],
  ['only spaces', '   \t ', 'must not be empty'],
  ['a number', 12345, 'must be a string, got number'],
  ['a boolean', true, 'must be a string, got boolean'],
  ['null', null, 'must be a string, got null'],
  ['an object', { href: 'https://example.com' }, 'must be a string, got object'],
  ['an array', ['https://example.com'], 'must be a string, got array'],
  ['2 KB long', 'https://example.com/' + 'a'.repeat(2048), `at most ${MAX_URL_LENGTH}`],
  ['one char over the limit', 'https://example.com/' + 'a'.repeat(MAX_URL_LENGTH - 19), `at most ${MAX_URL_LENGTH}`],
  ['plain text', 'not a url', 'whitespace'],
  ['no scheme', 'example.com/page', 'not a valid absolute URL'],
  ['no host', 'https://', 'not a valid absolute URL'],
  ['ftp', 'ftp://example.com/file', 'http or https'],
  ['javascript:', 'javascript:alert(1)', 'http or https'],
  ['data:', 'data:text/html;base64,PHNjcmlwdD4=', 'http or https'],
  ['password in the url', 'https://user:pass@example.com/', 'username or password'],
  ['newline in the middle', 'https://exa\nmple.com/', 'whitespace or control'],
  ['NUL character', 'https://example.com/\u0000', 'whitespace or control'],
];

for (const [label, url, expected] of BAD_URLS) {
  test(`bad url (${label}) gives 400 and saves nothing`, async () => {
    const res = await post({ url });

    assert.equal(res.status, 400);
    assert.equal(res.data.error.code, 'validation_error');
    assert.equal(res.data.error.field, 'url');
    assert.match(res.data.error.message, /^url /); // message starts with the field name
    assert.ok(
      res.data.error.message.includes(expected),
      `got "${res.data.error.message}", expected it to mention "${expected}"`
    );
    assert.equal(await count(), 0);
  });
}

test('missing url gives 400 saying url is required', async () => {
  const bodies = [{}, { title: 'just a title' }, { URL: 'https://example.com' }];
  for (const body of bodies) {
    const res = await post(body);
    assert.equal(res.status, 400);
    assert.equal(res.data.error.field, 'url');
    assert.equal(res.data.error.message, 'url is required');
  }
  assert.equal(await count(), 0);
});

test('a url of exactly the max length is fine', async () => {
  const prefix = 'https://example.com/';
  const url = prefix + 'a'.repeat(MAX_URL_LENGTH - prefix.length);
  assert.equal(url.length, MAX_URL_LENGTH);

  const res = await post({ url });
  assert.equal(res.status, 201);
});

test('every problem is listed, not only the first', async () => {
  const res = await post({ url: 7, title: 8 });
  assert.equal(res.status, 400);
  assert.deepEqual(res.data.error.errors.map((e) => e.field), ['url', 'title']);
});

// ---- bad title / bad body ----

test('bad title gives 400 naming title', async () => {
  const titles = [5, true, ['x'], {}, 'x'.repeat(MAX_TITLE_LENGTH + 1)];
  for (const title of titles) {
    const res = await post({ url: 'https://example.com/t', title });
    assert.equal(res.status, 400);
    assert.equal(res.data.error.field, 'title');
    assert.match(res.data.error.message, /^title /);
  }
  assert.equal(await count(), 0);
});

test('bad body (broken json, empty, not an object) gives 400 naming body', async () => {
  const cases = [
    ['{"url": ', 'not valid JSON'],
    ['url=https://example.com', 'not valid JSON'],
    ['', 'empty'],
    ['   ', 'empty'],
    ['null', 'got null'],
    ['[]', 'got array'],
    ['"https://example.com"', 'got string'],
    ['42', 'got number'],
  ];
  for (const [raw, expected] of cases) {
    const res = await call('POST', '/bookmarks', { body: raw });
    assert.equal(res.status, 400, `body ${JSON.stringify(raw)}`);
    assert.equal(res.data.error.field, 'body');
    assert.ok(res.data.error.message.includes(expected));
  }
  assert.equal(await count(), 0);
});

test('a body over the size limit gives 413, not 500', async () => {
  const big = JSON.stringify({ url: 'https://example.com/', pad: 'x'.repeat(MAX_BODY_BYTES) });
  const res = await call('POST', '/bookmarks', { body: big });

  assert.equal(res.status, 413);
  assert.equal(res.data.error.field, 'body');
  assert.equal(await count(), 0);
});

test('content-type is not trusted, the body is judged on what it contains', async () => {
  const res = await call('POST', '/bookmarks', {
    body: 'hello',
    headers: { 'Content-Type': 'text/plain' },
  });
  assert.equal(res.status, 400);
});

test('extra fields are ignored', async () => {
  const res = await post({
    url: 'https://example.com/extra',
    id: 'mine',
    user_id: 'root',
    __proto__: { x: 1 },
  });
  assert.equal(res.status, 201);
  assert.notEqual(res.data.id, 'mine');
  assert.equal(res.data.user_id, undefined);
});

// ---- who is calling ----

test('X-User-Id is required and checked', async () => {
  const none = await call('GET', '/bookmarks', { user: null });
  assert.equal(none.status, 401);
  assert.equal(none.data.error.field, 'X-User-Id');

  assert.equal((await call('GET', '/bookmarks', { user: '' })).status, 401);

  const noUserPost = await call('POST', '/bookmarks', { user: null, json: { url: 'https://e.com' } });
  assert.equal(noUserPost.status, 401);

  const weird = ['has space', 'semi;colon', 'x'.repeat(65), "o'brien", '<script>'];
  for (const user of weird) {
    const res = await call('GET', '/bookmarks', { user });
    assert.equal(res.status, 400, `user ${user}`);
    assert.equal(res.data.error.field, 'X-User-Id');
  }
});

// ---- paging ----

test('limit and offset work, and bad values give 400', async () => {
  for (let i = 1; i <= 5; i++) {
    await post({ url: `https://example.com/p${i}` });
  }

  const page = await call('GET', '/bookmarks?limit=2&offset=1');
  assert.equal(page.status, 200);
  assert.deepEqual(
    page.data.bookmarks.map((b) => b.url),
    ['https://example.com/p4', 'https://example.com/p3']
  );
  assert.equal(page.data.total, 5);

  const bad = ['limit=0', 'limit=101', 'limit=abc', 'limit=-1', 'limit=1.5', 'limit=',
    'offset=-1', 'offset=x', 'offset=99999999999999999999'];
  for (const query of bad) {
    const res = await call('GET', `/bookmarks?${query}`);
    assert.equal(res.status, 400, query);
    assert.match(res.data.error.field, /^(limit|offset)$/);
    assert.ok(res.data.error.message.startsWith(res.data.error.field));
  }
});

// ---- wrong paths and methods ----

test('unknown path is 404, wrong method is 405 with an Allow header', async () => {
  assert.equal((await call('GET', '/nope')).status, 404);
  assert.equal((await call('GET', '/bookmarks/a/b')).status, 404);

  const put = await call('PUT', '/bookmarks');
  assert.equal(put.status, 405);
  assert.equal(put.headers.get('allow'), 'GET, POST');

  const postById = await call('POST', '/bookmarks/abc', { json: {} });
  assert.equal(postById.status, 405);
  assert.equal(postById.headers.get('allow'), 'GET, DELETE');
});

// ---- repeats ----

test('sending the same create twice leaves one row', async () => {
  const request = { url: 'https://example.com/dup', title: 'Dup' };
  const first = await post(request);
  const second = await post(request);

  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.deepEqual(second.data, first.data); // same row comes back
  assert.equal(second.headers.get('location'), first.headers.get('location'));
  assert.equal(await count(), 1);
});

test('a repeat does not overwrite the title', async () => {
  const first = await post({ url: 'https://example.com/keep', title: 'Original' });
  const second = await post({ url: 'https://example.com/keep', title: 'Changed' });

  assert.equal(second.status, 200);
  assert.equal(second.data.title, 'Original');
  assert.equal(second.data.id, first.data.id);
});

test('urls that only differ in boring ways are the same bookmark', async () => {
  const first = await post({ url: 'https://example.com/page?a=1&b=2' });

  const sameThing = [
    'https://example.com/page?a=1&b=2',
    '  https://example.com/page?a=1&b=2  ',
    'HTTPS://EXAMPLE.COM/page?a=1&b=2',
    'https://example.com:443/page?a=1&b=2',
    'https://example.com/page?a=1&b=2#section-3',
    'https://example.com/a/../page?a=1&b=2',
  ];
  for (const url of sameThing) {
    const res = await post({ url });
    assert.equal(res.status, 200, url);
    assert.equal(res.data.id, first.data.id, url);
  }

  // bare host, with and without the slash or a stray "?", is one bookmark
  assert.equal((await post({ url: 'https://example.com' })).status, 201);
  assert.equal((await post({ url: 'https://example.com/' })).status, 200);
  assert.equal((await post({ url: 'https://example.com/?' })).status, 200);

  // http is a different bookmark from https, but :80 is just http
  assert.equal((await post({ url: 'http://EXAMPLE.com:80' })).status, 201);
  assert.equal((await post({ url: 'http://example.com/' })).status, 200);

  assert.equal(await count(), 3);
});

test('urls that could be different pages stay separate', async () => {
  const urls = [
    'https://example.com/page',
    'https://example.com/page/',         // trailing slash
    'https://example.com/Page',          // path is case sensitive
    'https://example.com/page?a=1',
    'https://example.com/page?a=1&b=2',
    'https://example.com/page?b=2&a=1',  // order of params matters
    'http://example.com/page',
    'https://example.com:8443/page',
    'https://www.example.com/page',      // www is not the same as no www
  ];
  for (const url of urls) {
    assert.equal((await post({ url })).status, 201, url);
  }
  assert.equal(await count(), urls.length);
});

test('two users can save the same url', async () => {
  const a = await post({ url: 'https://example.com/shared' }, { user: 'u-one' });
  const b = await post({ url: 'https://example.com/shared' }, { user: 'u-two' });

  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.notEqual(a.data.id, b.data.id);
});

test('25 identical requests at the same time still make only one row', async () => {
  const requests = Array.from({ length: 25 }, () => post({ url: 'https://example.com/race' }));
  const results = await Promise.all(requests);

  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(results.filter((r) => r.status === 200).length, 24);
  assert.equal(new Set(results.map((r) => r.data.id)).size, 1);
  assert.equal(await count(), 1);
});

test('the database refuses a duplicate even if the app code is skipped', () => {
  const insert = app.store.db.prepare(
    'INSERT INTO bookmarks (id, user_id, url, url_key, title, created_at) VALUES (?,?,?,?,?,?)'
  );
  insert.run('id-1', 'raw-user', 'https://x.test/', 'https://x.test/', null, 'now');

  assert.throws(
    () => insert.run('id-2', 'raw-user', 'https://x.test/', 'https://x.test/', null, 'now'),
    /UNIQUE/
  );
});

test('data and the repeat rule survive a restart', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-')), 'test.db');

  const send = (url) => fetch(url, {
    method: 'POST',
    headers: { 'X-User-Id': 'p', 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/persist' }),
  });

  const first = createApp({ dbPath: file, quiet: true });
  await new Promise((r) => first.server.listen(0, '127.0.0.1', r));
  const firstUrl = `http://127.0.0.1:${first.server.address().port}/bookmarks`;
  assert.equal((await send(firstUrl)).status, 201);
  await first.close();

  // same file, brand new server
  const second = createApp({ dbPath: file, quiet: true });
  await new Promise((r) => second.server.listen(0, '127.0.0.1', r));
  const secondUrl = `http://127.0.0.1:${second.server.address().port}/bookmarks`;
  assert.equal((await send(secondUrl)).status, 200);

  const list = await (await fetch(secondUrl, { headers: { 'X-User-Id': 'p' } })).json();
  assert.equal(list.total, 1);
  await second.close();
});

// ---- nothing should ever be a 500 ----

test('nonsense input never gives a 5xx', async () => {
  const strings = ['', ' ', 'a', '\u0000', '\ud800', 'ü'.repeat(3000), '%', '%zz', '../../etc/passwd',
    "'; DROP TABLE bookmarks;--", '<script>alert(1)</script>', 'https://', 'https://[', 'https://a b',
    'https://example.com/' + '%'.repeat(100), 'http://' + 'a.'.repeat(1000) + 'com', 'http://256.256.256.256/',
    'http://[::1]:99999/', 'https://例え.jp/パス', 'file:///etc/passwd', 'HTTP://', ':', '//', 'http:/x'];
  const values = [...strings, 0, -1, 1e999, 1.5, true, false, null, [], {}, [[]], { a: { b: [] } }];

  // every value goes in as the url, as the title, and as the whole body
  const bodies = [];
  for (const v of values) {
    bodies.push({ url: v }, { url: 'https://example.com/ok', title: v }, v);
  }

  const seen = new Map();
  const note = (status) => seen.set(status, (seen.get(status) ?? 0) + 1);

  for (const body of bodies) {
    const res = await post(body);
    assert.ok(res.status < 500, `${JSON.stringify(body)?.slice(0, 80)} gave ${res.status}`);
    note(res.status);
  }

  // odd paths with every method
  const paths = ['/bookmarks/', '/bookmarks//', '/bookmarks/%', '/bookmarks/%00', '/bookmarks/%ff',
    '/bookmarks/' + 'a'.repeat(5000), '/bookmarks?limit[]=1', '/bookmarks?limit=1&limit=2',
    '/bookmarks?offset=%', '/bookmarks/..%2f..', '/%', '/bookmarks/😀', '/health/x'];
  for (const p of paths) {
    for (const method of ['GET', 'POST', 'DELETE', 'PUT', 'PATCH']) {
      const res = await call(method, p, { json: { url: 'https://example.com/x' } });
      assert.ok(res.status < 500, `${method} ${p} gave ${res.status}`);
      note(res.status);
    }
  }

  // make sure this really hit the validation code and wasn't all 404s
  assert.ok(seen.get(400) > 50);
  assert.equal([...seen.keys()].filter((s) => s >= 500).length, 0);
});