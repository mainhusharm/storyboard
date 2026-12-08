const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { imageMime } = require('./flama-image');

const invalid = message => Object.assign(new Error(message), { statusCode: 400 });

function referenceUrls(anchor, photos = []) {
  if (!Array.isArray(photos)) throw invalid('referenceImages must be an array of image URLs.');
  const urls = [...new Set([anchor, ...photos].filter(u => u != null && u !== ''))];
  if (urls.some(u => typeof u !== 'string' || u.length > 3000 || !/^(?:https?:\/\/[^\s]+|\/frames\/[\w.-]+\.(?:png|webp|jpe?g))$/i.test(u))) throw invalid('Invalid reference image URL. Re-upload the photo.');
  if (urls.length > 10) throw invalid('Select up to ten reference images; none were dropped.');
  return urls;
}

// Most uploads are already hosted. SJinn thumbnails served as octet-stream
// and local frame paths need a public URL that serves an actual image.
async function providerReference(url, { read, upload, dir }) {
  if (/^https?:\/\//i.test(url) && new URL(url).hostname !== 'edit.comfyonline.app') return url;
  const bytes = await read(url);
  const mime = imageMime(bytes);
  if (!mime) throw invalid('Reference photo is unavailable or not a PNG, JPEG or WebP. Re-upload it.');
  const file = path.join(dir, `ref_proxy_${randomUUID()}.${mime === 'image/jpeg' ? 'jpg' : mime.slice(6)}`);
  await fs.mkdir(dir, { recursive: true });
  try {
    await fs.writeFile(file, bytes);
    const hosted = await upload(file);
    if (!/^https:\/\//i.test(hosted || '')) throw Error('Reference photo could not be hosted. Re-upload it.');
    return hosted;
  } finally { await fs.unlink(file).catch(() => {}); }
}

module.exports = { referenceUrls, providerReference };
