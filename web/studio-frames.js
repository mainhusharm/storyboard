'use strict';

const { randomBytes, createHash } = require('node:crypto');
const { imageMime } = require('./flama-image');
const route = '/api/studio-frame/';
const maxBytes = 4 * 1024 * 1024; // Below the serverless response limit.
const hash = key => createHash('sha256').update(key).digest('hex');

// The queue already needs Postgres. A provider can read just the image whose
// temporary, unguessable URL it was given, without a browser login or a Blob account.
function createStudioFrames({ getDb, origin }) {
  let ready;
  async function database() {
    const db = await getDb();
    if (!db) throw Error('The saved-job database is unavailable.');
    ready ||= db.query(`CREATE TABLE IF NOT EXISTS sb_studio_frames (
      key_hash TEXT PRIMARY KEY, image BYTEA NOT NULL, mime TEXT NOT NULL, expires_at timestamp with time zone NOT NULL
    )`).catch(error => { ready = undefined; throw error; });
    await ready;
    return db;
  }
  return {
    async save(bytes, { reference = false } = {}) {
      const mime = imageMime(bytes);
      if (!mime || bytes.length > maxBytes) throw Error('Studio frame must be a PNG, JPEG or WebP up to 4 MB.');
      if (!origin || new URL(origin).protocol !== 'https:') throw Error('The studio needs a public HTTPS origin to deliver images.');
      const key = randomBytes(32).toString('hex');
      const db = await database();
      const lifetime = reference ? '7 days' : '24 hours';
      await db.query('INSERT INTO sb_studio_frames VALUES ($1,$2,$3,now()+$4::interval)', [hash(key), bytes, mime, lifetime]);
      const ext = mime === 'image/jpeg' ? 'jpg' : mime.slice(6);
      return new URL(route + key + '.' + ext, origin).href;
    },
    async handle(req, res, pathname) {
      const match = /^([a-f0-9]{64})\.(?:jpg|png|webp)$/.exec(pathname.slice(route.length));
      const head = req.method === 'HEAD';
      if (!head && req.method !== 'GET') { res.writeHead(405, { Allow: 'GET, HEAD' }); return res.end(); }
      if (!match) { res.writeHead(404); return res.end(); }
      const db = await database();
      const columns = head ? 'mime,octet_length(image) AS size' : 'mime,octet_length(image) AS size,image';
      const { rows } = await db.query(`SELECT ${columns} FROM sb_studio_frames WHERE key_hash=$1 AND expires_at>now()`, [hash(match[1])]);
      if (!rows.length) { res.writeHead(404); return res.end(); }
      const row = rows[0];
      res.writeHead(200, { 'Content-Type': row.mime, 'Content-Length': row.size, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(head ? undefined : row.image);
    },
    async cleanup() { const db = await database(); await db.query('DELETE FROM sb_studio_frames WHERE expires_at<=now()'); }
  };
}
module.exports = { createStudioFrames, route };
