'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createMediaioOAuth, RESOURCE } = require('../web/mediaio-oauth');
const { createMediaioVideo } = require('../web/mediaio-video');

const image = Buffer.from('89504e470d0a1a0a', 'hex');

test('refresh is serialized, encrypted at rest, and uses the rotated refresh token after restart', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mediaio-oauth-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const tokens = [];
  const opts = {
    getConfig: () => ({ clientId: 'fixture-client', refreshToken: 'fixture-initial' }), getDb: async () => null,
    file: path.join(dir, 'tokens.enc'),
    async fetcher(url, { body }) {
      assert.equal(url, 'https://mcp.media.io/oauth/token');
      assert.equal(body.get('resource'), RESOURCE);
      tokens.push(body.get('refresh_token'));
      return Response.json({ access_token: `fixture-access-${tokens.length}`, refresh_token: `fixture-rotated-${tokens.length}`, expires_in: 300 });
    }
  };
  const refresh = createMediaioOAuth(opts);
  assert.deepEqual(await Promise.all([refresh(), refresh()]), ['fixture-access-1', 'fixture-access-1']);
  const restart = createMediaioOAuth(opts);
  assert.equal(await restart(), 'fixture-access-1');
  assert.equal(await restart('fixture-access-1'), 'fixture-access-2');
  assert.deepEqual(tokens, ['fixture-initial', 'fixture-rotated-1']);
  const [name] = await fs.readdir(dir);
  assert.doesNotMatch(await fs.readFile(path.join(dir, name), 'utf8'), /fixture-/);
});

test('initialize 401 recovers once before uploading and submitting exactly one video', async () => {
  const refreshCalls = [], calls = [];
  const provider = createMediaioVideo({
    getToken: () => 'render-token', getClientSn: () => 'serial', getUploadToken: () => '', canRefreshUpload: () => true,
    refreshUpload: async rejected => { refreshCalls.push(rejected); return rejected ? 'fresh' : 'expired'; },
    async fetcher(url, { headers, body }) {
      const request = JSON.parse(body);
      calls.push(request.method || request.uni_fun_code);
      if (url === RESOURCE) {
        if (headers.Authorization === 'Bearer expired') return new Response(null, { status: 401 });
        assert.equal(headers.Authorization, 'Bearer fresh');
        if (!request.id) return new Response(null, { status: 202 });
        return Response.json({ jsonrpc: '2.0', id: request.id, result: request.method === 'initialize' ? { protocolVersion: '2025-03-26' } : { structuredContent: { state: 'completed', rapid_upload: true, file_id: 'a'.repeat(32) } } });
      }
      assert.equal(headers.Authorization, 'Bearer render-token');
      assert.equal(request.data.init_image, 'a'.repeat(32));
      return Response.json({ code: 0, data: { task_id: 'fixture-task' } });
    }
  });
  assert.equal((await provider.submit({ prompt: 'A candle', image })).task, 'mediaio:task:fixture-task');
  assert.deepEqual(refreshCalls, [undefined, 'expired']);
  assert.deepEqual(calls, ['initialize', 'initialize', 'notifications/initialized', 'tools/call', 'image2video_minimax_h3_switch']);
});

test('a rejected static token stops before uploading or submitting', async () => {
  let calls = 0;
  const provider = createMediaioVideo({ getToken: () => 'render', getClientSn: () => 'serial', getUploadToken: () => 'expired', fetcher: async () => { calls++; return new Response(null, { status: 401 }); } });
  await assert.rejects(provider.submit({ prompt: 'A candle', image }), /HTTP 401.*No video was submitted/);
  assert.equal(calls, 1);
});

test('poll decodes Media.io result JSON and only uses completed output, not input previews', async () => {
  let status = 2;
  const provider = createMediaioVideo({ getToken: () => 'render', getClientSn: () => 'serial', getUploadToken: () => '', fetcher: async () => Response.json({ code: 0, data: [{ full_id: 'fixture-task', status, result: JSON.stringify({ data: { before: [{ preview_url: 'https://fixture.test/source.png' }], after: status === 3 ? [{ mime_type: 'video/mp4', preview_url: 'https://fixture.test/output.mp4?sig=unchanged' }] : [] } }) }] }) });
  assert.deepEqual(await provider.poll('mediaio:task:fixture-task'), { pending: true, task: 'mediaio:task:fixture-task' });
  status = 3;
  assert.deepEqual(await provider.poll('mediaio:task:fixture-task'), { url: 'https://fixture.test/output.mp4?sig=unchanged' });
});
