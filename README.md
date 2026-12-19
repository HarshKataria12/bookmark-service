# Bookmark service

A small HTTP API for saving bookmarks. You can create one, list your own, fetch
one by id and delete one. It is plain Node.js with no dependencies, and the
data is kept in a SQLite file.

## Running it

```
npm start     # listens on http://127.0.0.1:3000, database in ./data/bookmarks.db
npm test      # runs all the tests
```

You need Node 22.13 or newer. There is nothing to install, because the web
server, the database (`node:sqlite`) and the test runner all come with Node.

Optional settings, as environment variables: `PORT` (default 3000), `HOST`
(default 127.0.0.1) and `DB_PATH` (a file path, or `:memory:`).

## Who is the caller?

Every `/bookmarks` request must send an `X-User-Id` header, 1 to 64 characters
from `A-Z a-z 0-9 _ . @ -`. A user only ever sees and deletes their own
bookmarks.

This is a stand-in for real login: the service simply trusts the header. In a
real deployment you would replace it with a token check that produces the same
user id, and nothing else would need to change.

## Endpoints and status codes

| Request | Success | Other statuses |
|---|---|---|
| `POST /bookmarks` | **201** new bookmark, **200** if it was a repeat | 400 bad input, 401 no `X-User-Id`, 413 body over 16 KiB |
| `GET /bookmarks?limit=&offset=` | **200** | 400 bad `limit` or `offset`, 401 |
| `GET /bookmarks/{id}` | **200** | 401, 404 |
| `DELETE /bookmarks/{id}` | **204**, no body | 401, 404 |
| `GET /health` | **200** | none |

An unknown path gives 404, and a wrong method on a known path gives 405 with an
`Allow` header. A 500 only ever means a real bug or a broken database. No input
is supposed to cause one, and the tests try hard to prove that.

A bookmark looks like this:

```json
{"id": "23361f3c-787e-4f0e-a219-cee26b9f9a19",
 "url": "https://example.com/a",
 "title": "A",
 "created_at": "2026-12-19T17:34:35.716Z"}
```

The list returns `{"bookmarks": [...], "total": 12, "limit": 50, "offset": 0}`,
newest first. `limit` is 1 to 100 (default 50) and `offset` is 0 or more.

A few choices worth knowing about:

- A bookmark that does not exist, belongs to someone else, or has a malformed
  id all give the same **404**. That way nobody can probe for other people's ids.
- Deleting something twice gives 204 and then 404.
- After a delete, the same URL can be saved again as a new bookmark.

## Bad input: every case is a 400 that names the field

Errors always look like this, and the message starts with the field name:

```json
{"error": {"code": "validation_error", "field": "url",
           "message": "url must not be empty",
           "errors": [{"field": "url", "message": "url must not be empty"}]}}
```

`field` and `message` describe the first problem, and `errors` lists all of them.

| What was sent | Result |
|---|---|
| `url` missing | 400 `url is required` |
| `url` is `""` or only spaces | 400 `url must not be empty` |
| `url` is a number, boolean, null, object or array | 400 `url must be a string, got number` (or whichever type) |
| `url` longer than 2000 characters (for example 2 KB) | 400 `url must be at most 2000 characters, got N` |
| `url` is not an absolute URL, or has no host | 400 `url is not a valid absolute URL` |
| `url` is not http or https (`javascript:`, `ftp:`, `data:`) | 400 `url must use the http or https scheme` |
| `url` contains a password, spaces or control characters | 400, naming `url` |
| `title` is not text, or longer than 200 characters | 400, naming `title` |
| body is empty, not JSON, or not a JSON object | 400, naming `body` |
| body is over 16 KiB | 413, naming `body` |
| `X-User-Id` missing | 401, naming `X-User-Id` |
| `X-User-Id` badly formed | 400, naming `X-User-Id` |

Why 2000 and not 2048? About 2 KB is a common practical limit for URLs (older
browsers and some proxies enforce it), so 2000 keeps a little room under it. No
real bookmark is anywhere near that long.

`url` and `title` are trimmed before they are checked. Extra fields in the body
are ignored and never stored.

## How repeats are recognised, and why

**A repeat is the same user saving the same page again.** A bookmark is
identified by the pair (user id, canonical URL). The title is not part of it.

**Canonical URL.** The URL goes through the standard URL parser, and these
differences are ignored because they never change which page you get:

- capital letters in the scheme or host (`HTTPS://Example.COM` is `https://example.com`)
- the default port (`:443` for https, `:80` for http)
- a `#fragment` (it is never sent to the server)
- an empty path vs `/`, and `.` or `..` in the path (`/a/../page` is `/page`)
- a dangling `?`
- spaces around the URL, and international host names (stored as punycode)

**Deliberately kept different**, because they can lead to a different page:
capital letters in the path (`/Page` vs `/page`), a trailing slash on a path, the
order of query parameters, `www.` vs no `www.`, `http` vs `https`, and
non-default ports. Merging two different pages by mistake would quietly lose a
bookmark, which is worse than keeping a rare near-duplicate.

**Why not compare the raw text?** `https://example.com/a` and
`HTTPS://Example.com:443/a#top` are the same page. Comparing raw text would store
two rows for it.

**Why not an `Idempotency-Key` header?** That only protects against a client
retrying the exact same request. It does nothing when the same URL is saved
again a week later, from another device, or by a client that never sends the
header. Here the repeat is defined by what is being saved, so every client is
covered.

**Why the database enforces it.** "Check first, then insert" has a gap: two
identical requests arriving together can both check, both find nothing, and both
insert. So the table has `UNIQUE (user_id, url_key)` and the insert is
`INSERT ... ON CONFLICT DO NOTHING`. The database lets exactly one through, and
the other request gets the existing row back. This still holds when several
server processes share one database file. A test sends 25 identical requests at
the same moment and checks that one row remains.

**What the caller sees.** The first create returns **201** with the new row. Any
repeat returns **200** with the original row, unchanged, and the same
`Location` header. A repeat never overwrites the title. Different users can save
the same URL.

## Examples

```
curl -i -X POST http://127.0.0.1:3000/bookmarks \
  -H 'X-User-Id: demo' -H 'Content-Type: application/json' \
  -d '{"url": "https://example.com/a", "title": "A"}'

curl -s http://127.0.0.1:3000/bookmarks -H 'X-User-Id: demo'
curl -s http://127.0.0.1:3000/bookmarks/<id> -H 'X-User-Id: demo'
curl -i -X DELETE http://127.0.0.1:3000/bookmarks/<id> -H 'X-User-Id: demo'
```

Sending the first command twice gives 201 and then 200, and the list shows one
bookmark.

## Files

```
server.js         starts the service (port, database path)
src/app.js        routes, status codes, caller check, error handling
src/validate.js   what counts as valid input, and the canonical URL
src/store.js      the database table, the UNIQUE rule, create/list/get/delete
test/api.test.js  one or more tests for every reviewer check
```

There is no frontend. This is an API, meant to be called with curl or by another
program.# bookmark-service

# bookmark-service
