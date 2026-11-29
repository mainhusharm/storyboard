'use strict';

const MODEL = 'gemini-nano-banana-2.1';
const IMAGE_MODEL = `flama:${MODEL}`;
const ENDPOINT = 'https://ai.tryflama.com/v1/interactions';
const MAX_BYTES = 20 * 1024 * 1024;
const RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4'];
const fail = (message, statusCode = 502) => Object.assign(new Error(message), { terminal: true, code: 'FLAMA_IMAGE_ERROR', statusCode });

function imageMime(bytes) {
  if (!bytes) return '';
  if (bytes.toString('hex', 0, 8) === '89504e470d0a1a0a') return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}

async function boundedBody(response, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body || []) {
    size += chunk.length;
    if (size > limit) throw fail('Flama image exceeded the response size limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function createFlamaImage({ getKey, timeout = ms => ms, fetcher = (...args) => fetch(...args) }) {
  return async function generate(prompt, ratio, references = []) {
    const key = getKey();
    if (!key) throw fail('Set FLAMA_API_KEY (or AI_API_KEY) to use Nano Banana 2.1 via Flama.', 503);
    const input = references.map(bytes => {
      const mime = imageMime(bytes);
      if (!mime || bytes.length > 8 * 1024 * 1024) throw fail('A Flama reference could not be loaded. Use a PNG, JPEG, or WebP under 8 MB.', 400);
      return { type: 'image', mime_type: mime, data: bytes.toString('base64') };
    });
    const signal = AbortSignal.timeout(timeout(180000));
    try {
      const response = await fetcher(ENDPOINT, {
        method: 'POST', redirect: 'error', signal,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: MODEL, input: input.length ? [...input, { type: 'text', text: prompt }] : prompt,
          response_format: { type: 'image', aspect_ratio: RATIOS.includes(ratio) ? ratio : '1:1' } })
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw fail(`Flama image request failed (HTTP ${response.status}).${[401, 403].includes(response.status) ? ' Check the configured Flama API key and access.' : ''}`);
      }
      let bytes;
      if (/^image\//i.test(response.headers.get('content-type') || '')) bytes = await boundedBody(response, MAX_BYTES);
      else {
        const data = JSON.parse(await boundedBody(response, Math.ceil(MAX_BYTES * 4 / 3) + 65536));
        const interaction = data?.interaction || data;
        const image = (Array.isArray(interaction?.steps) ? interaction.steps : [])
          .filter(step => step?.type === 'model_output' && Array.isArray(step.content))
          .flatMap(step => step.content).find(part => part?.type === 'image' && (part.data || part.uri || part.url))
          || interaction?.output_image;
        if (typeof image?.data === 'string') bytes = Buffer.from(image.data, 'base64');
        else {
          const url = image?.uri || image?.url || interaction?.image_url;
          if (typeof url === 'string' && /^https:\/\//i.test(url)) {
            const asset = await fetcher(url, { signal });
            if (!asset.ok) throw fail(`Flama image download failed (HTTP ${asset.status}).`);
            bytes = await boundedBody(asset, MAX_BYTES);
          }
        }
      }
      if (!imageMime(bytes) || bytes.length > MAX_BYTES) throw fail('Flama returned no usable image. No render was resubmitted.');
      return bytes;
    } catch (error) {
      if (error.terminal) throw error;
      throw fail('Flama image request or download was interrupted. No render was resubmitted.');
    }
  };
}

module.exports = { IMAGE_MODEL, createFlamaImage, imageMime };
