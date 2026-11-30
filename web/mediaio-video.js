'use strict';

const VIDEO_MODEL = 'mediaio:minimax-h3';
const TASK_PREFIX = 'mediaio:task:';
const BASE = 'https://vapi.media.io';
const DURATION = 5;
const RESOLUTION = '480P';
const RATIOS = ['16:9', '9:16'];
const ratioFor = (ratio, fallback = '16:9') => RATIOS.includes(ratio) ? ratio : ratio === '3:4' ? '9:16' : fallback;
const validId = id => /^[A-Za-z0-9_:-]{1,256}$/.test(id);

function createMediaioVideo({ getToken, getClientSn, timeout = ms => ms, fetcher = (...args) => fetch(...args) }) {
  function config() {
    const token = getToken(), clientSn = getClientSn();
    if (!token || !clientSn) throw Object.assign(new Error('Set MEDIAIO_API_TOKEN and MEDIAIO_CLIENT_SN to use Media.io MiniMax H3.'), { statusCode: 503 });
    return { token, clientSn };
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
      throw new Error(`Media.io ${polling ? 'status request' : 'submission'} was rejected${code}.`);
    }
    return data.data;
  }

  return {
    requireConfig: config,
    async submit({ prompt, ratio }) {
      const data = await request('/v1/mcp/ai/create', {
        uni_fun_code: 'text2video_minimax_h3_switch',
        data: { duration: String(DURATION), pe_scene: 'mi480p', prompt, ratio: ratioFor(ratio), resolution: RESOLUTION.toLowerCase(), unlimit: true },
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
      const files = item.result || item.outputs || [];
      for (const file of Array.isArray(files) ? files : files.files || files.list || []) {
        const url = [file?.file_url, file?.file_link, file?.url].find(value => typeof value === 'string' && /^https:\/\//i.test(value));
        if (url && (!file.mime_type || /^video\//i.test(file.mime_type))) return { url };
      }
      throw new Error('Media.io completed without a downloadable video. No render was resubmitted.');
    }
  };
}

module.exports = { VIDEO_MODEL, TASK_PREFIX, DURATION, RESOLUTION, ratioFor, createMediaioVideo };
