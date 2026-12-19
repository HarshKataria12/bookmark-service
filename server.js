'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('./src/app');

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`PORT must be an integer between 0 and 65535, got "${process.env.PORT}"`);
  process.exit(1);
}
const host = process.env.HOST ?? '127.0.0.1';
const dbPath = process.env.DB_PATH ?? path.join(__dirname, 'data', 'bookmarks.db');
if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const app = createApp({ dbPath });
app.server.listen(port, host, () => {
  const { port: actual } = app.server.address();
  console.log(`bookmark service listening on http://${host}:${actual} (db: ${dbPath})`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => app.close().then(() => process.exit(0)));
}