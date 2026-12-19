'use strict';

const http = require('node:http');
const { openStore } = require('./store');
const { validateCreate } = require('./validate');

const MAX_BODY_BYTES = 16 * 1024;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const USER_ID_PATTERN = /^[A-Za-z0-9_.@-]{1,64}$/;

class HttpError extends Error {
    constructor(status, code, message, field) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
  }
}
const badRequest = (field, message) => new HttpError(400, 'validation_error', message, field);

function sendJson(res, status, payload, headers = {}) {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(body);
}

function sendError(res, status, code, message, field, extra = {}, headers = {}) {
  const error = { code, message };
  if (field) error.field = field;
  Object.assign(error, extra);
  sendJson(res, status, { error }, headers);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (declared > MAX_BODY_BYTES) {
      return reject(new HttpError(413, 'payload_too_large',
        `body must be at most ${MAX_BODY_BYTES} bytes`, 'body'));
    }
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      if (tooBig) return; // keep draining, store nothing
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooBig = true;
        chunks.length = 0;
        return reject(new HttpError(413, 'payload_too_large',
          `body must be at most ${MAX_BODY_BYTES} bytes`, 'body'));
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!tooBig) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const text = (await readBody(req)).trim();
  if (text === '') {
    throw badRequest('body', 'body is empty; send a JSON object such as {"url": "https://example.com"}');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest('body', 'body is not valid JSON');
  }
}
function getUserId(req) {
  const header = req.headers['x-user-id'];
  if (header === undefined || String(header).trim() === '') {
    throw new HttpError(401, 'unauthorized', 'X-User-Id header is required', 'X-User-Id');
  }
  const userId = String(header).trim();
  if (!USER_ID_PATTERN.test(userId)) {
    throw badRequest('X-User-Id',
      'X-User-Id must be 1-64 characters from A-Z a-z 0-9 _ . @ -');
  }
  return userId;
}

function parseIntParam(params, name, { min, max, fallback }) {
  const raw = params.get(name);
  if (raw === null) return fallback;
  if (!/^\d{1,9}$/.test(raw)) {
    throw badRequest(name, `${name} must be a non-negative integer, got "${raw.slice(0, 40)}"`);
  }
  const value = Number(raw);
  if (value < min || value > max) {
    throw badRequest(name, `${name} must be between ${min} and ${max}, got ${value}`);
  }
  return value;
}

function createApp({ dbPath = ':memory:', quiet = false } = {}) {
  const store = openStore(dbPath);

  async function route(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      throw new HttpError(400, 'bad_request', 'request target is malformed');
    }
    const parts = url.pathname.split('/').filter(Boolean);
    const method = req.method;

    const allow = (...methods) => {
      if (!methods.includes(method)) {
        const err = new HttpError(405, 'method_not_allowed',
          `${method} is not allowed here; use ${methods.join(', ')}`);
        err.allow = methods.join(', ');
        throw err;
      }
    };

    // GET /health
    if (parts.length === 1 && parts[0] === 'health') {
      allow('GET');
      return sendJson(res, 200, { status: 'ok' });
    }

    if (parts[0] !== 'bookmarks' || parts.length > 2) {
      throw new HttpError(404, 'not_found', 'no such route');
    }

    // POST /bookmarks, GET /bookmarks
    if (parts.length === 1) {
      allow('GET', 'POST');
      const userId = getUserId(req);

      if (method === 'POST') {
        const result = validateCreate(await readJsonBody(req));
        if (result.errors) {
          const [first] = result.errors;
          return sendError(res, 400, 'validation_error', first.message, first.field,
            { errors: result.errors });
        }
        const { bookmark, created } = store.create(userId, result.value);
        // 201 the first time, 200 for a repeat. Both show the same single row.
        return sendJson(res, created ? 201 : 200, bookmark,
          { Location: `/bookmarks/${bookmark.id}` });
      }

      const limit = parseIntParam(url.searchParams, 'limit',
        { min: 1, max: MAX_LIMIT, fallback: DEFAULT_LIMIT });
      const offset = parseIntParam(url.searchParams, 'offset',
        { min: 0, max: 999_999_999, fallback: 0 });
      const { bookmarks, total } = store.list(userId, limit, offset);
      return sendJson(res, 200, { bookmarks, total, limit, offset });
    }

    // GET /bookmarks/:id, DELETE /bookmarks/:id
    allow('GET', 'DELETE');
    const userId = getUserId(req);
    // Anything that is not an existing bookmark of this caller, including a
    // malformed id, is simply "not found".
    const id = parts[1];
    if (method === 'GET') {
      const bookmark = store.get(userId, id);
      if (!bookmark) throw new HttpError(404, 'not_found', 'bookmark not found');
      return sendJson(res, 200, bookmark);
    }
    if (!store.remove(userId, id)) throw new HttpError(404, 'not_found', 'bookmark not found');
    res.writeHead(204);
    return res.end();
  }

  const server = http.createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (err) {
      if (res.headersSent) return res.destroy();
      if (err instanceof HttpError) {
        const headers = {};
        if (err.status === 405) headers.Allow = err.allow;
        if (err.status === 413) headers.Connection = 'close';
        return sendError(res, err.status, err.code, err.message, err.field, {}, headers);
      }
      // Only a genuine bug or a broken database can reach this line.
      console.error(`[error] ${req.method} ${req.url}`, err);
      sendError(res, 500, 'internal_error', 'internal server error');
    } finally {
      if (!quiet) console.log(`${req.method} ${req.url} -> ${res.statusCode}`);
    }
  });

  // Slow or stalled clients must not hold connections open forever.
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;

  return {
    server,
    store,
    close: () => new Promise((resolve) => {
      server.close(() => { store.close(); resolve(); });
      server.closeAllConnections();
    }),
  };
}

module.exports = { createApp, MAX_BODY_BYTES };