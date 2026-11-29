'use strict';

const MODEL = 'gemini-omni-1.2-flash';
const VIDEO_MODEL = `flama:${MODEL}`;
const TASK_PREFIX = 'flama:interaction:';
const ENDPOINT = 'https://ai.tryflama.com/v1/interactions';
const RATIOS = ['16:9', '9:16'];
const durationFor = value => Math.max(3, Math.min(15, Math.round(Number(value) || 15)));
const ratioFor = (value, fallback = '16:9') => RATIOS.includes(value) ? value : value === '3:4' ? '9:16' : fallback;
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(id);

function result(data, responseStatus) {
  const interaction = data?.interaction || data;
  const status = String(interaction?.status || '').toLowerCase();
  if (['failed', 'cancelled', 'canceled', 'incomplete', 'requires_action'].includes(status) || interaction?.error) {
    return { failed: true, error: `Flama video ${status || 'failed'}.` };
  }
  const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
  const video = steps.filter(step => step?.type === 'model_output' && Array.isArray(step.content))
    .flatMap(step => step.content).findLast(part => part?.type === 'video') || interaction?.output_video;
  const uri = video?.uri || video?.url || interaction?.video_url;
  if (typeof uri === 'string' && /^https:\/\//i.test(uri)) return { url: uri };
  const inline = video?.data;
  if (typeof inline === 'string' && inline.length <= 90 * 1024 * 1024) {
    const bytes = Buffer.from(inline, 'base64');
    if (bytes.toString('ascii', 4, 8) === 'ftyp') return { bytes };
  }
  if (validId(interaction?.id) && (['pending', 'queued', 'running', 'in_progress'].includes(status) || (!status && responseStatus === 202))) {
    return { pending: true, task: TASK_PREFIX + interaction.id };
  }
  return { failed: true, error: 'Flama returned no playable video or pending interaction ID. No render was resubmitted.' };
}

function createFlamaVideo({ getKey, timeout = ms => ms, fetcher = (...args) => fetch(...args) }) {
  function requireKey() {
    const key = getKey();
    if (!key) throw Object.assign(new Error('Set FLAMA_API_KEY (or AI_API_KEY) to use Gemini Omni 1.2 Flash.'), { statusCode: 503 });
    return key;
  }

  async function request(id, body) {
    const key = requireKey();
    let response, data;
    try {
      response = await fetcher(id ? `${ENDPOINT}/${id}` : ENDPOINT, {
        method: id ? 'GET' : 'POST', redirect: 'error',
        headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body && JSON.stringify(body), signal: AbortSignal.timeout(timeout(id ? 45000 : 220000))
      });
      if (response.ok && /^video\/mp4\b/i.test(response.headers.get('content-type') || '')) {
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.toString('ascii', 4, 8) === 'ftyp') return { bytes };
      } else if (response.ok) data = await response.json();
    } catch {
      if (id) return { pending: true, task: TASK_PREFIX + id };
      throw new Error('Flama submission outcome is unknown. No render was resubmitted.');
    }
    if (!response.ok) {
      if (id && (response.status === 429 || response.status >= 500)) return { pending: true, task: TASK_PREFIX + id };
      const detail = [401, 403].includes(response.status) ? ' Check the configured Flama API key and access.' : '';
      return { failed: true, error: `Flama ${id ? 'poll' : 'submit'} failed (HTTP ${response.status}).${detail}` };
    }
    return result(data, response.status);
  }

  return {
    requireKey,
    submit({ prompt, ratio, resolution, duration, image }) {
      return request(null, {
        model: MODEL,
        input: image ? [image, { type: 'text', text: `Use this image as the starting frame. ${prompt}` }] : prompt,
        response_format: { type: 'video', aspect_ratio: ratioFor(ratio), resolution: String(resolution).toLowerCase() === '720p' ? '720p' : '1080p', duration: `${durationFor(duration)}s` }
      });
    },
    poll(task) {
      const id = task.startsWith(TASK_PREFIX) ? task.slice(TASK_PREFIX.length) : '';
      if (!validId(id)) throw new Error('Invalid Flama interaction ID.');
      return request(id);
    }
  };
}

module.exports = { VIDEO_MODEL, TASK_PREFIX, RATIOS, durationFor, ratioFor, createFlamaVideo };
