'use strict';

const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS bookmarks (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL,
    url        TEXT NOT NULL,   -- as the caller sent it (trimmed)
    url_key    TEXT NOT NULL,   -- cleaned-up form, used only to spot repeats
    title      TEXT,
    created_at TEXT NOT NULL,
    -- The rule that makes "no two rows for the same bookmark" true, even when
    -- requests race or several server processes share one database.
    UNIQUE (user_id, url_key)
  );
  CREATE INDEX IF NOT EXISTS bookmarks_user_recent
    ON bookmarks (user_id, created_at DESC);
`;

const COLUMNS = 'id, url, title, created_at';

function openStore(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000');
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec(SCHEMA);

  const insert = db.prepare(
    `INSERT INTO bookmarks (id, user_id, url, url_key, title, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id, url_key) DO NOTHING`
  );
  const byKey = db.prepare(`SELECT ${COLUMNS} FROM bookmarks WHERE user_id = ? AND url_key = ?`);
  const byId = db.prepare(`SELECT ${COLUMNS} FROM bookmarks WHERE user_id = ? AND id = ?`);
  const list = db.prepare(
    `SELECT ${COLUMNS} FROM bookmarks WHERE user_id = ?
     ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`
  );
  const count = db.prepare('SELECT COUNT(*) AS n FROM bookmarks WHERE user_id = ?');
  const del = db.prepare('DELETE FROM bookmarks WHERE user_id = ? AND id = ?');

  // node:sqlite returns special row objects; copy them to plain objects.
  const plain = (row) => (row ? { ...row } : null);

  return {
    db,

    // Returns { bookmark, created }. created is false when this was a repeat.
    create(userId, { url, key, title }) {
      const result = insert.run(
        randomUUID(), userId, url, key, title, new Date().toISOString()
      );
      return {
        bookmark: plain(byKey.get(userId, key)),
        created: result.changes === 1,
      };
    },

    get: (userId, id) => plain(byId.get(userId, id)),

    list(userId, limit, offset) {
      return {
        bookmarks: list.all(userId, limit, offset).map(plain),
        total: count.get(userId).n,
      };
    },

    // Returns true if a row was deleted.
    remove: (userId, id) => del.run(userId, id).changes === 1,

    close: () => db.close(),
  };
}

module.exports = { openStore };