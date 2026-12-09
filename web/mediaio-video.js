'use strict';

const { createHash } = require('node:crypto');
const { imageMime } = require('./flama-image');

const VIDEO_MODEL = 'mediaio:minimax-h3';
const TASK_PREFIX = 'mediaio:task:';
const BASE = 'https://vapi.media.io';
const DURATION = 15;
const RESOLUTION = '768P';
const RATIOS = ['16:9', '9:16'];
const ratioFor = (ratio, fallback = '16:9') => RATIOS.includes(ratio) ? ratio : ratio === '3:4' ? '9:16' : fallback;
const validId = id => /^[A-Za-z0-9_:-]{1,256}$/.test(id);
const renderToken = env => (env.MEDIAIO_TOKEN || '').trim() || (env.MEDIAIO_API_TOKEN || '').trim();

function createMediaioVideo({ getToken, getClientSn, getUploadToken, canRefreshUpload = () => false, refreshUpload, timeout = ms => ms, fetcher = (...args) => fetch(...args) }) {
  function config() {
    const token = getToken(), clientSn = getClientSn();
    if (!token || !clientSn) throw Object.assign(new Error('Set MEDIAIO_TOKEN (or MEDIAIO_API_TOKEN) and MEDIAIO_CLIENT_SN to use Media.io MiniMax H3.'), { statusCode: 503 });
    return { token, clientSn };
  }

  function requireConfig() {
    config();
    if (!getUploadToken() && !canRefreshUpload()) throw Object.assign(new Error('Run npm run mediaio:connect and configure Media.io MCP credentials for scene image uploads.'), { statusCode: 503 });
  }

  async function upload(image, token, retried = false) {
    const mime = imageMime(image);
    if (!mime || image.length > 8 * 1024 * 1024) throw new Error('Media.io needs a PNG, JPEG, or WebP scene image of at most 8 MB.');
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    async function call(method, params, id) {
      const response = await fetcher('https://mcp.media.io/mcp', { method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(timeout(30000)), body: JSON.stringify({ jsonrpc: '2.0', ...(id ? { id } : {}), method, ...(params ? { params } : {}) }) });
      if (response.status === 401) {
        await response.body?.cancel().catch(() => {});
        throw Object.assign(new Error('Media.io OAuth upload access was rejected (HTTP 401). Reconnect with npm run mediaio:connect. No video was submitted.'), { uploadAuth: true });
      }
      if (!response.ok) throw new Error(`Media.io upload service ${params?.name || method} failed (HTTP ${response.status}). No video was submitted.`);
      if (!id) return;
      const isSse = /text\/event-stream/i.test(response.headers.get('content-type') || '');
      let rpc;
      if (isSse) {
        const stream = response.body.pipeThrough(new TextDecoderStream());
        let buffer = '';
        for await (const chunk of stream) {
          buffer += chunk;
          if (buffer.length > 1024 * 1024) throw new Error('Media.io upload service returned an oversized event.');
          const events = buffer.split(/\r?\n\r?\n/);buffer = events.pop();
          for (const event of events) {
            const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
            if (!data) continue;
            const candidate = JSON.parse(data);
            if (candidate.id === id) { rpc = candidate; break; }
          }
          if (rpc) break;
        }
      } else rpc = await response.json();
      const toolError = rpc?.result?.structuredContent?.code;
      if (!rpc?.result || rpc.error || rpc.result.isError) throw new Error(`Media.io upload service ${params?.name || method} failed${/^[A-Z_]{1,60}$/.test(toolError || '') ? ` (${toolError})` : ''}.`);
      return { data: rpc.result.structuredContent || rpc.result, response };
    }
    let initialized;
    try { initialized = await call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'storyboard-studio', version: '1.0.0' } }, 1); }
    catch (error) {
      if (error.uploadAuth && !retried && canRefreshUpload()) return upload(image, await refreshUpload(token), true);
      throw error;
    }
    const session = initialized.response.headers.get('mcp-session-id');
    if (session) headers['Mcp-Session-Id'] = session;
    if (/^\d{4}-\d{2}-\d{2}$/.test(initialized.data.protocolVersion || '')) headers['MCP-Protocol-Version'] = initialized.data.protocolVersion;
    await call('notifications/initialized');
    const hash = bytes => createHash('sha1').update(bytes).digest('hex');
    const contentHash = hash(image);
    const extension = mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1];
    const ticket = (await call('tools/call', { name: 'create_upload', arguments: { file_name: `scene-${contentHash}.${extension}`, file_size: image.length, content_hash: contentHash, pre_hash: hash(image.subarray(0, 1024 * 1024)), content_type: mime } }, 2)).data;
    let fileId = ticket.file_id;
    if (!(ticket.state === 'completed' && ticket.rapid_upload)) {
      const url = new URL(ticket.upload_url || 'about:blank');
      if (url.protocol !== 'https:' || url.username || url.password || !ticket.upload_id || ticket.upload_method !== 'PUT') throw new Error('Media.io returned an invalid scene image upload ticket.');
      const stored = await fetcher(ticket.upload_url, { method: 'PUT', headers: ticket.upload_headers, body: image, redirect: 'error', signal: AbortSignal.timeout(timeout(60000)) });
      if (!stored.ok) throw new Error(`Media.io scene image upload failed (HTTP ${stored.status}). No video was submitted.`);
      fileId = (await call('tools/call', { name: 'complete_upload', arguments: { upload_id: ticket.upload_id } }, 3)).data.file_id;
    }
    if (!/^[a-f0-9]{32}$/i.test(fileId || '')) throw new Error('Media.io upload did not return a valid file ID. No video was submitted.');
    return fileId;
  }

  async function request(route, body, polling) {
    const { token, clientSn } = config();
    let response, data;
    try {
      response = await fetcher(BASE + route, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout(45000)),
        headers: { Authorization: `Bearer ${token}`, 'X-Client-Sn': clientSn, 'X-Plugin-Host': 'any_agent', 'X-Source': 'plugin-cli', 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (polling && (response.status === 429 || response.status >= 500)) return null;
      if (response.ok) data = await response.json();
    } catch {
      if (polling) return null;
      throw new Error('Media.io submission outcome is unknown. No render was resubmitted.');
    }
    if (!response.ok) throw new Error(`Media.io ${polling ? 'status request' : 'submission'} failed (HTTP ${response.status}).`);
    if (String(data?.code) !== '0') {
      const code = /^\d+$/.test(String(data?.code)) ? ` (code ${data.code})` : '';
      const message = typeof data?.msg === 'string' ? data.msg.replaceAll(token, '[redacted]').replaceAll(clientSn, '[redacted]').replace(/https?:\/\/\S+/gi, '[URL]').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 220) : '';
      throw new Error(`Media.io ${polling ? 'status request' : 'submission'} was rejected${code}.${message ? ` ${message}` : ''}`);
    }
    return data.data;
  }

  return {
    requireConfig,
    async submit({ prompt, image }) {
      requireConfig();
      let fileId;
      try { fileId = await upload(image, canRefreshUpload() ? await refreshUpload() : getUploadToken()); }
      catch (e) { if (e instanceof TypeError || e instanceof SyntaxError || e.name === 'TimeoutError') throw new Error('Media.io scene image upload was interrupted. No video was submitted.'); throw e; }
      const data = await request('/v1/mcp/ai/create', {
        uni_fun_code: 'image2video_minimax_h3_switch',
        data: { duration: String(DURATION), pe_scene: 'mi_interesting_i2v', prompt, init_image: fileId, resolution: RESOLUTION.toLowerCase(), unlimit: true },
        user_data: { source: 'storyboard-studio' }
      }, false);
      const id = String(data?.full_id || data?.task_id || data?.id || '');
      if (!validId(id)) throw new Error('Media.io did not return a valid task ID. No render was resubmitted.');
      return { pending: true, task: TASK_PREFIX + id };
    },
    async poll(task) {
      const id = task.startsWith(TASK_PREFIX) ? task.slice(TASK_PREFIX.length) : '';
      if (!validId(id)) throw new Error('Invalid Media.io task ID.');
      const data = await request('/v1/ai/result/batch', { task_ids: [id] }, true);
      if (data === null) return { pending: true, task };
      const items = Array.isArray(data) ? data : data?.tasks || data?.list || [];
      const item = items.find(entry => [entry?.task_id, entry?.full_id, entry?.id].some(value => String(value ?? '') === id));
      if (!item) throw new Error('Media.io did not return the saved task. No render was resubmitted.');
      const status = String(item.status_label ?? item.phase ?? item.status ?? item.status_code ?? item.task_status ?? '').toLowerCase();
      if (['0', '1', '2', 'not_created', 'waiting', 'processing', 'pending', 'running'].includes(status)) return { pending: true, task };
      if (!['3', 'success', 'succeeded', 'completed'].includes(status)) {
        const detail = /^[a-z0-9_]{1,40}$/.test(status) ? ` (${status})` : '';
        throw new Error(`Media.io video did not complete${detail}. No render was resubmitted.`);
      }
      let files = item.result || item.outputs || [];
      if (typeof files === 'string') {
        try { files = JSON.parse(files); } catch { files = null; }
      }
      const output = files?.data?.after ?? files?.after ?? files?.files ?? files?.list ?? files;
      for (const file of Array.isArray(output) ? output : [output]) {
        const url = [file?.file_url, file?.file_link, file?.url, file?.val, file?.preview_url, file?.preview].find(value => typeof value === 'string' && /^https:\/\//i.test(value));
        if (url && (!file.mime_type || /^video\//i.test(file.mime_type))) return { url };
      }
      throw new Error('Media.io completed without a downloadable video. No render was resubmitted.');
    }
  };
}

module.exports = { VIDEO_MODEL, TASK_PREFIX, DURATION, RESOLUTION, ratioFor, renderToken, createMediaioVideo };
