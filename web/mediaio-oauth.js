'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const ISSUER = 'https://mcp.media.io';
const RESOURCE = ISSUER + '/mcp';
const SCOPE = 'mediaio:basic';

function createMediaioOAuth({ getConfig, getDb, file, fetcher = (...args) => fetch(...args) }) {
  let serial = Promise.resolve();
  let schema;
  return async function refresh(rejectedToken) {
    const { clientId, refreshToken } = getConfig();
    if (!clientId || !refreshToken) throw new Error('Media.io rejected the upload credential (HTTP 401). Run npm run mediaio:connect and configure MEDIAIO_MCP_CLIENT_ID and MEDIAIO_MCP_REFRESH_TOKEN. No video was submitted.');
    const key = crypto.createHash('sha256').update(refreshToken).digest();
    const id = crypto.createHash('sha256').update(clientId).update(key).digest('hex');
    const open = value => {
      const [iv, tag, bytes] = value.split('.').map(x => Buffer.from(x, 'base64url'));
      const cipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      cipher.setAuthTag(tag);
      return JSON.parse(Buffer.concat([cipher.update(bytes), cipher.final()]));
    };
    const seal = value => {
      const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const bytes = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
      return [iv, cipher.getAuthTag(), bytes].map(x => x.toString('base64url')).join('.');
    };
    async function exchange(value, write) {
      const saved = value ? open(value) : {};
      if (saved.access && saved.access !== rejectedToken && saved.expires > Date.now() + 30000) return saved.access;
      const refresh = saved.refresh || refreshToken;
      let response, body;
      try {
        response = await fetcher(ISSUER + '/oauth/token', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
          body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refresh, resource: RESOURCE })
        });
        body = await response.json();
      } catch {
        throw new Error('Media.io OAuth refresh could not be confirmed. No video was submitted.');
      }
      if (!response.ok || typeof body.access_token !== 'string' || !body.access_token) {
        throw new Error(`Media.io OAuth refresh failed (HTTP ${response.status}). Reconnect with npm run mediaio:connect. No video was submitted.`);
      }
      await write(seal({ access: body.access_token, refresh: body.refresh_token || refresh, expires: Date.now() + (Number(body.expires_in) || 300) * 1000 }));
      return body.access_token;
    }
    const db = await getDb();
    if (db) {
      schema ||= db.query('CREATE TABLE IF NOT EXISTS sb_mediaio_oauth (id TEXT PRIMARY KEY, value TEXT NOT NULL)').catch(error => { schema = null; throw error; });
      await schema;
      const conn = await db.connect();
      try {
        await conn.query('BEGIN');
        await conn.query("INSERT INTO sb_mediaio_oauth VALUES ($1, '') ON CONFLICT DO NOTHING", [id]);
        const { rows } = await conn.query('SELECT value FROM sb_mediaio_oauth WHERE id = $1 FOR UPDATE', [id]);
        const access = await exchange(rows[0].value, value => conn.query('UPDATE sb_mediaio_oauth SET value = $2 WHERE id = $1', [id, value]));
        await conn.query('COMMIT');
        return access;
      } catch (error) { await conn.query('ROLLBACK').catch(() => {}); throw error; }
      finally { conn.release(); }
    }
    if (!file) throw new Error('Media.io OAuth refresh requires DATABASE_URL on Vercel so rotated credentials survive worker restarts. No video was submitted.');
    const result = serial.then(async () => {
      const tokenFile = path.join(path.dirname(file), `mediaio-${id}.enc`);
      const value = await fs.readFile(tokenFile, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return ''; });
      return exchange(value, async updated => {
        await fs.mkdir(path.dirname(tokenFile), { recursive: true });
        await fs.writeFile(tokenFile + '.tmp', updated, { mode: 0o600 });
        await fs.rename(tokenFile + '.tmp', tokenFile);
      });
    });
    serial = result.catch(() => {});
    return result;
  };
}

module.exports = { ISSUER, RESOURCE, SCOPE, createMediaioOAuth };
