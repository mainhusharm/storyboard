'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ISSUER, RESOURCE, SCOPE } = require('../web/mediaio-oauth');

async function main() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const state = crypto.randomBytes(32).toString('base64url');
  let finish;
  const callback = new Promise(resolve => { finish = resolve; });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const query = url.searchParams;
    if (req.method !== 'GET' || url.pathname !== '/callback' || query.get('state') !== state || (query.has('iss') && query.get('iss') !== ISSUER)) {
      res.writeHead(400).end('Invalid OAuth callback.');
      return;
    }
    res.writeHead(200, { 'Cache-Control': 'no-store' }).end('Media.io authorization returned. Check the setup terminal for the result.');
    finish(query.get('code'));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const timer = setTimeout(() => finish(null), 300000);
  try {
    const redirect = `http://127.0.0.1:${server.address().port}/callback`;
    const registration = await fetch(ISSUER + '/oauth/register', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Storyboard Studio', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: SCOPE })
    });
    if (!registration.ok) throw new Error(`Media.io OAuth registration failed (HTTP ${registration.status}).`);
    const { client_id: clientId } = await registration.json();
    if (!clientId) throw new Error('Media.io did not return an OAuth client ID.');
    const authorize = new URL(ISSUER + '/oauth/authorize');
    authorize.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: SCOPE, resource: RESOURCE, state, code_challenge_method: 'S256', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url') });
    console.log('Open this URL in your browser and sign in to the same Media.io account used for rendering:\n' + authorize.href);
    const code = await callback;
    if (!code) throw new Error('Media.io sign-in was declined or did not finish within five minutes.');
    const response = await fetch(ISSUER + '/oauth/token', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirect, code, code_verifier: verifier, resource: RESOURCE })
    });
    if (!response.ok) throw new Error(`Media.io OAuth code exchange failed (HTTP ${response.status}).`);
    const { refresh_token: refresh } = await response.json();
    if (typeof refresh !== 'string' || !refresh || /[\r\n]/.test(clientId + refresh)) throw new Error('Media.io did not return usable refresh credentials.');
    const target = path.resolve(__dirname, '..', '.mediaio-oauth.env');
    await fs.writeFile(target, `MEDIAIO_MCP_CLIENT_ID=${clientId}\nMEDIAIO_MCP_REFRESH_TOKEN=${refresh}\n`, { mode: 0o600 });
    console.log('OAuth credentials written to gitignored .mediaio-oauth.env. For Vercel, add both values as server environment variables and redeploy. For local use, start Node with --env-file=.mediaio-oauth.env. Do not share the file.');
  } finally { clearTimeout(timer); server.closeAllConnections(); server.close(); }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
