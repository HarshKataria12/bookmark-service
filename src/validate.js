'use strict';

const MAX_URL_LENGTH = 2000; // characters, after trimming
const MAX_TITLE_LENGTH = 200; // characters, after trimming

// Whitespace and control characters inside a URL. new URL() silently strips
// tabs/newlines, so "http://exa\nmple.com" would otherwise slip through.
const FORBIDDEN_IN_URL = /[\u0000-\u0020\u007f-\u009f]/;

function typeName(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

// Returns { error } or { url, key }.
//   url: what the caller sent (trimmed)
//   key: cleaned-up form used to recognise repeats
function parseUrlField(value) {
  if (value === undefined) return { error: 'url is required' };
  if (typeof value !== 'string') {
    return { error: `url must be a string, got ${typeName(value)}` };
  }
  const raw = value.trim();
  if (raw === '') return { error: 'url must not be empty' };
  if (raw.length > MAX_URL_LENGTH) {
    return { error: `url must be at most ${MAX_URL_LENGTH} characters, got ${raw.length}` };
  }
  if (FORBIDDEN_IN_URL.test(raw)) {
    return { error: 'url must not contain whitespace or control characters' };
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { error: 'url is not a valid absolute URL, e.g. https://example.com/page' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { error: 'url must use the http or https scheme' };
  }
  if (parsed.username || parsed.password) {
    return { error: 'url must not contain a username or password' };
  }

  // The URL parser already lower-cases scheme and host, drops the default
  // port, resolves "." and ".." and turns an empty path into "/".
  // We also drop the #fragment and an empty "?".
  parsed.hash = '';
  if (!parsed.search) parsed.search = '';
  return { url: raw, key: parsed.href };
}

function parseTitleField(value) {
  if (value === undefined || value === null) return { title: null };
  if (typeof value !== 'string') {
    return { error: `title must be a string, got ${typeName(value)}` };
  }
  const title = value.trim();
  if (title.length > MAX_TITLE_LENGTH) {
    return { error: `title must be at most ${MAX_TITLE_LENGTH} characters, got ${title.length}` };
  }
  return { title: title === '' ? null : title };
}

// Returns { errors: [{field, message}] } or { value: {url, key, title} }.
function validateCreate(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return {
      errors: [{
        field: 'body',
        message: `body must be a JSON object with a url field, got ${typeName(body)}`,
      }],
    };
  }

  const errors = [];
  const url = parseUrlField(body.url);
  if (url.error) errors.push({ field: 'url', message: url.error });
  const title = parseTitleField(body.title);
  if (title.error) errors.push({ field: 'title', message: title.error });
  if (errors.length) return { errors };

  return { value: { url: url.url, key: url.key, title: title.title } };
}

module.exports = { validateCreate, parseUrlField, MAX_URL_LENGTH, MAX_TITLE_LENGTH };