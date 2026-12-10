// Storyboard Studio — zero-dependency Node server (Node 18+; built for v24)
// Run:  node web/server.js   →  http://localhost:5173
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { URL } = require('url');
const { createVault } = require('./vault');
const { referenceUrls: flashloopReferenceUrls, providerReference } = require('./flashloop-refs');
const { MODEL: MODELSCOPE_IMAGE_MODEL, createModelscopeProvider } = require('./modelscope');
const giz = require('./giz');
const trey6 = require('./trey6');
const trey6Provider = trey6.createTrey6();
const flama = require('./flama-video');
const mediaio = require('./mediaio-video');
const { createMediaioOAuth } = require('./mediaio-oauth');
const mediaioOAuthConfig = () => ({ clientId: (process.env.MEDIAIO_MCP_CLIENT_ID || '').trim(), refreshToken: (process.env.MEDIAIO_MCP_REFRESH_TOKEN || '').trim() });
const mediaioVideo = mediaio.createMediaioVideo({
  getToken: () => mediaio.renderToken(process.env), getClientSn: () => (process.env.MEDIAIO_CLIENT_SN || '').trim(),
  getUploadToken: () => (process.env.MEDIAIO_MCP_TOKEN || '').trim().replace(/^Bearer\s+/i, ''),
  canRefreshUpload: () => { const { clientId, refreshToken } = mediaioOAuthConfig(); return Boolean(clientId && refreshToken); },
  refreshUpload: (...args) => refreshMediaioUpload(...args), timeout: studioTimeout
});
const { IMAGE_MODEL: FLAMA_IMAGE_MODEL, createFlamaImage, imageMime } = require('./flama-image');
const getFlamaKey = () => (process.env.FLAMA_API_KEY || process.env.AI_API_KEY || '').trim();
const flamaVideo = flama.createFlamaVideo({ getKey: getFlamaKey, timeout: studioTimeout });
const flamaImage = createFlamaImage({ getKey: getFlamaKey, timeout: studioTimeout });
const isFlamaImageModel = model => model === FLAMA_IMAGE_MODEL;
const isGiz = (model,kind) => giz.meta(model)?.kind === kind;
const gizProvider = giz.createGizProvider({ getKey: () => GIZ_API_KEY, log: message => logLine(message) });
const { Readable } = require('node:stream');
const { createJobStore, createStudioJobs } = require('./studio-jobs');
const { createWorkspaceStore, mergeWorkspaceCharacters, workspacePromptBlock } = require('./workspaces');
const studioQueue = require('./studio-queue');
const { createTasks } = require('./tasks');
const STUDIO_WORKER = Symbol('trusted studio worker');
const studioExecutionContext = new (require('node:async_hooks').AsyncLocalStorage)();
const studioMedia=require('./studio-media').createStudioMedia({root:process.env.STORYBOARD_DATA_DIR||(process.env.VERCEL?'/tmp':path.resolve(__dirname,'..')),isVercel:!!process.env.VERCEL});
function studioTimeout(ms) {
  const deadline = studioExecutionContext.getStore()?.deadline;
  if (deadline && deadline - Date.now() < 1000) throw new Error('Background step reached its time budget. Saved scenes and provider task IDs are retained.');
  return deadline ? Math.max(1, Math.min(ms, deadline - Date.now())) : ms;
}
const isModelscopeImageModel = model => model === MODELSCOPE_IMAGE_MODEL;
const modelscopeImages = createModelscopeProvider({ getToken: () => MODELSCOPE_API_TOKEN, requestBudgetMs: process.env.VERCEL ? 270000 : Infinity, log: message => logLine(message) });
const assetVault = createVault({
  root: process.env.STORYBOARD_DATA_DIR || (process.env.VERCEL ? '/tmp' : path.resolve(__dirname, '..')),
  isVercel: !!process.env.VERCEL,
  getDb: async () => { await initAuthStore(); return authMode === 'pg' ? authPool : null; },
  log: message => logLine(message)
});
// ffmpeg binary resolver. Vercel's Node runtime has NO ffmpeg on PATH, so we ship
// the platform binary via the `ffmpeg-static` package (installed per-OS at npm
// install; linux-x64 on Vercel). Local dev falls back to `ffmpeg` on PATH.
let FFMPEG_BIN = null;
function ffmpegBin() {
  if (FFMPEG_BIN) return FFMPEG_BIN;
  try { FFMPEG_BIN = require('ffmpeg-static'); } catch {}
  if (!FFMPEG_BIN) FFMPEG_BIN = 'ffmpeg';
  return FFMPEG_BIN;
}

const IS_VERCEL = !!process.env.VERCEL;
const VERCEL_TIMEOUT = IS_VERCEL ? 5000 : 25000;
const ROOT = process.env.STORYBOARD_DATA_DIR || (IS_VERCEL ? '/tmp' : path.resolve(__dirname, '..'));
const PUBLIC = path.join(__dirname, 'public');
const FRAMES_DIR = path.join(ROOT, 'frames');
const VIDEO_DIR = path.join(ROOT, 'video');
const STORYBOARD_DIR = path.join(ROOT, 'storyboard');
const FRAMES_JSON = path.join(STORYBOARD_DIR, 'frames.json');
const CHARS_JSON = path.join(STORYBOARD_DIR, 'characters.json');
const INFLUENCERS_JSON = path.join(STORYBOARD_DIR, 'influencers.json');


// A parallel Storyboard run owns its files and in-memory phase state. Auth,
// provider credentials, the vault, and trend caches retain their normal roots.
const storyboardScope=new (require('node:async_hooks').AsyncLocalStorage)();
const storyboardRuns=new Map();
const defaultStoryPaths={frames:FRAMES_DIR,video:VIDEO_DIR,storyboard:STORYBOARD_DIR,framesJson:FRAMES_JSON,charsJson:CHARS_JSON};
function storyPath(key){return (storyboardScope.getStore()?.paths||defaultStoryPaths)[key];}
function storyboardCacheKey(userId){return storyboardScope.getStore()?userId+':'+storyboardScope.getStore().key:userId;}
async function withStoryboardRun(req,res,fn){
  if(req[STUDIO_WORKER]?.storyPaths){const state={paths:req[STUDIO_WORKER].storyPaths,job:{phase:'idle',done:0,total:0,ok:0,failed:[],log:[],cancelRequested:false}};await Promise.all(['frames','video','storyboard'].map(k=>fsp.mkdir(state.paths[k],{recursive:true})));return storyboardScope.run(state,fn);}
  const run=String(req.headers['x-storyboard-run']||'');
  if(!IS_VERCEL||!run)return fn();
  if(!/^[a-zA-Z0-9_-]{8,100}$/.test(run))return sendJson(res,400,{error:'Invalid story run ID.'});
  const user=await getUserBySessionToken(authToken(req));
  if(!user)return sendJson(res,401,{error:'auth required'});
  const key=crypto.createHash('sha256').update(user.id+'\0'+run).digest('hex');
  let state=storyboardRuns.get(key);
  if(!state){
    for(const [id,old] of storyboardRuns)if(old.job.phase==='idle'&&Date.now()-old.touched>3600000)storyboardRuns.delete(id);
    if(storyboardRuns.size>=100)return sendJson(res,503,{error:'This instance is at its story capacity. Try again shortly.'});
    const root=path.join(ROOT,'runs',key),frames=path.join(root,'frames'),video=path.join(root,'video'),storyboard=path.join(root,'storyboard');
    state={key,paths:{frames,video,storyboard,framesJson:path.join(storyboard,'frames.json'),charsJson:path.join(storyboard,'characters.json')},job:{phase:'idle',total:0,done:0,ok:0,failed:[],log:[],startedAt:null,lastProgressAt:null,cancelRequested:false,cancelling:false}};
    storyboardRuns.set(key,state);
  }
  state.touched=Date.now();
  await Promise.all(['frames','video','storyboard'].map(k=>fsp.mkdir(state.paths[k],{recursive:true})));
  return storyboardScope.run(state,fn);
}

let API_KEY = process.env.PAXSENIX_API_KEY || '';
if (!IS_VERCEL) { try { API_KEY = API_KEY || fs.readFileSync(path.join(ROOT, 'pipeline', 'apikey.txt'), 'utf8').trim(); } catch {} }
let AQUA_API_KEY = process.env.AQUA_API_KEY || '';
let GIZ_API_KEY = process.env.GIZ_API_KEY || '';
if (!IS_VERCEL) { try { GIZ_API_KEY = GIZ_API_KEY || fs.readFileSync(path.join(path.resolve(__dirname, '..'), 'pipeline', 'giz_apikey.txt'), 'utf8').trim(); } catch {} }
if (!IS_VERCEL) { try { AQUA_API_KEY = AQUA_API_KEY || fs.readFileSync(path.join(ROOT, 'pipeline', 'aqua_apikey.txt'), 'utf8').trim(); } catch {} }
// Fish Audio TTS — the default narration engine (free s2.1-pro-free model).
// Reads from env FISH_API_KEY first, then pipeline/fish_apikey.txt (gitignored).
let FISH_API_KEY = process.env.FISH_API_KEY || '';
if (!IS_VERCEL) { try { FISH_API_KEY = FISH_API_KEY || fs.readFileSync(path.join(ROOT, 'pipeline', 'fish_apikey.txt'), 'utf8').trim(); } catch {} }
// Logfare (https://logfare.ai/v1) — OpenAI-compatible gateway used for:
//   1. flashloop/sjinn script+prompt generation (generateFlashloopScript /
//      generateFlashloopScene) — its original, prompt-writing-only role; and
//   2. the image models + Deepgram Aura-2 TTS the user explicitly picks in a
//      model dropdown (see the Logfare media section below).
// NOTE: Logfare is a third-party gateway that logs request content — nothing is
// ever sent there unless the user selected a Logfare model or engine.
let LOGFARE_API_KEY = process.env.LOGFARE_API_KEY || '';
if (!IS_VERCEL) { try { LOGFARE_API_KEY = LOGFARE_API_KEY || fs.readFileSync(path.join(ROOT, 'pipeline', 'logfare_apikey.txt'), 'utf8').trim(); } catch {} }
// Novita sandbox (async wan video + qwen image models) — env NOVITA_API_KEY first,
// then pipeline/novita_apikey.txt (gitignored). The sandbox base URL is ephemeral:
// override it with env NOVITA_BASE_URL or pipeline/novita_base.txt when it rotates
// (the default below is the URL the integration was verified against).
let NOVITA_API_KEY = process.env.NOVITA_API_KEY || '';
if (!IS_VERCEL) { try { NOVITA_API_KEY = NOVITA_API_KEY || fs.readFileSync(path.join(ROOT, 'pipeline', 'novita_apikey.txt'), 'utf8').trim(); } catch {} }
let NOVITA_BASE = (process.env.NOVITA_BASE_URL || (() => { try { return fs.readFileSync(path.join(ROOT, 'pipeline', 'novita_base.txt'), 'utf8').trim(); } catch { return ''; } })() || 'https://3000-i1ztyh2mdku7f8p0bn81s-c81df28e.sandbox.novita.ai').replace(/\/+$/, '');
if (NOVITA_API_KEY) console.log('[Novita] API key loaded — wan3.0 video + qwen/wanx image models enabled');
const FISH_API = 'https://api.fish.audio';
const API = 'https://api.paxsenix.org';
let MODELSCOPE_API_TOKEN = process.env.MODELSCOPE_API_TOKEN || process.env.MODELSCOPE_TOKEN || '';
if (!IS_VERCEL && !MODELSCOPE_API_TOKEN) { try { MODELSCOPE_API_TOKEN = fs.readFileSync(path.join(ROOT, 'pipeline', 'modelscope_token.txt'), 'utf8').trim(); } catch {} }
// xclis.ai image gateway (OpenAI-compatible /v1/images/generations + /edits).
let XCLIS_API_KEY = process.env.XCLIS_API_KEY || '';
if (!IS_VERCEL && !XCLIS_API_KEY) { try { XCLIS_API_KEY = fs.readFileSync(path.join(ROOT, 'pipeline', 'xclis_apikey.txt'), 'utf8').trim(); } catch {} }
const AQUA_API = 'https://api.aquadevs.com';
const LOGFARE_API = 'https://logfare.ai/v1';
const PORT = process.env.PORT || 5173;
// omkar.cloud trending API (TikTok trending + search)
let OMKAR_KEY = process.env.OMKAR_KEY || '';
if (!IS_VERCEL) { try { OMKAR_KEY = OMKAR_KEY || fs.readFileSync(path.join(ROOT, 'pipeline', 'omkar-key.txt'), 'utf8').trim(); } catch {} }
const OMKAR_API = 'https://tiktok-scraper.omkar.cloud';

// Tavily API key for live trend term discovery (replaces TrendsMCP).
// Reads from env first; falls back to pipeline/tavily-key.txt. Either source works.
let TAVILY_API_KEY = process.env.TAVILY_API_KEY || '';
if (!IS_VERCEL) { try { TAVILY_API_KEY = TAVILY_API_KEY || fs.readFileSync(path.join(ROOT, 'pipeline', 'tavily-key.txt'), 'utf8').trim(); } catch {} }
const TAVILY_API = 'https://api.tavily.com';

// Optional YouTube Data API v3 key for reliable YouTube Shorts search
let YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || '';
if (!IS_VERCEL) { try { YOUTUBE_API_KEY = YOUTUBE_API_KEY || fs.readFileSync(path.join(ROOT, 'pipeline', 'youtube-api-key.txt'), 'utf8').trim(); } catch {} }

if (TAVILY_API_KEY) console.log('[Tavily] API key loaded — live trend discovery enabled');
else console.log('[Tavily] no API key found — live trend terms will be skipped (yt-dlp + TikWM fallbacks still serve videos)');

// Tavily search: fresh-first web search for live trend discovery (replaces TrendsMCP).
// Freshness fix: default to `topic: 'news'` with a `days` recency window so we get
// newly-published articles instead of evergreen listicles. Falls back to `general`
// web search when news returns nothing (niche categories aren't always news-covered).
async function tavilySearch(query, limit = 5, opts = {}) {
  if (!TAVILY_API_KEY) {
    console.log('[Tavily] TAVILY_API_KEY is not set, skipping live trend lookup');
    return { answer: '', results: [] };
  }
  console.log('[Tavily] searching:', query);
  const days = opts.days || 7;
  const topics = opts.topic ? [opts.topic] : ['news', 'general']; // news first = freshest
  for (const topic of topics) {
    try {
      const body = {
        api_key: TAVILY_API_KEY,
        query,
        search_depth: 'basic',
        topic,
        include_answer: true,
        max_results: limit
      };
      if (topic === 'news') body.days = days; // news respects the days window; general ignores it
      const res = await fetch(`${TAVILY_API}/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(VERCEL_TIMEOUT)
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { console.log('[Tavily] HTTP error:', res.status, j); logLine('Tavily error: ' + (j.error || res.status)); continue; }
      // Belt-and-braces: for news, drop any dated result older than the window
      // (undated ones are kept). The general fallback keeps everything so niche
      // categories with sparse fresh coverage can still yield trend terms.
      const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
      const results = (j.results || []).filter(r => {
        if (topic !== 'news') return true;
        const pd = r.published_date || r.publishedDate;
        if (!pd) return true;
        const t = Date.parse(pd);
        return isNaN(t) || t >= cutoff;
      });
      if (results.length) {
        j.results = results;
        console.log(`[Tavily] got response (${topic}, last ${days}d), answer length:`, (j.answer || '').length, 'results:', results.length);
        return j;
      }
      console.log(`[Tavily] ${topic} returned no fresh results, trying next topic`);
    } catch (e) { logLine('Tavily search failed: ' + e.message); }
  }
  return { answer: '', results: [] };
}

// Use Tavily to discover current trending terms for a category.
// Returns a list of short trend phrases/hashtags suitable for video search.
// Use Tavily to discover current trending terms for a category.
// Returns a list of short trend phrases/hashtags suitable for video search.
// `days` controls the recency window passed to Tavily (news topic only).
async function tavilyTrendTerms(category, limit = 5, days = 7) {
  const query = `latest top trending ${category} TikTok hashtags and YouTube Shorts trends this week ${new Date().getFullYear()}`;
  const data = await tavilySearch(query, Math.min(Math.max(limit, 5), 10), { days });
  const texts = [];
  if (data.answer) texts.push(data.answer);
  for (const r of data.results || []) {
    if (r.title) texts.push(r.title);
    if (r.content) texts.push(r.content);
  }
  const text = texts.join(' ');
  const candidates = [];

  // 1) Hashtags are strongest signals
  for (const m of text.matchAll(/#([A-Za-z0-9_]+)/g)) candidates.push(m[1]);

  // 2) Quoted / parenthesized short phrases
  for (const m of text.matchAll(/["'"]([^"'"]{3,40})["'"]/g)) candidates.push(m[1]);

  // 3) Title-case multi-word phrases that look like trend names
  for (const m of text.matchAll(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,4})\b/g)) candidates.push(m[1]);

  // 4) Fallback: short sentence fragments
  const phrases = text.split(/[.,;!?]/).map(s => s.trim()).filter(s => s.length > 3 && s.length < 45);
  for (const p of phrases) candidates.push(p.replace(/[^A-Za-z0-9 _-]/g, '').trim());

  // Deduplicate, normalize, and de-noise
  const stopWords = new Set(['the', 'and', 'for', 'with', 'you', 'this', 'that', 'from', 'are', 'was', 'were', 'trending', 'trend', 'trends', 'hashtag', 'hashtags', 'youtube', 'tiktok', 'shorts', 'video', 'videos', 'marketing', 'agencies', 'agency', 'business', 'businesses', 'brand', 'brands', 'update', 'updates', 'instagram', 'facebook', 'twitter', 'more', 'reach', 'gain', 'popularity', 'similar', 'strategies', 'strategy', 'apply', 'applies', 'using', 'effects', 'filters', 'captions', 'music', 'property', 'index', 'name', 'names', 'guide', 'content', 'creator', 'creators', 'best', 'top', 'new', 'latest', 'now', 'today', 'week', 'month', 'year', 'people', 'users', 'their', 'they', 'have', 'has', 'had', 'been', 'will', 'would', 'can', 'could', 'get', 'got', 'go', 'going', 'make', 'makes', 'making', 'want', 'wants', 'need', 'needs', 'how', 'why', 'what', 'when', 'where', 'who', 'which', 'however', 'also', 'still', 'even', 'already', 'then', 'than', 'them', 'these', 'those', 'there', 'here', 'while', 'during', 'between', 'under', 'over', 'into', 'upon', 'again', 'once', 'much', 'many', 'some', 'any', 'every', 'all', 'both', 'each', 'few', 'most', 'other', 'others', 'such', 'only', 'just', 'very', 'really', 'actually', 'though', 'about', 'around', 'before', 'after', 'because', 'since', 'until']);
  const seen = new Set();
  const result = [];
  for (const t of candidates) {
    const key = t.toLowerCase().trim();
    const words = key.split(/\s+/).filter(Boolean);
    if (!key || seen.has(key) || words.length > 6) continue;
    // De-noise: drop HTML-ish fragments, attribute junk (e.g. "property=", "name="),
    // pure numbers/years, and single stopwords.
    if (/[=<>]/.test(key)) continue;
    if (/[()\[\]{}]/.test(key)) continue;
    if (/^\d+$/.test(key) || /\b(19|20)\d{2}\b/.test(key)) continue;
    // Drop tokens with long digit runs (e.g. "03082026") and stray date codes
    if (/\b[A-Za-z]*\d{3,}[A-Za-z]*\b/.test(key)) continue;
    if (words.length === 1) {
      if (stopWords.has(key) || key.length < 3) continue;
    } else {
      // Trim leading/trailing filler so "for the most current trends" -> "current trends"
      while (words.length && stopWords.has(words[0])) words.shift();
      while (words.length && stopWords.has(words[words.length - 1])) words.pop();
      if (words.length === 0) continue;
      // Multi-word phrases must contain at least one meaningful (non-stopword) token
      const meaningful = words.filter(w => !stopWords.has(w));
      if (meaningful.length === 0) continue;
      key = words.join(' ');
      if (seen.has(key)) continue;
    }
    seen.add(key);
    result.push(key);
    if (result.length >= limit) break;
  }
  return result;
}

// yt-dlp search: get real SHORT-FORM video data for trending content (<= 60s)
// Search YouTube Shorts for short-form videos only (<= 60s).
async function ytSearch(query, limit = 5) {
  if (IS_VERCEL) return [];
  return new Promise((resolve) => {
    const { execFile } = require('child_process');
    const q = `${query} shorts #shorts`.trim();
    const args = [
      '-m', 'yt_dlp',
      '--dump-json', '--flat-playlist', '--no-download',
      '--playlist-items', '1:' + (limit * 3),
      '--match-filter', 'duration <= 60',
      'ytsearch' + (limit * 3) + ':' + q
    ];
    execFile('python3', args, { timeout: VERCEL_TIMEOUT }, (err, stdout) => {
      if (err) return resolve([]);
      const lines = stdout.trim().split('\n').filter(Boolean);
      const videos = [];
      const seen = new Set();
      for (const line of lines) {
        try {
          const d = JSON.parse(line);
          const vid = d.id || '';
          if (!vid || seen.has(vid)) continue;
          let url = d.original_url || d.webpage_url || d.url || '';
          // Hard short-form guard: must be 0 < duration <= 60s (the query already biases to shorts)
          if (typeof d.duration !== 'number' || d.duration <= 0 || d.duration > 60) continue;
          // yt-dlp search returns watch?v= URLs; normalize to /shorts/ for display
          if (vid && !url.includes('/shorts/')) url = 'https://www.youtube.com/shorts/' + vid;
          seen.add(vid);
          const thumb = d.thumbnail && d.thumbnail.startsWith('http')
            ? d.thumbnail
            : (vid ? 'https://i.ytimg.com/vi/' + vid + '/hqdefault.jpg' : '');
          videos.push({
            id: vid,
            title: d.title || '',
            thumbnail: thumb,
            url: url,
            views: d.view_count || 0,
            likes: d.like_count || 0,
            duration: d.duration || 0,
            author: d.uploader || d.channel || '',
            platform: 'youtube'
          });
          if (videos.length >= limit) break;
        } catch {}
      }
      videos.sort((a, b) => (b.views || 0) - (a.views || 0));
      resolve(videos);
    });
  });
}

// Real TikTok video search via TikWM free public mirror.
// Filters to short-form videos (<= 60s) and returns real tiktok.com URLs.
async function ttSearch(query, limit = 5) {
  try {
    const url = `https://www.tikwm.com/api/feed/search?keywords=${encodeURIComponent(query)}&count=${Math.min(limit * 5, 50)}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', Accept: 'application/json' },
      signal: AbortSignal.timeout(VERCEL_TIMEOUT)
    });
    const json = await res.json().catch(() => ({}));
    // TikWM shapes: { data: [...] } | { data: { videos: [...] } } | { videos: [...] }
    let videos = [];
    if (Array.isArray(json.data)) videos = json.data;
    else if (Array.isArray(json.data?.videos)) videos = json.data.videos;
    else if (Array.isArray(json.videos)) videos = json.videos;
    else if (Array.isArray(json.data?.data)) videos = json.data.data;
    const result = [];
    const seen = new Set();
    for (const v of videos) {
      const id = v.video_id || v.id || v.aweme_id;
      const authorId = v.author?.unique_id || v.author?.uniqueId || v.author?.id || 'user';
      const duration = Number(v.duration || v.video?.duration || 0);
      if (!id || seen.has(id)) continue;
      // Accept missing duration (some mirrors omit it); skip only if clearly long-form
      if (duration > 60) continue;
      seen.add(id);
      result.push({
        id: String(id),
        title: v.title || v.desc || '',
        thumbnail: v.origin_cover || v.cover || v.video?.cover || v.thumbnail || '',
        url: v.play || v.wmplay || (authorId !== 'user' ? `https://www.tiktok.com/@${authorId}/video/${id}` : `https://www.tiktok.com/video/${id}`),
        views: v.play_count || v.playCount || v.stats?.playCount || 0,
        likes: v.digg_count || v.diggCount || v.stats?.diggCount || 0,
        duration: duration || 15,
        author: v.author?.nickname || v.author?.unique_id || v.author?.uniqueId || authorId || '',
        platform: 'tiktok'
      });
      if (result.length >= limit) break;
    }
    return result;
  } catch (e) { logLine('TikTok search failed: ' + e.message); }
  return [];
}

// Scrape Flashloop.app — viral AI format catalog.
// The /effects page embeds a JSON payload with format slugs, taglines and poster URLs.
// We extract that payload, map slugs to human-readable names, and use the first
// example's posterUrl as the format thumbnail.
//
// Cached 10 minutes per process to be polite (no public API exists).
const flashloopCache = { data: null, until: 0 };

function kebabToTitle(slug) {
  return slug
    .replace(/-cv$/, '')
    .split('-')
    .map(w => w ? w[0].toUpperCase() + w.slice(1) : '')
    .join(' ')
    .replace(/ And /g, ' & ')
    .replace(/ Asmr /g, ' ASMR ');
}

function extractTrendContent(raw) {
  const key = '"trendContent"';
  const idx = raw.indexOf(key);
  if (idx === -1) return null;
  let braceIdx = raw.indexOf('{', idx + key.length);
  if (braceIdx === -1) return null;
  let depth = 0, inString = false, escape = false;
  for (let i = braceIdx; i < raw.length; i++) {
    const ch = raw[i];
    if (!inString) {
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { return JSON.parse(raw.slice(braceIdx, i + 1)); } }
      else if (ch === '"') inString = true;
    } else {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
    }
  }
  return null;
}

async function scrapeFlashloop() {
  if (flashloopCache.data && Date.now() < flashloopCache.until) return flashloopCache.data;
  let formats = [];
  try {
    const res = await fetch('https://www.flashloop.app/effects', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' },
      signal: AbortSignal.timeout(VERCEL_TIMEOUT)
    });
    if (!res.ok) { logLine('flashloop scrape: HTTP ' + res.status); return []; }
    const html = await res.text();

    // 1) Try to extract the embedded Next.js payload(s) and locate trendContent.
    let trendContent = null;
    // The payload is a JS string literal; we must allow escaped quotes/backslashes.
    const pushRe = /self\.__next_f\.push\(\[1,\s*"((?:[^"\\]|\\.)*)"\]\)/g;
    let m;
    while ((m = pushRe.exec(html)) !== null) {
      let raw;
      try {
        // The captured group is a JS/JSON-escaped string; decode it first.
        raw = JSON.parse('"' + m[1] + '"');
      } catch { continue; }
      trendContent = extractTrendContent(raw);
      if (trendContent) break;
    }

    // 2) Fallback: search the raw HTML for poster URLs grouped by slug.
    if (!trendContent) {
      const slugRe = /([a-z0-9-]+-cv)[\s\S]{0,1000}?"posterUrl"\s*:\s*"(https:\/\/assets\.flashloop\.app\/[^"]+)"/g;
      while ((m = slugRe.exec(html)) !== null) {
        const slug = m[1];
        const posterUrl = m[2];
        const name = kebabToTitle(slug);
        formats.push({ slug, name, thumbnail: posterUrl, tagline: '' });
      }
    } else {
      // The flight payload carries each example's REAL prompt as a referenced text
      // row, so the listing hands the trend template builder the prompts that
      // actually produced this trend's example videos.
      const flightRows = trendTemplates.parseFlightRows(trendTemplates.decodeFlightPayload(html));
      for (const [slug, data] of Object.entries(trendContent)) {
        const examples = trendTemplates.normalizeTrendExamples(data?.examples, flightRows);
        const thumbnail = (examples.find(e => e?.posterUrl)?.posterUrl) || '';
        const tagline = data?.tagline || '';
        formats.push({ slug, name: kebabToTitle(slug), thumbnail, tagline, examples });
      }
    }

    // Deduplicate by slug, keep first found.
    const seen = new Set();
    formats = formats.filter(f => { if (seen.has(f.slug)) return false; seen.add(f.slug); return true; });
    logLine(`flashloop scrape: ${formats.length} viral formats captured`);
    flashloopCache.data = formats;
    flashloopCache.until = Date.now() + 10 * 60 * 1000;
    return formats;
  } catch (e) { logLine('flashloop scrape failed: ' + e.message); return []; }
}

// Build a 'flashloop' video-shaped object suitable for the trends UI
function flashloopAsVideo(fmt) {
  return {
    id: 'flashloop_' + fmt.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''),
    slug: fmt.slug,
    name: fmt.name,
    title: fmt.name + ' — viral AI format',
    platform: 'flashloop',
    url: 'https://www.flashloop.app/effects',
    videoUrl: 'https://www.flashloop.app/effects',
    views: fmt.views || 0,
    viewsDisplay: fmt.viewsDisplay || '',
    likes: 0, duration: 0, author: 'Flashloop',
    thumbnail: fmt.thumbnail || null,
    cover: fmt.thumbnail || null,
    tagline: fmt.tagline || '',
    flashloop: true, fetchedAt: Date.now()
  };
}

// ─── SJinn Trend Prompts ──────────────────────────────────────────────────
// Scrapes https://sjinn.ai/trend-prompts for viral AI video prompt templates.
// Each trend has a name, slug, and result thumbnail from the SJinn platform.
// Cached 10 minutes per process.
const sjinnCache = { data: null, until: 0 };

async function scrapeSjinn() {
  if (sjinnCache.data && Date.now() < sjinnCache.until) return sjinnCache.data;
  try {
    const res = await fetch('https://sjinn.ai/trend-prompts', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' },
      signal: AbortSignal.timeout(VERCEL_TIMEOUT)
    });
    if (!res.ok) { logLine('sjinn scrape: HTTP ' + res.status); return []; }
    const html = await res.text();

    const trends = [];
    const chunks = html.split(/<a\b/);
    for (let i = 1; i < chunks.length; i++) {
      const chunk = chunks[i];
      const hrefM = chunk.match(/href="\/trend-prompts\/([^"]+)"/);
      if (!hrefM) continue;
      const slug = hrefM[1];
      const srcM = chunk.match(/src="(https:\/\/[^"]+)"/);
      const altM = chunk.match(/alt="([^"]*)"/);
      const thumbnail = srcM ? srcM[1] : '';
      const name = (altM && altM[1]) || slug.split('-').map(w => w ? w[0].toUpperCase() + w.slice(1) : '').join(' ');
      trends.push({ slug, name, thumbnail, tagline: '' });
    }

    const seen = new Set();
    const deduped = trends.filter(t => { if (seen.has(t.slug)) return false; seen.add(t.slug); return true; });
    logLine(`sjinn scrape: ${deduped.length} viral prompts captured`);
    sjinnCache.data = deduped;
    sjinnCache.until = Date.now() + 10 * 60 * 1000;
    return deduped;
  } catch (e) { logLine('sjinn scrape failed: ' + e.message); return []; }
}

// Hardcoded SJinn trends used as a fallback when the live scrape fails (keeps the
// SJinn tab from ever rendering empty — thumbnails are on edit.comfyonline.app).
const SJINN_FALLBACK = [
  { slug: 'slime-face', name: 'Slime Face', thumbnail: 'https://edit.comfyonline.app/result/c0f72f12-1c59-481b-8153-63507a0cf861.jpg', tagline: 'Slime portrait ASMR' },
  { slug: 'micro-camera-animal', name: 'Micro Camera Animal', thumbnail: 'https://edit.comfyonline.app/result/21414077-1074-4697-8e82-f88014e9e804.jpg', tagline: 'Tiny animal macro lens' },
  { slug: 'topiary-shorts', name: 'Topiary Shorts', thumbnail: 'https://edit.comfyonline.app/result/79e06e43-7a8c-44b4-b0b8-933c450f74e7.jpg', tagline: 'Plant sculpture viral' },
  { slug: 'food-eating-itself', name: 'Food Eating Itself', thumbnail: 'https://edit.comfyonline.app/result/7405f2e3-b236-4346-91a7-5ed4e3b87ebb.jpg', tagline: 'Food cannibalism trend' },
  { slug: 'fruit-avatar', name: 'Fruit Avatar', thumbnail: 'https://edit.comfyonline.app/result/de450048-be72-4533-88a2-12482c19ba61.png', tagline: 'Human-fruit hybrid portrait' },
  { slug: 'matchstick-shorts', name: 'Matchstick Shorts', thumbnail: 'https://edit.comfyonline.app/result/38da8934-a505-4a1e-bbba-4c817e9f0e91.png', tagline: 'Tiny matchstick world' },
  { slug: 'rust-removal', name: 'Rust Removal', thumbnail: 'https://edit.comfyonline.app/result/3c89e4f4-254b-48b7-89e7-2d0c7d532727.png', tagline: 'Satisfying rust cleaning' },
  { slug: 'object-talk', name: 'Object Talk', thumbnail: 'https://edit.comfyonline.app/result/33d64f76-d761-4748-897d-1d221e68372f.jpg', tagline: 'Objects with human faces' },
  { slug: 'time-travel-vlog', name: 'Time Travel Vlog', thumbnail: 'https://edit.comfyonline.app/result/a2675b88-d086-4a64-a925-993944aee29d.jpg', tagline: 'Era-hopping vlog' },
  { slug: 'fruit-movie-maker', name: 'Fruit Movie Maker', thumbnail: 'https://edit.comfyonline.app/result/6451c532-7df1-41cd-bfa2-135a16b4e979.jpg', tagline: 'Fruit-directed films' },
  { slug: 'flying-dragon', name: 'Flying Dragon', thumbnail: 'https://edit.comfyonline.app/result/15a562cb-50b4-4a01-9511-d55b9ab769f1.png', tagline: 'Dragon soaring cinematic' },
  { slug: 'mechanical-toy', name: 'Mechanical Toy', thumbnail: 'https://edit.comfyonline.app/result/78749edc-7e14-4f62-9e85-34b7d35f0355.png', tagline: 'Steampunk toy animation' },
  { slug: 'mini-rescue', name: 'Mini Rescue', thumbnail: 'https://edit.comfyonline.app/result/2bd49c53-98bd-4834-8f25-c0f537b2bd9b.png', tagline: 'Tiny rescue mission' },
  { slug: 'pov-roller-coaster', name: 'POV Roller Coaster', thumbnail: 'https://edit.comfyonline.app/result/d500621a-8a29-48f6-9355-b67f5e67fc23.png', tagline: 'First-person coaster ride' }
];

function sjinnAsVideo(trend) {
  return {
    id: 'sjinn_' + trend.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''),
    slug: trend.slug,
    name: trend.name,
    title: trend.name + ' — viral AI video prompt',
    platform: 'sjinn',
    url: 'https://sjinn.ai/trend-prompts/' + trend.slug,
    videoUrl: 'https://sjinn.ai/trend-prompts/' + trend.slug,
    views: 0, viewsDisplay: '', likes: 0, duration: 0, author: 'SJinn',
    thumbnail: trend.thumbnail || null,
    cover: trend.thumbnail || null,
    tagline: trend.tagline || '',
    sjinn: true, fetchedAt: Date.now()
  };
}

// Structural templates for one-shot Flashloop scene generation.
// These deliberately contain NO concrete subject: the old crystal-glass-fruit
// example kept getting copied verbatim into unrelated trends, which is exactly the
// "prompt doesn't match the trend" bug. They show FORMAT only.
const FLASHLOOP_EXAMPLE_IMAGE_PROMPT = `<clear subject: who or what, and what they are doing>, <the specific place it happens>, <the key materials and textures that sell it>, <the lighting and colour palette>, <style and technical keywords>.`;

const FLASHLOOP_EXAMPLE_VIDEO_PROMPT = `Create an exactly N-second video, animated as a time-stamped timeline:

0–Ns: HOOK — <the single most striking moment of this trend, front and centre>
Ns–Ns: <the main action develops in one concrete beat with vivid specifics>
Ns–Ns: <the action peaks, then settles into a strong closing moment>

<Style and technical keywords for the look of the video>.`;

// Strip camera instructions from generated video prompts so scripts stay to the
// point (users explicitly asked for NO camera fluff). Removes standalone
// "CAMERA:" lines and whole sentences that command camera movement/angle/framing.
function scrubCameraFluff(text) {
  if (!text) return text;
  let t = String(text);
  t = t.replace(/(^|\n)[ \t]*CAMERA\s*[:–—-][^\n]*/gi, '');
  t = t.replace(/[^.!?\n]*\bcamera\b[^.!?\n]*\b(pan(s|ning)?|tilt(s|ing)?|track(s|ing)?|zoom(s|ing)?|crane(s|ing)?|doll(y|ies|ing)?|follow(s|ing)?|mov(e|es|ing)?|sweep(s|ing)?|glide(s|ing)?|swing(s|ing)?|arc(s|ing)?|ris(e|es|ing)?|descend(s|ing)?|hold(s|ing)?|pull(s|ing)?|push(es|ing)?|angle(s|ing)?|position(s|ed)?|shot|setup|framing|perspective)[^.!?\n]*[.!?]?/gi, '');
  return t.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

// Hard-cap a prompt at whole sentences up to maxWords so generated scripts never
// bloat (LLMs routinely overshoot word targets).
function capPrompt(text, maxWords) {
  if (!text) return text;
  const sentences = String(text).match(/[^.!?\n]+[.!?]?/g) || [];
  const out = [];
  let words = 0;
  for (const s of sentences) {
    const w = s.trim().split(/\s+/).filter(Boolean).length;
    if (words + w > maxWords && out.length) break;
    out.push(s.trim());
    words += w;
  }
  return out.join(' ');
}

// Ensure a generated prompt actually references the requested effect, not the
// hardcoded example. In CONCEPT mode a missing concept is a hard failure; in STYLE
// mode the effect only defines the look, so we never force its name into the scene.
function enforceEffectRelevance(text, effectName, tagline, userIdea, duration = 15, ratio = '9:16', type = 'image', opts = {}) {
  if (!text) return text;
  const mode = opts.mode === 'style' ? 'style' : 'concept';
  const concept = String(opts.concept || '');

  // Strip common markdown fences so the guard inspects the actual prompt content.
  let cleanText = String(text).replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const textLower = cleanText.toLowerCase();

  // Words that signal the LLM copied the (now removed) hardcoded glass-fruit example
  // or otherwise produced the old template verbatim.
  const exampleSignals = ['crystal-glass', 'crystal glass', 'cutting board', 'cutting-board', 'glass fruit', 'glassfruit', "chef's knife", 'crystal seeds'];
  const copiedExample = exampleSignals.some(s => textLower.includes(s));

  // A usable prompt is long enough and (unless copied) is trusted — keyword matching
  // on creative writing is too aggressive to be a gate.
  const longEnough = cleanText.split(/\s+/).filter(Boolean).length >= 12;
  if (longEnough && !copiedExample) return cleanText;

  // Copied the removed example, or came back empty/too thin: build a clean,
  // on-topic fallback from the effect name and (in concept mode) its real concept.
  const conceptLine = mode === 'concept' && concept ? ' ' + concept : '';
  const base = mode === 'style'
    ? `A specific, visually striking scene rendered in the "${effectName}" visual style${tagline ? ' — ' + tagline : ''}.${userIdea ? ' ' + userIdea : ''}`
    : `A scene that recreates the viral "${effectName}" trend${tagline ? ' — ' + tagline : ''}.${conceptLine}${userIdea ? ' ' + userIdea : ''}`;
  if (type === 'video') {
    return `${base} Create an exactly ${duration}-second video anchored to the supplied first-frame image. Preserve the exact subject, style, lighting, and composition. Smooth continuous motion, camera continuity. Cinematic, ${ratio}.`;
  }
  return `${base} First-frame reference image, cinematic, highly detailed, ${ratio}, first frame only.`;
}

// Build a production-ready AI scene for a Flashloop-style effect using GPT-5.5.
// Returns both a first-frame/reference image prompt (img2img) and a motion
// prompt for image-to-video (img2video) that preserves the generated frame.
// Shared helper to clean character references for Flashloop prompts.
function cleanFlashloopRefs(references) {
  return (references || []).slice(0, 10).map(r => ({
    name: String(r.name || '').replace(/^@/, '').replace(/[^\w-]/g, '').slice(0, 40),
    description: String(r.description || '').slice(0, 600)
  })).filter(r => r.name);
}

function formatFlashloopRefs(cleanRefs) {
  return cleanRefs.length
    ? '\n\nCHARACTER REFERENCES — preserve these identities whenever @Name appears in the prompts. Expand them naturally in both prompts:\n' + cleanRefs.map(r => `- @${r.name}: ${r.description}`).join('\n')
    : '';
}

// ─── Trend mode: STYLE vs CONCEPT ─────────────────────────────────────────
// Flashloop formats are VISUAL STYLES — their own taglines say "Describe any scene
// and generate it in the X style". The format defines HOW to render; the subject
// comes from the user's idea.
// SJinn trends are CONCEPTS (Slime Face, Rust Removal, Fruit Avatar, ...) — the
// trend name defines WHAT must happen and has to be reproduced faithfully.
//
// Treating both as the same "theme" made prompts drift off-concept: style formats
// invented scenes ABOUT the style (e.g. paintbrushes for "Watercolor") while concept
// trends invented a different subject entirely (losing the viral idea). So we branch.

// Literal concepts for the known viral trends — used so the prompt hits the exact
// idea even when the scraped tagline is empty or the trend image can't be analyzed
// (vision style analysis is skipped on Vercel for time budget).
const TREND_CONCEPTS = {
  'slime-face': 'A person\'s face in extreme macro close-up being slowly covered by thick, glossy, dripping slime that oozes, stretches into strings and slides over the skin in satisfying ASMR detail.',
  'micro-camera-animal': 'A tiny animal (kitten, puppy, bird or bug) filmed through an extreme macro "micro camera" lens so it looks miniature, with very shallow depth of field and huge blurred background.',
  'topiary-shorts': 'Everyday animals or objects sculpted as topiary — living green foliage and clipped leaves shaped into a recognizable figure, seen in a garden.',
  'food-eating-itself': 'A piece of food biting or eating a copy of itself — food-cannibalism gag where the food has a mouth and takes a bite out of its own kind.',
  'fruit-avatar': 'A portrait of a person whose head transforms into (or is replaced by) a realistic giant fruit while keeping a human face and expression.',
  'matchstick-shorts': 'Tiny matchsticks arranged and animated into miniature scenes — little matchstick people/structures moving in a macro stop-motion world.',
  'rust-removal': 'A satisfying extreme close-up of heavy rust being scraped, brushed or dissolved off metal, revealing clean bright metal underneath, with flakes and dust falling away.',
  'object-talk': 'Household objects (bottle, mug, lamp, fruit) with human faces and mouths, talking to each other like characters in a short comedy sketch.',
  'time-travel-vlog': 'A vlog-style video where the creator jumps between historical eras, filming each era selfie-style before hopping to the next century.',
  'fruit-movie-maker': 'Fruit characters acting out a dramatic movie scene — cinematic parody with fruit standing in for Hollywood actors.',
  'flying-dragon': 'A realistic giant dragon soaring through the sky over landscapes, wings beating, cinematic epic scale.',
  'mechanical-toy': 'A wind-up mechanical steampunk toy moving on its own — brass gears, springs and pistons driving little limbs.',
  'mini-rescue': 'A tiny miniature person or creature in a real-world macro setting being rescued from danger by a giant hand or object.',
  'pov-roller-coaster': 'First-person POV riding a roller coaster — hands and legs in frame, track rushing underneath, screams and wind.',
  // Flashloop formats that are concept-driven memes rather than pure styles.
  'viral-skeleton-cv': 'A skeleton meme video — a comedic skeleton character acting out a short multi-scene joke.',
  'talking-food-drama-cv': 'Talking fruit and food characters in a reality-show romance drama, arguing and reacting to each other like TV contestants.',
  'glass-asmr-video-cv': 'Extreme close-up ASMR footage of glass — cutting, tapping, cracking, pouring and shattering glass textures with crisp sound detail.',
  'historic-battles-cv': 'A cinematic recreation of a historic battle — period soldiers, weapons and formations in a dramatic war scene.'
};

// Patterns that mark a flashloop-style VISUAL STYLE format rather than a concept.
const STYLE_HINTS = /\bstyle\b|\bdescribe any scene\b|aesthetic|cartoon|anime|watercolor|collage|claymation|hand.?drawn|stickman|sketch|render(ing)? look/i;

function resolveTrendMode(source, slug, name, tagline) {
  const s = String(source || '').toLowerCase();
  if (s === 'sjinn') return 'concept';
  if (s === 'flashloop') {
    // A flashloop format can still be concept-driven (viral skeleton, historic battles).
    return TREND_CONCEPTS[String(slug || '').toLowerCase()] ? 'concept' : 'style';
  }
  if (TREND_CONCEPTS[String(slug || '').toLowerCase()]) return 'concept';
  if (STYLE_HINTS.test(String(tagline || ''))) return 'style';
  return 'concept';
}

// Prompt prefix that keeps a trend render faithful: STYLE formats ask for the look
// on the scene below, CONCEPT trends ask for the recognisable trend itself.
function trendPromptPrefix(source, slug, trendName, tagline) {
  if (!trendName) return '';
  const tm = resolveTrendMode(source, slug, trendName, tagline);
  return tm === 'style'
    ? 'MATCH THE REFERENCE IMAGE STYLE EXACTLY. The reference is from the "' + trendName + '" style' + (tagline ? ' - ' + tagline : '') + '. Replicate its colour palette, lighting, texture and rendering technique with the subject described below. '
    : 'FAITHFULLY RECREATE THE "' + trendName + '" TREND. The reference shows this trend' + (tagline ? ' - ' + tagline : '') + '. Keep the same concept, subject type and look so the result is instantly recognisable as "' + trendName + '", while following the scene description below. ';
}

// Analyze a trend reference image.
// - CONCEPT mode: capture WHAT the trend shows (subject, action, setting) so the
//   prompt can reproduce the idea everyone is copying, plus the visual style.
// - STYLE mode: capture ONLY the style — the subject must come from the user's
//   idea, so we deliberately do not describe the reference's subject.
async function analyzeTrendReference(trendThumbnail, effectName, model = 'gpt-5.5', mode = 'concept') {
  if (!trendThumbnail) return { concept: '', style: '' };
  try {
    const wantConcept = mode === 'concept';
    const system = wantConcept
      ? `You are analyzing a reference frame from the viral AI video trend "${effectName}". The user wants to recreate this exact trend.

Return TWO labelled sections:

CONCEPT: In 1-2 sentences, describe literally WHAT the trend shows — the subject, what it is doing, and the setting. Be specific and concrete. This is the idea viewers instantly recognize.
STYLE: In one dense sentence (30-60 words), describe HOW it is rendered — rendering technique, color palette, lighting, texture, lens feel and mood. Do not repeat the subject here.

Describe only what is actually visible. No preamble, no markdown, just the two labelled lines.`
      : `You are a visual style analyst. You will be shown a reference image from a viral AI video trend called "${effectName}". It is a VISUAL STYLE / rendering treatment.

OUTPUT RULES:
- Describe ONLY: rendering technique (photorealistic / 3D claymation / cel-shaded anime / hand-drawn / etc.), color palette (specific colors and grading), lighting style, texture quality, camera/lens feel, mood, and overall aesthetic.
- DO NOT mention people, characters, animals, objects, locations, actions, or any scene content.
- Output a single dense paragraph of 60-120 words of pure style keywords and descriptions.
- End with a short "Style tag:" line summarizing the aesthetic in 8-15 keywords.`;

    const userContent = [
      { type: 'text', text: wantConcept
        ? `Analyze this "${effectName}" trend reference. First the CONCEPT (what the trend literally shows — subject, action, setting), then the STYLE (how it is rendered).`
        : `Analyze the visual style of this "${effectName}" trend reference image. Remember: describe ONLY style, colors, lighting, textures, rendering technique, and mood. Do NOT describe the subject or scene content.` },
      { type: 'image_url', image_url: { url: trendThumbnail } }
    ];
    const raw = await chatCompletion(model, [{ role: 'system', content: system }, { role: 'user', content: userContent }], 1500);
    const text = (raw || '').trim();
    if (!wantConcept) return { concept: '', style: text };
    const conceptM = text.match(/CONCEPT\s*:\s*([\s\S]*?)(?=\bSTYLE\s*:|$)/i);
    const styleM = text.match(/STYLE\s*:\s*([\s\S]*)$/i);
    return {
      concept: (conceptM ? conceptM[1] : '').trim(),
      style: (styleM ? styleM[1] : '').trim()
    };
  } catch (e) {
    logLine(`trend reference analysis failed: ${e.message}`);
    return { concept: '', style: '' };
  }
}

// The concrete concept for a trend: curated map first (instant, works offline and
// on Vercel), then the vision-extracted concept as a fallback/refinement.
function resolveTrendConcept(slug, effectName, visionConcept) {
  const curated = TREND_CONCEPTS[String(slug || '').toLowerCase()];
  if (curated) return curated;
  if (visionConcept && visionConcept.trim().length > 20) return visionConcept.trim();
  return '';
}

// Random creative directions for one-shot prompt generation. gpt-5.5 on PaxSenix
// returns byte-identical output for byte-identical input (temperature is ignored),
// so a bare timestamp variation is NOT enough — we inject a random concrete visual
// direction (camera + lighting + mood + setting) that forces genuinely different
// scenes on every click.
const CREATIVE_ANGLES = ['eye-level medium shot', 'low angle looking up', 'high angle looking down', 'extreme close-up macro detail', 'wide establishing shot', '45-degree over-shoulder', 'top-down flat lay', 'Dutch tilt cinematic angle', 'profile side view', 'POV first-person perspective'];
const CREATIVE_LIGHTING = ['golden hour warm backlight with lens flare', 'soft overcast diffused daylight', 'dramatic low-key chiaroscuro with deep shadows', 'neon-lit night scene with cyan and magenta practicals', 'candlelit warm intimate glow', 'cold blue moonlight with hard rim light', 'vibrant saturated studio color grading', 'rainy window light with soft haze', 'harsh noon sun with crisp shadows', 'misty dawn with volumetric god rays'];
const CREATIVE_MOODS = ['cozy and nostalgic', 'mysterious and suspenseful', 'energetic and upbeat', 'serene and meditative', 'luxurious and aspirational', 'gritty and raw documentary', 'whimsical and dreamlike', 'dramatic and epic', 'minimal and elegant', 'chaotic and kinetic'];
const CREATIVE_SETTINGS = ['a sunlit apartment interior', 'a bustling city street', 'a quiet countryside field', 'a neon-lit urban alley at night', 'a minimalist white studio', 'a cozy cafe with warm lamps', 'a rooftop at dusk overlooking the skyline', 'a rain-soaked sidewalk with reflections', 'a lush botanical garden greenhouse', 'an empty train station platform'];
// Prompt-friendly variation for the LAST-RESORT fallback prompts (used when every
// LLM is down). Without it the static fallbacks repeat byte-identically on every
// generation, which looks like the app ignoring the user's clicks.
function randomVisualVariation() {
  const pick = a => a[Math.floor(Math.random() * a.length)];
  return `${pick(CREATIVE_SETTINGS)}, ${pick(CREATIVE_LIGHTING)}, ${pick(CREATIVE_MOODS)} mood, ${pick(CREATIVE_ANGLES)}`;
}

function randomCreativeDirection() {
  const pick = a => a[Math.floor(Math.random() * a.length)];
  const angle = pick(CREATIVE_ANGLES);
  const lighting = pick(CREATIVE_LIGHTING);
  const mood = pick(CREATIVE_MOODS);
  const setting = pick(CREATIVE_SETTINGS);
  return `

CREATIVE DIRECTION FOR THIS GENERATION (MANDATORY — pick a DIFFERENT scene than any previous generation for this effect):
- Setting: ${setting}
- Camera: ${angle}
- Lighting: ${lighting}
- Mood: ${mood}
- Variation #${Date.now().toString(36)}`;
}

// Generate only the first-frame / reference image prompt (img2img).
// mode 'concept' → the trend name IS the subject; reproduce the concept faithfully.
// mode 'style'   → the trend name is a rendering STYLE; the subject comes from the idea.
// styleText/concept are pre-extracted (from analyzeTrendReference); the reference image
// itself is NOT attached to this call, so the LLM cannot copy unrelated scene content.
async function generateFlashloopImagePrompt(effectName, tagline, userIdea, ratio, model = 'gpt-5.5', cleanRefs = [], styleText = '', mode = 'concept', concept = '') {
  const refBlock = formatFlashloopRefs(cleanRefs);
  const hasStyle = !!styleText;
  const hasConcept = mode === 'concept' && !!concept;

  const styleBlock = hasStyle
    ? `\n\nVISUAL STYLE (extracted from the "${effectName}" trend reference — render in this exact style):\n${styleText}`
    : '';
  const conceptBlock = hasConcept
    ? `\n\nTHE TREND CONCEPT — this is exactly WHAT the video must show. Reproduce it faithfully:\n${concept}`
    : '';

  const subjectRule = mode === 'style'
    ? `- "${effectName}" is a VISUAL STYLE, not the subject. Decide the SUBJECT from the user's idea; if there is no idea, pick a simple, relatable, visually interesting subject.
- NEVER make the scene about the style itself. For a "Watercolor" style do NOT show paintbrushes or paint — show the chosen subject PAINTED in watercolor. For "Sports Anime" show the chosen subject drawn as sports anime.
- Describe the STYLE explicitly so the renderer reproduces it: rendering technique, line work, colour palette, shading, texture, mood.`
    : `- "${effectName}" is a viral TREND. Reproduce its concept so anyone scrolling instantly recognises it as "${effectName}".
- Keep the core concept, the subject type and the signature action${hasConcept ? ' described in THE TREND CONCEPT above' : ''}. Change only surface details: which specific person/object, wardrobe/colours, exact setting details, camera distance.
- Do NOT invent a different concept or unrelated subject matter, and never write a generic scene that ignores the trend.`;

  const system = `You are an expert prompt engineer for short-form AI video generation. Given an effect, an optional tagline and a short user idea, write a CONCISE first-frame / reference image prompt for img2img generation.

CRITICAL RULES:
${subjectRule}
- You MUST generate a SPECIFIC scene: name the subject, the action, and the setting. Never write "a scene matching this effect".
- Write a PROFESSIONAL, well-defined shot brief: 90-150 words, ONE flowing paragraph, no labels, no bullet points, no markdown.
- Follow this information order exactly:
  (1) SHOT + OPTICS — framing (extreme close-up / close-up / medium / wide), lens character (e.g. 100mm macro, 35mm, anamorphic), depth of field, camera height and angle;
  (2) SUBJECT — name it, its material/wardrobe/surface, and its exact colours;
  (3) POSE + EXPRESSION — what it is doing and its expression, caught mid-motion;
  (4) ENVIRONMENT — the setting and the depth/traffic of the background;
  (5) LIGHT — key light direction and quality, fill and rim, colour temperature, contrast ratio;
  (6) PALETTE + FINISH — dominant colours, film grading, grain/render style (photoreal 3D, anime cel, macro photography).
- It is a SINGLE FROZEN FRAME: no camera-movement verbs, no time-stamped beats, no on-screen text or logos.
- Prefer concrete physical nouns and measurable specifics (materials, textures, scale, distances) over vague adjectives.
- If a user idea is provided, incorporate it naturally without losing the concept above.
- The example below is a FORMAT template with no subject — match its conciseness and structure, never its wording.${conceptBlock}${styleBlock}${refBlock}

Return ONLY a JSON object with "title" and "imagePrompt". Do not output any explanation outside the JSON.`;

  // Light variation token ONLY — the upstream models ignore temperature and return
  // identical output for identical input, so a token forces a fresh scene.
  const variation = `\n\nVariation #${Date.now().toString(36)} — write a fresh, specific scene. Do NOT repeat a previous generation.`;
  const subjectLine = mode === 'style'
    ? `Subject (from the user's idea — render this in the "${effectName}" style): ${userIdea || 'Invent a simple, relatable, visually interesting subject.'}`
    : `Subject (reproduce the "${effectName}" trend concept${hasConcept ? ' described above' : ''}): ${userIdea || 'Recreate this trend exactly — pick a specific subject, setting and action that make it instantly recognisable.'}`;
  const userText = `Effect: ${effectName}${tagline ? ' — ' + tagline : ''}
${mode === 'style' ? `Mode: VISUAL STYLE — the effect defines HOW it is rendered, not WHAT is shown.` : `Mode: VIRAL CONCEPT — the effect defines WHAT must happen.`}
${refBlock}
${subjectLine}
Aspect ratio: ${ratio}
${variation}

Format template (structure only — no subject to copy):
${FLASHLOOP_EXAMPLE_IMAGE_PROMPT}

Return { "title": "...", "imagePrompt": "..." }. Keep imagePrompt under 150 words, and end it with ${ratio}. Do not output any explanation outside the JSON.`;

  const raw = await chatWithLogfareFallback(model, [{ role: 'system', content: system }, { role: 'user', content: userText }], 4000, 1.0);
  let parsed = {};
  try { parsed = parseJsonLenient(raw); } catch (e) { parsed = {}; }
  const imagePrompt = enforceEffectRelevance(parsed.imagePrompt || raw, effectName, tagline, userIdea, 0, ratio, 'image', { mode, concept });
  return {
    title: parsed.title || effectName,
    imagePrompt
  };
}

// Generate only the motion / video prompt (img2video), using the generated image prompt as context.
async function generateFlashloopVideoPrompt(effectName, tagline, userIdea, duration, ratio, model = 'gpt-5.5', cleanRefs = [], imagePrompt = '', styleText = '', mode = 'concept', concept = '') {
  const refBlock = formatFlashloopRefs(cleanRefs);
  const hasStyle = !!styleText;
  const hasConcept = mode === 'concept' && !!concept;

  const styleBlock = hasStyle
    ? `\n\nVISUAL STYLE (from the "${effectName}" trend reference — maintain this exact rendering throughout every frame):\n${styleText}`
    : '';
  const conceptBlock = hasConcept
    ? `\n\nTHE TREND CONCEPT — this is exactly WHAT the video must show. Animate it faithfully:\n${concept}`
    : '';

  const subjectRule = mode === 'style'
    ? `- "${effectName}" is a VISUAL STYLE, not the subject. Animate the subject already established in the first-frame image, keeping that same subject in this style throughout.
- NEVER make the video about the style itself. Keep the style as the LOOK of the video, not its content.
- Keep the rendering technique, line work, colour palette and texture consistent in every beat.`
    : `- "${effectName}" is a viral TREND. The video must make its concept instantly recognisable as "${effectName}".
- Keep the core concept, subject type and signature action${hasConcept ? ' from THE TREND CONCEPT above' : ''} — vary only surface detail.
- Do NOT invent an unrelated subject or concept.`;

  const system = `You are an expert prompt engineer for short-form AI video generation. Given an effect, an optional tagline, a short user idea and a first-frame image prompt, write a detailed img2video / image-to-video prompt.

CRITICAL RULES:
${subjectRule}
- You MUST describe specific actions, movements and interactions. Never write generic lines like "motion occurs" — write "the mother lifts the coffee pot and pours".
- Keep it focused but DETAILED (180-280 words). Do NOT include negative instructions — only describe what SHOULD happen.
- Structure it as a TIMELINE of time-stamped beats covering the full ${duration} seconds — e.g. "0–5s: ...", "5–10s: ...", "10–15s: ..." — consecutive segments with no gaps, ending exactly at ${duration}s. The FIRST segment must deliver the HOOK. Each segment is one concrete action beat with vivid specifics (textures, scale, lighting, expressions, sounds).
- NO "CAMERA:" section, no camera-movement instructions, no audio/style filler paragraphs.
- Preserve the exact subject, position, colours, lighting and composition of the supplied first-frame image while animating.
- The template below is a FORMAT skeleton with no subject — match its structure, never its wording.${conceptBlock}${styleBlock}${refBlock}

Return ONLY a JSON object with "title" and "videoPrompt". Do not output any explanation outside the JSON.`;

  // Light variation token ONLY — the upstream models ignore temperature and return
  // identical output for identical input, so a token forces a fresh scene.
  const variation = `\n\nVariation #${Date.now().toString(36)} — write a fresh, specific animation. Do NOT repeat a previous generation.`;
  const userText = `Effect: ${effectName}${tagline ? ' — ' + tagline : ''}
${mode === 'style' ? 'Mode: VISUAL STYLE — animate the subject in this look.' : 'Mode: VIRAL CONCEPT — reproduce this trend\'s action.'}
${refBlock}
${mode === 'style' ? 'Subject: the subject established in the first-frame image below.' : `Subject: reproduce the "${effectName}" trend${hasConcept ? ' concept described above' : ''}.${userIdea ? ' ' + userIdea : ''}`}
Duration: ${duration} seconds
Aspect ratio: ${ratio}
${variation}

First-frame image prompt (your video prompt must describe motion anchored to this exact frame):

${imagePrompt || 'No image prompt provided.'}

Format template (structure only — no subject to copy, 180-280 words):

${FLASHLOOP_EXAMPLE_VIDEO_PROMPT}

Return { "title": "...", "videoPrompt": "..." }. Keep videoPrompt 180-280 words, no negative instructions. Do not output any explanation outside the JSON.`;

  const raw = await chatWithLogfareFallback(model, [{ role: 'system', content: system }, { role: 'user', content: userText }], 6000, 1.0);
  let parsed = {};
  try { parsed = parseJsonLenient(raw); } catch (e) { parsed = {}; }
  const videoPrompt = scrubCameraFluff(capPrompt(enforceEffectRelevance(parsed.videoPrompt || raw, effectName, tagline, userIdea, duration, ratio, 'video', { mode, concept }), 420));
  return {
    title: parsed.title || effectName,
    videoPrompt
  };
}

// Build a production-ready AI scene for a Flashloop-style effect using GPT-5.5.
// Returns both a first-frame/reference image prompt (img2img) and a motion
// prompt for image-to-video (img2video) that preserves the generated frame.
// mode = 'concept' (reproduce the viral trend) | 'style' (apply the look to a subject).
async function generateFlashloopScene(effectName, tagline, userIdea, duration, ratio, model = 'gpt-5.5', references = [], trendThumbnail = '', sceneLength = 0, mode = 'concept', slug = '', template = null) {
  // sceneLength (seconds per scene) overrides `duration` when provided so the
  // per-scene fill fallback matches the script's chosen timeframe exactly.
  const perSceneLen = [5, 8, 10, 15, 30].includes(Number(sceneLength)) ? Number(sceneLength) : Number(duration) || 8;
  const cleanRefs = cleanFlashloopRefs(references);

  // Vision analysis is skipped on Vercel (extra LLM call vs the time budget). The
  // concept still lands via TREND_CONCEPTS and the effect name itself, so prompts
  // stay on-trend even without it.
  let styleText = '';
  let visionConcept = '';
  if (trendThumbnail && !IS_VERCEL) {
    const analysis = await analyzeTrendReference(trendThumbnail, effectName, model, mode);
    styleText = analysis.style;
    visionConcept = analysis.concept;
    logLine(`trend reference analysed for "${effectName}" (${mode}): style ${styleText.length}c, concept ${visionConcept.length}c`);
  }
  const concept = mode === 'concept' ? resolveTrendConcept(slug, effectName, visionConcept) : '';

  // Prefer a fast reliable model on Vercel to avoid timeouts
  const promptModel = IS_VERCEL
    ? (isFlashloopPromptModel(model) ? model : 'logfare:auto')
    : model;

  // Generate prompts (the reference image is NOT attached — the LLM cannot copy it)
  const imageResult = await generateFlashloopImagePrompt(effectName, tagline, userIdea, ratio, promptModel, cleanRefs, (styleText || '') + trendTemplateBlock(template), mode, concept);

  // Ensure the image prompt is never empty; if the LLM returned nothing useful, build a minimal anchor.
  if (!imageResult.imagePrompt || !imageResult.imagePrompt.trim()) {
    const v = randomVisualVariation();
    imageResult.imagePrompt = mode === 'style'
      ? `First-frame reference image rendered in the "${effectName}" visual style${tagline ? ' — ' + tagline : ''}${userIdea ? ' — ' + userIdea : ''}. A specific subject in a clear setting: ${v}. ${ratio}, first frame only.`
      : `First-frame reference image recreating the viral "${effectName}" trend${tagline ? ' — ' + tagline : ''}. ${concept || 'A specific, instantly recognisable scene from this trend.'}${userIdea ? ' ' + userIdea : ''} Scene: ${v}. ${ratio}, first frame only.`;
  }

  let videoResult = {};
  try {
    videoResult = await generateFlashloopVideoPrompt(effectName, tagline, userIdea, perSceneLen, ratio, promptModel, cleanRefs, imageResult.imagePrompt, (styleText || '') + trendTemplateBlock(template), mode, concept);
  } catch (e) { logLine('flashloop video prompt failed: ' + e.message); }

  // Ensure the video prompt is never empty — build a detailed fallback.
  if (!videoResult.videoPrompt || !videoResult.videoPrompt.trim()) {
    const d3 = Math.round(perSceneLen * 0.3);
    const d6 = Math.round(perSceneLen * 0.6);
    videoResult.videoPrompt = `Create an exactly ${perSceneLen}-second video for "${effectName}"${tagline ? ' — ' + tagline : ''}${userIdea ? ' — ' + userIdea : ''}, as a time-stamped timeline:
0–${d3}s: HOOK — ${mode === 'concept' ? 'the trend\'s signature moment, front and centre.' : 'the subject\'s most striking moment, front and centre.'}
${d3}–${d6}s: The main action unfolds in a few concrete beats with detail.
${d6}–${perSceneLen}s: The action peaks, then settles into a strong final moment.
${concept ? concept + ' ' : ''}Scene: ${randomVisualVariation()}. Use the supplied first-frame image as the strict visual reference — preserve the exact subject, position, colors, lighting, and composition. Smooth continuous motion. Cinematic, ${ratio}. No text or logos.`;
  }

  // Relevance guard: pull an off-trend prompt back onto this trend's template.
  if (template) {
    imageResult.imagePrompt = enforceTrendTemplate(imageResult.imagePrompt, template, 'image');
    videoResult.videoPrompt = enforceTrendTemplate(videoResult.videoPrompt, template, 'video');
  }

  return {
    title: videoResult.title || imageResult.title || effectName,
    imagePrompt: imageResult.imagePrompt,
    videoPrompt: videoResult.videoPrompt
  };
}

// Generate a FULL multi-scene script for a Flashloop effect — to the point, every
// scene opens with a hook, no camera/lighting/mood fluff. One LLM call writes all
// scenes so the story flows seamlessly. Scene count comes from the TOTAL length
// the user picked, divided by the per-scene length (see flashloopScenePlan).
// Scene plan for a Flashloop/SJinn script. The TOTAL length the user picks is
// the authority for the scene count; Scene Length only says how many seconds
// each scene runs. The one and only combination that yields a SINGLE prompt is
// the explicit 30s total option — a 30s scene length on a 1 min / 2 min total
// is 2 / 4 scenes (60s / 120s), never one prompt. Tying the single-prompt lock
// to the scene length made "~2 min" come back as one 30s prompt forever.
function flashloopScenePlan(sceneDuration, sceneLength, videoModel) {
  const rawDur = Number(sceneDuration);
  const durMode = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 15; // 5 = 30s, 15 = ~64s, 30 = ~120s
  const perScene = trey6.is(videoModel,'video')?trey6.videoSettings(videoModel,{duration:sceneLength}).duration:giz.sceneLengthFor(durMode, sceneLength, videoModel);
  const singlePrompt = durMode <= 5;
  const targetTotal = singlePrompt ? 30 : (durMode >= 30 ? 120 : 60);
  const sceneCount = singlePrompt ? 1 : Math.max(2, Math.round(targetTotal / perScene));
  return { durMode, perScene, singlePrompt, sceneCount, totalSec: perScene * sceneCount };
}

async function generateFlashloopScript(effectName, tagline, userIdea, sceneDuration, ratio, model = 'gpt-5.5', references = [], trendThumbnail = '', sceneLength = 8, mode = 'concept', slug = '', template = null, videoModel) {
// Scenes are sized to the RENDER engine: Make Video renders each scene with
// omni-flash (~8s clips) by default, but the user can pick another per-scene
// length (5s/8s/10s/15s/30s). Total stays on target: 1 min → ~64s, 2 min → ~120s.
const { durMode, perScene, sceneCount, totalSec } = flashloopScenePlan(sceneDuration, sceneLength, videoModel);
logLine(`flashloop script: mode ${durMode} -> ${sceneCount} scene(s) x ${perScene}s (${totalSec}s total)`);
  const cleanRefs = cleanFlashloopRefs(references);
  const refBlock = formatFlashloopRefs(cleanRefs);
  const promptModel = IS_VERCEL
    ? (isFlashloopPromptModel(model) ? model : 'logfare:auto')
    : model;

  // Trend reference analysis (skipped on Vercel to protect the time budget — the
  // concept still lands via TREND_CONCEPTS + the effect name).
  let styleText = '';
  let visionConcept = '';
  if (trendThumbnail && !IS_VERCEL && !String(promptModel).startsWith('giz:')) {
    try {
      const analysis = await analyzeTrendReference(trendThumbnail, effectName, promptModel, mode);
      styleText = analysis.style;
      visionConcept = analysis.concept;
    } catch (e) { styleText = ''; visionConcept = ''; }
  }
  const concept = mode === 'concept' ? resolveTrendConcept(slug, effectName, visionConcept) : '';
  const styleBlock = styleText ? `\n\nVISUAL STYLE (from the trend reference — every scene must be rendered in this exact style):\n${styleText}` : '';

  // Timeline beats scale with the chosen per-scene length.
  const beatCount = perScene <= 10 ? 2 : (perScene <= 15 ? 3 : 4);
  const bnds = Array.from({ length: beatCount + 1 }, (_, k) => Math.round(k * perScene / beatCount));
  bnds[0] = 0; bnds[beatCount] = perScene;
  const beatExample = bnds.slice(0, -1).map((b, k) => `"${b}–${bnds[k + 1]}s: ..."`).join(', ');
  const vidWords = perScene <= 8 ? '120-200' : (perScene <= 10 ? '150-240' : (perScene <= 15 ? '200-320' : '320-480'));

  // The trend is either a VISUAL STYLE (flashloop formats) or a CONCEPT (sjinn
  // trends). Getting this distinction right is what keeps output on-trend.
  const modeRules = mode === 'style'
    ? `- "${effectName}" is a VISUAL STYLE, not the subject of the video. Every scene must be RENDERED in this style — its rendering technique, line work, colour palette, shading and texture.
- The SUBJECT of the scenes comes from the user's idea. If no idea is given, pick a simple, relatable, visually interesting subject and follow it through the film.
- NEVER make the story about the style itself (for "Watercolor", do NOT show paint or brushes — show the subject painted in watercolor).
- Keep the same main subject and setting across scenes so it plays as one continuous film.`
    : `- "${effectName}" is a viral TREND. Every scene must make its concept instantly recognisable as "${effectName}".
- Keep the core concept, the subject type and the signature action the same across scenes — vary only surface detail (specific person/object, wardrobe, exact setting, framing).
- Do NOT drift into an unrelated story or a different subject matter.${concept ? `\n- THE TREND CONCEPT (this is exactly what the film must show): ${concept}` : ''}`;

  const system = `You are a top short-form video scriptwriter for viral AI formats. Write a complete ${sceneCount}-scene script (${totalSec} seconds total, exactly ${perScene} seconds per scene) for the effect "${effectName}".

OUTPUT FORMAT — return ONLY a JSON object, nothing else:
{
  "title": "short film title",
  "scenes": [
    { "scene": 1, "title": "punchy scene title", "hook": "one sentence — the attention-grabbing moment this scene opens with", "imagePrompt": "first-frame image prompt", "videoPrompt": "${beatExample.replace(/"/g, '')} (time-stamped beats covering the full ${perScene}s scene)" }
  ]
}

RULES:
- EXACTLY ${sceneCount} scenes. Every scene is exactly ${perScene} seconds — the video engine renders ~${perScene}s clips, so the timeline MUST fit inside ${perScene}s.
${modeRules}
- TO THE POINT, zero filler. NO "CAMERA:" sections, NO camera-angle/movement instructions, NO lighting/mood/setting bullet lists, NO audio or style paragraphs inside the prompts, NO negative instructions.
- Each scene's "imagePrompt": 90-150 words — a professional shot brief for that scene's FIRST FRAME (rendered as a still, then animated). ONE flowing paragraph, no labels or bullet points, in this exact order: (1) shot and optics — framing, lens character (e.g. 100mm macro, 35mm), depth of field, camera height and angle; (2) the subject — what it is, its material/wardrobe and exact colours; (3) its pose, action and expression, caught mid-motion; (4) the environment and background depth; (5) lighting — key direction and quality, fill/rim, colour temperature, contrast; (6) palette and finish — dominant colours, grading, texture/render style. Use concrete physical detail (materials, textures, scale, distances); no camera-movement or time words (it is one frozen frame), no on-screen text or logos. End with: ${ratio}.
- Each scene's "videoPrompt": ${vidWords} words — a TIMELINE of ${beatCount} time-stamped beats that covers the full ${perScene} seconds. Format: ${beatExample} — consecutive segments with no gaps, ending exactly at ${perScene}s. The FIRST segment must deliver the hook. Each segment is one concrete action beat with vivid specifics (textures, scale, lighting, expressions, sounds).
- Hit the word targets above exactly — count your words as you write. Be vivid and specific so a video model can animate it precisely, but never pad with filler.
- STORY: Scene 1 opens with the strongest hook (cold open). Scenes flow seamlessly — each scene starts exactly where the previous one ended (same characters, same place, same light, continuous motion). The last scene ends on a satisfying payoff.
- QUALITY & RELEVANCE: Stay 100% faithful to the user's idea, cultural setting, and chosen format — never insert unrequested clichés (like random neon/cyberpunk filler) or generic montage beats. Every scene must advance the story with clear cause-and-effect escalation, classy visual taste, cohesive wardrobe/props/lighting, and punchy, natural titles/hooks (never clickbait gibberish).${tagline ? '\n- Trend tagline: ' + tagline : ''}${userIdea ? '\n- User idea (honor it without losing the concept above): ' + userIdea : ''}${styleBlock}${refBlock}
- Keep every prompt tight, concrete and on-concept.${trendTemplateBlock(template)}`;

  // Upstream models ignore temperature and return byte-identical output for
  // identical input, so every regeneration of the same effect looked the same.
  const variation = `\n\nVariation #${Date.now().toString(36)} — write a fresh ${sceneCount}-scene story for this effect. Do NOT repeat a previous generation's scenes, subjects, beats or wording.`;
  let promptText = `Write the full ${sceneCount}-scene script for "${effectName}"${tagline ? ' — ' + tagline : ''}. ${perScene}s per scene, ${ratio}.
Mode: ${mode === 'style' ? 'VISUAL STYLE — apply this look to a subject.' : 'VIRAL CONCEPT — faithfully reproduce this trend.'}${userIdea ? '\nUser idea: ' + userIdea : ''}\nReturn ONLY the JSON object described in your instructions.${variation}`;
  let parsed = {};
  let raw = '';
  let lastScriptErr = null;
  const scriptAttempts = String(promptModel).startsWith('giz:') ? 1 : 2;
  for (let attempt = 0; attempt < scriptAttempts && !Array.isArray(parsed.scenes); attempt++) {
    try {
      raw = await chatWithLogfareFallback(promptModel, [{ role: 'system', content: system }, { role: 'user', content: promptText }], 20000, 1.0);
      parsed = parseJsonLenient(raw);
      if (!Array.isArray(parsed.scenes)) lastScriptErr = new Error('LLM returned JSON without a scenes array');
    } catch (e) { logLine(`flashloop script attempt ${attempt + 1} failed: ${e.message}`); lastScriptErr = e; if (e.terminal) break; }
    if (!Array.isArray(parsed.scenes)) {
      promptText += '\n\nIMPORTANT: your previous response was not valid JSON. Return ONLY the JSON object — no markdown, no commentary, no extra text.';
    }
  }

  // Sanitize parsed scenes (accept both camelCase and snake_case keys).
  let scenes = Array.isArray(parsed.scenes) ? parsed.scenes : [];
  scenes = scenes
    .filter(s => s && (String(s.imagePrompt || s.image_prompt || '').trim() || String(s.videoPrompt || s.video_prompt || '').trim()))
    .map((s, i) => ({
      scene: i + 1,
      title: String(s.title || s.sceneTitle || `Scene ${i + 1}`).slice(0, 80),
      hook: String(s.hook || s.hookline || '').slice(0, 200),
      imagePrompt: capPrompt(enforceEffectRelevance(String(s.imagePrompt || s.image_prompt || '').trim(), effectName, tagline, userIdea, perScene, ratio, 'image', { mode, concept }), 200),
      videoPrompt: scrubCameraFluff(capPrompt(enforceEffectRelevance(String(s.videoPrompt || s.video_prompt || '').trim(), effectName, tagline, userIdea, perScene, ratio, 'video', { mode, concept }), 420))
    }));

  // Relevance guard: every scene must read as this trend, not a generic scene.
  if (template && scenes.length) {
    scenes = scenes.map(s => ({
      ...s,
      imagePrompt: enforceTrendTemplate(s.imagePrompt, template, 'image'),
      videoPrompt: enforceTrendTemplate(s.videoPrompt, template, 'video')
    }));
  }

  // Fallback: fill any missing scenes one-by-one so the scene count is always right.
  if (scenes.length < sceneCount && !/^giz:/i.test(String(promptModel || ''))) {
    logLine(`flashloop script: got ${scenes.length}/${sceneCount} scenes — filling the rest individually`);
    for (let i = scenes.length; i < sceneCount; i++) {
      try {
        const prevEnd = scenes[i - 1] ? ` Previous scene ends here: ${scenes[i - 1].videoPrompt}` : '';
        const sceneIdea = String(userIdea || '') + prevEnd;
        const one = await generateFlashloopScene(effectName, tagline, sceneIdea, perScene, ratio, promptModel, references, '', perScene, mode, slug, template);
        scenes.push({ scene: i + 1, title: `Scene ${i + 1}`, hook: '', imagePrompt: one.imagePrompt, videoPrompt: one.videoPrompt });
      } catch (e) { logLine(`flashloop per-scene fill failed: ${e.message}`); lastScriptErr = lastScriptErr || e; break; }
    }
  }

  if (String(promptModel).startsWith('giz:') && scenes.length !== sceneCount && !lastScriptErr) {
    throw new Error(`The script response contained ${scenes.length}/${sceneCount} scenes. No extra requests were submitted. Try a shorter video or another chat model.`);
  }
  if (!scenes.length) {
    throw new Error(lastScriptErr
      ? 'Script LLM unavailable: ' + lastScriptErr.message
      : 'Script LLM returned no usable scenes');
  }

  return { title: parsed.title || effectName, sceneDuration: perScene, sceneLength: perScene, sceneCount: scenes.length, scenes };
}

// TikWM direct trending feed (free, no login). Returns real trending TikTok videos.
async function ttTrendingFeed(limit = 10) {
  try {
    const res = await fetch('https://www.tikwm.com/api/feed/list?region=US&count=' + Math.min(limit * 2, 30), {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', Accept: 'application/json' },
      signal: AbortSignal.timeout(VERCEL_TIMEOUT)
    });
    const json = await res.json().catch(() => ({}));
    let videos = [];
    if (Array.isArray(json.data)) videos = json.data;
    else if (Array.isArray(json.data?.videos)) videos = json.data.videos;
    else if (Array.isArray(json.videos)) videos = json.videos;
    const result = [];
    const seen = new Set();
    for (const v of videos) {
      const id = v.video_id || v.id || v.aweme_id;
      const authorId = v.author?.unique_id || v.author?.uniqueId || 'user';
      const duration = Number(v.duration || 0);
      if (!id || seen.has(id)) continue;
      if (duration > 60) continue;
      seen.add(id);
      result.push({
        id: String(id),
        title: v.title || v.desc || '',
        thumbnail: v.origin_cover || v.cover || '',
        url: authorId !== 'user' ? `https://www.tiktok.com/@${authorId}/video/${id}` : `https://www.tiktok.com/video/${id}`,
        views: v.play_count || 0,
        likes: v.digg_count || 0,
        duration: duration || 15,
        author: v.author?.nickname || v.author?.unique_id || authorId || '',
        platform: 'tiktok'
      });
      if (result.length >= limit) break;
    }
    return result;
  } catch (e) { logLine('TikTok trending feed failed: ' + e.message); }
  return [];
}

// Search YouTube Shorts via the official YouTube Data API v3 (free, stable, no scraping).
// Requires YOUTUBE_API_KEY. Returns short-form videos (<= 60s) only.
async function ytApiSearch(query, limit = 5) {
  const result = [];
  if (!YOUTUBE_API_KEY) return result;
  try {
    const maxResults = Math.min(limit * 3, 50);
    const searchUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&maxResults=${maxResults}&q=${encodeURIComponent(query)}&type=video&videoDuration=short&key=${YOUTUBE_API_KEY}`;
    const searchRes = await fetch(searchUrl, { signal: AbortSignal.timeout(15000) });
    const searchJson = await searchRes.json().catch(() => ({}));
    if (searchJson.error) { logLine('YouTube API error: ' + (searchJson.error.message || 'unknown')); return result; }
    const items = searchJson.items || [];
    if (!items.length) return result;
    const ids = items.map(i => i.id?.videoId).filter(Boolean).slice(0, 50);
    if (!ids.length) return result;
    const detailsUrl = `https://www.googleapis.com/youtube/v3/videos?part=contentDetails,statistics&id=${ids.join(',')}&key=${YOUTUBE_API_KEY}`;
    const detailsRes = await fetch(detailsUrl, { signal: AbortSignal.timeout(15000) });
    const detailsJson = await detailsRes.json().catch(() => ({}));
    if (detailsJson.error) { logLine('YouTube API details error: ' + (detailsJson.error.message || 'unknown')); return result; }
    const detailsMap = new Map((detailsJson.items || []).map(d => [d.id, d]));      const seen = new Set();
    for (const item of items) {
      const id = item.id?.videoId;
      if (!id || seen.has(id)) continue;
      const d = detailsMap.get(id);
      if (!d) continue;
      const seconds = parseIsoDuration(d.contentDetails?.duration);
      if (!seconds || seconds > 60) continue;
      seen.add(id);
      result.push({
        id,
        title: item.snippet?.title || '',
        thumbnail: item.snippet?.thumbnails?.high?.url || item.snippet?.thumbnails?.default?.url || '',
        url: 'https://www.youtube.com/shorts/' + id,
        views: Number(d.statistics?.viewCount || 0),
        likes: Number(d.statistics?.likeCount || 0),
        duration: seconds,
        author: item.snippet?.channelTitle || '',
        platform: 'youtube'
      });
    }
    result.sort((a, b) => b.views - a.views);
    return result.slice(0, limit);
  } catch (e) { logLine('YouTube API search failed'); }
  return result;
}

function parseIsoDuration(dur) {
  if (!dur) return 0;
  const m = String(dur).toUpperCase().match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!m) return 0;
  const h = Number(m[1] || 0), min = Number(m[2] || 0), s = Number(m[3] || 0);
  return h * 3600 + min * 60 + s;
}

// Back-compat wrapper used by older call sites
for (const d of [storyPath('frames'), storyPath('video'), storyPath('storyboard')]) fs.mkdirSync(d, { recursive: true });

// AquaDevs chat models (POST https://api.aquadevs.com/v1/chat/completions).
// Selected from the UI as "aqua:<id>" so they never collide with same-named
// PaxSenix/Logfare models. The Aqua key/base are already wired up for the Aqua
// IMAGE models and the MIMO TTS engine, so these share AQUA_API_KEY + AQUA_API.
// NOTE: like every other third-party gateway here, AquaDevs sees request content
// — nothing is sent there unless the user explicitly picks an "aqua:" model.
const AQUA_CHAT_MODELS = ['deepseek-v4.1-flash', 'deepseek-v4-pro', 'mimo-v2.6', 'gpt-6.1-sol'];
// Tried in order after the pinned pick fails, so an overloaded / not-yet-enabled
// Aqua model degrades instead of failing the whole render.
const AQUA_CHAT_FALLBACKS = ['gpt-6.1-sol', 'deepseek-v4.1-flash'];
const isAquaChatModel = (m) => /^aqua:/.test(String(m || ''));
const aquaStatus = { key: !!AQUA_API_KEY, lastOkAt: 0, lastModel: '', lastError: '' };

// PaxSenix chat models — verified against GET /v1/models (2026-09). The dropdown
// renders from this list; chatCompletion falls over to gemini-2.5-pro →
// deepseek-v3.2 when a model 502s/empty-responds, so a "broken" model never kills
// a storyboard.
const MODELS = ['gemini-2.5-pro', 'gemini-3.1-pro', 'gemini-3.1-flash-lite', 'gemini-3.8-flash', 'gpt-5.5', 'gpt-5', 'gpt-5.2', 'gpt-4.1', 'claude-opus-4-8', 'claude-sonnet-4-5', 'claude-haiku-5-5', 'kimi-k3', 'kimi-k2.6', 'glm-5.2', 'glm-5.3', 'deepseek-v3.2', 'deepseek-v4-flash', 'mimo-v2.5', 'qwen3.8-max', 'qwen3.7-plus', 'grok-4.6', 'minimax-m3',
  // Logfare prompt models — same "logfare:<model>" ids the SJinn / Flashloop
  // studio uses, so picking one routes through chatCompletion()'s Logfare path
  // (pinned model first, PaxSenix fallback) exactly as it does there.
  'logfare:deepseek-v4.1-flash',
  // AquaDevs chat models — same "aqua:<id>" prefix convention the Aqua IMAGE
  // models already use. Routed through chatCompletion()'s Aqua path
  // (pinned model → gemini-2.5-pro → deepseek-v3.2 on PaxSenix).
  ...AQUA_CHAT_MODELS.map(m => 'aqua:' + m),
  ...['claude-opus-5-5','claude-opus-4-8','claude-sonnet-5-5','claude-fable-5-2','gpt-6-1-sol','gpt-6-1-sol-pro','gpt-6-sol','gpt-6-sol-pro','gpt-6-1-terra','gpt-6-1-terra-pro','gpt-6-luna-pro','gpt-6-luna','gpt-5-4-nano','gemini-3-1-pro','gemini-flash','gemini-flash-lite','grok','deepseek-v4-pro','deepseek-flash','qwen3-8-max','kimi-k3-1-pro','mistral-large-4','glm-5-3-prime','glm-5','gemma-4-31b'].map(m=>'giz:'+m)];
const GIZ_CHAT_MODELS = {
  'claude-opus-5-5': 'anthropic/claude-opus-5.5',
  'claude-opus-4-8': 'anthropic/claude-opus-4.8',
  'claude-sonnet-5-5': 'anthropic/claude-sonnet-5.5',
  'claude-fable-5-2': 'anthropic/claude-fable-5.2',
  'gpt-6-1-sol': 'openai/gpt-6.1-sol',
  'gpt-6-1-sol-pro': 'openai/gpt-6.1-sol-pro',
  'gpt-6-sol': 'openai/gpt-6-sol',
  'gpt-6-sol-pro': 'openai/gpt-6-sol-pro',
  'gpt-6-1-terra': 'openai/gpt-6.1-terra',
  'gpt-6-1-terra-pro': 'openai/gpt-6.1-terra-pro',
  'gpt-6-luna-pro': 'openai/gpt-6-luna-pro',
  'gpt-6-luna': 'openai/gpt-6-luna',
  'gpt-5-4-nano': 'openai/gpt-5.4-nano',
  'gemini-3-1-pro': 'google/gemini-3.1-pro-preview',
  'gemini-flash': 'google/gemini-3.8-flash',
  'gemini-flash-lite': 'google/gemini-3.5-flash-lite',
  'grok': 'x-ai/grok-4.7',
  'deepseek-v4-pro': 'deepseek/deepseek-v4-pro',
  'deepseek-flash': 'deepseek/deepseek-v4.1-flash-1017',
  'qwen3-8-max': 'qwen/qwen3.8-max-prime',
  'kimi-k3-1-pro': 'moonshotai/kimi-k3.1-pro',
  'mistral-large-4': 'mistralai/mistral-large-4-0',
  'glm-5-3-prime': 'z-ai/glm-5.3-prime',
  'glm-5': 'z-ai/glm-5.3',
  'gemma-4-31b': 'google/gemma-4-31b-it'
};
// Logfare chat models (https://logfare.ai/v1) — flashloop/sjinn prompt generation ONLY.
// Selected from the UI with a "logfare:" prefix so they never collide with same-named
// PaxSenix models. gemma-4-26b + logfare/auto work without opt-in; the rest require
// model-training opt-in on the Logfare account and fall back to logfare/auto until then.
const LOGFARE_MODELS = ['logfare:auto', 'gemma-4-26b', 'glm-5.3', 'kimi-k3:fast', 'deepseek-v4.1-flash', 'deepseek-v4-flash-0731', 'deepseek-v4-pro-0813', 'qwen-3.8-27b', 'moondream3.1'];
// Flashloop/SJinn models come from the UI as either a PaxSenix id or a
// "logfare:<model>" id; accept both so a Logfare pick is never silently swapped.
function isFlashloopPromptModel(m) {
  const s = String(m || '');
  if (!s) return false;
  if (MODELS.includes(s)) return true;
  if (s.startsWith('aqua:')) return AQUA_CHAT_MODELS.includes(s.slice('aqua:'.length));
  const bare = s.startsWith('logfare:') ? s.slice('logfare:'.length) : s;
  return bare === 'auto' || LOGFARE_MODELS.includes(bare);
}
const IMAGE_MODELS = ['nano-banana-pro', 'nano-banana-2', 'nano-banana-2-lite', 'seedream-5', 'seedream-4', 'seedream-4.5', 'grok-imagine-2', 'grok-imagine', 'gpt-image-2'];
const XCLIS_API = (process.env.XCLIS_BASE_URL || 'https://jp.xclis.ai/v1').replace(/\/+$/, '');
const XCLIS_IMAGE_MODELS = ['gpt-image-2.5-sunburst-az', 'gpt-image-2.5-sunburst', 'gpt-image-2.5-flare-az', 'gpt-image-2.5-flare'];
function isXclisImageModel(model) { return /^xclis:/.test(String(model || '')); }
function xclisSize(ratio) {
  const r = String(ratio || '16:9');
  if (r === '1:1') return '1024x1024';
  if (r === '9:16' || r === '3:4') return '1024x1536';
  return '1536x1024';
}
// AquaDevs image models (POST https://api.aquadevs.com/v1/images/generations).
// Selected from the UI as "aqua:<id>" so they never collide with same-named
// PaxSenix models. These return a direct image URL (no task polling).
// Use the documented server-to-server API. Browser-only headers do not solve
// Cloudflare's JavaScript challenges and can misrepresent a Node request.
function aquaHeaders(extra) {
  const headers = { Authorization: 'Bearer ' + AQUA_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json', ...extra };
  for (const key of Object.keys(headers)) if (headers[key] == null) delete headers[key];
  return headers;
}
const AQUA_IMAGE_MODELS = ['agnes-image', 'nanobanana-2', 'nanobanana-pro', 'gptimage-2', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst', 'qwen-image-3.0-pro'];
// Grok Imagine is xAI's image model on PaxSenix: GET /ai-image/grok-imagine
// (text-to-image, params: prompt + ratio) and POST /ai-img2img/grok-imagine
// (image-to-image, body: prompt/model/ratio/image_urls — same shape as seedream,
// verified live against api.paxsenix.org v3.3.1).
const VIDEO_MODELS = [
  { id: 'grok-video', label: 'Grok Video — 6s clips, fast' },
  { id: 'omni-flash', label: 'Omni Flash — 8s clips, fast' },
  { id: 'veo-3.1', label: 'Veo 3.1 — 8s clips, high quality' }
];
// ---- Novita sandbox async-job models (docs 2026-10) ------------------------
// POST {base}/v1/submit (1 credit/job) → {ok, taskId, status:PENDING};
// GET  {base}/v1/status/{taskId} (free) → {taskId, status:PENDING|RUNNING|
// SUCCEEDED|FAILED, elapsed, output:{task_status, video_url|image_url, ...}}.
// Video: duration in seconds (WAN 3.0: 1,2,3,4,5,10,15,20,25,30; others 1-15),
// resolution "720P", ratio 1:1|16:9|9:16|4:3|3:4 (parameters.ratio — NOT
// aspect_ratio). Image-to-video: a dedicated I2V model + the start-frame URL in
// a TOP-LEVEL imageUrls array (t2v models ignore images entirely).
const NOVITA_VIDEO_MODELS = [
  { id: 'wan3.0-video-prime', label: 'Wan 3.0 Prime — t2v + image-anchored, up to 30s (Novita)', maxDuration: 30, wan3: true, acceptsImage: true },
  { id: 'wan3.0-video', label: 'Wan 3.0 — t2v + image-anchored, up to 30s (Novita)', maxDuration: 30, wan3: true, acceptsImage: true },
  { id: 'wan2.7-t2v', label: 'Wan 2.7 T2V — 1-15s (Novita)', maxDuration: 15 },
  { id: 'wan2.1-t2v-turbo', label: 'Wan 2.1 T2V Turbo — 1-15s, fast (Novita)', maxDuration: 15 },
  { id: 'wan2.1-t2v-plus', label: 'Wan 2.1 T2V Plus — 1-15s (Novita)', maxDuration: 15 },
  { id: 'wan2.7-i2v', label: 'Wan 2.7 I2V — image-to-video, 1-15s (Novita)', maxDuration: 15, i2v: true },
  { id: 'wan2.1-i2v-turbo', label: 'Wan 2.1 I2V Turbo — image-to-video (Novita)', maxDuration: 15, i2v: true },
  { id: 'wan2.1-i2v-plus', label: 'Wan 2.1 I2V Plus — image-to-video (Novita)', maxDuration: 15, i2v: true }
];
// Image models — exposed as "novita:<id>" so they never collide with PaxSenix
// ids (same convention as aqua:<id>). Sizes: 1024*1024 / 1280*720 / 720*1280 /
// 1024*768 / 768*1024; image-to-image passes reference URLs in top-level imageUrls.
const NOVITA_IMAGE_MODELS = [
  { id: 'novita:qwen-image-3.0-pro', label: 'Qwen Image 3.0 Pro — Novita' },
  { id: 'novita:wan2.7-image-pro', label: 'Wan 2.7 Image Pro — Novita' },
  { id: 'novita:wanx2.1-t2i-turbo', label: 'WanX 2.1 T2I Turbo — Novita' },
  { id: 'novita:wanx2.1-t2i-plus', label: 'WanX 2.1 T2I Plus — Novita' }
];
VIDEO_MODELS.push(...NOVITA_VIDEO_MODELS);
VIDEO_MODELS.push({ id: flama.VIDEO_MODEL, label: 'Gemini Omni 1.2 Flash — Flama' });
VIDEO_MODELS.push({ id: mediaio.VIDEO_MODEL, label: 'MiniMax H3 — Media.io (15s, 768p, image-to-video)' });
const DEFAULT_VIDEO_MODEL = 'grok-video';
// Video model selection is STANDALONE: the chosen model runs alone with no hidden
// fallback chain. Selecting "Omni Flash" renders only with omni-flash; selecting
// "Veo 3.1" renders only with veo-3.1 — each is its own explicit choice in the UI.
function videoModelChain(videoModel) {
  return [videoModel || DEFAULT_VIDEO_MODEL];
}
// Veo 3.1 and Omni Flash take the singular `imageUrl` param; Grok takes plural
// `imageUrls` (per PaxSenix swagger).
function videoImgKey(model) { return (model === 'veo-3.1' || model === 'omni-flash') ? 'imageUrl' : 'imageUrls'; }
// ---- Novita model helpers ----
const NOVITA_TASK_PREFIX = 'novita:task:';
function isNovitaVideoModel(m) { return NOVITA_VIDEO_MODELS.some(v => v.id === m); }
function novitaVideoMeta(m) { return NOVITA_VIDEO_MODELS.find(v => v.id === m) || null; }
function isNovitaI2VModel(m) { const meta = novitaVideoMeta(m); return !!(meta && meta.i2v); }
// True when the model accepts a start frame in the top-level imageUrls array.
// Wan 3.0 t2v models DO honour imageUrls as the start frame (verified live: the
// first frame of the render matches the passed image), so chaining works with
// them; the wan2.x T2V models are prompt-only (docs say to use an I2V model).
function novitaAcceptsImage(m) { const meta = novitaVideoMeta(m); return !!(meta && (meta.i2v || meta.acceptsImage)); }
function isNovitaImageModel(m) { return /^novita:/.test(String(m || '')); }
// WAN 3.0 accepts EXACTLY 1,2,3,4,5,10,15,20,25,30 — any other value is snapped
// to the nearest allowed one; other Novita models take any int 1-15 (per docs).
function novitaDurationFor(model, secs) {
  const meta = novitaVideoMeta(model);
  const max = meta ? meta.maxDuration : 15;
  let d = Math.round(Number(secs) || 5);
  if (meta && meta.wan3) {
    const allowed = [1, 2, 3, 4, 5, 10, 15, 20, 25, 30];
    d = allowed.reduce((best, a) => Math.abs(a - d) < Math.abs(best - d) ? a : best, allowed[0]);
  }
  return Math.max(1, Math.min(max, d));
}
// ratio → documented image size (Novita image models take W*H, not a ratio).
function novitaImageSize(ratio) {
  const r = String(ratio || '16:9');
  if (r === '9:16') return '720*1280';
  if (r === '1:1') return '1024*1024';
  if (r === '4:3') return '1024*768';
  if (r === '3:4') return '768*1024';
  return '1280*720';
}

function normalizeVideoResolution(value) {
  return String(value || '').toUpperCase() === '1080P' ? '1080P' : '720P';
}
// Per-model supported aspect ratios (verified against PaxSenix): Grok accepts
// 16:9 / 9:16 / 1:1; Omni Flash and Veo 3.1 accept ONLY 16:9 / 9:16. No video
// model accepts 4:3. Unsupported ratios are snapped to the closest supported
// one so a frame never dies at submit time (and the Veo fallback can work).
// Novita wan models accept ALL five ratios from the docs.
const VIDEO_RATIOS = {
  'grok-video': ['16:9', '9:16', '1:1'],
  'omni-flash': ['16:9', '9:16'],
  'veo-3.1': ['16:9', '9:16']
};
for (const m of NOVITA_VIDEO_MODELS) VIDEO_RATIOS[m.id] = ['1:1', '16:9', '9:16', '4:3', '3:4'];
VIDEO_RATIOS[flama.VIDEO_MODEL] = flama.RATIOS;
function normalizeVideoRatio(ratio, model, logFn = logLine) {
  const r = String(ratio || '16:9');
  const supported = VIDEO_RATIOS[model] || VIDEO_RATIOS['veo-3.1'];
  if (supported.includes(r)) return r;
  // Snap unsupported ratios to the closest supported one: portrait-ish → 9:16,
  // anything else (1:1, 4:3, 21:9…) → 16:9.
  const [w, h] = r.split(':').map(Number);
  const snapped = (!isNaN(w) && !isNaN(h) && w < h) ? '9:16' : '16:9';
  logFn(`video ratio ${r} not supported by ${model} — using ${snapped} (supported: ${supported.join(', ')})`);
  return snapped;
}
// MIMO TTS voices (AquaDevs API) — simple male / female selection
const VOICES = [
  { id: 'female', label: 'Female narrator (warm, expressive)' },
  { id: 'male', label: 'Male narrator (deep, cinematic)' }
];
const DEFAULT_VOICE = 'female';
const TTS_MODEL = 'mimo-v2.5-tts';
const TTS_VOICE_INSTRUCTIONS = {
  female: 'A warm, expressive, cinematic female narrator voice. Clear diction, natural pacing, emotional and engaging, like a professional audiobook storyteller.',
  male: 'A deep, rich, cinematic male narrator voice. Authoritative yet warm, clear diction, natural pacing, like a professional movie trailer narrator.'
};
// MIMO voice IDs — `mimo_default` is the Chinese default voice, so English uses
// English-native voices instead (per MiMo docs: Chloe/Mia female, Milo/Dean male).
const TTS_MIMO_VOICES = { female: 'Chloe', male: 'Milo' };
const LANGUAGES = [
  { id: 'en', label: 'English', ttsCode: 'en' },
  { id: 'hi', label: 'Hindi', ttsCode: 'hi' },
  { id: 'es', label: 'Spanish', ttsCode: 'es' },
  { id: 'fr', label: 'French', ttsCode: 'fr' },
  { id: 'ja', label: 'Japanese', ttsCode: 'ja' },
  { id: 'ar', label: 'Arabic', ttsCode: 'ar' },
  { id: 'pt', label: 'Portuguese', ttsCode: 'pt' },
  { id: 'de', label: 'German', ttsCode: 'de' },
  { id: 'ta', label: 'Tamil', ttsCode: 'ta' },
  { id: 'te', label: 'Telugu', ttsCode: 'te' }
];
const DEFAULT_LANGUAGE = 'en';
const NARRATION_MODES = [
  { id: 'tts', label: 'TTS Voice — spoken narration audio (pick engine below)' },
  { id: 'prompt', label: 'Prompt Vocalized — narration embedded in video prompts, no separate audio' }
];
const DEFAULT_NARRATION_MODE = 'tts';
// Narration TTS engines — Fish Audio is the default; MIMO (AquaDevs) stays as
// an explicit option AND the silent fallback so narration never breaks.
const NARRATION_ENGINES = [
  { id: 'fish', label: 'Fish Audio — s2.1-pro-free (default)' },
  { id: 'mimo', label: 'MIMO — high quality voices (fallback option)' },
  { id: 'logfare', label: 'Logfare — Deepgram Aura-2 (aura-2-en, English)' }
];
const DEFAULT_NARRATION_ENGINE = 'fish';
VIDEO_MODELS.push(...giz.models.filter(m=>m.kind==='video').map(m=>({id:m.id,label:m.label})));
VIDEO_MODELS.push(...trey6.models.filter(m=>m.kind==='video'));
for(const m of giz.models.filter(m=>m.kind==='video')) VIDEO_RATIOS[m.id]=['16:9','9:16','1:1','4:3','3:4'];
NARRATION_ENGINES.push(...giz.models.filter(m=>m.kind==='speech').map(m=>({id:m.id,label:m.label})));
// Fish Audio TTS: the model is passed as a custom HTTP header and the voice is
// chosen via `reference_id` (a public or cloned voice model on Fish Audio).
// Verified live against the Fish Audio API (GET /model/{id}):
//   bf322df2... = "Adrian"  — MALE, middle-aged, deep narration voice
//   9a9cf477... = "Hannah" — FEMALE, clear friendly professional voice
// These were previously swapped, so selecting "Male" played the female voice
// and vice-versa — fixed by mapping each id to its actual gender.
const FISH_TTS_MODEL = 's2.1-pro-free';
const TTS_FISH_REFERENCES = {
  female: '9a9cf47702da476aa4629e2506d4a857',
  male: 'bf322df2096a46f18c579d0baa36f41d'
};
const FISH_TTS_REFERENCE_ID = TTS_FISH_REFERENCES.female;
// Language-NATIVE Fish Audio voices — an English reference voice reading Hindi
// text produces a British-accented Hindi that sounds wrong. These were found via
// GET /model?language=hi&sort_by=task_count and VERIFIED LIVE against
// POST /v1/tts with romanized Hindi text (all returned valid mp3 bytes):
//   fc53c5a8... = "Gentle Hindi Female" (464 tasks — most-used Hindi female)
//   f7154c5b... = "Hindi Narrator" (male, 56 tasks)
const TTS_FISH_LANGUAGE_REFERENCES = {
  hi: { female: 'fc53c5a8a3fd4e2aaa1d4b7eded7ef3f', male: 'f7154c5b34df41b7a30361a1cf390991' }
};
function fishReferenceId(voice, language) {
  const byLang = TTS_FISH_LANGUAGE_REFERENCES[language];
  if (byLang) return byLang[voice] || byLang.female;
  return TTS_FISH_REFERENCES[voice] || FISH_TTS_REFERENCE_ID;
}

// Map image model name → PaxSenix API endpoint path
// NOTE: the base `nano-banana` model was REMOVED by PaxSenix (verified live:
// 400 "Model isn't available" — only nano-banana-pro/-2/-2-lite remain), so the
// nano-banana* family now routes through the same endpoint with an explicit
// model param; anything unrecognised falls back to nano-banana-pro.
function imageEndpoint(model) {
  if (model.startsWith('seedream')) return '/ai-image/seedream';
  if (model.startsWith('grok-imagine')) return '/ai-image/grok-imagine';
  if (model.startsWith('gpt-image')) return '/ai-image/gpt-image-2';
  return '/ai-image/nano-banana';
}
function img2ImgEndpoint(model) {
  if (model.startsWith('seedream')) return '/ai-img2img/seedream';
  if (model.startsWith('grok-imagine')) return '/ai-img2img/grok-imagine';
  if (model.startsWith('gpt-image')) return '/ai-img2img/gpt-image-2';
  return '/ai-img2img/nano-banana';
}
// Resolve an image model to a WORKING model id (dead base nano-banana → pro).
function safeImageModel(model) {
  if (!model || model === 'nano-banana') return 'nano-banana-pro';
  return model;
}

const STYLES = {
  cinematic:    { label:'Cinematic', prefix:'cinematic film still, photorealistic, 8K HDR, professional color grading, ', suffix:', cinematic lighting, anamorphic lens flare, film grain, ultra detailed', neg_extra:'flat lighting, amateur, video game, cartoon' },
  animatic:     { label:'Animatic', prefix:'2D hand-drawn pencil storyboard animatic, rough graphite linework, grayscale sketch panels, ', suffix:', limited-motion storyboard drawing, consistent pencil lines, no finished cel animation', neg_extra:'photorealistic, photography, anime, cel shaded, 3D render, realistic skin, watercolor' },
  anime:        { label:'Anime', prefix:'anime key visual, cel-shaded, vibrant saturated colors, manga aesthetic, ', suffix:', clean lineart, detailed background, sakuga quality, anime 8K', neg_extra:'photorealistic, 3D render, western cartoon, ugly, deformed' },
  realistic:    { label:'Realistic', prefix:'documentary photography, hyperrealistic, unfiltered, ', suffix:', natural available light, photojournalistic, RAW image, 8K detail', neg_extra:'stylized, artistic, painterly, oversaturated, HDR' },
  fantasy:      { label:'Fantasy', prefix:'fantasy art, epic, magical, ', suffix:', ethereal glow, painterly detail, concept art quality, 8K', neg_extra:'modern, urban, photorealistic, mundane, flat' },
  scifi:        { label:'Sci-Fi', prefix:'sci-fi concept art, futuristic, ', suffix:', holographic UI, neon accents, hard surface detail, 8K', neg_extra:'medieval, natural, organic, vintage, low-tech' },
  noir:         { label:'Film Noir', prefix:'film noir, high-contrast black and white, ', suffix:', venetian blind shadows, cigarette smoke, hard shadows, 4K', neg_extra:'color, bright, cheerful, saturated, cartoon' },
  horror:       { label:'Horror', prefix:'horror aesthetic, unsettling, ', suffix:', desaturated, heavy grain, dread atmosphere, dark corners, 4K', neg_extra:'bright, cheerful, colorful, cartoon, cute' },
  pixar:        { label:'Pixar 3D', prefix:'3D animated, Pixar style, ', suffix:', subsurface scattering, soft global illumination, stylized proportions, 8K render', neg_extra:'2D, flat, realistic, dark, gritty' },
  ghibli:       { label:'Ghibli', prefix:'Studio Ghibli style, watercolor background, ', suffix:', soft warm palette, hand-painted texture, pastoral, anime 4K', neg_extra:'3D, photorealistic, dark, gritty, neon' },
  cyberpunk:    { label:'Cyberpunk', prefix:'cyberpunk, neon-noir, rain-soaked streets, ', suffix:', holographic ads, chrome reflections, Blade Runner atmosphere, 8K', neg_extra:'natural, pastoral, bright daylight, medieval, fantasy' },
  vintage:      { label:'Vintage Film', prefix:'vintage film photography, Kodak Portra 400 color science, ', suffix:', light leaks, warm tones, soft focus, 1970s film grain, 4K', neg_extra:'digital, sharp, cold, modern, HDR' },
  watercolor:   { label:'Watercolor', prefix:'watercolor painting, soft washes, ', suffix:', visible paper texture, wet-on-wet bleed, gentle edges, fine art', neg_extra:'photorealistic, digital, sharp edges, 3D, dark' },
  comic:        { label:'Comic Book', prefix:'comic book art, bold ink outlines, ', suffix:', halftone dots, vivid flat colors, dynamic panel composition, 4K', neg_extra:'photorealistic, watercolor, soft, muted, 3D render' },
  oilpainting:  { label:'Oil Painting', prefix:'oil painting, rich impasto brushstrokes, ', suffix:', classical technique, warm glazing layers, gallery quality, fine art', neg_extra:'photorealistic, digital, flat, smooth, cartoon' },
  minimalist:   { label:'Minimalist', prefix:'minimalist photography, clean composition, ', suffix:', generous negative space, muted palette, geometric forms, 4K', neg_extra:'cluttered, busy, HDR, oversaturated, noisy' }
};
const STYLE_KEYS = Object.keys(STYLES);

function applyStyle(prompt, styleKey) { return require('./visual-style').lockVisualStyle(prompt,styleKey,STYLES); }

// ---------------- in-memory job state ----------------
const defaultJob = { phase: 'idle', total: 0, done: 0, ok: 0, failed: [], log: [], startedAt: null, lastProgressAt: null, cancelRequested: false, cancelling: false };
const job=new Proxy(defaultJob,{
  get:(target,key)=>Reflect.get(storyboardScope.getStore()?.job||target,key),
  set:(target,key,value)=>Reflect.set(storyboardScope.getStore()?.job||target,key,value),
  ownKeys:target=>Reflect.ownKeys(storyboardScope.getStore()?.job||target),
  getOwnPropertyDescriptor:(target,key)=>Object.getOwnPropertyDescriptor(storyboardScope.getStore()?.job||target,key)
});
function logLine(msg) {
  job.log.push(`[${new Date().toLocaleTimeString()}] ${msg}`);
  if (job.log.length > 500) job.log.shift();
  // Any log line means the worker is alive. Reaping is based on this, not on
  // startedAt, so a long-but-healthy run is never mistaken for a frozen one.
  job.lastProgressAt = Date.now();
}
// Liveness heartbeat WITHOUT a log line. Long render waits (wan clips take
// 4-30 min) poll silently for minutes at a time, and the stale-job reaper used
// to treat that silence as a corpse and release a perfectly healthy run
// mid-render ("process died right after the first scene"). The task poll loops
// call this every tick so only genuinely dead jobs get reaped.
function touchJobProgress() {
  if (job.phase !== 'idle') job.lastProgressAt = Date.now();
}
// Release a job. `cancelling` records that work may still be unwinding: the
// phase must NOT claim idle while renders are in flight, because a lying status
// is what let a second job stack on top of a running one.
function releaseJob({ cancelling = false } = {}) {
  job.phase = 'idle';
  job.cancelling = cancelling;
  job.sbJobId = null;
  job.sbResult = null;
  job.cancelRequested = cancelling ? true : false;
}
function setPhase(phase, total = 0) {
  job.phase = phase; job.total = total; job.done = 0; job.ok = 0; job.failed = [];
  job.startedAt = Date.now(); job.lastProgressAt = Date.now(); job.log = [];
  job.cancelRequested = false; job.cancelling = false;
}
// A job is considered stuck when it has produced NO LOG OUTPUT for longer than the
// staleness window. On Vercel a detached background promise can be frozen or
// killed when its invocation ends, so the lines that reset job.phase back to
// 'idle' never run and the warm instance stays "busy" forever — every later
// /api/run-all then 409s and /api/cancel cannot clear it (cancel only sets the
// flag, which a dead job never reads).
// This measures INACTIVITY, not total runtime: a storyboard that is genuinely
// working between phases can legitimately run several minutes, and reaping on
// startedAt killed a live job mid-phase ("no progress for 2m" while phase 2 was
// still running). 3 minutes of complete silence is the real corpse signal.
const JOB_STALE_MS = 3 * 60 * 1000;
// Hard ceiling for a storyboard job, enforced by the poll endpoint against the
// "pending" marker in storage. A real run finishes in ~2-4min; past 8min the
// worker is gone for good, so the poll stops waiting on a corpse.
const STORYBOARD_JOB_TIMEOUT_MS = 8 * 60 * 1000;
function reapStaleJob(force = false) {
  if (job.phase === 'idle') return false;
  if (!job.startedAt) { releaseJob(); return true; }
  // Age of the last actual progress, falling back to startedAt for jobs that
  // predate this field.
  const lastTick = job.lastProgressAt || job.startedAt;
  const silentMs = Date.now() - lastTick;
  // Force mode: user explicitly started a new run, so clear any non-idle state
  // immediately instead of waiting for the silence window (a stuck job from a
  // cross-instance split blocks the UI instantly, so the user pressing "run"
  // again is an explicit request to unstick).
  if (force || silentMs >= JOB_STALE_MS) {
    if (force && silentMs < JOB_STALE_MS) {
      logLine(`force-clearing "${job.phase}" job (silent ${Math.round(silentMs / 1000)}s) for new user-initiated run`);
    } else {
      logLine(`reaping stuck "${job.phase}" job (silent for ${Math.round(silentMs / 60000)}m) — marking idle`);
    }
    releaseJob();
    return true;
  }
  return false;
}
// Cancel coordination: POST /api/cancel sets job.cancelRequested; pipeline loops and
// task polls check it and abort. Only the storyboard job is cancellable this way
// (call sites that log via logLine), never the independent influencer job (inflLogLine).
function storyboardCancelRequested(logFn) {
  return !studioExecutionContext.getStore() && logFn === logLine && job.cancelRequested;
}

// ---------------- SEPARATE job state for AI Influencer (fully independent from storyboard) ----------------
const inflJob = { phase: 'idle', total: 0, done: 0, ok: 0, failed: [], log: [], startedAt: null };
function inflLogLine(msg) {
  inflJob.log.push(`[${new Date().toLocaleTimeString()}] ${msg}`);
  if (inflJob.log.length > 500) inflJob.log.shift();
}
function inflSetPhase(phase, total = 0) {
  inflJob.phase = phase; inflJob.total = total; inflJob.done = 0; inflJob.ok = 0; inflJob.failed = [];
  inflJob.startedAt = Date.now(); inflJob.log = [];
}
function inflJobDone(n = 1) { inflJob.done += n; inflJob.ok += n; }

// ---------------- trends cache ----------------
// No server-side cache for /api/trends — always fetch fresh results

// ---------------- helpers ----------------
function stripHtml(t) { return String(t).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(); }

// Sanitize prompts — remove words blocked by PaxSenix image/video APIs
const BLOCKED_WORDS = ['nude', 'naked', 'nudity', 'nsfw', 'topless', 'undressed', 'bare breasts', 'erect nipples', 'genitals', 'explicit', 'porn', 'xxx', 'hentai', 'uncensored'];
const BLOCKED_REPLACEMENTS = { 'nude': 'neutral', 'naked': 'bare', 'nudity': 'minimalist', 'topless': 'sleeveless', 'undressed': 'casual', 'bare breasts': 'elegant silhouette', 'genitals': 'minimal', 'explicit': 'elegant', 'porn': 'art', 'xxx': 'art', 'hentai': 'anime', 'uncensored': 'clean' };
function sanitizePrompt(p) {
  let result = p;
  for (const word of BLOCKED_WORDS) {
    const re = new RegExp(`\\b${word}\\b`, 'gi');
    const replacement = BLOCKED_REPLACEMENTS[word] || 'clean';
    result = result.replace(re, replacement);
  }
  return result;
}
function frameFile(n) { return path.join(storyPath('frames'), `frame_${String(n).padStart(2, '0')}.png`); }
function videoFile(n) { return path.join(storyPath('video'), `frame_${String(n).padStart(2, '0')}.mp4`); }
function charRefFile(id) { return path.join(storyPath('frames'), `char_${id.replace(/\s+/g, '_')}_ref.png`); }
function ttsFile(n) { return path.join(storyPath('video'), `narration_${String(n).padStart(2, '0')}.mp3`); }
function narratedVideoFile(n) { return path.join(storyPath('video'), `narrated_${String(n).padStart(2, '0')}.mp4`); }

// ---- AI Influencer helpers ----
function influencerDir(id) { return path.join(storyPath('frames'), id); }
function inflRefFile(id, n) { return path.join(influencerDir(id), `ref_${String(n).padStart(2, '0')}.png`); }
function inflContentFile(id, cid, ext) { return path.join(influencerDir(id), `${cid}.${ext}`); }
async function readInfluencers() { return await readJson(INFLUENCERS_JSON) || []; }
async function writeInfluencers(arr) { await writeJson(INFLUENCERS_JSON, arr); }
async function findInfluencer(id) { const all = await readInfluencers(); return all.find(i => i.id === id) || null; }
async function saveInfluencer(infl) {
  const all = await readInfluencers();
  const idx = all.findIndex(i => i.id === infl.id);
  if (idx >= 0) all[idx] = infl; else all.push(infl);
  await writeInfluencers(all);
  return infl;
}

async function isAccessibleImageUrl(url) {
  if (!/^https?:\/\//i.test(url || '')) return false;
  try {
    const res = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(VERCEL_TIMEOUT) });
    const type = res.headers.get('content-type') || '';
    if (!res.ok || !type.startsWith('image/')) return false;
    await res.body?.cancel().catch(() => {});
    return true;
  } catch { return false; }
}

// Upload a local image file to catbox.moe → returns a stable public URL with
// proper .png/.jpg extension. Used for: (1) uploaded ref photos so img2img can
// use them, and (2) generated content images so Grok video accepts them.
async function uploadToImageHost(filePath, logFn = inflLogLine, timeout = 120000) {
  const buf = await fsp.readFile(filePath);
  const ext = path.extname(filePath).toLowerCase() === '.jpg' ? 'jpg' : 'png';
  const mime = ext === 'jpg' ? 'image/jpeg' : 'image/png';

  // Try catbox.moe first — permanent direct links (no expiration)
  try {
    const form = new FormData();
    form.append('reqtype', 'fileupload');
    form.append('fileToUpload', new Blob([buf], { type: mime }), `image.${ext}`);
    const res = await fetch('https://catbox.moe/user/api.php', { method: 'POST', body: form, signal: AbortSignal.timeout(timeout) });
    const text = await res.text();
    if (res.ok && text && text.startsWith('https://')) {
      logFn(`uploaded to catbox: ${text}`);
      return text.trim();
    }
  } catch (e) { logFn(`catbox upload failed: ${e.message}`); }

  // Fallback to uguu.se (temporary, expires ~1hr) if catbox fails
  try {
    const form = new FormData();
    form.append('files[]', new Blob([buf], { type: mime }), `image.${ext}`);
    const res = await fetch('https://uguu.se/upload', { method: 'POST', body: form, signal: AbortSignal.timeout(timeout) });
    const j = await res.json().catch(() => ({}));
    if (j.files && j.files[0] && j.files[0].url) {
      const url = j.files[0].url;
      logFn(`uploaded to uguu: ${url}`);
      return url;
    }
  } catch (e) { logFn(`uguu fallback upload failed: ${e.message}`); }

  throw new Error('image upload failed: catbox and uguu both failed');
}
// Upload a rendered VIDEO clip (mp4) to a public host. Separate from
// uploadToImageHost because that one names the file image.png with an image/*
// mime — a clip must keep its .mp4 extension/mime so the combine step can
// fetch it and the browser can play it (serverless instances don't share /tmp,
// so the clip has to survive outside the instance that rendered it).
async function uploadVideoClip(filePath, logFn = logLine, mime = 'video/mp4', fileName = 'clip.mp4', opts = {}) {
  const uploadTimeout = () => {
    const deadline = opts.deadline || studioExecutionContext.getStore()?.deadline;
    const remaining = deadline ? deadline - Date.now() : 180000;
    if (remaining < 1000) throw new Error('clip upload exceeded the request time budget');
    return Math.min(180000, remaining);
  };
  const buf = await fsp.readFile(filePath);
  try {
    const form = new FormData();
    form.append('reqtype', 'fileupload');
    form.append('fileToUpload', new Blob([buf], { type: mime }), fileName);
    const res = await fetch('https://catbox.moe/user/api.php', { method: 'POST', body: form, signal: AbortSignal.timeout(uploadTimeout()) });
    const text = await res.text();
    if (res.ok && text && text.startsWith('https://')) { logFn(`clip uploaded to catbox: ${text}`); return text.trim(); }
  } catch (e) { logFn(`catbox clip upload failed: ${e.message}`); }
  try {
    const form = new FormData();
    form.append('files[]', new Blob([buf], { type: mime }), fileName);
    const res = await fetch('https://uguu.se/upload', { method: 'POST', body: form, signal: AbortSignal.timeout(uploadTimeout()) });
    const j = await res.json().catch(() => ({}));
    if (j.files && j.files[0] && j.files[0].url) { logFn(`clip uploaded to uguu: ${j.files[0].url}`); return j.files[0].url; }
  } catch (e) { logFn(`uguu clip upload failed: ${e.message}`); }
  throw new Error('video clip upload failed: catbox and uguu both failed');
}
// Keep old name as alias for backwards compat
const uploadToCatbox = uploadToImageHost;

// PaxSenix img2img accepts only publicly accessible HTTP image URLs. Uploaded
// refs are local files uploaded by the user. Catbox URLs are permanent.
// Resolve a public URL for the influencer's reference image, verifying it is
// still reachable; if the stored URL is dead, re-upload the local file.
async function resolveInfluencerRefUrl(infl) {
  infl.refs = infl.refs || [];

  // Verify stored URL is alive before using it
  for (const ref of infl.refs.filter(r => r?.url)) {
    const alive = await isAccessibleImageUrl(ref.url);
    if (alive) {
      inflLogLine(`using verified reference: ${ref.path} → ${ref.url.slice(0, 60)}`);
      return ref.url;
    }
    inflLogLine(`stored reference URL is dead, re-uploading: ${ref.path}`);
  }

  // No usable URL — re-upload the local file to catbox.moe
  for (const ref of infl.refs.filter(r => r?.path)) {
    const localPath = path.join(influencerDir(infl.id), ref.path);
    if (!fs.existsSync(localPath)) continue;
    try {
      ref.url = await uploadToImageHost(localPath);
      await saveInfluencer(infl);
      inflLogLine(`re-uploaded ${ref.path} → ${ref.url}`);
      return ref.url;
    } catch (e) {
      inflLogLine(`re-upload failed: ${e.message}`);
    }
  }

  inflLogLine('no reference image available');
  return null;
}
async function readJson(f) { try { return JSON.parse(await fsp.readFile(f, 'utf8')); } catch { return null; } }
async function writeJson(f, d) { await fsp.mkdir(path.dirname(f), { recursive: true }); await fsp.writeFile(f, JSON.stringify(d, null, 2)); }

// Hydrate characters/frames from the request body when supplied (the client keeps a
// copy for Vercel, where /tmp can contain a DIFFERENT run). Disk fallback is local
// only. A serverless request must carry its own board, never borrow an older one.
async function storyDataFrom(body = {}) {
  let chars = Array.isArray(body.characters) ? body.characters : (IS_VERCEL ? [] : await readJson(storyPath('charsJson')) || []);
  let frames = Array.isArray(body.framesData) ? body.framesData : (IS_VERCEL ? [] : await readJson(storyPath('framesJson')) || []);
  if (Array.isArray(body.characters)) await writeJson(storyPath('charsJson'), body.characters);
  if (Array.isArray(body.framesData)) await writeJson(storyPath('framesJson'), body.framesData);
  return { chars, frames };
}

// ---------------- PaxSenix helpers ----------------
async function paxFetch(url, opts = {}, timeoutMs = 120000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal, headers: { Authorization: `Bearer ${API_KEY}`, ...(opts.headers || {}) } });
    return res;
  } finally { clearTimeout(t); }
}

// AquaDevs text-to-image / image-edit. Direct models answer with an image URL
// (no task_url to poll). Ratios differ from PaxSenix: square | portrait | landscape.
function aquaRatio(ratio) {
  const r = String(ratio || '').trim();
  if (r === '1:1' || r === 'square') return 'square';
  if (r === '9:16' || r === 'portrait') return 'portrait';
  if (r === '16:9' || r === '4:3' || r === 'landscape') return 'landscape';
  return 'portrait';
}
function isAquaImageModel(model) { return /^aqua:/.test(String(model || '')); }
// Poll an AquaDevs image task until it produces a URL (the edit/i2i path returns
// a task_url instead of a direct image). Tolerant of the exact response shape.
function aquaTaskUrl(t) { return String(t || '').trim(); }
function aquaUrlFrom(j) {
  if (typeof j === 'string') return /^(https?:|data:image\/)/i.test(j) ? j : '';
  if (Array.isArray(j)) { for (const item of j) { const url = aquaUrlFrom(item); if (url) return url; } return ''; }
  if (!j || typeof j !== 'object') return '';
  // AquaDevs wraps the finished image in `result` (e.g. {status:'completed', result:{url}}).
  for (const k of ['result', 'response', 'output', 'data', 'image', 'images', 'image_url']) {
    const v = j[k];
    if (v) { const n = aquaUrlFrom(v); if (n) return n; }
  }
  if (typeof j.b64_json === 'string' && j.b64_json) return 'data:image/png;base64,' + j.b64_json;
  if (typeof j.url === 'string' && /^https?:/.test(j.url)) return j.url;
  if (Array.isArray(j.urls) && typeof j.urls[0] === 'string') return j.urls[0];
  if (j.image && typeof j.image === 'string' && /^https?:/.test(j.image)) return j.image;
  if (j.output && typeof j.output === 'string' && /^https?:/.test(j.output)) return j.output;
  if (Array.isArray(j.data) && j.data[0]) {
    const d = j.data[0];
    if (typeof d === 'string' && /^https?:/.test(d)) return d;
    if (d && typeof d.url === 'string') return d.url;
    if (d && typeof d.b64_json === 'string' && d.b64_json) return 'data:image/png;base64,' + d.b64_json;
  }
  return '';
}
// A challenge is a transport rejection, not a bad prompt or a model rejection.
// Briefly stop queued images too; changing prompts or models on the same API
// cannot complete a browser challenge. Another provider remains independent.
let aquaImageBlock = null;
function aquaImageChallenge(response, text) {
  const challenged = response.headers.get('cf-mitigated') === 'challenge'
    || (response.status === 403 && /just a moment|cf-chl|challenge-platform|cloudflare/i.test(text));
  if (!challenged) return null;
  const ray = response.headers.get('cf-ray');
  const error = Object.assign(new Error('Aqua image API HTTP ' + response.status + ': Cloudflare blocked this server request'
    + (ray ? ' (Ray ID: ' + ray + ')' : '')
    + '. Prompt changes cannot resolve this. Retry later or choose another image provider. If it persists, ask AquaDevs to allow authenticated server API requests.'),
    { code: 'AQUA_CLOUDFLARE_BLOCKED', terminal: true, permanent: false });
  aquaImageBlock = { until: Date.now() + 60000, error };
  aquaStatus.lastError = error.message;
  return error;
}
async function aquaPollImage(taskUrl, maxMs = 170000) {
  const deadline = Date.now() + maxMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const r = await fetch(taskUrl, { headers: aquaHeaders({ 'Content-Type': undefined }), signal: AbortSignal.timeout(45000) });
      const text = await r.text();
      const challenge = aquaImageChallenge(r, text);
      if (challenge) throw challenge;
      let j = {}; try { j = JSON.parse(text); } catch {}
      if (!r.ok || j.error || j.success === false) throw Object.assign(new Error(`Aqua task HTTP ${r.status}: ${JSON.stringify(j).slice(0, 400)}`), { terminal: r.status >= 400 && r.status < 500 && r.status !== 429 });
      const url = aquaUrlFrom(j);
      if (url) return url;
      last = String((j && (j.status || j.state || j.message)) || r.status);
      if (/fail|error|cancel/i.test(last)) throw new Error('aqua task failed: ' + JSON.stringify(j).slice(0, 180));
    } catch (e) {
      if (e.terminal || /aqua task failed/.test(e.message)) throw e;
      last = e.message;
    }
    await new Promise(r => setTimeout(r, 4000));
  }
  throw new Error('aqua task still ' + (last || 'pending') + ' after ' + Math.round(maxMs / 1000) + 's');
}

// Bound simultaneous image jobs to avoid overwhelming the provider. This is
// load control; it does not claim to solve a Cloudflare challenge.
const aquaQueue = [];
let aquaActive = 0;
function aquaPump() {
  while (aquaActive < 2 && aquaQueue.length) { aquaActive++; aquaQueue.shift()(); }
}
function aquaSlot() {
  return new Promise((release) => { aquaQueue.push(release); aquaPump(); });
}
async function withAquaSlot(fn) {
  await aquaSlot();
  try { return await fn(); }
  finally { aquaActive--; setTimeout(aquaPump, 1000); }
}

async function generateAquaImage(model, prompt, ratio = '9:16', imageUrl = '') {
  return withAquaSlot(async () => {
  const id = String(model).replace(/^aqua:/, '');
  if (!AQUA_IMAGE_MODELS.includes(id)) throw new Error('unknown Aqua image model: ' + id);
  if (!AQUA_API_KEY) throw new Error('no AquaDevs key (env AQUA_API_KEY or pipeline/aqua_apikey.txt)');
  if (aquaImageBlock?.until > Date.now()) {
    throw Object.assign(new Error(aquaImageBlock.error.message), { code: 'AQUA_CLOUDFLARE_BLOCKED', terminal: true, permanent: false });
  }
  aquaImageBlock = null;
  const body = { model: id, prompt: String(prompt || ''), ratio: aquaRatio(ratio) };
  if (imageUrl) body.image = imageUrl;
  const requestRoute = typeof assetVault !== 'undefined' ? assetVault.context.getStore()?.route || 'pipeline' : 'pipeline';
  logLine(`Aqua request: model=${id}, ratio=${body.ratio}, mode=${imageUrl ? 'i2i' : 't2i'}, prompt_chars=${body.prompt.length}, route=${requestRoute}`);
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${AQUA_API}/v1/images/generations`, {
        method: 'POST',
        headers: aquaHeaders(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(240000)
      });
      const text = await res.text();
      const challenge = aquaImageChallenge(res, text);
      if (challenge) throw challenge;
      let j = null; try { j = JSON.parse(text); } catch { j = null; }
      const failed = !res.ok || j?.error || j?.success === false;
      const directUrl = !failed ? aquaUrlFrom(j) : '';
      if (directUrl) { aquaStatus.lastOkAt = Date.now(); aquaStatus.lastModel = id; aquaStatus.lastError = ''; logLine(`aqua image: ${id} done in ${(j && j.latency) || '?'}s`); return directUrl; }
      // Edit/i2i (and some models) answer with a task to poll instead.
      const taskData = j?.data && !Array.isArray(j.data) ? j.data : j;
      const taskId = taskData && (taskData.task_id || taskData.taskId);
      const taskUrl = aquaTaskUrl(j && (j.task_url || j.taskUrl || taskData?.task_url || (taskId ? AQUA_API + '/v1/images/tasks/' + encodeURIComponent(taskId) : '')));
      if (!failed && taskUrl) {
        logLine(`aqua image: ${id} queued (${(j && j.status) || 'pending'}) - polling`);
        try {
          const url = await aquaPollImage(taskUrl);
          aquaStatus.lastOkAt = Date.now(); aquaStatus.lastModel = id; aquaStatus.lastError = '';
          return url;
        } catch (error) {
          // The paid task already exists. Never submit another generation just
          // because polling failed or timed out.
          error.terminal = true;
          throw error;
        }
      }
      lastErr = Object.assign(new Error(`Aqua ${id} HTTP ${res.status}: ${j ? JSON.stringify(j).slice(0, 400) : text.slice(0, 200)}`), { code: 'AQUA_IMAGE_ERROR', permanent: res.status >= 400 && res.status < 500 && ![408, 429].includes(res.status) });
      if (lastErr.permanent) throw lastErr;
      logLine(`aqua image ${id} attempt ${attempt}: ${lastErr.message}`);
    } catch (e) { if (e.permanent || e.terminal) throw e; lastErr = e; logLine(`aqua image ${id} attempt ${attempt}: ${e.message}`); }
    if (attempt < 3) await new Promise(r => setTimeout(r, 3000 * attempt));
  }
  aquaStatus.lastError = lastErr?.message || 'Aqua image failed';
  throw lastErr || new Error('aqua image failed');
  });
 }

// Persist a finished Aqua render (a direct URL or a base64 data: URL) as a local
// file behind the logfare-local marker, so the submit → wait → download pipeline
// treats it exactly like a finished Logfare render.
async function aquaImageToFile(url, outPath) {
  await fsp.mkdir(path.dirname(outPath), { recursive: true });
  const u = String(url || '');
  const dataM = /^data:image\/[\w.+-]+;base64,(.+)$/i.exec(u);
  if (dataM) { await fsp.writeFile(outPath, Buffer.from(dataM[1], 'base64')); return outPath; }
  if (!/^https?:/i.test(u)) throw new Error('aqua image returned no usable URL');
  const r = await fetch(u, { signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`aqua image download failed: HTTP ${r.status}`);
  if (/text\/html|application\/json/i.test(r.headers.get('content-type') || '')) throw new Error('Aqua image download returned an error page instead of image bytes');
  await fsp.writeFile(outPath, Buffer.from(await r.arrayBuffer()));
  return outPath;
}

async function generateFlamaImage(prompt, ratio, refUrls = [], dir = storyPath('frames')) {
  const refs = await Promise.all(refUrls.map(url => refImageBuffer(url)));
  const bytes = await flamaImage(prompt, ratio, refs);
  await fsp.mkdir(dir, { recursive: true });
  const out = path.join(dir, `flama_${crypto.randomUUID()}.png`);
  if (imageMime(bytes) === 'image/png') await fsp.writeFile(out, bytes);
  else {
    const temp = out + '.img';
    try {
      await fsp.writeFile(temp, bytes);
      await cropToRatio(temp, '1:1', out); // Convert to PNG without changing the provider's aspect ratio.
    } catch (e) {
      await fsp.unlink(out).catch(() => {});
      throw e;
    } finally { await fsp.unlink(temp).catch(() => {}); }
  }
  return out;
}

async function generateXclisImage(model, prompt, ratio = '16:9', refBuffer = null) {
  const id = String(model).replace(/^xclis:/, '');
  if (!XCLIS_IMAGE_MODELS.includes(id)) throw new Error('unknown xclis image model: ' + id);
  if (!XCLIS_API_KEY) throw new Error('no xclis.ai key (env XCLIS_API_KEY or pipeline/xclis_apikey.txt)');
  const headers = { Authorization: 'Bearer ' + XCLIS_API_KEY };
  const size = xclisSize(ratio);
  const request = async (url, options = {}) => {
    const response = await fetch(url, { ...options, headers: { ...headers, ...(options.headers || {}) }, signal: AbortSignal.timeout(240000) });
    const text = await response.text();
    let body = {}; try { body = JSON.parse(text); } catch {}
    if (!response.ok) {
      const error = Object.assign(new Error(`xclis ${id} HTTP ${response.status}: ${body?.error?.message || body?.error || text.slice(0, 300)}`), { permanent: response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status) });
      throw error;
    }
    const item = body?.data?.[0] || body?.result?.data?.[0] || body?.result?.[0] || body;
    if (item?.url) return item.url;
    if (item?.b64_json) return 'data:image/png;base64,' + item.b64_json;
    throw new Error(`xclis ${id} returned no image URL or base64 image`);
  };
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      if (refBuffer?.length) {
        const form = new FormData();
        form.append('model', id); form.append('prompt', String(prompt || '')); form.append('size', size);
        form.append('image', new Blob([refBuffer], { type: 'image/png' }), 'reference.png');
        try { return await request(`${XCLIS_API}/images/edits`, { method: 'POST', body: form }); }
        catch (editError) { if (editError.permanent && !/404|405|not found/i.test(editError.message)) throw editError; logLine(`xclis ${id}: edits unavailable — retrying text-to-image`); }
      }
      return await request(`${XCLIS_API}/images/generations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: id, prompt: String(prompt || ''), size }) });
    } catch (error) {
      if (error.permanent) throw error;
      lastError = error; logLine(`xclis ${id} attempt ${attempt}: ${error.message}`);
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, attempt * 3000));
    }
  }
  throw lastError || new Error(`xclis ${id} image failed`);
}

// ================================ Novita async jobs ================================
// One submit helper for BOTH video and image jobs (same /v1/submit + /v1/status
// API per the docs). Submit returns a `novita:task:<id>` marker that waitTask()
// hands to novitaWait() — mirrors the logfare-local: marker pattern, so every
// existing submit→wait→download call site works unchanged.
async function novitaFetch(apiPath, opts = {}, timeoutMs = 120000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(NOVITA_BASE + apiPath, {
      ...opts,
      signal: ctrl.signal,
      headers: { Authorization: 'Bearer ' + NOVITA_API_KEY, 'Content-Type': 'application/json', ...(opts.headers || {}) }
    });
  } finally { clearTimeout(t); }
}

// Submit one async job (costs 1 credit). Validation errors (400 "Model not
// exist" etc.) fail FAST with no retry; transient proxy drops get one retry.
async function novitaSubmit(body, logFn = logLine) {
  if (!NOVITA_API_KEY) { logFn('novita: no API key (env NOVITA_API_KEY or pipeline/novita_apikey.txt)'); return null; }
  const maxAttempts = studioExecutionContext.getStore() ? 1 : 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (storyboardCancelRequested(logFn)) { logFn('novita submit cancelled by user'); return null; }
    try {
      const res = await novitaFetch('/v1/submit', { method: 'POST', body: JSON.stringify(body) }, 60000);
      const j = await res.json().catch(() => ({}));
      if (res.ok && j.ok && j.taskId) return NOVITA_TASK_PREFIX + j.taskId;
      logFn(`novita submit: HTTP ${res.status} ${JSON.stringify(j).slice(0, 200)}`);
      if (res.status >= 400 && res.status < 500) return null; // permanent (bad model / validation)
    } catch (e) { logFn(`novita submit attempt ${attempt}: ${e.message}`); }
    if (attempt < maxAttempts) await new Promise(r => setTimeout(r, 3000));
  }
  return null;
}

// Extract the finished asset URL from a SUCCEEDED status payload. Shape verified
// live for video: output.video_url; the documented primary shape is
// output.results[0].url and some models return plain output.url. Every known
// variant is checked, then a generic media-URL fallback catches anything else.
function novitaResultUrl(j) {
  const out = (j && j.output) || {};
  const firstUrl = (v) => {
    if (!v) return '';
    if (typeof v === 'string') return v;
    return v.url || v.video_url || v.image_url || v.videoUrl || v.imageUrl || '';
  };
  // Documented shape: output.results[0].url (checked first — it is canonical).
  if (Array.isArray(out.results) && out.results.length) {
    const r = firstUrl(out.results[0]);
    if (r) return String(r);
  }
  const direct = firstUrl(out) || out.video_url || out.videoUrl || out.image_url || out.imageUrl || out.url;
  if (direct) return String(direct);
  if (Array.isArray(out.images) && out.images.length) {
    const f = firstUrl(out.images[0]);
    if (f) return String(f);
  }
  if (Array.isArray(out.data) && out.data.length) {
    const f = firstUrl(out.data[0]);
    if (f) return String(f);
  }
  const m = JSON.stringify(out).match(/https?:\/\/[^\s"'\\]+?\.(?:mp4|png|jpe?g|webp)[^\s"'\\]*/i);
  return m ? m[0] : null;
}

// Both polling paths must interpret the same result. In particular, HTTP errors
// and a completed job with no asset are not healthy pending renders.
function novitaPollResult(j, httpStatus = 200) {
  const detail = String(j?.error?.message || j?.error || j?.message || '').slice(0, 300);
  if (httpStatus >= 400) {
    const retryable = httpStatus === 408 || httpStatus === 429 || httpStatus >= 500;
    return { status: retryable ? 'PENDING' : 'FAILED', failed: !retryable,
      error: `Novita status HTTP ${httpStatus}${detail ? ': ' + detail : ''}`, payload: j };
  }
  const statuses = [j?.status, j?.output?.task_status, j?.output?.status]
    .filter(v => typeof v === 'string').map(v => v.trim().toUpperCase());
  const failed = statuses.find(s => /^(FAILED|FAILURE|ERROR|CANCELLED|CANCELED|EXPIRED)$/.test(s));
  if (failed) return { status: failed, failed: true, error: detail || `Novita task ${failed.toLowerCase()}`, payload: j };
  const success = statuses.find(s => /^(SUCCEEDED|SUCCESS|DONE|COMPLETED)$/.test(s));
  if (success) {
    const url = novitaResultUrl(j);
    return url ? { status: success, url } : {
      status: success, failed: true, error: 'Novita task completed without a media URL', payload: j
    };
  }
  if (!statuses.length) return { status: 'FAILED', failed: true, error: detail || 'Novita status response has no task status', payload: j };
  return { status: statuses[0], ...(detail ? { error: detail } : {}) };
}

// Poll a submitted job (free). Resolves with the finished asset URL or null.
async function novitaWait(marker, maxMin = 25, logFn = logLine, outInfo = null) {
  const taskId = String(marker).slice(NOVITA_TASK_PREFIX.length);
  const deadline = Date.now() + maxMin * 60000;
  let networkErrors = 0, lastStatus = 'PENDING';
  while (Date.now() < deadline) {
    touchJobProgress(); // heartbeat — a long render is healthy, not a stuck job
    if (storyboardCancelRequested(logFn)) { logFn('novita task cancelled by user'); if (outInfo) outInfo.cancelled = true; return null; }
    try {
      const res = await novitaFetch('/v1/status/' + encodeURIComponent(taskId), {}, 60000);
      const j = await res.json();
      networkErrors = 0;
      const result = novitaPollResult(j, res.status);
      if (result.url) return result.url;
      if (result.failed) {
        logFn(`novita task failed: ${result.error}`);
        if (outInfo) { outInfo.failed = true; outInfo.payload = j; }
        return null;
      }
      lastStatus = result.status;
    } catch (e) {
      networkErrors++;
      logFn(`novita poll network error ${networkErrors}/6 (${lastStatus}: ${e.message})`);
      if (networkErrors >= 6) { if (outInfo) outInfo.failed = true; return null; }
    }
    await new Promise(r => setTimeout(r, 10000));
  }
  logFn(`novita task still ${lastStatus} after ${maxMin} min`);
  if (outInfo) outInfo.failed = true;
  return null;
}

// Single status check for the two-phase poll loop. The client re-polls every 15s
// with a FRESH invocation, so the server must answer immediately instead of
// blocking like novitaWait does. Transient network errors report PENDING — the
// client simply polls again; a genuinely dead task surfaces a FAIL status.
async function novitaPollOnce(marker) {
  if (!String(marker || '').startsWith(NOVITA_TASK_PREFIX) || !String(marker).slice(NOVITA_TASK_PREFIX.length).trim()) {
    return { status: 'FAILED', failed: true, error: 'Invalid Novita task ID' };
  }
  const taskId = String(marker).slice(NOVITA_TASK_PREFIX.length);
  try {
    const res = await novitaFetch('/v1/status/' + encodeURIComponent(taskId), {}, 60000);
    const j = await res.json().catch(() => ({}));
    return novitaPollResult(j, res.status);
  } catch (e) { logLine(`novita poll network error (${e.message}) — client will poll again`); return { status: 'PENDING' }; }
}

async function submitTask(pathAndQuery, logFn = logLine, outInfo = null) {
  // Dead model guard: PaxSenix removed the base `nano-banana` model (400s every
  // time). Rewrite any `model=nano-banana` param to the live `nano-banana-pro`
  // centrally, so every t2i call site is covered without touching each one.
  const pq = String(pathAndQuery).replace(/([?&]model=)nano-banana(?=&|$)/i, '$1nano-banana-pro');
  // Logfare image models are not PaxSenix endpoints — render locally and hand the
  // finished file back (waitTask/download understand the logfare-local: marker).
  const lfModel = /[?&]model=([^&]+)/.exec(pq);
  if (lfModel && isFlamaImageModel(decodeURIComponent(lfModel[1]))) {
    const query = new URLSearchParams(pq.slice(pq.indexOf('?') + 1));
    try { return LOGFARE_LOCAL_PREFIX + await generateFlamaImage(query.get('prompt') || '', query.get('ratio') || '1:1'); }
    catch (e) { e.terminal = true; if (outInfo) outInfo.error = e; logFn(`Flama image: ${e.message}`); return null; }
  }
  if (lfModel && giz.meta(decodeURIComponent(lfModel[1]))) {
    const query=new URLSearchParams(pq.slice(pq.indexOf('?')+1));
    return gizProvider.submit(decodeURIComponent(lfModel[1]),{prompt:query.get('prompt')||'',ratio:query.get('ratio')||'16:9',image:query.get('imageUrl')||query.get('imageUrls')||undefined});
  }
  if (lfModel && isModelscopeImageModel(decodeURIComponent(lfModel[1]))) {
    const query = new URLSearchParams(pq.slice(pq.indexOf('?') + 1));
    try {
      const result = await modelscopeImages.generate(query.get('prompt') || '', query.get('ratio') || '1:1');
      if(outInfo)outInfo.modelscopeAttempts=result.attempts;
      return modelscopeImages.marker(result.url);
    } catch (error) { if (outInfo) outInfo.error = error; logFn('ModelScope image: ' + error.message); return null; }
  }
  if (lfModel && isLogfareImageModel(decodeURIComponent(lfModel[1]))) {
    const qv = (k, dflt) => { const m = new RegExp(`[?&]${k}=([^&]*)`).exec(pq); return m ? decodeURIComponent(m[1]) : dflt; };
    try {
      return LOGFARE_LOCAL_PREFIX + await generateLogfareImage(
        decodeURIComponent(lfModel[1]), qv('prompt', ''), qv('ratio', '1:1'), null);
    } catch (e) { if (outInfo) outInfo.error = e; logFn(`logfare image failed: ${e.message}`); return null; }
  }
  // AquaDevs image models ("aqua:<id>") — POST /v1/images/generations answers
  // with a direct image URL (task models poll first, handled inside
  // generateAquaImage). Fetch the finished bytes and hand them back behind the
  // logfare-local marker so waitTask/download work unchanged.
  if (lfModel && isAquaImageModel(decodeURIComponent(lfModel[1]))) {
    const qv = (k, dflt) => { const m = new RegExp(`[?&]${k}=([^&]*)`).exec(pq); return m ? decodeURIComponent(m[1]) : dflt; };
    try {
      logFn('Storyboard Aqua image: model=' + decodeURIComponent(lfModel[1]) + ', ratio=' + aquaRatio(qv('ratio', '1:1')));
      const url = await generateAquaImage(decodeURIComponent(lfModel[1]), qv('prompt', ''), qv('ratio', '1:1'), '');
      const file = path.join(storyPath('frames'), `aqua_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.png`);
      await aquaImageToFile(url, file);
      return LOGFARE_LOCAL_PREFIX + file;
    } catch (e) { if (outInfo) outInfo.error = e; logFn(`aqua image failed: ${e.message}`); return null; }
  }
  if (lfModel && isXclisImageModel(decodeURIComponent(lfModel[1]))) {
    const qv = (k, dflt) => { const m = new RegExp(`[?&]${k}=([^&]*)`).exec(pq); return m ? decodeURIComponent(m[1]) : dflt; };
    try {
      const url = await generateXclisImage(decodeURIComponent(lfModel[1]), qv('prompt', ''), qv('ratio', '16:9'));
      const file = path.join(storyPath('frames'), `xclis_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.png`);
      await aquaImageToFile(url, file);
      return LOGFARE_LOCAL_PREFIX + file;
    } catch (e) { if (outInfo) outInfo.error = e; logFn(`xclis image failed: ${e.message}`); return null; }
  }
  // Novita text-to-image ("novita:<id>" model in the query) — not a PaxSenix
  // endpoint; submit through the Novita /v1/submit job API instead.
  if (lfModel && isNovitaImageModel(decodeURIComponent(lfModel[1]))) {    const qv = (k, dflt) => { const m = new RegExp(`[?&]${k}=([^&]*)`).exec(pq); return m ? decodeURIComponent(m[1]) : dflt; };
    return novitaSubmit({
      model: decodeURIComponent(lfModel[1]).slice('novita:'.length),
      input: { prompt: qv('prompt', '') },
      parameters: { size: novitaImageSize(qv('ratio', '16:9')) }
    }, logFn);
  }
  // Attempt budget. paxFetch defaults to a 120s timeout, so 4 attempts plus backoff
// could burn ~9 minutes on ONE submission — far past Vercel's 300s function kill,
// which left the request dead with no response and the UI frozen before any image
// appeared. Keep a single attempt short and cap the count on Vercel so the whole
// image phase stays inside the budget.
const submitAttempts = studioExecutionContext.getStore() ? 1 : (IS_VERCEL ? 2 : 4);
const submitTimeoutMs = IS_VERCEL ? 45000 : 120000;
for (let attempt = 1; attempt <= submitAttempts; attempt++) {
    if (storyboardCancelRequested(logFn)) { logFn('submit cancelled by user'); return null; }
    try {
      const res = await paxFetch(`${API}${pq}`, {}, submitTimeoutMs);
      const j = await res.json().catch(() => ({}));
      if (res.ok && j.ok && j.task_url) return j.task_url;
      logFn(`submit attempt ${attempt}: HTTP ${res.status} ${JSON.stringify(j).slice(0, 200)}`);
      // omni-flash's text safety filter can reject even softened prompts when the
      // FRAME IMAGE itself is violent (e.g. "Depicts violent imagery"). The video
      // retry ladder (softened → LLM-repaired → text-to-video) runs automatically.
      if (j && j.nsfw && pathAndQuery.includes('/ai-video/omni-flash')) {
        logFn(`omni-flash safety filter rejected this frame — retrying with a repaired prompt`);
      }
      // 400 "Model isn't available" is PERMANENT (dead model id) — retrying just
      // burns ~40s per frame. Fail immediately; the fallback ladder switches model.
      if (res.status === 400 && j && j.message && /isn'?t available/i.test(String(j.message))) {
        logFn('model unavailable — not retrying (dead model id)');
        return null;
      }
    } catch (e) { logFn(`submit attempt ${attempt}: ${e.message}`); }
    await new Promise(r => setTimeout(r, 4000 * attempt));
  }
  return null;
}

// PaxSenix prompt enhancer — disabled because /ai-tools/prompt-enhancer requires
// a paid plan. Prompts pass through unchanged.
async function enhancePrompt(prompt) {
  return prompt; // disabled: free plan blocks /ai-tools/prompt-enhancer
}

// The reference image bytes for img2img. A Logfare render is a LOCAL file (it is
// stored behind the logfare-local: marker), so read it from disk; anything else is
// fetched over http.
async function refImageBuffer(url) {
  if (isLogfareLocal(url)) { try { return await fsp.readFile(url.slice(LOGFARE_LOCAL_PREFIX.length)); } catch { return null; } }
  // A photo uploaded through /api/flashloop/upload-ref is stored in frames/ and
  // referenced as /frames/<name> — read it straight off disk (the hosted URL is
  // only a fallback for when the local file is gone, e.g. a Vercel cold instance).
  const rel = /^\/frames\/([^/?#]+)$/i.exec(String(url || ''));
  if (rel) { try { return await fsp.readFile(path.join(storyPath('frames'), decodeURIComponent(rel[1]))); } catch { return null; } }
  if (!/^https?:/i.test(String(url || ''))) return null;
  const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
  return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
}

// img2img with reference image(s) — anchors character identity
async function submitImg2ImgTask(prompt, refUrls, imageModel = 'seedream-5', ratio = '16:9', outInfo = null) {
  if (isFlamaImageModel(imageModel)) {
    try { return LOGFARE_LOCAL_PREFIX + await generateFlamaImage(prompt, ratio, refUrls); }
    catch (e) { e.terminal = true; if (outInfo) outInfo.error = e; logLine(`Flama image: ${e.message}`); return null; }
  }
  if(isGiz(imageModel,'image')) {
    const references=[];
    for(const u of refUrls||[]) {
      if(/^https:\/\//i.test(u)) references.push(u);
      else if(isLogfareLocal(u))references.push(await uploadToImageHost(u.slice(LOGFARE_LOCAL_PREFIX.length),logLine));
      else if(/^\/frames\/[^/?#]+$/.test(u))references.push(await uploadToImageHost(path.join(storyPath('frames'),decodeURIComponent(u.slice(8))),logLine));
      else throw Object.assign(Error('Giz reference must be hosted as a public HTTPS URL.'),{terminal:true});
    }
    return gizProvider.submit(imageModel,{prompt,ratio,references});
  }
  if (isModelscopeImageModel(imageModel)) {
    try {
      const refs = await Promise.all(refUrls.slice(0, 10).map(url => refImageBuffer(url)));
      if (refs.some(buffer => !buffer?.length)) throw Object.assign(new Error('A Qwen reference image could not be loaded. Re-upload it before retrying.'), { terminal: true, permanent: true });
      const result = await modelscopeImages.generate(prompt, ratio, refs);
      if(outInfo)outInfo.modelscopeAttempts=result.attempts;
      return modelscopeImages.marker(result.url);
    } catch (error) { if (outInfo) outInfo.error = error; logLine('ModelScope reference image: ' + error.message); return null; }
  }
  // Logfare img2img = multipart images/edits with the reference image BYTES.
  if (isLogfareImageModel(imageModel)) {
    try {
      const refBuf = await refImageBuffer((refUrls || [])[0]);
      return LOGFARE_LOCAL_PREFIX + await generateLogfareImage(imageModel, prompt, ratio, refBuf);
    } catch (e) { if (outInfo) outInfo.error = e; logLine(`logfare img2img ${imageModel}: ${e.message}`); return null; }
  }
  // Novita img2img: reference URLs go in the TOP-LEVEL imageUrls array (docs).
  // References must be public http(s) URLs the generation service can fetch, so
  // local renders (/frames/..., logfare-local:) are re-hosted first.
  if (isNovitaImageModel(imageModel)) {
    try {
      const usable = [];
      for (const u of (refUrls || [])) {
        if (!u) continue;
        if (isLogfareLocal(u)) { usable.push(await uploadToImageHost(u.slice(LOGFARE_LOCAL_PREFIX.length), logLine)); continue; }
        const localRel = /^\/frames\/([^/?#]+)$/i.exec(String(u));
        if (localRel) { usable.push(await uploadToImageHost(path.join(storyPath('frames'), decodeURIComponent(localRel[1])), logLine)); continue; }
        usable.push(u);
      }
      return await novitaSubmit(Object.assign({
        model: imageModel.slice('novita:'.length),
        input: { prompt },
        parameters: { size: novitaImageSize(ratio) }
      }, usable.length ? { imageUrls: usable } : {}), logLine);
    } catch (e) { logLine(`novita img2img ${imageModel}: ${e.message}`); return null; }
  }
  // AquaDevs img2img: the `image` param accepts a PUBLIC URL or base64 (per the
  // /v1/images/generations docs), so the reference bytes are passed inline when
  // available — no re-hosting round-trip. Renders answer like the t2i branch.
  if (isAquaImageModel(imageModel)) {
    try {
      const ref0 = String((refUrls || [])[0] || '');
      let image = '';
      if (ref0) {
        if (isLogfareLocal(ref0) || /^\/frames\//i.test(ref0) || /^https?:/i.test(ref0)) {
          const buf = await refImageBuffer(ref0);
          if (buf && buf.length) image = 'data:image/png;base64,' + buf.toString('base64');
        }
        if (!image && /^https?:/i.test(ref0)) image = ref0;
      }
      const url = await generateAquaImage(imageModel, prompt, ratio, image);
      const file = path.join(storyPath('frames'), `aqua_i2i_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.png`);
      await aquaImageToFile(url, file);
      return LOGFARE_LOCAL_PREFIX + file;
    } catch (e) { if (outInfo) outInfo.error = e; logLine(`aqua img2img ${imageModel}: ${e.message}`); return null; }
  }
  if (isXclisImageModel(imageModel)) {
    try {
      const refBuf = await refImageBuffer((refUrls || [])[0]);
      const url = await generateXclisImage(imageModel, prompt, ratio, refBuf);
      const file = path.join(storyPath('frames'), `xclis_i2i_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.png`);
      await aquaImageToFile(url, file);
      return LOGFARE_LOCAL_PREFIX + file;
    } catch (e) { if (outInfo) outInfo.error = e; logLine(`xclis img2img ${imageModel}: ${e.message}`); return null; }
  }
  const model = (imageModel && img2ImgEndpoint(imageModel)) ? safeImageModel(imageModel) : 'seedream-5';
  const endpoint = img2ImgEndpoint(model);
  // PaxSenix can only fetch public http(s) URLs — re-host any local Logfare render
  // first, so mixing a Logfare char-ref with a PaxSenix frame model still anchors.
  const usableRefs = [];
  for (const u of (refUrls || [])) {
    if (isLogfareLocal(u)) {
      try { usableRefs.push(await uploadToImageHost(u.slice(LOGFARE_LOCAL_PREFIX.length), logLine)); }
      catch (e) { logLine(`img2img: local ref re-host failed (${e.message})`); }
    } else if (u) usableRefs.push(u);
  }
  const postBody = JSON.stringify({ prompt, model, ratio, image_urls: usableRefs });
  // Same budget reasoning as submitTask: 3 × 120s + backoff is ~7min, which
  // Vercel kills at 300s with no response.
  const i2iAttempts = IS_VERCEL ? 2 : 3;
  const i2iTimeoutMs = IS_VERCEL ? 45000 : 120000;
  for (let attempt = 1; attempt <= i2iAttempts; attempt++) {
    try {
      const res = await paxFetch(`${API}${endpoint}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: postBody
      }, i2iTimeoutMs);
      const j = await res.json().catch(() => ({}));
      if (res.ok && j.ok && j.task_url) return j.task_url;
      logLine(`img2img ${model} attempt ${attempt}: HTTP ${res.status} ${JSON.stringify(j).slice(0, 120)}`);
      // Dead model id (PaxSenix removed base nano-banana) — don't retry, fail now.
      if (res.status === 400 && j && j.message && /isn'?t available/i.test(String(j.message))) {
        logLine(`img2img: model ${model} unavailable — not retrying`);
        return null;
      }
    } catch (e) { logLine(`img2img ${model} attempt ${attempt}: ${e.message}`); }
    await new Promise(r => setTimeout(r, 3000 * attempt));
  }
  logLine(`img2img: ${model} failed after 3 attempts`);
  return null;
}

async function waitTask(taskUrl, maxMin = 25, logFn = logLine, outInfo = null) {
  if(String(taskUrl).startsWith(giz.PREFIX))return gizProvider.wait(taskUrl,maxMin);
  // A Logfare render is already finished when submitTask returns it — nothing to
  // poll, hand the local file straight back (download() copies it into place).
  if (isLogfareLocal(taskUrl)) return taskUrl;
  const modelscopeUrl = modelscopeImages.finishedUrl(taskUrl);
  if (modelscopeUrl) return modelscopeUrl;
  // Novita tasks poll THEIR status endpoint (documented async-job shape), not
  // PaxSenix's — the marker carries the task id.
  if (String(taskUrl).startsWith(NOVITA_TASK_PREFIX)) return novitaWait(taskUrl, maxMin, logFn, outInfo);
  const deadline = Date.now() + maxMin * 60000;
  let networkErrors = 0;
  let lastStatus = 'pending';
  while (Date.now() < deadline) {
    touchJobProgress(); // heartbeat — a long render is healthy, not a stuck job
    if (storyboardCancelRequested(logFn)) { logFn('task cancelled by user'); if (outInfo) outInfo.cancelled = true; return null; }
    try {
      const res = await paxFetch(taskUrl, {}, 90000);
      const j = await res.json().catch(() => ({}));
      networkErrors = 0;
      if (j.status === 'done' && j.ok) return j.url || (j.urls && j.urls[0]) || j.video_url || null;
      if (/fail|error/i.test(j.status || '')) {
        logFn(`task failed: ${JSON.stringify(j).slice(0, 300)}`);
        if (outInfo) { outInfo.failed = true; outInfo.payload = j; }
        return null;
      }
      lastStatus = j.status || lastStatus;
    } catch (e) {
      networkErrors++;
      // PaxSenix polling can disconnect while a large img2img job runs. Only
      // give up after sustained failures, not one dropped connection.
      logFn(`poll network error ${networkErrors}/6 (${lastStatus})`);
      if (networkErrors >= 6) { logFn(`polling stopped after repeated network errors: ${e.message}`); if (outInfo) outInfo.failed = true; return null; }
    }
    await new Promise(r => setTimeout(r, 10000));
  }
  logFn('task timed out'); if (outInfo) outInfo.failed = true; return null;
}

async function download(fileUrl, outPath) {
  // Already-rendered local file (Logfare) — copy it instead of fetching a URL.
  if (isLogfareLocal(fileUrl)) {
    try { await fsp.copyFile(fileUrl.slice(LOGFARE_LOCAL_PREFIX.length), outPath); return true; }
    catch (e) { logLine(`local image copy failed: ${e.message}`); return false; }
  }
  // On Vercel a single invocation only gets 300s — a 3×180s download would blow the
  // whole budget even if the render itself finished fast. Cap attempts + timeout there.
  const attempts = IS_VERCEL ? 1 : 3;
  const timeoutMs = IS_VERCEL ? 90000 : 180000;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(fileUrl, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      await fsp.writeFile(outPath, buf);
      return true;
    } catch (e) { logLine(`download attempt ${attempt}: ${e.message}`); }
  }
  return false;
}

// ---------------- streaming chat ----------------
async function chatCompletion(model, messages, maxTokens = 16384, temperature = 0.7, options = {}) {
  if(String(model||'').startsWith('giz:')){
    if(!GIZ_API_KEY)throw new Error('Set GIZ_API_KEY to use Giz chat models.');
    // /v1 uses provider-qualified IDs, unlike the media tool model aliases.
    const selected=String(model).slice(4),upstream=GIZ_CHAT_MODELS[selected];
    if(!upstream)throw new Error('Unsupported Giz chat model.');
    const gizMaxTokens=Math.min(Math.max(1,Number(maxTokens)||8192),8192);
    let response;
    try { response=await fetch('https://www.giz.ai/v1/chat/completions',{
      method:'POST',headers:{Authorization:'Bearer '+GIZ_API_KEY,'Content-Type':'application/json'},
      body:JSON.stringify({model:upstream,messages,max_tokens:gizMaxTokens,temperature,stream:false}),
      signal:AbortSignal.timeout(studioTimeout(options.timeoutMs||220000))
    }); } catch(e) {
      if(e.name==='TimeoutError'||e.name==='AbortError')throw Object.assign(new Error('Giz did not finish within this worker\'s time budget. No replacement request was submitted. Try a shorter video or another chat model.'),{terminal:true,code:'GIZ_CHAT_TIMEOUT'});
      throw e;
    }
    if(!response.ok){
      // Classify provider errors without exposing raw upstream bodies or credentials.
      const detail=await response.json().catch(()=>({}));
      const error=detail.error||detail;
      const cleanMsg=String(error.message||'').replace(/\s+/g,' ').trim().slice(0,220);
      const reason=String(error.code||'')+' '+String(error.type||'')+' '+cleanMsg;
      const quota=response.status===402||/quota|credits?|balance|allowance|billing|payment|budget|daily.limit/i.test(reason);
      const retryHeader=response.headers.get('retry-after');
      const retrySeconds=retryHeader?(Number.isFinite(Number(retryHeader))?Math.max(0,Math.ceil(Number(retryHeader))):Math.max(0,Math.ceil((Date.parse(retryHeader)-Date.now())/1000))):0;
      const message=response.status===429
        ? quota?'Giz chat allowance or credits are exhausted.'+(cleanMsg?' ('+cleanMsg+')':'')+' Choose another chat model or wait for the allowance to reset. No automatic replacement was submitted.'
          :'Giz is rate-limiting chat requests.'+(Number.isFinite(retrySeconds)&&retrySeconds>0?' Retry after '+retrySeconds+' seconds.':' Wait before retrying, or select another provider.')
        :quota?'Giz chat allowance or credits are exhausted.'+(cleanMsg?' ('+cleanMsg+')':'')+' Choose another chat model or add Giz credits. No automatic replacement was submitted.'
        :'Giz chat failed (HTTP '+response.status+')'+(cleanMsg?': '+cleanMsg:'.');
      throw Object.assign(new Error(message),{code:quota?'GIZ_CHAT_QUOTA':'GIZ_CHAT_HTTP_ERROR',statusCode:response.status,terminal:true,retryAfterSeconds:Number.isFinite(retrySeconds)?retrySeconds:0});
    }
    let data;
    try { data=await response.json(); } catch(e) {
      throw Object.assign(new Error('Giz chat response was interrupted before the complete script arrived. No replacement request was submitted.'),{terminal:true,code:'GIZ_CHAT_INCOMPLETE'});
    }
    if(data.choices?.[0]?.finish_reason==='length')throw Object.assign(new Error('Giz reached the output token limit before finishing the script. Try a shorter video. No extra scene requests were submitted.'),{terminal:true,code:'GIZ_CHAT_TRUNCATED'});
    const text=data.choices?.[0]?.message?.content;
    if(typeof text!=='string'||!text.trim())throw new Error('Giz chat returned no text.');
    return text;
  }
  // A "logfare:<model>" pick routes through the Logfare gateway chain (pinned
  // model → logfare/auto → gemma-4-26b → PaxSenix), the SAME path the SJinn /
  // Flashloop studio uses. Sending the raw id to PaxSenix would just 400.
  if (String(model || '').startsWith('logfare:')) {
    if (options.timeoutMs) return chatWithLogfare(String(model).slice(8).replace(/^auto$/, 'logfare/auto'), messages, maxTokens, temperature, options);
    return chatWithLogfareFallback(model, messages, maxTokens, temperature);
  }
  // An "aqua:<model>" pick routes to AquaDevs (the same gateway the Aqua image
  // models and MIMO TTS already use). Sending the raw id to PaxSenix would 400.
  if (isAquaChatModel(model)) {
    if (options.timeoutMs) return chatWithAqua(model, messages, maxTokens, temperature, options);
    return chatWithAquaFallback(model, messages, maxTokens, temperature);
  }
  // Use non-streaming mode — streaming was causing ECONNRESET on local
  // On Vercel (fluid compute allows maxDuration up to 300s) give LLM calls real
  // headroom: allow up to 12k output tokens and wait up to 250s. The old 22s/2500
  // budget made storyboard generation abort mid-phase ("This operation was aborted").
  // `temperature` is optional; prompt-generation call sites pass ~1.0 so each
  // click produces a visibly different creative output.
  const cappedTokens = IS_VERCEL ? Math.min(maxTokens, 12000) : maxTokens;
  const body = { model, messages, temperature, max_tokens: cappedTokens, stream: false };
  const ac = new AbortController();
  // A cancel must interrupt an in-flight call, not just be observed between them:
  // phase 2 of the storyboard is a single 80-150s chatCompletion, so checking the
  // flag only between model attempts meant "cancel" still ran the whole call.
  // Poll the flag while we wait so a cancelled request aborts within a second.
  const cancelPoll = setInterval(() => { if (job.cancelRequested) ac.abort(); }, 1000);
  // Vercel: cap each LLM call at 75s (was 100s). A model silent for 75s is
  // effectively dead — shorter timeout means faster failover when a model is down,
  // so the 270s storyboard budget can fit 3+ model attempts instead of timing out
  // on the first 503.
  // A genuine slow model (claude-haiku-5-5 took ~130s on the frames phase once)
  // was being aborted at 75s and lost its answer, so the phase fell through to the
  // dead fallbacks. 150s leaves room for a real answer while still failing over
  // fast on a hard 403/503 (those return in well under a second).
  const timer = setTimeout(() => ac.abort(), options.timeoutMs || (IS_VERCEL ? 150000 : 180000));
  let raw = '';
  try {
    const res = await fetch(`${API}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: ac.signal
    });
    if (!res.ok) throw new Error(`chat HTTP ${res.status}: ${stripHtml(await res.text()).slice(0, 160)}`);
    raw = await res.text();
    if (job.cancelRequested) throw new Error('cancelled by user');
  } finally { clearTimeout(timer); clearInterval(cancelPoll); }

  let content = '';
  let parseErrors = 0;
  if (raw.trim()) {
    try {
      const j = JSON.parse(raw);
      if (j.error) { logLine(`API error: ${JSON.stringify(j.error).slice(0,200)}`); throw new Error(`API: ${j.error.message || 'unknown'}`); }
      content = j.choices?.[0]?.message?.content ?? '';
    } catch (e) {
      if (e.message?.startsWith('API:')) throw e;
      const m = raw.match(/"content"\s*:\s*"((?:[^"\\]|\\.)*)"/s);
      if (m) content = m[1].replace(/\\"/g, '"').replace(/\\n/g, '\n');
    }
  }
  logLine(`chat: ${content.length} chars from ${raw.length}B`);
  return content;
}

// Try the requested model first, then fall back to reliable models if it fails or
// times out (e.g. gpt-5.5 on PaxSenix can exceed the local 120s budget, which used
// to dump users into the generic fallback prompts). Returns the raw LLM text.
// Logfare chat — OpenAI-compatible gateway. NOTE: Logfare logs request content,
// so chatWithLogfare stays confined to the flashloop/sjinn prompt-writing path
// (the image/TTS helpers below are a separate, user-selected opt-in path).
// Models without training opt-in (no data training): logfare/auto, gemma-4-26b.
// Last-known Logfare health (surfaced at /api/health so the key/endpoint can be
// verified from a browser without reading server logs).
const logfareStatus = { key: !!LOGFARE_API_KEY, lastOkAt: 0, lastModel: '', lastError: '' };

async function chatWithLogfare(model, messages, maxTokens = 16000, temperature = 0.7, options = {}) {
  if (!LOGFARE_API_KEY) {
    logfareStatus.lastError = 'no Logfare key (set env LOGFARE_API_KEY on Vercel, or pipeline/logfare_apikey.txt locally)';
    throw new Error('no Logfare key (env LOGFARE_API_KEY or pipeline/logfare_apikey.txt)');
  }
  // Retry rate limits / transient gateway errors: a silent 429 used to degrade
  // trend templates and script generation to generic fallbacks.
  let res = null;
  let lastAttemptErr = null;
  for (let attempt = 1; attempt <= (options.timeoutMs ? 1 : 3); attempt++) {
    try {
      res = await fetch(`${LOGFARE_API}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + LOGFARE_API_KEY },
        // A random seed makes each request a distinct sample, so clicking Generate
        // twice can never return the same script (Logfare accepts seed).
        body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature, seed: Math.floor(Math.random() * 2147483647) }),
        signal: AbortSignal.timeout(options.timeoutMs || 250000)
      });
      if (res.status !== 429 && res.status < 500) break;
      lastAttemptErr = new Error(`HTTP ${res.status}`);
      // Upstream 5xx (503 = that model is overloaded/down): do not retry the same
      // model - fall over to the next one in the chain right away.
      if (res.status >= 500) { logLine(`logfare ${model}: upstream ${res.status} - failing over`); break; }
    } catch (e) { lastAttemptErr = e; }
    if (!options.timeoutMs && attempt < 3) {
      logLine(`logfare ${model}: ${lastAttemptErr.message} - retry in ${attempt * 3}s`);
      await new Promise(r => setTimeout(r, attempt * 3000));
    }
  }
  if (!res) {
    logfareStatus.lastError = `${model}: ${lastAttemptErr ? lastAttemptErr.message : 'request failed'}`;
    throw new Error(`logfare ${model}: ${lastAttemptErr ? lastAttemptErr.message : 'request failed'}`);
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) {
    const msg = (j.error && (j.error.message || JSON.stringify(j.error))) || ('HTTP ' + res.status);
    logfareStatus.lastError = `${model}: ${msg}`;
    throw new Error(`logfare ${model}: ${msg}`);
  }
  const ch = (j.choices && j.choices[0]) || {};
  const m = ch.message || {};
  // Reasoning-capable models (logfare/auto) return the answer in `content`. When
  // the token budget runs out mid-thought `content` is empty and only a reasoning
  // trace exists — that trace is NOT the answer, so salvage the final JSON object
  // from it if there is one, otherwise report the truncation.
  let text = Array.isArray(m.content)
    ? m.content.map(p => (typeof p === 'string' ? p : (p && p.text) || '')).join('')
    : String(m.content || '');
  if (!text.trim()) {
    const trace = String(m.reasoning_content || m.reasoning || (typeof ch.text === 'string' ? ch.text : '') || '');
    const jsonStart = trace.lastIndexOf('{');
    if (jsonStart >= 0) text = trace.slice(jsonStart);
  }
  if (!text.trim()) {
    const why = ch.finish_reason === 'length'
      ? 'token budget exhausted before any answer (raise max_tokens)'
      : 'empty response';
    logfareStatus.lastError = `${model}: ${why}`;
    throw new Error(`logfare ${model}: ${why}`);
  }
  logfareStatus.lastOkAt = Date.now(); logfareStatus.lastModel = model; logfareStatus.lastError = '';
  return text;
}

// Prompt-writing chain used ONLY by the flashloop/sjinn script generators.
// A "logfare:<model>" model from the UI pins that Logfare model first, then
// logfare/auto, then gemma-4-26b, then the PaxSenix chain as last resort.
async function chatWithLogfareFallback(model, messages, maxTokens = 16000, temperature = 0.7) {
  if(String(model||'').startsWith('giz:'))return chatCompletion(model,messages,maxTokens,temperature);
  const raw = String(model || '');
  const isLogfare = raw.startsWith('logfare:');
  const pinnedRaw = isLogfare ? raw.slice('logfare:'.length) : '';
  // "logfare:auto" pins auto, whose real Logfare model id is "logfare/auto".
  const pinned = pinnedRaw === 'auto' ? 'logfare/auto' : pinnedRaw;
  const chain = [pinned, 'logfare/auto', 'gemma-4-26b'].filter((m, i, a) => m && a.indexOf(m) === i);
  let lastErr = null;
  for (const m of chain) {
    try { return await chatWithLogfare(m, messages, maxTokens, temperature); }
    catch (e) {
      lastErr = e;
      // A reasoning model can burn the whole budget thinking and return nothing:
      // retry the same model with a bigger budget before falling over.
      if (/token budget exhausted/i.test(e.message) && maxTokens < 32000) {
        const bigger = Math.min(32000, maxTokens * 3);
        logLine(`chatWithLogfareFallback: ${m} ran out of tokens at ${maxTokens} - retrying with ${bigger}`);
        try { return await chatWithLogfare(m, messages, bigger, temperature); }
        catch (e2) { lastErr = e2; logLine(`chatWithLogfareFallback: ${m} failed again (${e2.message}) - trying next`); }
      } else {
        logLine(`chatWithLogfareFallback: ${m} failed (${e.message}) - trying next`);
      }
    }
  }
  // All Logfare models failed — hand off to the regular PaxSenix chain.
  try {
    return await chatWithFallback(isLogfare ? 'gemini-2.5-pro' : raw, messages, maxTokens, temperature);
  } catch (e) {
    logfareStatus.lastError = lastErr ? lastErr.message : e.message;
    throw new Error(`Logfare+fallback LLMs unavailable — ${lastErr ? lastErr.message : ''}${e && e.message ? ' | PaxSenix: ' + e.message : ''}`);
  }
}

// ─── AquaDevs chat (https://api.aquadevs.com/v1/chat/completions) ───────────
// OpenAI-compatible, same base + key as the Aqua IMAGE models and the MIMO TTS
// engine, so an "aqua:<id>" pick costs no new configuration. Only invoked when the
// user explicitly selects an Aqua model (it is a third-party gateway).
async function chatWithAqua(model, messages, maxTokens = 16000, temperature = 0.7, options = {}) {
  if (!AQUA_API_KEY) {
    aquaStatus.lastError = 'no AquaDevs key (env AQUA_API_KEY on Vercel, or pipeline/aqua_apikey.txt locally)';
    throw new Error(aquaStatus.lastError);
  }
  const id = String(model).replace(/^aqua:/, '');
  let res = null, lastErr = null;
  for (let attempt = 1; attempt <= (options.timeoutMs ? 1 : 3); attempt++) {
    let challenge = false;
    try {
      res = await fetch(`${AQUA_API}/v1/chat/completions`, {
        method: 'POST',
        headers: aquaHeaders(),
        body: JSON.stringify({ model: id, messages, max_tokens: maxTokens, temperature }),
        signal: AbortSignal.timeout(options.timeoutMs || 250000)
      });
      // Cloudflare's managed challenge answers a datacenter IP with a 403 and an
      // HTML "Just a moment..." page instead of JSON. It is a TRANSIENT block, not
      // a bad key — so it earns the same retry treatment as a 429, with a longer
      // pause (Vercel's egress is consistently challenged; a bare fetch 403s).
      if (res.status === 403) {
        const peek = await res.clone().text().catch(() => '');
        challenge = /just a moment|cf-|cloudflare|<html/i.test(peek);
        if (challenge) logLine(`aqua ${id}: Cloudflare challenge (attempt ${attempt}) - backing off`);
      }
      // 429 / 5xx / challenge are worth a retry; other 4xx (bad model, no key) are terminal.
      if (!challenge && res.status !== 429 && res.status < 500) break;
      lastErr = new Error(`HTTP ${res.status}${challenge ? ' (Cloudflare challenge)' : ''}`);
      if (!challenge && res.status >= 500) { logLine(`aqua ${id}: upstream ${res.status} - failing over`); break; }
    } catch (e) { lastErr = e; }
    if (!options.timeoutMs && attempt < 3) {
      logLine(`aqua ${id}: ${lastErr && lastErr.message} - retry in ${attempt * 8}s`);
      await new Promise(r => setTimeout(r, attempt * 8000));
    }
  }
  if (!res) {
    aquaStatus.lastError = `${id}: ${lastErr ? lastErr.message : 'request failed'}`;
    throw new Error(`aqua ${id}: ${lastErr ? lastErr.message : 'request failed'}`);
  }
  const raw = await res.text();
  let j = null; try { j = JSON.parse(raw); } catch {}
  if (!res.ok || (j && j.error)) {
    // Keep a body snippet even when it is not JSON: an HTML Cloudflare page here
    // is the whole diagnosis, and a bare "HTTP 403" hides it.
    const msg = (j && j.error && (j.error.message || JSON.stringify(j.error)))
      || stripHtml(raw).slice(0, 200) || ('HTTP ' + res.status);
    aquaStatus.lastError = `${id}: ${msg}`;
    throw new Error(`aqua ${id}: ${msg}`);
  }
  const ch = (j && j.choices && j.choices[0]) || {};
  const m = ch.message || {};
  let text = Array.isArray(m.content)
    ? m.content.map(p => (typeof p === 'string' ? p : (p && p.text) || '')).join('')
    : String(m.content || '');
  // Reasoning models can spend the whole budget thinking; salvage a trailing
  // JSON object from the reasoning trace the same way the Logfare path does.
  if (!text.trim()) {
    const trace = String(m.reasoning_content || m.reasoning || '');
    const at = trace.lastIndexOf('{');
    if (at >= 0) text = trace.slice(at);
  }
  if (!text.trim()) {
    const why = ch.finish_reason === 'length' ? 'token budget exhausted before any answer (raise max_tokens)' : 'empty response';
    aquaStatus.lastError = `${id}: ${why}`;
    throw new Error(`aqua ${id}: ${why}`);
  }
  aquaStatus.lastOkAt = Date.now(); aquaStatus.lastModel = id; aquaStatus.lastError = '';
  return text;
}

// Pinned Aqua model first, then other Aqua models, then Logfare (the working
// backend when Cloudflare blocks Vercel's IP), then PaxSenix as last resort.
async function chatWithAquaFallback(model, messages, maxTokens = 16000, temperature = 0.7) {
  const pinned = String(model || '').replace(/^aqua:/, '');
  let lastErr = null;
  // Try all Aqua models first
  for (const m of [pinned, ...AQUA_CHAT_FALLBACKS].filter((x, i, a) => x && a.indexOf(x) === i)) {
    try { return await chatWithAqua('aqua:' + m, messages, maxTokens, temperature); }
    catch (e) {
      lastErr = e;
      if (/token budget exhausted/i.test(e.message) && maxTokens < 32000) {
        const bigger = Math.min(32000, maxTokens * 3);
        logLine(`chatWithAquaFallback: ${m} ran out of tokens at ${maxTokens} - retrying with ${bigger}`);
        try { return await chatWithAqua('aqua:' + m, messages, bigger, temperature); }
        catch (e2) { lastErr = e2; }
      } else {
        logLine(`chatWithAquaFallback: ${m} failed (${e.message})`);
      }
    }
  }
  // Aqua exhausted — try Logfare (not challenged, works on Vercel)
  logLine(`all Aqua models failed — falling back to Logfare`);
  try {
    return await chatWithLogfareFallback('logfare:auto', messages, maxTokens, temperature);
  } catch (logfareErr) {
    logLine(`Logfare fallback failed: ${logfareErr.message}`);
    aquaStatus.lastError = lastErr ? lastErr.message : logfareErr.message;
    throw new Error(`Aqua+Logfare LLMs unavailable — Aqua: ${lastErr ? lastErr.message : 'no attempts'} | Logfare: ${logfareErr.message}`);
  }
}

// ─── Logfare media: images + narration TTS ──────────────────────────────────
// Logfare's OpenAI-compatible gateway also serves image models and Deepgram
// Aura-2 TTS. Shapes verified live against logfare.ai/v1:
//   POST /images/generations  { model, prompt }               → { data:[{ b64_json }] } (JPEG)
//   POST /images/edits        multipart(model, prompt, image) → { data:[{ b64_json }] }
//   POST /audio/speech        { model:'aura-2-en', input }    → raw mp3 bytes
// Images ALWAYS come back 1024x1024 — size / ratio / aspect_ratio are ignored —
// so every render is centre-cropped to the requested ratio here with ffmpeg.
const LOGFARE_IMAGE_MODELS = ['flux-1-schnell', 'flux-2-dev', 'flux-2-klein-9b', 'sdxl-lightning', 'lucid-origin', 'phoenix-1.0', 'gpt-image-2', 'nano-banana-2'];
const LOGFARE_TTS_MODEL = 'aura-2-en';
// Deepgram Aura-2 speakers: luna (female) / orion (male) — both verified live.
const LOGFARE_TTS_VOICES = { female: 'luna', male: 'orion' };
// Deepgram Aura-2 speakers (aura-2-en) that answer on Logfare — verified live.
const LOGFARE_VOICES = [
  { id: 'luna', label: 'Luna — female (Aura-2)' },
  { id: 'aurora', label: 'Aurora — female (Aura-2)' },
  { id: 'thalia', label: 'Thalia — female (Aura-2)' },
  { id: 'selene', label: 'Selene — female (Aura-2)' },
  { id: 'helena', label: 'Helena — female (Aura-2)' },
  { id: 'andromeda', label: 'Andromeda — female (Aura-2)' },
  { id: 'minerva', label: 'Minerva — female (Aura-2)' },
  { id: 'orion', label: 'Orion — male (Aura-2)' },
  { id: 'apollo', label: 'Apollo — male (Aura-2)' },
  { id: 'arcas', label: 'Arcas — male (Aura-2)' },
  { id: 'atlas', label: 'Atlas — male (Aura-2)' },
  { id: 'hermes', label: 'Hermes — male (Aura-2)' },
  { id: 'jupiter', label: 'Jupiter — male (Aura-2)' },
  { id: 'perseus', label: 'Perseus — male (Aura-2)' }
];
function resolveLogfareVoice(voice) {
  const v = String(voice || '');
  if (LOGFARE_TTS_VOICES[v]) return LOGFARE_TTS_VOICES[v];
  return LOGFARE_VOICES.some(x => x.id === v) ? v : LOGFARE_TTS_VOICES.female;
}
function isLogfareImageModel(m) { return LOGFARE_IMAGE_MODELS.includes(String(m || '')); }
// The Flashloop/SJinn picker sends Logfare image models as "lfimg:<id>" because
// nano-banana-2 / gpt-image-2 exist on PaxSenix too.
const LOGFARE_IMG_PREFIX = 'lfimg:';
function isFlashloopLogfareImage(m) {
  const v = String(m || '');
  return v.startsWith(LOGFARE_IMG_PREFIX) && isLogfareImageModel(v.slice(LOGFARE_IMG_PREFIX.length));
}
// A Logfare render is ONE blocking POST that returns the finished bytes, so there
// is no task to poll. It is handed back to the (submit → wait → download) pipeline
// as an already-finished local file behind this prefix.
const LOGFARE_LOCAL_PREFIX = 'logfare-local:';
const isLogfareLocal = (u) => String(u || '').startsWith(LOGFARE_LOCAL_PREFIX);

// Centre-crop a rendered (always square) image to the requested aspect ratio.
function cropToRatio(inPath, ratio, outPath) {
  const [w, h] = String(ratio || '1:1').split(':').map(Number);
  const vf = (!w || !h || w === h) ? null : (w > h ? `crop=iw:iw*${h}/${w}` : `crop=ih*${w}/${h}:ih`);
  const args = ['-y', '-i', inPath, ...(vf ? ['-vf', vf] : []), outPath];
  return new Promise((resolve, reject) => {
    execFile(ffmpegBin(), args, { timeout: 60000 }, err => err ? reject(err) : resolve(outPath));
  });
}

// Render ONE image through Logfare → local PNG cropped to `ratio`. A `refBuf`
// switches to the images/edits (img2img) endpoint, which needs the reference
// image BYTES as multipart — Logfare hands back base64, never a URL.
function logfareImageError(j, httpStatus) {
  // Gateways can wrap the upstream {errors:[{code:3030,...}]} as a JSON
  // string in error.message. Keep it when deciding whether a retry is useful.
  const detail = String(j?.error?.message || (j?.error && JSON.stringify(j.error)) ||
    (j?.errors && JSON.stringify(j.errors)) || j?.message || `HTTP ${httpStatus}: no image returned`);
  const filtered = /"code"\s*:\s*3030\b|output has been flagged|content[_ -]?(?:filter|policy)|safety (?:filter|system)/i.test(detail);
  const err = new Error(filtered
    ? 'Logfare image generation was blocked by its content filter (3030). The response does not explain why. Review the full submitted prompt before retrying.'
    : detail.slice(0, 400));
  err.code = filtered ? 'IMAGE_CONTENT_FILTERED' : 'IMAGE_PROVIDER_ERROR';
  err.permanent = filtered || (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429);
  return err;
}

async function generateLogfareImage(model, prompt, ratio = '1:1', refBuf = null) {
  if (!isLogfareImageModel(model)) throw new Error('unknown Logfare image model: ' + model);
  if (!LOGFARE_API_KEY) throw new Error('no Logfare key (env LOGFARE_API_KEY or pipeline/logfare_apikey.txt)');
  const raw = path.join(storyPath('frames'), `lf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.jpg`);
  let b64 = '', lastError = null;
  for (let attempt = 1; attempt <= 2 && !b64; attempt++) {
    try {
      let res;
      if (refBuf) {
        const fd = new FormData();
        fd.append('model', model);
        fd.append('prompt', String(prompt || ''));
        fd.append('image', new Blob([refBuf], { type: 'image/png' }), 'ref.png');
        res = await fetch(`${LOGFARE_API}/images/edits`, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + LOGFARE_API_KEY },
          body: fd,
          signal: AbortSignal.timeout(240000)
        });
      } else {
        res = await fetch(`${LOGFARE_API}/images/generations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + LOGFARE_API_KEY },
          body: JSON.stringify({ model, prompt: String(prompt || '') }),
          signal: AbortSignal.timeout(240000)
        });
      }
      const j = await res.json().catch(() => ({}));
      if (!res.ok || j.success === false || j.error || j.errors?.length) throw logfareImageError(j, res.status);
      b64 = String((j && j.data && j.data[0] && j.data[0].b64_json) || '');
      // Some models (nano-banana-2) return a hosted URL instead of base64.
      const hostedUrl = String((j && j.data && j.data[0] && (j.data[0].url || j.data[0].image_url)) || '');
      if (!b64 && hostedUrl) {
        try {
          const ir = await fetch(hostedUrl, { signal: AbortSignal.timeout(120000) });
          if (ir.ok) b64 = Buffer.from(await ir.arrayBuffer()).toString('base64');
        } catch (e) { logLine('logfare image ' + model + ': url download failed ' + e.message); }
      }
      if (!res.ok || !b64) {
        lastError = logfareImageError(j, res.status);
        logLine(`logfare image ${model} attempt ${attempt}: ${lastError.message}`);
        b64 = '';
      }
    } catch (e) {
      if (e.permanent) throw e;
      lastError = e;
      logLine(`logfare image ${model} attempt ${attempt}: ${e.message}`);
    }
    if (!b64 && attempt < 2) await new Promise(r => setTimeout(r, 3000));
  }
  if (!b64) throw lastError || new Error(`logfare ${model}: no image returned`);
  await fsp.writeFile(raw, Buffer.from(b64, 'base64'));
  const out = raw.replace(/\.jpg$/, '.png');
  await cropToRatio(raw, ratio, out);
  try { fs.unlinkSync(raw); } catch {}
  logLine(`logfare image: ${model} ${refBuf ? 'i2i' : 't2i'} @ ${ratio} → ${path.basename(out)}`);
  return out;
}

// One narration chunk through Logfare (Deepgram Aura-2). English only — Aura-2-en
// is an English model, so non-English narration is refused and the caller falls
// through to the other engines. Returns true when the chunk file was written.
async function logfareTtsChunk(chunkPath, text, voice) {
  if (!LOGFARE_API_KEY) { logLine('logfare TTS: no Logfare key'); return false; }
  try {
    const res = await fetch(`${LOGFARE_API}/audio/speech`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + LOGFARE_API_KEY },
      body: JSON.stringify({
        model: LOGFARE_TTS_MODEL,
        input: String(text),
        voice: resolveLogfareVoice(voice),
        response_format: 'mp3'
      }),
      signal: AbortSignal.timeout(180000)
    });
    const ct = res.headers.get('content-type') || '';
    if (!res.ok || !/audio|octet-stream/i.test(ct)) {
      logLine(`logfare TTS failed: HTTP ${res.status} ${ct} ${(await res.text().catch(() => '')).slice(0, 160)}`);
      return false;
    }
    await fsp.writeFile(chunkPath, Buffer.from(await res.arrayBuffer()));
    return fs.existsSync(chunkPath);
  } catch (e) { logLine('logfare TTS error: ' + e.message); return false; }
}

async function chatWithFallback(model, messages, maxTokens = 16000, temperature = 0.7) {
  const chain = [model, 'gemini-2.5-pro', 'deepseek-v3.2'].filter((m, i, a) => m && a.indexOf(m) === i);
  let lastErr = null;
  for (const m of chain) {
    try {
      const raw = await chatCompletion(m, messages, maxTokens, temperature);
      if (raw && raw.trim()) return raw;
      lastErr = new Error(`empty response from ${m}`);
      logLine(`chatWithFallback: ${m} returned empty — trying next model`);
    } catch (e) { lastErr = e; logLine(`chatWithFallback: ${m} failed (${e.message}) — trying next model`); }
  }
  throw lastErr || new Error('all chat models failed');
}

// Gemini visual analysis for a trend. Actual MP4 frames are preferred; the
// cover image and caption metadata remain fallback inputs.
async function analyzeTrendVisual(coverUrl, trendDetails, characterDescription, logFn = inflLogLine, videoUrl = '') {
  if (!coverUrl && !videoUrl) return null;
  const media = [];
  let tempDir = '';
  if (videoUrl) {
    try {
      tempDir = path.join(storyPath('storyboard'), `.trend_${Date.now()}`);
      await fsp.mkdir(tempDir, { recursive: true });
      const videoPath = path.join(tempDir, 'source.mp4');
      const response = await fetch(videoUrl, { signal: AbortSignal.timeout(120000) });
      if (!response.ok) throw new Error(`video download HTTP ${response.status}`);
      const video = Buffer.from(await response.arrayBuffer());
      if (video.length > 40 * 1024 * 1024) throw new Error('video exceeds 40MB analysis limit');
      await fsp.writeFile(videoPath, video);
      await new Promise((resolve, reject) => {
        execFile(ffmpegBin(), ['-y', '-i', videoPath, '-vf', 'fps=1/2,scale=640:-2', '-frames:v', '3', '-q:v', '5', path.join(tempDir, 'frame_%02d.jpg')], { timeout: 120000 }, err => err ? reject(err) : resolve());
      });
      const frames = (await fsp.readdir(tempDir)).filter(name => /^frame_\d+\.jpg$/i.test(name)).sort().slice(0, 3);
      for (const name of frames) {
        const image = await fsp.readFile(path.join(tempDir, name));
        media.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image.toString('base64')}` } });
      }
      if (media.length) logFn(`Gemini: analyzing ${media.length} frames from the selected reel`);
    } catch (e) {
      logFn(`video frame analysis unavailable: ${e.message}`);
    }
  }
  if (!media.length && coverUrl) {
    media.push({ type: 'image_url', image_url: { url: coverUrl } });
    logFn('Gemini: analyzing selected reel cover');
  }
  if (!media.length) return null;
  const messages = [
    {
      role: 'system',
      content: `You are a short-form video creative director. Analyze the supplied TikTok or Instagram Reel cover image carefully. Identify the visible setting, subject action/pose, outfit silhouette, framing, camera angle, lighting, color palette, composition, and the likely video motion. Then adapt the format for the supplied AI influencer.

Return ONLY valid JSON:
{
  "visual_analysis": "brief factual analysis of the supplied cover image",
  "scene_prompt": "80-140 words. A photorealistic candid smartphone-frame recreation of the visual format for the supplied character. Include the character description verbatim. Do not name the original creator. Keep all content safe and fully clothed.",
  "animation_prompt": "one sentence describing believable 6-second camera and subject movement matching the visible format",
  "caption": "short original caption in a similar style, without copying the original caption verbatim"
}`
    },
    {
      role: 'user',
      content: [
        { type: 'text', text: `Trend metadata:\n${trendDetails}\n\nCharacter description:\n${characterDescription}` },
        ...media
      ]
    }
  ];

  try {
    // Only use models known to support image/vision input
    const models = ['gemini-2.5-pro', 'gemini-3.1-pro', 'gpt-5.5'];
    for (const model of models) {
      try {
        const content = await chatCompletion(model, messages, 4000);
        const start = content.indexOf('{');
        const end = content.lastIndexOf('}');
        if (start !== -1 && end > start) return parseJsonLenient(content.slice(start, end + 1));
      } catch (e) {
        logFn(`visual analysis (${model}) failed: ${e.message}`);
      }
    }
    return null;
  } finally {
    if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function parseJsonLenient(str) {
  // Strategy 1: direct parse
  try { return JSON.parse(str); } catch {}

  // Strategy 2: fix trailing commas + strip markdown fences
  let fixed = str.replace(/,\s*([\]}])/g, '$1').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  try { return JSON.parse(fixed); } catch {}

  // Strategy 3: aggressive truncation repair — iteratively drop incomplete trailing lines
  for (let pass = 0; pass < 5; pass++) {
    let repaired = fixed;

    // Drop incomplete trailing lines (lines that don't end with valid JSON tokens)
    for (let drop = 0; drop < 10; drop++) {
      const nl = repaired.lastIndexOf('\n');
      if (nl < 0) break;
      const tail = repaired.slice(nl + 1).trim();
      if (!tail || tail.endsWith('"') || tail.endsWith('}') || tail.endsWith(']') || tail.endsWith(',') || tail.endsWith(':')) break;
      repaired = repaired.slice(0, nl);
    }

    // Close any unclosed string (odd unescaped quote count)
    const quoteCount = (repaired.match(/(?<!\\)"/g) || []).length;
    if (quoteCount % 2 !== 0) repaired += '"';

    // Remove trailing comma or colon
    repaired = repaired.replace(/[,:]\s*$/, '');

    // Count unmatched braces/brackets
    let braces = 0, brackets = 0, inStr = false, escaped = false;
    for (let i = 0; i < repaired.length; i++) {
      const ch = repaired[i];
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { if (inStr) escaped = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === '{') braces++;
      else if (ch === '}') braces--;
      else if (ch === '[') brackets++;
      else if (ch === ']') brackets--;
    }
    if (brackets > 0) repaired += ']'.repeat(brackets);
    if (braces > 0) repaired += '}'.repeat(braces);

    try { return JSON.parse(repaired); } catch {}

    // Strategy 3b: find the last complete frame/character object and truncate there
    if (pass === 0) {
      const lastCompleteObj = repaired.lastIndexOf('},');
      if (lastCompleteObj > 0) {
        let candidate = repaired.slice(0, lastCompleteObj + 1);
        // Close any remaining open arrays/objects
        let b2 = 0, bk2 = 0, s2 = false, e2 = false;
        for (let i = 0; i < candidate.length; i++) {
          const ch = candidate[i];
          if (e2) { e2 = false; continue; }
          if (ch === '\\') { if (s2) e2 = true; continue; }
          if (ch === '"') { s2 = !s2; continue; }
          if (s2) continue;
          if (ch === '{') b2++;
          else if (ch === '}') b2--;
          else if (ch === '[') bk2++;
          else if (ch === ']') bk2--;
        }
        if (bk2 > 0) candidate += ']'.repeat(bk2);
        if (b2 > 0) candidate += '}'.repeat(b2);
        try { return JSON.parse(candidate); } catch {}
      }
    }

    // Strategy 3c: try finding last closing brace and truncate
    if (pass === 1) {
      const lastBrace = repaired.lastIndexOf('}');
      if (lastBrace > 0) {
        let candidate = repaired.slice(0, lastBrace + 1);
        let b3 = 0, bk3 = 0, s3 = false, e3 = false;
        for (let i = 0; i < candidate.length; i++) {
          const ch = candidate[i];
          if (e3) { e3 = false; continue; }
          if (ch === '\\') { if (s3) e3 = true; continue; }
          if (ch === '"') { s3 = !s3; continue; }
          if (s3) continue;
          if (ch === '{') b3++;
          else if (ch === '}') b3--;
          else if (ch === '[') bk3++;
          else if (ch === ']') bk3--;
        }
        if (bk3 > 0) candidate += ']'.repeat(bk3);
        if (b3 > 0) candidate += '}'.repeat(b3);
        try { return JSON.parse(candidate); } catch {}
      }
    }
  }

  throw new Error('JSON repair failed');
}

// ================================ STORYBOARD GENERATION ================================

function trySalvagePartialJson(text) {
  // Extract whatever complete character and frame objects we can find via regex
  const characters = [];
  const frames = [];

  // Find all complete character objects
  const charPattern = /\{\s*"id"\s*:\s*"([^"]+)"\s*,\s*"name"\s*:\s*"([^"]+)"\s*,\s*"age"\s*:\s*(\d+|null)\s*,\s*"description"\s*:\s*"((?:[^"\\]|\\.)*)"\s*(?:,\s*"reference_prompt"\s*:\s*"((?:[^"\\]|\\.)*)")?\s*\}/g;
  let m;
  while ((m = charPattern.exec(text)) !== null) {
    characters.push({ id: m[1], name: m[2], age: m[3] === 'null' ? null : Number(m[3]), description: m[4], reference_prompt: m[5] || '' });
  }

  // Find all complete frame objects (look for "frame": N pattern)
  const framePattern = /\{\s*"frame"\s*:\s*(\d+)[^}]*"image_prompt"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  while ((m = framePattern.exec(text)) !== null) {
    // Try to get the full object up to the closing brace
    const startIdx = m.index;
    let depth = 0, endIdx = startIdx;
    for (let i = startIdx; i < text.length; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') { depth--; if (depth === 0) { endIdx = i + 1; break; } }
    }
    const objStr = text.slice(startIdx, endIdx);
    try {
      const obj = parseJsonLenient(objStr);
      if (obj && obj.image_prompt) frames.push(obj);
    } catch {}
  }

  if (characters.length || frames.length) return { characters, frames };
  return null;
}

const CHARACTERS_PROMPT = `You are an elite AI Storyboard Director. Given a script, define ALL characters with hyper-detailed physical descriptions for AI image generation.

CHARACTER CONSISTENCY IS THE #1 PRIORITY. Each character description must include: face shape, skin tone, hair color/style/length, eye color, age, build, height, distinguishing features (scars/tattoos/jewelry), EXACT clothing from top to bottom, accessories.

OUTPUT FORMAT — a single JSON object:
{
  "characters": [
    {
      "id": "Character A",
      "name": "Elias",
      "age": 70,
      "description": "A 70-year-old man, tall and lean with a weathered gaunt face, deep wrinkles around his eyes and forehead, a thick bushy white beard that reaches his chest, short white hair swept back, piercing pale blue eyes with heavy brows, sun-darkened leathery skin with age spots on his cheeks, wearing a faded mustard-yellow hip-length oilskin coat with brass buttons and a high collar over a dark charcoal wool fisherman's sweater, dark brown corduroy trousers, heavy tan leather lace-up boots with steel toe caps, a worn leather belt with a brass buckle, no jewelry except a simple silver wedding band on his left ring finger, carrying a brass oil lantern with a glass chimney",
      "reference_prompt": "cinematic character portrait, waist-up 3/4 view, a 70-year-old man with a thick bushy white beard, weathered face with deep wrinkles, piercing pale blue eyes, sun-darkened leathery skin, wearing a faded mustard-yellow oilskin coat with brass buttons over a dark charcoal wool sweater, neutral grey studio background, soft directional key light from the left, 85mm portrait lens, shallow depth of field, 8K photorealistic, ultra detailed skin texture, professional studio lighting"
    }
  ]
}

RELIGIOUS AND MYTHOLOGICAL CHARACTER ACCURACY:
- When the script names a deity or sacred figure, preserve that figure's canonical Indian visual identity exactly. Do not turn a deity into a generic human, western fantasy character, animal mascot, or unrelated person.
- For Hanuman ji / Lord Hanuman: describe a divine vanara with a distinctly compassionate monkey face and muzzle, expressive devotional eyes, powerful body, long curved tail, traditional red or saffron dhoti, sacred thread, gold ornaments, and a respectful heroic presence. Follow explicit script details for age, form, complexion, crown and gada; otherwise use the familiar adult devotional depiction with reddish-orange fur. Never replace him with a normal human man or an ordinary monkey.
- Keep sacred identity details in both "description" and "reference_prompt"; the reference prompt must be a faithful visual anchor, not a generic portrait.

RULES:
- description: 100-200 words, hyper-detailed. Include face, hair, eyes, skin, build, clothing, accessories
- AUTHENTICITY & CLASS: Match the script's exact era, culture, tone, and social setting. Give each character distinctive, refined wardrobe fabrics, silhouettes, and grounded details (no anachronisms or generic stock-AI clichés).
- reference_prompt: a standalone portrait for identifying the character (waist-up, neutral background, relaxed pose). Describe the same face, hair, clothing and distinguishing features as description. Keep story events, confrontations, injuries, dialogue and scene action out of this portrait; those belong in frame prompts.
- id format: "Character A", "Character B", etc.`;

function buildFramesPrompt(frameCount, secPerFrame) {
  const minSpoken = Math.max(10, Math.round(secPerFrame * 2.0));
  const maxSpoken = Math.max(18, Math.round(secPerFrame * 2.6));
  return `You are an elite AI Cinematographer. Given a script and locked character descriptions, generate a production-ready storyboard (frames only).

The characters are ALREADY DEFINED. In every frame's "image_prompt" where a character appears, use a SHORT identity anchor: the character's name plus the most important face, skin/fur, hair, body, wardrobe, sacred identity, and accessory details. Do NOT paste the full biography verbatim. The frame prompt must remain concise because the image provider accepts at most 2048 characters.

OUTPUT FORMAT — a single JSON object:
{
  "frames": [
    {
      "frame": 1,
      "scene": 1,
      "timestamp": "00:00",
      "narration": "...",
      "dialogue": "",
      "summary": "one line",
      "shot_type": "Wide Establishing Shot",
      "camera_angle": "Low Angle",
      "lens": "24mm",
      "lighting": "...",
      "mood": "...",
      "location": "...",
      "characters_present": ["Character A"],
      "continuity_notes": "...",
      "image_prompt": "90-160 words and under 1500 characters. Include concise identity anchors for every character present, plus scene, action, lighting, composition, camera angle, and mood. Do NOT include biographies, repeated instructions, or style keywords like 'photorealistic', 'cinematic', or '8K' — the visual style is applied separately by the user.",
      "negative_prompt": "...",
      "animation_prompt": "vivid ${secPerFrame}-second motion brief: subject action, expression/atmosphere shift, and one smooth camera move",
      "sound_design": "...",
      "transition": "cut",
      "duration_sec": ${secPerFrame},
      "importance": "hero"
    }
  ]
}

RULES:
- Return EXACTLY ${frameCount} frames covering a cohesive, classy cinematic arc (strong opening hook, clear progression, escalating conflict/emotion, climax, resonant ending)
- Follow the SCRIPT's actual events, setting, tone, and characters in order. Stay 100% relevant to the user's premise and Creative Direction — do not invent unrelated episodes, substitute another deity, or repeat one beat just to fill frames. Keep narration and visible scene action aligned on the exact same moment.
- NARRATION & DIALOGUE: Write polished, evocative, spoken-word narration (never dry literal captions like "Then he walks in" or cheesy filler). Pace narration + dialogue naturally to fit ${secPerFrame}s (${minSpoken}–${maxSpoken} words total per frame so voiceover flows smoothly with room to breathe).
- VISUAL STORYTELLING: Vary shot scale deliberately across consecutive frames (wide establishing -> medium interaction -> intimate close-up -> dramatic payoff). Specify motivated lighting, foreground/background depth, and refined composition.
- Each frame will be a ${secPerFrame}-second video clip (image-to-video), so animation_prompt must describe ${secPerFrame}s of cohesive subject movement, environmental atmosphere, and one purposeful camera move that ends in a clean pose for seamless chaining.
- image_prompt: 90-160 words each and under 1500 characters. Include concise identity anchors, subject, action, lighting, composition, camera angle, lens, mood, and wardrobe
- CRITICAL: Preserve canonical deity/sacred-figure identity details exactly, but never paste full character biographies into frame prompts
- continuity_notes: specify ending pose, gaze direction, prop placement, and lighting state so the next frame continues seamlessly
- importance: low | medium | high | hero
- Estimate timestamps cumulatively (mm:ss) — each frame is ${secPerFrame}s
- duration_sec MUST be ${secPerFrame} for every frame`;
}

async function parseOrSalvage(content, label) {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start === -1 || end === -1) { logLine(`${label}: no JSON found`); return null; }
  try { return parseJsonLenient(content.slice(start, end + 1)); }
  catch (e) {
    logLine(`${label}: JSON repair failed — snippet: ${content.slice(start, start + 200).replace(/\n/g, '\\n')}`);
    const salvaged = trySalvagePartialJson(content.slice(start));
    if (salvaged) logLine(`${label}: salvaged partial JSON`);
    return salvaged;
  }
}

// Storyboard frame count = EXACTLY what the user's Target duration ÷ Clip duration
// asks for (1 min target with 30s Wan 3.0 clips → 2 frames → 2 rendered videos).
// The old hard minimum of 3 silently overrode small selections: a 60s/30s board
// rendered THREE 30-second clips — a 1:30 film instead of the requested 1:00.
function storyboardFrameCount(targetDuration, secPerFrame) {
  const total = Number(targetDuration) || 120;
  const per = Number(secPerFrame) || 6;
  return Math.max(1, Math.ceil(total / per));
}

// PaxSenix rejects image prompts above 2048 characters. Keep headroom for the
// consistency instruction appended by the img2img path and preserve complete
// words/sentences where possible.
function capProviderImagePrompt(prompt, maxChars = 1800) {
  const text = String(prompt || '').replace(/\s+/g, ' ').trim();
  if (text.length <= maxChars) return text;
  const clipped = text.slice(0, maxChars - 1);
  const boundary = Math.max(clipped.lastIndexOf('. '), clipped.lastIndexOf(', '), clipped.lastIndexOf(' '));
  return clipped.slice(0, boundary > 200 ? boundary : maxChars - 1).trim().replace(/[,:;.-]+$/, '') + '.';
}

const HANUMAN_IDENTITY = 'Lord Hanuman (Hanuman ji), a divine vanara with reddish-orange fur, a compassionate monkey face and muzzle, expressive devotional eyes, a powerful muscular human-like body, long curved tail, traditional saffron-red dhoti, sacred thread, gold ornaments and a small crown, dignified heroic presence';

function lockSacredCharacter(c, script = '') {
  const name = String(c.name || '').trim();
  const source = name.toLowerCase();
  if (!/\bhanuman\b|\bhanumān\b|\bbajrang\b|\banjaneya\b/.test(source)) return c;
  // Explicit variants (e.g. Bala Hanuman) need their script-defined anatomy,
  // age and accessories, rather than the default adult portrait.
  if (/\b(bala?|baby|child|young|panchamukhi|five[- ]faced)\b/i.test(`${name} ${script}`)) return c;
  const description = String(c.description || '').trim();
  const reference = String(c.reference_prompt || '').trim();
  return {
    ...c,
    description: description.includes('divine vanara') && description.includes('reddish-orange fur')
      ? description
      : HANUMAN_IDENTITY,
    reference_prompt: reference.includes('divine vanara') && reference.includes('reddish-orange fur')
      ? reference
      : `respectful devotional character portrait of ${HANUMAN_IDENTITY}, waist-up 3/4 view, neutral temple-toned background, soft warm directional light, detailed traditional Indian visual design`
  };
}

async function generateStoryboard(script, model, targetDuration = 120, look = '', language = DEFAULT_LANGUAGE, secPerFrame = 6, style = 'cinematic', options = {}) {
  const frameCount = storyboardFrameCount(targetDuration, secPerFrame);
  // Model chain — the selected model first, then reliable fallbacks. A single
  // model returning malformed JSON used to kill the whole storyboard phase
  // ("no valid characters JSON, next" → nothing next → "all models failed").
  // The fallbacks must be models that actually WORK on this account: gemini-2.5-pro
  // is paywalled on the free plan (model_requires_upgrade) and deepseek-v3.2
  // returns prose instead of JSON, so the old chain had no usable member and any
  // hiccup ended the run. These three were verified to return a parseable
  // {"frames":[...]} object, and all are fast enough for the per-call budget.
  const modelsToTry = [model, 'gemini-3.8-flash', 'deepseek-v4-flash', 'claude-haiku-5-5'].filter((m, i, a) => m && a.indexOf(m) === i);
  const isGizModel = String(model || '').startsWith('giz:');
  const activeModels = isGizModel ? [model] : modelsToTry;
  // Share the request budget across both phases. A fixed 155s reserve used
  // to skip ALL frame calls after a slow character response (>115s).
  const sbDeadline = IS_VERCEL ? Date.now() + 270000 : Infinity;
  const outOfTime = () => Date.now() > sbDeadline;
  const timeForOneMoreCall = () => Date.now() + 10000 < sbDeadline;
  const storyboardChat = (m, messages, tokens = 16384) => {
    const remaining = sbDeadline - Date.now();
    const perCallCap = String(m || '').startsWith('giz:') ? 180000 : 90000;
    const timeoutMs = IS_VERCEL ? Math.min(perCallCap, remaining - 5000) : 180000;
    if (timeoutMs < 5000) throw new Error('Storyboard request time budget exhausted');
    logLine(`storyboard: requesting ${m} (${Math.round(timeoutMs / 1000)}s call budget)`);
    return chatCompletion(m, messages, tokens, 0.7, { timeoutMs });
  };
  let lastStoryboardError = '';
  const lookBlock = look && look.trim()
    ? `\n\nDIRECTOR'S CREATIVE DIRECTION (MANDATORY — the entire film must match this look):\n${look.trim()}`
    : '';
  const langObj = LANGUAGES.find(l => l.id === language);
  const langName = langObj ? langObj.label : 'English';
  // The language directive goes into the SYSTEM prompts AND the user content —
  // a single trailing block after the script was routinely ignored, so the
  // narration came back in English even with Hindi selected.
  const langSystem = language !== 'en'
    ? `\n\nNARRATION LANGUAGE (MANDATORY — OVERRIDES THE SCRIPT'S OWN LANGUAGE): Write the "narration" and "dialogue" values of EVERY frame in ${langName}, transliterated into ROMAN/ENGLISH LETTERS ONLY (never the native script — Hindi must be "aur ek raat gayi", not "एक रात गई") because the text-to-speech system only reads Latin letters. Every other field (image_prompt, animation_prompt, summary...) stays in English.`
    : '';
  const langBlock = language !== 'en'
    ? `\n\nLANGUAGE: Write ALL narration and dialogue in ${langName}. IMPORTANT: Write the ${langName} text using ROMAN/ENGLISH LETTERS ONLY (transliterated romanized ${langName}), NOT the native script. For example, Hindi should be "aur ek raat gayi" not "एक रात गई". This is needed for the text-to-speech system. All other fields (image_prompt, animation_prompt, etc.) remain in English.`
    : '';
  // Style directive — the LLM shapes lighting/mood/image_prompt wording to the
  // selected visual style so it never bakes in a contradicting "photorealistic"
  // look when the user picked anime/ghibli/watercolor/etc.
  const styleObj = STYLES[style] || STYLES.cinematic;
  const styleSystem = style
    ? `\n\nVISUAL STYLE (MANDATORY): The entire film is rendered in "${styleObj.label}" style (${styleObj.prefix.trim().replace(/, $/, '')}). Write every image_prompt, reference_prompt, lighting and mood to MATCH this style. NEVER use wording that contradicts it — the selected medium overrides conflicting rendering instructions in the script. Preserve actions, identities and story facts. Use only this medium in references, images AND animation_prompt.`
    : '';

  logLine(`target: ${targetDuration}s → ${frameCount} frames × ${secPerFrame}s each${lookBlock ? ' — with creative direction' : ''}${langBlock ? ` — narration in ${langName}` : ''}`);

  // ---- PHASE 1: Generate characters ----
  logLine('phase 1: generating characters...');
  const workspaceChars = Array.isArray(options.workspaceCharacters) ? options.workspaceCharacters : [];
  const wsBlock = workspacePromptBlock(workspaceChars);
  const charMsgs = [
    { role: 'system', content: CHARACTERS_PROMPT + langSystem + styleSystem },
    { role: 'user', content: `SCRIPT:\n${script}${lookBlock}${langBlock}${wsBlock}\n\nReturn ONLY the JSON object with "characters" key. Nothing else.` }
  ];
  let characters = [], charModel = model;
  for (const m of activeModels) {
    if (job.cancelRequested) { logLine('storyboard cancelled by user'); return { characters: [], frames: [] }; }
    if (outOfTime() || !timeForOneMoreCall()) { logLine('storyboard: time budget exhausted during characters — aborting model chain'); break; }
    try {
      let rawContent = await storyboardChat(m, charMsgs);
      if (!rawContent) { lastStoryboardError = `${m}: empty response`; logLine(`${m}: empty response, next`); continue; }
      let parsed = await parseOrSalvage(rawContent, `characters (${m})`);
      let found = Array.isArray(parsed?.characters) ? parsed.characters : [];
      // One strict re-ask on the SAME model when the JSON is unusable — cheaper
      // than burning a fallback model and often fixes fence/prose wrapping.
      // Skipped on Vercel and Giz: the extra call doubles a failing model's time/allowance cost.
      if (!found.length && !IS_VERCEL && !isGizModel && !outOfTime()) {
        logLine(`${m}: characters JSON unusable — re-asking with strict JSON-only instruction`);
        const strictMsgs = [...charMsgs, { role: 'user', content: 'Your previous response was NOT valid JSON. Return ONLY the raw JSON object now — no markdown fences, no explanations, no text before or after. Start with { and end with }.' }];
        rawContent = await storyboardChat(m, strictMsgs);
        parsed = await parseOrSalvage(rawContent, `characters retry (${m})`);
        found = Array.isArray(parsed?.characters) ? parsed.characters : [];
      }
      if (found.length) { characters = found; charModel = m; break; }
      lastStoryboardError = `${m}: response contained no valid characters JSON`;
      logLine(`${m}: no valid characters JSON, next`);
    } catch (e) {
      lastStoryboardError = `${m}: ${e.message}`;
      logLine(`${m}: ${e.message}, next`);
      if (e.terminal || isGizModel) throw e;
    }
  }
  if (!characters.length) throw new Error(lastStoryboardError ? `Storyboard character generation failed; ${lastStoryboardError}` : 'all models failed for characters');

  characters = characters
    // Keep characters even when the model omitted `description` — synthesize one
    // from the other fields. Previously dropping them silently produced boards
    // with 0 characters, which then failed char-refs with a confusing 400.
    .map((c, i) => {
      const description = (typeof c.description === 'string' && c.description.trim())
        ? c.description.trim()
        : [c.name, c.age ? `${c.age} years old` : '', c.appearance, c.clothing, c.personality]
            .filter(Boolean).map(s => String(s).trim()).filter(Boolean).join(', ')
            || `${c.name || 'Character'} — a key figure in the story`;
      return lockSacredCharacter({
        id: c.id || `Character ${String.fromCharCode(65 + i)}`,
        name: c.name || `Character ${String.fromCharCode(65 + i)}`,
        age: c.age || null,
        workspace_id: c.workspace_id || undefined,
        description,
        reference_prompt: c.reference_prompt || `character portrait of ${description}, waist-up 3/4 view, neutral background, soft directional key light, 85mm portrait lens`
      }, script);
    });
  characters = mergeWorkspaceCharacters(characters, workspaceChars);
  if (!characters.length) throw new Error('all models failed for characters');
  logLine(`phase 1 done: ${characters.length} characters locked (model: ${charModel})`);
  await writeJson(storyPath('charsJson'), characters);

  // ---- PHASE 2: Generate frames ----
  logLine(`phase 2: generating ${frameCount} frames...`);
  lastStoryboardError = '';
  const charSummary = characters.map(c => `[${c.id}] ${c.name}: ${c.description}`).join('\n');
  const frameMsgs = [
    { role: 'system', content: buildFramesPrompt(frameCount, secPerFrame) + langSystem + styleSystem },
    { role: 'user', content: `SCRIPT:\n${script}${lookBlock}${langBlock}\n\nLOCKED CHARACTERS:\n${charSummary}\n\nReturn ONLY the JSON object with "frames" key. Generate exactly ${frameCount} frames. Nothing else.` }
  ];
  let frames = [], frameModel = model;
  for (const m of activeModels) {
    if (job.cancelRequested) { logLine('storyboard cancelled by user'); return { characters: [], frames: [] }; }
    if (outOfTime() || !timeForOneMoreCall()) { logLine('storyboard: time budget exhausted during frames — aborting model chain'); break; }
    try {
      let rawContent = await storyboardChat(m, frameMsgs);
      if (!rawContent) { lastStoryboardError = `${m}: empty response`; logLine(`${m}: empty response, next`); continue; }
      let parsed = await parseOrSalvage(rawContent, `frames (${m})`);
      let found = Array.isArray(parsed?.frames) ? parsed.frames : [];
      if (!found.length && Array.isArray(parsed)) found = parsed;
      // One strict re-ask on the SAME model when the JSON is unusable.
      // Skipped on Vercel and Giz — avoids doubling a failing model's time/allowance cost.
      if (!found.length && !IS_VERCEL && !isGizModel && !outOfTime()) {
        logLine(`${m}: frames JSON unusable — re-asking with strict JSON-only instruction`);
        const strictMsgs = [...frameMsgs, { role: 'user', content: 'Your previous response was NOT valid JSON. Return ONLY the raw JSON object now — no markdown fences, no explanations, no text before or after. Start with { and end with }.' }];
        rawContent = await storyboardChat(m, strictMsgs);
        parsed = await parseOrSalvage(rawContent, `frames retry (${m})`);
        found = Array.isArray(parsed?.frames) ? parsed.frames : [];
        if (!found.length && Array.isArray(parsed)) found = parsed;
      }
      found = found.filter(f => f.image_prompt || f.prompt);
      if (found.length) { frames = found; frameModel = m; break; }
      lastStoryboardError = `${m}: response contained no usable frame prompts`;
      logLine(`${m}: no valid frames JSON, next`);
    } catch (e) {
      lastStoryboardError = `${m}: ${e.message}`;
      logLine(`${m}: ${e.message}, next`);
      if (e.terminal || isGizModel) throw e;
    }
  }
  if (!frames.length) throw new Error(`Storyboard frame generation failed${!timeForOneMoreCall() ? ': request time budget exhausted' : ''}${lastStoryboardError ? `; ${lastStoryboardError}` : ''}`);

  frames = frames.map((f, i) => ({
    frame: i + 1, scene: f.scene || 1, timestamp: f.timestamp || '00:00',
    narration: f.narration || '', dialogue: f.dialogue || '', summary: f.summary || '',
    shot_type: f.shot_type || 'Medium Shot', camera_angle: f.camera_angle || 'Eye Level',
    lens: f.lens || '35mm', lighting: f.lighting || 'Natural', mood: f.mood || '',
    location: f.location || '', characters_present: f.characters_present || f.characters || [],
    continuity_notes: f.continuity_notes || '', image_prompt: capProviderImagePrompt(f.image_prompt || f.prompt || '', 1500),
    negative_prompt: f.negative_prompt || 'low quality, blurry, watermark, text, bad anatomy, distorted face',
    animation_prompt: f.animation_prompt || 'slow cinematic push-in',
    sound_design: f.sound_design || '', transition: f.transition || 'cut',
    duration_sec: f.duration_sec || secPerFrame, importance: f.importance || 'medium'
  })).filter(f => f.image_prompt);

  logLine(`phase 2 done: ${frames.length} frames (model: ${frameModel})`);
  // Some models (notably claude-haiku-5-5) silently return fewer frames than asked
  // for — 1 frame for a 2-frame target truncates the film to half its intended
  // runtime (a 1 min target with 30s Wan 3.0 clips MUST end up as 2 rendered
  // videos, never 1). Keep re-asking for the shortfall until the board has the
  // promised frameCount: first on the model that came up short, then across the
  // REST of the model chain — a short model usually repeats itself while the next
  // model fills the gap. One single re-ask was not enough (the same model often
  // answers short again) and on Vercel it was skipped entirely once the time
  // budget ran low, which is exactly how a 2-shot board ended up with 1 frame.
  const topupModels = isGizModel ? [] : [frameModel, ...modelsToTry].filter((m, i, a) => m && a.indexOf(m) === i);
  for (let attempt = 0; frames.length < frameCount && attempt < topupModels.length + (topupModels.length ? 1 : 0); attempt++) {
    if (outOfTime() || !timeForOneMoreCall()) {
      logLine(`phase 2 returned ${frames.length}/${frameCount} frames — no time/budget for a top-up re-ask`);
      break;
    }
    const missing = frameCount - frames.length;
    const topupModel = topupModels[attempt % topupModels.length];
    logLine(`phase 2 short by ${missing} frame(s) — re-asking ${topupModel} for the remainder`);
    try {
      const cont = [
        ...frameMsgs,
        { role: 'assistant', content: frames.length === 1 ? 'Here is the first frame.' : `Here are the first ${frames.length} frames.` },
        { role: 'user', content: `You returned only ${frames.length} of the ${frameCount} required frames. Continue the SAME story from exactly where it stopped and return ONLY a JSON object with a "frames" key containing the remaining ${missing} frame(s). Do not repeat the frames you already wrote. Each needs at least "image_prompt" and "summary".` }
      ];
      const extraRaw = await storyboardChat(topupModel, cont);
      const extraParsed = await parseOrSalvage(extraRaw, `frames topup (${topupModel})`).catch(() => null);
      let extra = Array.isArray(extraParsed?.frames) ? extraParsed.frames : [];
      if (!extra.length && Array.isArray(extraParsed)) extra = extraParsed;
      const shaped = extra.map((f, i) => ({
        frame: frames.length + i + 1, scene: f.scene || (frames.length + i + 1),
        timestamp: f.timestamp || '00:00', narration: f.narration || '', dialogue: f.dialogue || '',
        summary: f.summary || '', shot_type: f.shot_type || 'Medium Shot',
        camera_angle: f.camera_angle || 'Eye Level', lens: f.lens || '35mm',
        lighting: f.lighting || 'Natural', mood: f.mood || '', location: f.location || '',
        characters_present: f.characters_present || f.characters || [], continuity_notes: f.continuity_notes || '',
        image_prompt: capProviderImagePrompt(f.image_prompt || f.prompt || '', 1500),
        negative_prompt: f.negative_prompt || 'low quality, blurry, watermark, text, bad anatomy, distorted face',
        animation_prompt: f.animation_prompt || 'slow cinematic push-in', sound_design: f.sound_design || '',
        transition: f.transition || 'cut', duration_sec: f.duration_sec || secPerFrame,
        importance: f.importance || 'medium'
      })).filter(f => f.image_prompt).slice(0, missing); // never overshoot the requested count
      if (shaped.length) {
        frames = frames.concat(shaped);
        logLine(`phase 2 top-up added ${shaped.length} frame(s) — now ${frames.length}/${frameCount}`);
      } else {
        logLine(`phase 2 top-up returned nothing — still ${frames.length}/${frameCount} frames`);
      }
    } catch (e) { logLine(`phase 2 top-up failed: ${e.message} — still ${frames.length}/${frameCount} frames`); }
  }
  if (frames.length < frameCount) {
    logLine(`phase 2 keeping ${frames.length} frame(s) of ${frameCount} — models and top-ups exhausted`);
  }
  await writeJson(storyPath('framesJson'), frames);
  return { characters, frames };
}

// ================================ IMAGE GENERATION ================================

const hasLockedCameoRef = (c, onlyIds) => !(Array.isArray(onlyIds) && onlyIds.includes(c.id)) && !!c.locked_portrait && /^https?:\/\//i.test(c.reference_image_url || '');

async function generateCharRefs(characters, imageModel = 'seedream-5', style = 'cinematic', opts = {}) {
  const targets = Array.isArray(opts.only) ? characters.filter(c => opts.only.includes(c.id)) : characters;
  setPhase('char-refs', targets.length);
  logLine(`generating character reference images for ${targets.length} character(s) — model: ${imageModel} — style: ${STYLES[style]?.label || 'Cinematic'}`);
  
  const work = targets.filter(c => !fs.existsSync(charRefFile(c.id)) && !hasLockedCameoRef(c, opts.only));
  for (const c of targets.filter(c => fs.existsSync(charRefFile(c.id)) || hasLockedCameoRef(c, opts.only))) {
    if (hasLockedCameoRef(c, opts.only)) logLine(`${c.id} (${c.name}): reusing locked workspace cameo portrait`);
    job.done++; job.ok++;
  }
  if (work.length === 0) { logLine('all char refs exist, skipping'); job.phase = 'idle'; return; }

  // Enhance all prompts in parallel
  logLine(`enhancing ${work.length} ref prompts in parallel...`);
  const enhanced = await Promise.all(work.map(async (c) => {
    const styled = applyStyle(c.reference_prompt, style);
    const enh = await enhancePrompt(styled);
    return { c, prompt: enh };
  }));

  // Per-character PROMPT-REPAIR LADDER (mirrors renderFrameImage for frames).
  // Transient render failures use the repair ladder. A permanent provider
  // rejection stops here and asks for an edited reference prompt.
  // The per-task wait must fit INSIDE the request budget. waitTask defaults to a
  // 25-minute deadline, so a single stuck provider kept this promise alive far
  // past Vercel's 300s function kill — the client got no response at all and the
  // pipeline looked frozen. On Vercel each render is budgeted a slice of the
  // remaining time; locally there is no such ceiling so the long deadline stands.
  const budgetMs = IS_VERCEL ? 240000 : Infinity;
  const perTaskMin = IS_VERCEL ? Math.max(1, Math.floor(budgetMs / 60000)) : 25;
  const renderCharRef = async (c, prompt) => {
    const out = charRefFile(c.id);
    let lastFailure = null;
    const refAttempt = async (label, p, modelOverride) => {
      const mdl = modelOverride || imageModel;
      p = capProviderImagePrompt(applyStyle(p, style));
      const q = `${imageEndpoint(mdl)}?prompt=${encodeURIComponent(p)}&model=${encodeURIComponent(mdl)}&ratio=1:1`;
      const info = {};
      const task = await submitTask(q, logLine, info);
      if (info.error?.permanent || info.error?.terminal) { info.error.submittedPrompt = p; throw info.error; }
      if (!task) {
        lastFailure = { code: info.error?.code || 'REFERENCE_SUBMIT_FAILED', message: `${mdl} (${label}): ${info.error?.message || 'provider did not return an image task'}`, submitted_prompt: p, model: mdl, retryable: true };
        logLine(`${c.id}: ref SUBMIT FAILED — ${lastFailure.message}`); return false;
      }
      logLine(`${c.id}: submitted ref portrait (${label})`);
      const waitInfo = {};
      const url = await waitTask(task, perTaskMin, logLine, waitInfo);
      if (job.cancelRequested) return 'cancel';
      if (url && await download(url, out)) {
        c.reference_image_url = (IS_VERCEL || studioExecutionContext.getStore()) && isLogfareLocal(url) ? await uploadToImageHost(out, logLine) : url;
        delete c.reference_error;
        c.reference_style=style;
        c.reference_retries=Math.max(0,(info.modelscopeAttempts||1)-1);
        job.ok++;
        logLine(`${c.id}: REF DONE (${label})`);
        return true;
      }
      if (isFlamaImageModel(mdl)) throw Object.assign(new Error('Flama reference could not be saved. No render was resubmitted.'), { terminal: true });
      lastFailure = { code: 'REFERENCE_RENDER_FAILED', message: `${mdl} (${label}): ${url ? 'rendered image could not be downloaded' : (waitInfo.payload ? JSON.stringify(waitInfo.payload).slice(0, 400) : 'render task failed or timed out without an image')}`, submitted_prompt: p, model: mdl, retryable: true };
      logLine(`${c.id}: ref RENDER FAILED — ${lastFailure.message}`);
      return false;
    };
    // Content-filter recovery (e.g. Logfare's 3030 on a perfectly respectful
    // devotional portrait): retry the SAME visual identity with honorific and
    // religious wording stripped, then through PaxSenix nano-banana-pro — a
    // different provider with no such filter. The identity itself is never
    // altered: only the wording of one retry and, failing that, the provider.
    const filteredRecovery = async (e) => {
      const original = e.submittedPrompt || prompt;
      const secular = secularizeForImageFilter(original);
      if (secular && secular !== original) {
        try {
          const r = await refAttempt('content-filter secularized retry', secular);
          if (r === true) return true;
          if (r === 'cancel') return 'cancel';
        } catch (e2) { if (e2.code !== 'IMAGE_CONTENT_FILTERED') throw e2; }
      }
      if (imageModel !== 'nano-banana-pro') {
        try {
          const r = await refAttempt('content-filter cross-provider retry', original, 'nano-banana-pro');
          if (r === true) return true;
          if (r === 'cancel') return 'cancel';
        } catch (e2) { if (e2.code !== 'IMAGE_CONTENT_FILTERED') throw e2; }
      }
      return false;
    };
    try {
    // 1) enhanced prompt (original)
    let r = await refAttempt('enhanced', prompt);
    if (r === true) { job.done++; return; }
    if (r === 'cancel') return;
    // 2) sanitized prompt — strip risky wording locally, keep everything else
    const sanitized = sanitizeImagePrompt(prompt);
    if (sanitized !== prompt) {
      r = await refAttempt('sanitized prompt', sanitized);
      if (r === true) { job.done++; return; }
      if (r === 'cancel') return;
    }
    // 3) LLM rewrite of the same portrait (local only — the extra call + poll can
    // blow Vercel's 300s function budget; the cheap local variants still run)
    if (!IS_VERCEL && !job.cancelRequested) {
      const repaired = await repairImagePrompt(c.id, prompt, imageModel);
      if (repaired && repaired !== prompt && repaired !== sanitized) {
        r = await refAttempt('LLM-repaired prompt', repaired);
        if (r === true) { job.done++; return; }
        if (r === 'cancel') return;
      }
    }
    // 4) essentials-only portrait — a clean character portrait beats no anchor
    const essentials = `character portrait of ${c.description || c.name || c.id}, waist-up 3/4 view, neutral background, soft directional key light, 85mm portrait lens`;
    r = await refAttempt('essentials fallback', essentials);
    if (r === 'cancel') return;
    if (r !== true) {
      c.reference_error = lastFailure || { code: 'REFERENCE_RENDER_FAILED', message: 'Character reference render failed after all attempts.', retryable: true };
      job.failed.push(c.id); logLine(`${c.id}: REF FAILED — all render attempts failed`);
    }
    job.done++;
    } catch (e) {
      // A provider content filter is not a reason to abandon the character —
      // recover first, and only surface the rejection when every path is blocked.
      if (e.code === 'IMAGE_CONTENT_FILTERED' && !job.cancelRequested) {
        logLine(`${c.id}: ${imageModel} content-filtered this portrait — recovering`);
        const fr = await filteredRecovery(e);
        if (fr === true) { job.done++; return; }
        if (fr === 'cancel') return;
      }
      throw e;
    }
  };

  // All characters render in parallel — the ladder runs submit→wait→retry inside
  // each character's own task, so one flagged prompt never blocks the others.
  logLine(`rendering ${enhanced.length} ref portraits in parallel (prompt-repair ladder active)...`);
  await Promise.all(enhanced.map(async ({ c, prompt }) => {
    if (job.cancelRequested) return;
    try { await renderCharRef(c, prompt); }
    catch (e) {
      c.reference_error = { code: e.code || 'IMAGE_PROVIDER_ERROR', message: e.message, retryable: !e.permanent,
        submitted_prompt: e.submittedPrompt || prompt, model: imageModel };
      job.failed.push(c.id); job.done++;
      logLine(`${c.id}: REF FAILED — ${e.message}`);
    }
  }));

  await writeJson(storyPath('charsJson'), characters);
  logLine(`char-refs finished: ${job.ok} ok, ${job.failed.length} failed`);
  job.phase = 'idle';
}

// Local, zero-cost prompt sanitizer for failed image renders: strips risky
// wording (violence/gore/weapons) without an LLM call so a rejected frame can be
// retried immediately with the same scene.
const IMAGE_RISKY_WORDS = /\b(kill|kills|killed|killing|blood|blooded|bloody|bleeding|gore|gory|brutal|brutally|stab|stabs|stabbed|sword|swords|dagger|blade|weapon|weapons|gun|guns|rifle|pistol|arrow|arrows|pierc\w*|corpse|corpses|dead|death|dying|murder|murdered|slaughter|strangl\w*|choke|chokes|choking|sever\w*|disembowel\w*|behead\w*|tortur\w*|wound(ed)?|injur\w*|mutilat\w*|nude|naked|nudity)\b/gi;
function sanitizeImagePrompt(prompt) {
  if (!prompt) return prompt;
  return String(prompt)
    .replace(IMAGE_RISKY_WORDS, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Content filters can reject honorific/religious WORDING ("Lord", "divine",
// "devotional", "sacred", "temple", the "ji" suffix) even when the portrait it
// describes is entirely respectful. Strip ONLY that wording for one retry —
// names and every physical detail (face, fur, wardrobe, ornaments) stay, so the
// rendered identity is unchanged.
const IMAGE_FILTER_RELIGIOUS_WORDS = /\b(lord|lady|shri|shree|bhagwan|bhagavan|god|gods|goddess|deity|deities|divine|devotion|devotional|sacred|holy|blessed|temple|worship|worshipped|revered|religious|spiritual)\b/gi;
function secularizeForImageFilter(prompt) {
  if (!prompt) return prompt;
  return String(prompt)
    .replace(/\b([A-Za-z]+)\s+ji\b/g, '$1') // honorific suffix: "Hanuman ji" → "Hanuman"
    .replace(IMAGE_FILTER_RELIGIOUS_WORDS, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
    .trim();
}

// Rewrite a rejected IMAGE prompt so the SAME frame still renders: keep subject,
// composition, characters and style, but rephrase risky wording. Mirrors
// repairVideoPrompt for the image pipeline.
async function repairImagePrompt(frameNum, prompt, imageModel) {
  try {
    const system = `You are an expert AI-image prompt repair specialist. Rewrite the user's prompt for a ${imageModel} text-to-image generation so the exact same scene is still depicted, but in language that content filters never reject. Rules:
- Keep the subject, characters, poses, setting, composition, lighting, and style.
- Replace violence, gore, weapons, blood, injury detail, and suggestive wording with safe dramatic equivalents (tension, confrontation, implied off-screen events).
- Never use words like: kill, blood, sword, weapon, stab, wound, corpse, dead, death, gore, brutal.
- Output ONLY the rewritten prompt. No explanations, no markdown.`;
    const raw = await chatCompletion('gemini-2.5-pro', [
      { role: 'system', content: system },
      { role: 'user', content: `Original prompt:\n${prompt}` }
    ], 4000);
    const cleaned = String(raw || '').trim();
    if (cleaned.length < 20 || cleaned.length > 2000) return null;
    logLine(`frame ${frameNum}: image prompt repaired via LLM (${cleaned.length} chars)`);
    return cleaned;
  } catch (e) { logLine(`frame ${frameNum}: image prompt repair failed: ${e.message}`); return null; }
}

async function generateImages(frames, imageModel, ratio, style, consistency = true, characters = []) {
  const styleLabel = STYLES[style]?.label || 'Cinematic';
  setPhase('images', frames.length);
  const refById = new Map((characters || []).filter(c => c.locked_portrait || !c.reference_style || c.reference_style === style).map(c => [c.id, c.reference_image_url]).filter(([, u]) => !!u));
  const useRefs = consistency && refById.size > 0;
  logLine(`image phase: ${frames.length} frame(s) — ${imageModel} @ ${ratio} — style: ${styleLabel} — character lock: ${useRefs ? 'ON' : 'off'}`);
  
  const work = frames.filter(f => !fs.existsSync(frameFile(f.frame)));
  for (const f of frames.filter(f => fs.existsSync(frameFile(f.frame)))) { job.done++; job.ok++; }
  if (work.length === 0) { logLine('all images exist, skipping'); job.phase = 'idle'; return; }

  // Enhance all prompts in parallel
  logLine(`enhancing ${work.length} prompts in parallel...`);
  const enhanced = await Promise.all(work.map(async (f) => {
    const styled = capProviderImagePrompt(applyStyle(f.image_prompt, style));
    const enh = capProviderImagePrompt(await enhancePrompt(styled));
    logLine(`frame ${f.frame}: image prompt ${enh.length} chars (provider cap 2048)`);
    return { f, prompt: enh };
  }));

  // renderFrameImage: render ONE frame image through a PROMPT-REPAIR RETRY LADDER
  // so a failed frame never stays blank: (1) original prompt, (2) sanitized prompt
  // (risky words stripped), (3) LLM rewrite of the scene, (4) stripped-down
  // essentials-only prompt. Character-consistency refs are kept when possible and
  // dropped as a last resort (a face that matches the movie beats no frame at all).
  const renderFrameImage = async (f, prompt) => {
    delete f.image_error;
    // On Vercel the whole board's images render inside ONE 300s invocation, so the
    // retry ladder is time-capped (~150s per frame) — past that, jump straight to
    // the essentials fallback instead of burning the function budget.
    const ladderStart = Date.now();
    const outOfBudget = () => IS_VERCEL && (Date.now() - ladderStart > 150000);
    // Every failed attempt records its provider reason here so the final
    // "all attempts" error can say WHAT failed, not just that something did.
    const attemptFailures = [];
    const refsFor = () => (f.characters_present || []).map(id => refById.get(id)).filter(Boolean).slice(0, isModelscopeImageModel(imageModel) ? 10 : 3);
    const imgAttempt = async (label, p, useRef, modelOverride) => {
      const mdl = modelOverride || imageModel;
      p = capProviderImagePrompt(applyStyle(p, style));
      let task = null;
      const info = {};
      if (useRef) {
        const refs = refsFor();
        if (refs.length) {
          const anchorPrompt = capProviderImagePrompt(`${p} — IMPORTANT: keep the exact same faces, hair, skin tone and wardrobe as the reference portrait(s). Do not change character identity.`, 1950);
          task = await submitImg2ImgTask(anchorPrompt, refs, mdl, ratio, info);
          if (info.error?.permanent || info.error?.terminal) { info.error.submittedPrompt = p; throw info.error; }
        }
      }
      if (!task) {
        const q = `${imageEndpoint(mdl)}?prompt=${encodeURIComponent(p)}&model=${encodeURIComponent(mdl)}&ratio=${encodeURIComponent(ratio)}`;
        task = await submitTask(q, logLine, info);
        if (info.error?.permanent || info.error?.terminal) { info.error.submittedPrompt = p; throw info.error; }
      }
      if (!task) {
        const why = info.error ? `${mdl}: ${info.error.message}` : `${mdl}: submit failed`;
        attemptFailures.push(`[${label}] ${why}`);
        logLine(`frame ${f.frame}: image SUBMIT FAILED (${label}) — ${why}`);
        return false;
      }
      logLine(`frame ${f.frame}: image submitted (${label}${useRef && refsFor().length ? ', img2img anchored' : ', t2i'})`);
      // Budgeted wait: the default 25-minute deadline outlives Vercel's 300s
      // function kill, so one slow provider froze this whole request with no
      // response. Cap it to the remaining budget on Vercel.
      const url = await waitTask(task, IS_VERCEL ? 4 : 25);
      if (job.cancelRequested) return 'cancel';
      if (url && await download(url, frameFile(f.frame))) {
        // Logfare returns a local marker, which cannot survive a Vercel cold
        // start. Publish the still and send it back to the browser for handoff.
        let storedUrl = url;
        if ((IS_VERCEL || studioExecutionContext.getStore()) && isLogfareLocal(url)) storedUrl = await uploadToImageHost(frameFile(f.frame), logLine);
        f.generated_image_url = storedUrl; f.image_style=style;
        f.image_retries=Math.max(0,(info.modelscopeAttempts||1)-1);
        delete f.image_error;
        urlMap.set(f.frame, storedUrl);
        job.ok++;
        logLine(`frame ${f.frame}: IMAGE DONE (${label})`);
        return true;
      }
      if (isFlamaImageModel(mdl)) throw Object.assign(new Error('Flama image could not be saved. No render was resubmitted.'), { terminal: true });
      attemptFailures.push(`[${label}] ${mdl}: ${url ? 'download of the rendered image failed' : 'render task produced no image'}`);
      logLine(`frame ${f.frame}: image RENDER FAILED (${label}) — repairing prompt and retrying`);
      return false;
    };

    const usedRefs = useRefs;
    try {
    // 1) original prompt (img2img when consistency refs exist)
    let r = await imgAttempt('original', prompt, usedRefs);
    if (r === true) return true; if (r === 'cancel') return false;
    // 2) sanitized prompt — strip risky wording locally, keep everything else
    const sanitized = sanitizeImagePrompt(prompt);
    if (!outOfBudget() && sanitized !== prompt) {
      r = await imgAttempt('sanitized prompt', sanitized, usedRefs);
      if (r === true) return true; if (r === 'cancel') return false;
    }
    // 3) LLM rewrite of the same scene (local only — extra LLM call + poll can
    // blow Vercel's 300s function budget; the cheap local variants still run)
    if (!IS_VERCEL && !job.cancelRequested && !outOfBudget()) {
      const repaired = await repairImagePrompt(f.frame, prompt, imageModel);
      if (repaired && repaired !== prompt) {
        r = await imgAttempt('LLM-repaired prompt', repaired, usedRefs);
        if (r === true) return true; if (r === 'cancel') return false;
      }
    }
    // 4) last resort: essentials-only prompt without character refs — a plain
    // on-model frame beats a blank hole in the final film
    const essentials = `scene depicting ${f.summary || 'the scene'}${(f.characters_present || []).length ? `, featuring ${f.characters_present.join(' and ')}` : ''}, dramatic lighting, ${ratio}`;
    r = await imgAttempt('essentials fallback', essentials, false);
    if (r !== true && r !== 'cancel') {
      // Carry the LAST provider reason into the reported error — a bare "all
      // attempts failed" hides whether it was the submit, the render or the
      // download, and on which model.
      const last = attemptFailures.length ? ` — last failure: ${attemptFailures[attemptFailures.length - 1]}` : '';
      f.image_error ||= { code: 'IMAGE_RENDER_FAILED', message: 'Image render failed after all attempts' + last, retryable: true };
    }
    return r === true;
    } catch (e) {
      // Same recovery as character references: a filter rejection (e.g. Logfare
      // 3030 on devotional wording) is retried with secularized wording and then
      // through PaxSenix nano-banana-pro before the frame is reported failed.
      if (e.code === 'IMAGE_CONTENT_FILTERED' && !job.cancelRequested && !outOfBudget()) {
        logLine(`frame ${f.frame}: ${imageModel} content-filtered this prompt — recovering`);
        const original = e.submittedPrompt || prompt;
        const secular = secularizeForImageFilter(original);
        if (secular && secular !== original) {
          try {
            const r = await imgAttempt('content-filter secularized retry', secular, usedRefs);
            if (r === true) return true;
            if (r === 'cancel') return false;
          } catch (e2) { if (e2.code !== 'IMAGE_CONTENT_FILTERED') throw e2; }
        }
        if (imageModel !== 'nano-banana-pro' && !outOfBudget()) {
          try {
            const r = await imgAttempt('content-filter cross-provider retry', original, usedRefs, 'nano-banana-pro');
            if (r === true) return true;
            if (r === 'cancel') return false;
          } catch (e2) { if (e2.code !== 'IMAGE_CONTENT_FILTERED') throw e2; }
        }
      }
      throw e;
    }
  };

  // Submit + wait per frame (the ladder runs submit→wait→retry sequentially
  // inside each frame; frames themselves render in parallel).
  logLine(`rendering ${enhanced.length} frame images (prompt-repair ladder active)...`);
  const urlMap = new Map();
  // Hard ceiling for the whole phase. Every rung below is individually budgeted,
  // but a board of slow frames can still add up past Vercel's 300s kill, and a
  // killed invocation returns NOTHING to the client. Stopping here guarantees a
  // response listing the frames that did land, which /api/images reports as
  // `failed` so the client can retry just those.
  const phaseDeadline = Date.now() + (IS_VERCEL ? 240000 : Infinity);
  await Promise.all(enhanced.map(async ({ f, prompt }) => {
    if (job.cancelRequested) return;
    if (Date.now() > phaseDeadline) { logLine(`frame ${f.frame}: image phase out of budget — skipping`); job.failed.push(f.frame); job.done++; return; }
    let ok = false;
    try { ok = await renderFrameImage(f, prompt); }
    catch (e) {
      f.image_error = { code: e.code || 'IMAGE_PROVIDER_ERROR', message: e.message, retryable: !e.permanent };
      logLine(`frame ${f.frame}: IMAGE FAILED — ${e.message}`);
    }
    if (!ok && !job.cancelRequested) {
      f.image_error ||= { code: 'IMAGE_RENDER_FAILED', message: 'Image render failed after all attempts.', retryable: true };
      job.failed.push(f.frame);
      logLine(`frame ${f.frame}: IMAGE FAILED (${f.image_error.code})`);
    }
    job.done++;
  }));

  // Save image URLs to frames.json
  if (urlMap.size > 0 || frames.some(f => f.image_error)) {
    const allFrames = await readJson(storyPath('framesJson')) || frames;
    for (const af of allFrames) {
      if (urlMap.has(af.frame)) { af.generated_image_url = urlMap.get(af.frame); delete af.image_error; }
      const result = frames.find(f => f.frame === af.frame);
      if (result?.image_error) af.image_error = result.image_error;
    }
    await writeJson(storyPath('framesJson'), allFrames);
  }
  logLine(`images finished: ${job.ok} ok, ${job.failed.length} failed`);
  job.phase = 'idle';
}

// ================================ VIDEO GENERATION (Grok / Veo 3.1 / Omni Flash) ================================
// Seamless scene chaining: when enabled, each scene's video is rendered from the
// LAST FRAME of the previous scene's video (extracted via ffmpeg, re-hosted to a
// public URL), so scene N starts exactly where scene N-1 ended — true story flow.
// Requires sequential rendering, so the toggle trades speed for continuity.

function chainRefFile(n) { return path.join(storyPath('frames'), `chain_${String(n).padStart(2, '0')}.png`); }

// omni-flash's PaxSenix i2v asset pipeline REJECTS PNG files (fails with "Uploaded
// asset ... not ready within 120000ms, last status errored") but accepts JPG —
// verified live with the same image: .png → fail, .jpg → done. So for omni-flash we
// re-encode local frame/chain PNGs to JPG before hosting. veo-3.1 and grok-video
// accept PNG (verified), so they keep the fast path.
async function uploadVideoImage(pngPath, videoModel, logFn = logLine) {
  if (videoModel === 'omni-flash') {
    try {
      const jpgPath = pngPath.replace(/\.png$/i, '.jpg');
      await new Promise((resolve, reject) => {
        execFile(ffmpegBin(), ['-y', '-i', pngPath, '-q:v', '2', jpgPath], { timeout: 60000 }, err => err ? reject(err) : resolve());
      });
      logFn(`PNG→JPG re-encoded for omni-flash i2v: ${path.basename(jpgPath)}`);
      return await uploadToImageHost(jpgPath, logFn);
    } catch (e) { logFn(`PNG→JPG re-encode failed (${e.message}) — uploading PNG as-is`); }
  }
  return await uploadToImageHost(pngPath, logFn);
}

// Extract the last settled frame of a rendered clip into a PNG (chain anchor).
// -sseof seeks 0.15s before the end — generated clips usually hold the final pose
// there instead of freezing black on the exact last frame.
function extractLastFrame(videoPath, outPng) {
  return new Promise((resolve, reject) => {
    execFile(ffmpegBin(), ['-y', '-sseof', '-0.15', '-i', videoPath, '-frames:v', '1', '-q:v', '2', outPng],
      { timeout: 60000 }, err => err ? reject(err) : resolve());
  });
}

// Match Storyboard's final cut (24 fps, trimmed to the planned duration).
async function extractStoryboardCutFrame(videoPath,outPng,duration){
  const actual=await probeDuration(videoPath);
  if(!(actual>0))throw Error('Could not determine the saved scene duration.');
  const cut=Math.min(actual,Number(duration)||actual);
  const seek=Math.max(0,cut-0.5);
  const filter=`fps=24,trim=duration=${cut-seek},reverse`;
  await new Promise((resolve,reject)=>execFile(ffmpegBin(),['-y','-ss',String(seek),'-i',videoPath,'-an','-vf',filter,'-frames:v','1',outPng],{timeout:studioTimeout(60000)},err=>err?reject(err):resolve()));
  if(!fs.existsSync(outPng))throw Error('The saved scene has no frame at its cut point.');
}

async function recoverStoryboardAnchor(worker,clipUrl,duration,model){
  if(!/^https:\/\//i.test(clipUrl))throw Error('Previous clip has no saved HTTPS URL.');
  await Promise.all([worker.videoDir,worker.framesDir].map(dir=>fsp.mkdir(dir,{recursive:true})));
  const clip=path.join(worker.videoDir,'previous.mp4'),png=path.join(worker.framesDir,'previous.png');
  const res=await fetch(clipUrl,{signal:AbortSignal.timeout(studioTimeout(30000))});
  if(!res.ok||!res.body)throw Error('Previous clip could not be downloaded.');
  await require('node:stream/promises').pipeline(Readable.fromWeb(res.body),fs.createWriteStream(clip));
  await extractStoryboardCutFrame(clip,png,duration);
  const anchor=await hostStudioCutFrame(png,model);
  if(!/^https:\/\//i.test(anchor))throw Error('Previous frame could not be hosted.');
  return anchor;
}

async function hostWorkerJpeg(jpeg){
  if(IS_VERCEL){
    try{return await trey6Frames.publish(await fsp.readFile(jpeg),{timeout:studioTimeout(10000)});}
    catch(e){logLine(`Private opening-frame delivery unavailable (${e.message}); trying studio frame storage.`);}
    return studioFrames.save(await fsp.readFile(jpeg));
  }
  return uploadToImageHost(jpeg,logLine,studioTimeout(15000));
}

// Public URL of a previous scene's final frame (seamless-chain anchor). Re-uploads
// the local chain PNG when present (fresh, always-accessible URL), else reuses the
// URL stored on the frame from a previous run.
async function hostStudioCutFrame(png,model){
  if(!IS_VERCEL)return uploadVideoImage(png,model);
  const jpeg=png+'.jpg';
  await new Promise((resolve,reject)=>execFile(ffmpegBin(),['-y','-i',png,'-frames:v','1','-q:v','2',jpeg],{timeout:studioTimeout(30000)},err=>err?reject(err):resolve()));
  return studioFrames.save(await fsp.readFile(jpeg));
}

async function chainRefFor(prevFrame, videoModel = null) {
  if (!prevFrame) return null;
  const localPng = chainRefFile(prevFrame.frame);
  try {
    if (fs.existsSync(localPng)) return await uploadVideoImage(localPng, videoModel, logLine);
  } catch (e) { logLine(`chain ref upload (frame ${prevFrame.frame}) failed: ${e.message}`); }
  // No local chain PNG (Vercel cold instance): if omni-flash and the persisted anchor
  // is a PNG from a previous veo-3.1 run, convert it remotely so it doesn't hit the
  // asset-pipeline rejection.
  if (videoModel === 'omni-flash' && prevFrame.chain_image_url && /\.png($|\?)/i.test(prevFrame.chain_image_url)) {
    const fresh = await omniFlashJpgFromRemote({ frame: prevFrame.frame, generated_image_url: prevFrame.chain_image_url }, logLine);
    if (fresh) return fresh;
  }
  return prevFrame.chain_image_url || null;
}

async function persistChainImage(frame) {
  const allFrames = (await readJson(storyPath('framesJson'))) || [];
  const af = allFrames.find(x => x.frame === frame.frame);
  if (af) af.chain_image_url = frame.chain_image_url; else allFrames.push(frame);
  await writeJson(storyPath('framesJson'), allFrames);
}

// Resolve a fresh, reachable public image URL for image-to-video. PaxSenix video
// tasks download the supplied image URL as an internal asset — a dead, expired
// (tmpfiles.paxsenix.org links rotate) or slow URL makes the task fail with
// "Uploaded asset ... not ready within 120000ms". When the stored URL is missing
// or unreachable, re-host the local frame PNG for a fresh URL.
//
// Uses a lenient reachability check (any 2xx) instead of isAccessibleImageUrl's
// strict image/* content-type requirement — some hosts (e.g. tmpfiles) serve
// octet-stream, and a needless re-upload on every run would slow the pipeline.
async function urlReachable(url) {
  if (!/^https?:\/\//i.test(url || '')) return false;
  try {
    const res = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(20000) });
    if (!res.ok) return false;
    await res.body?.cancel().catch(() => {});
    return true;
  } catch { return false; }
}

async function resolveVideoImage(f, videoModel = null, logFn = logLine) {
  // omni-flash's i2v asset pipeline rejects PNG uploads but accepts JPG. When the
  // selected model is omni-flash, ALWAYS re-encode the local frame PNG to JPG and
  // use that URL — even a live stored PNG URL would fail the asset pipeline.
  if (videoModel === 'omni-flash') {
    const localPng = frameFile(f.frame);
    if (fs.existsSync(localPng)) {
      try {
        const fresh = await uploadVideoImage(localPng, 'omni-flash', logFn);
        if (fresh) {
          f.generated_image_url = fresh;
          logFn(`frame ${f.frame}: omni-flash i2v image (PNG→JPG) → ${fresh.slice(0, 90)}`);
          return fresh;
        }
      } catch (e) { logFn(`frame ${f.frame}: omni-flash i2v image re-host failed: ${e.message}`); }
    }
    // No local PNG (Vercel cold instance where /tmp was wiped): download the stored
    // image, PNG→JPG, re-host — otherwise the stored PNG URL would fail the pipeline.
    if (f.generated_image_url && /\.png($|\?)/i.test(f.generated_image_url)) {
      const remote = await omniFlashJpgFromRemote(f, logFn);
      if (remote) {
        f.generated_image_url = remote;
        return remote;
      }
      logFn(`frame ${f.frame}: omni-flash i2v — no local PNG to re-encode; stored URL may fail the asset pipeline`);
    }
    // Stored URL already a .jpg (from a previous omni-flash run)? Use it via the generic path below.
  }
  if (f.generated_image_url && await urlReachable(f.generated_image_url)) return f.generated_image_url;
  if (f.generated_image_url) logFn(`frame ${f.frame}: stored image URL unreachable — re-hosting local PNG`);
  const localPng = frameFile(f.frame);
  if (fs.existsSync(localPng)) {
    try {
      const fresh = await uploadVideoImage(localPng, videoModel, logFn);
      if (fresh) {
        f.generated_image_url = fresh;
        logFn(`frame ${f.frame}: re-hosted frame image → ${fresh.slice(0, 90)}`);
        return fresh;
      }
    } catch (e) { logFn(`frame ${f.frame}: frame image re-host failed: ${e.message}`); }
  }
  return f.generated_image_url || null;
}

// Vercel cold-instance fallback for omni-flash: no local PNG to re-encode, so
// download the stored image bytes, PNG→JPG via ffmpeg, and re-host the JPG.
async function omniFlashJpgFromRemote(f, logFn = logLine) {
  const src = f && f.generated_image_url;
  if (!src || !/^https?:\/\//i.test(src)) return null;
  try {
    const res = await fetch(src, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    const tmpPng = path.join(storyPath('frames'), `omni_dl_${String(f.frame).padStart(2, '0')}.png`);
    const tmpJpg = tmpPng.replace(/\.png$/, '.jpg');
    await fsp.writeFile(tmpPng, buf);
    await new Promise((resolve, reject) => {
      execFile(ffmpegBin(), ['-y', '-i', tmpPng, '-q:v', '2', tmpJpg], { timeout: 60000 }, err => err ? reject(err) : resolve());
    });
    const fresh = await uploadToImageHost(tmpJpg, logFn);
    if (fresh) logFn(`frame ${f.frame}: downloaded remote image → PNG→JPG for omni-flash`);
    return fresh;
  } catch (e) {
    logFn(`frame ${f.frame}: omni-flash remote PNG→JPG conversion failed: ${e.message}`);
    return null;
  }
}

// omni-flash's PaxSenix text safety filter rejects prompts describing violence,
// abduction, non-consensual action, struggle, etc. (verified: frame 2 got 4× HTTP
// 400 "nsfw":true for "graphic violence and non-consensual action", "violent imagery
// and forceful action", "suggests abduction"). Rewrite the flagged vocabulary to
// neutral-but-visual wording BEFORE submit — ONLY for omni-flash, so veo-3.1 and
// grok-video keep the full cinematic language.
const OMNI_SOFTENINGS = [
  [/\bgrabs?\b/gi, 'moves toward'],
  [/\bgrabbing\b/gi, 'moving toward'],
  [/\bseizes?\b/gi, 'takes hold of'],
  [/\bseizing\b/gi, 'taking hold of'],
  [/\bsnatches?\b/gi, 'takes'],
  [/\bsnatching\b/gi, 'taking'],
  [/\byanks?\b/gi, 'pulls'],
  [/\byanking\b/gi, 'pulling'],
  [/\babducts?\b/gi, 'leads away'],
  [/\babducting\b/gi, 'leading away'],
  [/\babducted\b/gi, 'led away'],
  [/\babduction\b/gi, 'departure'],
  [/\bkidnaps?\b/gi, 'takes aside'],
  [/\bkidnapping\b/gi, 'taking aside'],
  [/\bnon-consensual\b/gi, 'unexpected'],
  [/\bforcefully\b/gi, 'firmly'],
  [/\bforcibly\b/gi, 'firmly'],
  [/\bforceful\b/gi, 'firm'],
  [/\bforced\b/gi, 'guided'],
  [/\bviolent\b/gi, 'intense'],
  [/\bviolently\b/gi, 'intensely'],
  [/\bviolence\b/gi, 'tension'],
  [/\bstruggles?\b/gi, 'resists'],
  [/\bstruggling\b/gi, 'resisting'],
  [/\bstruggled\b/gi, 'resisted'],
  [/\battacks?\b/gi, 'approaches'],
  [/\battacking\b/gi, 'approaching'],
  [/\battacked\b/gi, 'approached'],
  [/\bblood\b/gi, 'crimson glow'],
  [/\bbloodshed\b/gi, 'turmoil'],
  [/\bkills?\b/gi, 'overcomes'],
  [/\bkilling\b/gi, 'overcoming'],
  [/\bkilled\b/gi, 'overcome'],
  [/\bdead\b/gi, 'fallen'],
  [/\bdeath\b/gi, 'fall'],
  [/\bdies\b/gi, 'falls'],
  [/\bfight\b/gi, 'clash'],
  [/\bfights\b/gi, 'clashes'],
  [/\bfighting\b/gi, 'clashing'],
  [/\bfought\b/gi, 'clashed'],
  [/\bbattle\b/gi, 'confrontation'],
  [/\bwarriors\b/gi, 'champions'],
  [/\bweapon\b/gi, 'blade'],
  [/\bsword\b/gi, 'blade'],
  [/\bpunches?\b/gi, 'taps'],
  [/\bpunching\b/gi, 'tapping'],
  [/\bharm\b/gi, 'impact'],
  [/\bthreatens?\b/gi, 'faces'],
  [/\bthreatening\b/gi, 'facing']
];
function refineTrey6PromptDeterministic(prompt, attempt = 1, maxChars = 7000, previousPrompt = '') {
  const raw = String(prompt || '').trim();
  const softened = softenOmniPrompt(raw, 'trey6-retry');
  const base = softened
    .replace(/\s*,?\s*(?:with smooth natural motion and steady cinematic lighting|with fluid continuous movement, clear framing, and balanced pacing)\.?$/i, '')
    .replace(/\[(?:scene|shot|cut|beat)\s*\d*[^\]]*\]/gi, '')
    .replace(/\s*[;|]+\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
  const suffixes = [
    'with smooth natural motion and steady cinematic lighting.',
    'with fluid continuous movement, clear framing, and balanced pacing.'
  ];
  const suffix = suffixes[(Math.max(1, Number(attempt) || 1) - 1) % suffixes.length];
  let candidate = base;
  if (!candidate || candidate === raw || candidate === previousPrompt) {
    const stem = (base || raw).replace(/[.!?\s]+$/, '');
    candidate = `${stem}, ${suffix}`;
  }
  if (candidate === previousPrompt) candidate = `Smooth cinematic shot: ${candidate}`;
  return Array.from(candidate).slice(0, maxChars).join('');
}

async function refineTrey6VideoPrompt(prompt, attempt = 1, reason = '', model = 'trey6:minimax-h3', previousPrompt = '') {
  const m = trey6.meta(model);
  const maxChars = m?.promptLimit || 7000;
  const baseline = String(prompt || '').trim();
  const prev = String(previousPrompt || '').trim() || baseline;
  if (LOGFARE_API_KEY) {
    try {
      const system = `You are an AI video prompt refiner. A ${model} render failed (${String(reason || 'provider system error').slice(0, 120)}) and was refunded. Slightly refine the prompt so the exact same scene, subject, setting, camera movement, and mood remain intact, while simplifying dense phrasing and softening any abrupt or sensitive action wording. Output ONLY the refined prompt in 1 to 3 clear sentences under ${Math.min(maxChars, 1500)} characters.`;
      const user = `Original prompt:\n${baseline}${prev !== baseline ? `\n\nPrevious failed phrasing to vary:\n${prev}` : ''}`;
      const raw = await chatCompletion('logfare:auto', [
        { role: 'system', content: system },
        { role: 'user', content: user }
      ], 600, 0.7, { timeoutMs: 12000 });
      const cleaned = Array.from(String(raw || '').replace(/^["'`]+|["'`]+$/g, '').replace(/\s+/g, ' ').trim()).slice(0, maxChars).join('');
      if (cleaned.length >= 15 && cleaned !== baseline && cleaned !== prev) return cleaned;
    } catch (e) {
      logLine(`Trey6 prompt LLM refinement skipped (${e.message}); using local prompt refinement.`);
    }
  }
  return refineTrey6PromptDeterministic(baseline, attempt, maxChars, prev);
}

function softenOmniPrompt(prompt, logLabel = 'omni-flash') {
  if (!prompt) return prompt;
  let out = String(prompt);
  for (const [re, to] of OMNI_SOFTENINGS) out = out.replace(re, to);
  if (out !== String(prompt)) logLine(`${logLabel}: prompt softened (violence/abduction wording → neutral phrasing)`);
  return out;
}

// Rewrite a rejected video prompt so the SAME scene passes the model's content
// filter: keep shot, characters, setting, camera and style, but rephrase any
// violence / abduction / struggle wording into safe, cinematic, render-friendly
// action. Used by the video retry ladder so a failed frame never silently becomes
// a frozen still in the final film.
async function repairVideoPrompt(frameNum, prompt, videoModel) {
  try {
    const system = `You are an expert AI-video prompt repair specialist. Rewrite the user's prompt for a ${videoModel} image-to-video generation so the exact same scene still plays out, but in language that content filters never reject. Rules:
- Keep the scene, characters, setting, camera moves, lighting, and overall cinematic style.
- Replace violence, gore, abduction, kidnapping, weapons, blood, struggle, and non-consensual action with safe dramatic equivalents (tension, confrontation, sudden movement, implied off-screen events).
- Never use words like: kill, blood, fight, sword, weapon, abduct, kidnap, grab, seize, struggle, attack, punch, harm, violent, dead, death.
- Output ONLY the rewritten prompt. No explanations, no markdown.`;
    const raw = await chatCompletion('gemini-2.5-pro', [
      { role: 'system', content: system },
      { role: 'user', content: `Original prompt:\n${prompt}` }
    ], 4000);
    const cleaned = String(raw || '').trim();
    // Guard against useless/absurd rewrites: too short, or so long it would blow
    // the API URL when encoded (same class of risk as enhanced prompts).
    if (cleaned.length < 20 || cleaned.length > 2000) return null;
    logLine(`frame ${frameNum}: prompt repaired via LLM (${cleaned.length} chars)`);
    return cleaned;
  } catch (e) { logLine(`frame ${frameNum}: prompt repair failed: ${e.message}`); return null; }
}

async function generateVideos(frames, ratio, videoModel = DEFAULT_VIDEO_MODEL, chainContinuity = false, opts = {}) {
  const videoResolution = normalizeVideoResolution(opts.resolution);
  const withAnim = frames.filter(f => f.animation_prompt).sort((a, b) => a.frame - b.frame);
  setPhase('videos', withAnim.length);
  // Purge stale frame videos + chain anchors from older storyboards (frame numbers
  // not in the current board) so a later combine can never mix old footage with
  // the new board. Current frames' per-frame re-renders are untouched.
  // NOTE: when opts.skipPurge is set (Vercel per-frame rendering), only the single
  // requested frame is in `frames`, so we must NOT delete the other frames' videos.
  if (!opts.skipPurge) {
    const curFrames = new Set(frames.map(f => f.frame));
    for (const [dir, pat] of [[storyPath('video'), /^frame_(\d+)\.mp4$/i], [storyPath('frames'), /^chain_(\d+)\.(png|jpg)$/i]]) {
      for (const f of fs.readdirSync(dir)) {
        const m = pat.exec(f);
        if (m && !curFrames.has(Number(m[1]))) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
      }
    }
  }
  const modelChain = videoModelChain(videoModel);
  logLine(`video phase: ${withAnim.length} frame(s) — ${modelChain.join(' → ')} @ ${ratio}` +
    (chainContinuity ? ' — SEAMLESS CHAINING (each scene starts from previous scene\'s last frame)' : ''));
  // omni-flash image-to-video: PaxSenix's omni-flash asset pipeline rejects PNG
  // uploads but accepts JPG (verified live). Frames are re-encoded PNG→JPG
  // automatically in resolveVideoImage/uploadVideoImage, so omni-flash i2v works.
  if (videoModel === 'omni-flash' && withAnim.some(f => f.generated_image_url || fs.existsSync(frameFile(f.frame)))) {
    logLine(`omni-flash image-to-video: frames re-encoded to JPG automatically (its asset pipeline rejects PNG).`);
  }

  const work = withAnim.filter(f => !fs.existsSync(videoFile(f.frame)));
  for (const f of withAnim.filter(f => fs.existsSync(videoFile(f.frame)))) { job.done++; job.ok++; }
  if (work.length === 0) { logLine('all videos exist, skipping'); job.phase = 'idle'; return; }

  // Enhance all prompts in parallel
  logLine(`enhancing ${work.length} animation prompts in parallel...`);
  const enhanced = await Promise.all(work.map(async (f) => {
    const enh = await enhancePrompt(f.animation_prompt);
    return { f, prompt: enh };
  }));

  // renderVideo: render ONE frame with the standalone selected model (no hidden
  // cross-model fallback — each model is its own explicit choice). On failure the
  // PROMPT IS REPAIRED and resubmitted (softened wording → LLM rewrite → finally
  // text-to-video) so the final film never silently shows a frozen still for a
  // frame that was supposed to animate. Optionally anchored to a continuity image
  // (previous scene's last frame). On success with chaining ON, extract + re-host
  // this scene's last frame as the anchor for the next scene.
  //
  // On Vercel each request runs inside a 300s function budget, so every wait is
  // capped to the time left in that budget (per-frame rendering keeps each request
  // small, but a hung PaxSenix task must never burn the whole budget).
  // Vercel allows 300s per invocation. Renders typically land 220-260s (measured
  // live: 224s, 229s, 256s, 257s), so give the wait ~270s — past that, fail fast
  // and let the client retry the frame (a fresh invocation gets a full budget).
  const vercelBudgetDeadline = IS_VERCEL ? Date.now() + 270000 : null;
  const renderVideo = async (f, prompt, anchorImg) => {
    const model0 = modelChain[0];
    // omni-flash's text safety filter rejects violence/abduction wording (verified:
    // 4× HTTP 400 "nsfw":true on the enhanced frame-2 prompt). Soften the prompt
    // up front for omni-flash; veo/grok keep the raw prompt on the first attempt.
    const basePrompt = model0 === 'omni-flash' ? softenOmniPrompt(prompt) : prompt;
    // Anchored scenes use the previous scene's freshly re-hosted last frame;
    // unanchored scenes verify + refresh the frame's stored image URL first so a
    // dead/expired link never kills the video task's asset download. omni-flash
    // additionally gets PNG→JPG (its i2v asset pipeline rejects PNG).
    // Novita models that CANNOT take an image (wan2.x T2V) skip the image
    // resolve/upload entirely and note that seamless chaining can't anchor.
    const novitaNoImage = isNovitaVideoModel(model0) && !novitaAcceptsImage(model0);
    if (novitaNoImage && (anchorImg || fs.existsSync(frameFile(f.frame)))) {
      logLine(`frame ${f.frame}: ${model0} is text-only — image anchor/chaining not applicable, continuing via prompt`);
    }
    const img = novitaNoImage ? null : (anchorImg || await resolveVideoImage(f, model0));
    if(isGiz(model0,'video')) {
       const task=await gizProvider.submit(model0,{prompt:basePrompt,ratio,duration:f.duration_sec,image:img,chainAnchor:anchorImg});
      const url=await gizProvider.wait(task,25);
      if(!await download(url,videoFile(f.frame)))throw Object.assign(Error('Giz clip download failed; no resubmission.'),{terminal:true});
      return true;
    }

    // One render attempt. Returns 'ok' | 'fail' | 'cancel'.
    const attempt = async (label, p, useImg) => {
      const mode = useImg ? 'image-to-video' : 'text-to-video';
      const imgParam = useImg && img ? `&${videoImgKey(model0)}=${encodeURIComponent(img)}` : '';
      const mRatio = normalizeVideoRatio(ratio, model0);
      let task;
      if (isNovitaVideoModel(model0)) {
        // Novita async job: JSON body to /v1/submit. Models that accept a start
        // frame (I2V models + wan3.0) carry it in a top-level imageUrls array.
        const useNovitaImg = novitaAcceptsImage(model0) && useImg && !!img;
        task = await novitaSubmit({
          model: model0,
          input: { prompt: p },
           parameters: { duration: novitaDurationFor(model0, f.duration_sec), resolution: videoResolution, ratio: mRatio },
          ...(useNovitaImg ? { imageUrls: [img] } : {})
        }, logLine);
      } else {
        const q = `/ai-video/${model0}?prompt=${encodeURIComponent(p)}&ratio=${encodeURIComponent(mRatio)}&type=${mode}${imgParam}`;
        task = await submitTask(q);
      }
      if (!task) { logLine(`frame ${f.frame}: ${model0} SUBMIT FAILED (${label})`); return 'fail'; }
      logLine(`frame ${f.frame}: ${model0} submitted (${mode}${anchorImg ? ', anchored to previous scene' : ''}${label ? ' — ' + label : ''})`);
      const info = {};
      // On Vercel, cap the poll to the remaining request budget (~250s total), so a
      // hung task fails fast instead of silently burning the whole function budget.
      const maxMin = vercelBudgetDeadline
        ? Math.max(1, Math.min((label === 'original' ? 25 : 20), (vercelBudgetDeadline - Date.now()) / 60000))
        : (label === 'original' ? 25 : 20);
      const url = await waitTask(task, maxMin, logLine, info);
      if (job.cancelRequested) { logLine(`frame ${f.frame}: cancelled by user`); return 'cancel'; }
      if (url && await download(url, videoFile(f.frame))) {
        job.ok++;
        logLine(`frame ${f.frame}: VIDEO DONE (${model0}${label ? ' — ' + label : ''})`);
        if (chainContinuity) {
          try {
            const png = chainRefFile(f.frame);
            await extractLastFrame(videoFile(f.frame), png);
            // omni-flash needs JPG chain anchors too (its i2v asset pipeline rejects PNG)
            const cUrl = await uploadVideoImage(png, model0, logLine);
            if (cUrl) {
              f.chain_image_url = cUrl;
              await persistChainImage(f);
              logLine(`frame ${f.frame}: chain anchor saved → next scene starts from its last frame`);
            }
          } catch (e) { logLine(`frame ${f.frame}: chain anchor extract/upload failed: ${e.message}`); }
        }
        return 'ok';
      }
      const assetErr = !!(info.failed && /asset|not ready/i.test(JSON.stringify(info.payload || '')));
      logLine(`frame ${f.frame}: ${model0} RENDER FAILED (${label})${assetErr ? ' (asset error — trying next prompt variant / text-to-video)' : ''}`);
      return 'fail';
    };

    // PROMPT-REPAIR RETRY LADDER: fix the prompt and try again instead of letting
    // the final film show a static image for this frame.
    const ladder = [];
    ladder.push({ label: 'original', p: basePrompt, useImg: !!img });
    const softened = softenOmniPrompt(basePrompt, model0);
    if (softened !== basePrompt) ladder.push({ label: 'softened prompt', p: softened, useImg: !!img });
    for (const step of ladder) {
      if (job.cancelRequested) return false;
      const r = await attempt(step.label, step.p, step.useImg);
      if (r === 'ok') return true;
      if (r === 'cancel') return false;
    }
    // LLM rewrite — keep the scene, rephrase risky wording into safe cinematic action.
    // Skipped on Vercel: the extra LLM call + poll can blow the 300s function budget;
    // softened + text-to-video retries still give the frame a good chance.
    if (!IS_VERCEL && !job.cancelRequested) {
      const repaired = await repairVideoPrompt(f.frame, basePrompt, model0);
      // Skip if the rewrite came back identical to a prompt we already tried.
      if (repaired && repaired !== basePrompt && repaired !== softened) {
        const r = await attempt('LLM-repaired prompt', repaired, !!img);
        if (r === 'ok') return true;
        if (r === 'cancel') return false;
      }
    }
    // Last resort: text-to-video (no image anchor) — bypasses the i2v asset pipeline
    // entirely, so a frame that kept dying on image upload can still become motion.
    if (!job.cancelRequested && img) {
      const r = await attempt('text-to-video (no image)', softenOmniPrompt(basePrompt, model0), false);
      if (r === 'ok') return true;
      if (r === 'cancel') return false;
    }
    logLine(`frame ${f.frame}: all video attempts failed — final film will show a still image for this frame`);
    return false;
  };

  if (chainContinuity) {
    // SEAMLESS CHAINING: render in scene order so each scene can anchor to the
    // previous scene's final frame. Slower than parallel, but the story flows.
    logLine(`rendering ${enhanced.length} frame videos sequentially for seamless chaining (can take much longer)...`);
    const anchors = new Map(); // frame -> fresh chain anchor, filled when a scene renders this run
    for (const { f, prompt } of enhanced) {
      if (job.cancelRequested) { logLine('video phase cancelled by user'); break; }
      // Anchor = last frame of the immediately preceding scene in story order,
      // whether it was rendered this run or already exists from an earlier run.
      const idx = withAnim.indexOf(f);
      const prev = idx > 0 ? withAnim[idx - 1] : null;
      // Client-supplied anchor wins (Vercel per-frame rendering passes the previous
      // scene's chain URL explicitly because each request is a fresh invocation and
      // can't see the previous frame's chain PNG on disk).
      // A chain-anchor failure (catbox/uguu down, ffmpeg hiccup) must DEGRADE to an
      // unanchored render — an uncaught throw here used to kill the entire video
      // phase right after the previous scene succeeded ("dies after scene 1").
      let chainUrl = null;
      try {
        chainUrl = f._chainAnchor || (prev ? (anchors.get(prev.frame) || await chainRefFor(prev, videoModel)) : null);
      } catch (e) {
        logLine(`frame ${f.frame}: chain anchor failed (${e.message}) — rendering without continuity`);
      }
      let ok = false;
      try { ok = await renderVideo(f, prompt, chainUrl); }
      catch (e) { logLine(`frame ${f.frame}: render crashed (${e.message}) — continuing with the next scene`); ok = false; }
      if (ok && f.chain_image_url) {
        anchors.set(f.frame, f.chain_image_url); // next scene starts from THIS scene's last frame
      } else if (!ok) {
        if (job.cancelRequested) { logLine(`frame ${f.frame}: cancelled by user`); }
        else { job.failed.push(f.frame); logLine(`frame ${f.frame}: VIDEO FAILED (${modelChain.join('/')})`); }
      }
      job.done++;
    }
  } else {
    // Render every frame in parallel; each frame walks the model chain until one succeeds
    logLine(`rendering ${enhanced.length} frame videos in parallel (can take several minutes)...`);
    await Promise.all(enhanced.map(async ({ f, prompt }) => {
      if (job.cancelRequested) return;
      // One frame's unexpected throw must not sink the whole batch.
      let ok = false;
      try { ok = await renderVideo(f, prompt, null); }
      catch (e) { logLine(`frame ${f.frame}: render crashed (${e.message}) — continuing`); ok = false; }
      if (!ok) {
        if (job.cancelRequested) { logLine(`frame ${f.frame}: cancelled by user`); return; }
        job.failed.push(f.frame); logLine(`frame ${f.frame}: VIDEO FAILED (${modelChain.join('/')})`);
      }
      job.done++;
    }));
  }

  logLine(`videos finished: ${job.ok} ok, ${job.failed.length} failed`);
  job.phase = 'idle';
}

// ================================ TTS NARRATION (full film, single call) ================================

// Split text into chunks at sentence boundaries (to avoid API limits on long text)
function splitTextIntoChunks(text, maxLen = 1500) {
  const sentences = text.match(/[^.!?]+[.!?]+|\S+$/g) || [text];
  const chunks = [];
  let current = '';
  for (const s of sentences) {
    if ((current + s).length > maxLen) {
      if (current) chunks.push(current.trim());
      current = s;
    } else {
      current += s;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

// Assemble the full narration script from frames (narration + dialogue text).
function buildNarrationText(frames) {
  return frames.filter(f => f.narration || f.dialogue)
    .map(f => [f.narration, f.dialogue].filter(Boolean).join('. '))
    .join('. ... ');
}

// Prompt-vocalized narration ("Prompt Vocalized" narration mode): the VIDEO MODEL
// voices the narration/dialogue itself, so the spoken text must ride inside the
// animation prompt. EVERY render path funnels through this helper — the manual
// Videos button, the client-driven auto pipeline (one frame per request) and
// /api/run-all — because a plain animation_prompt never asks for speech and the
// clips (and the combined film) came out silent. Idempotent: a prompt already
// carrying the spoken text is returned untouched (poll retries re-send frames).
function vocalizeAnimationPrompts(frames) {
  return frames.map(f => {
    const spoken = [f.narration, f.dialogue].filter(Boolean).join('. ');
    if (!spoken || /narrates aloud/i.test(String(f.animation_prompt || ''))) return f;
    return {
      ...f,
      animation_prompt: `${f.animation_prompt} The character narrates aloud: "${spoken}". Lip-sync and natural speaking gestures should be visible.`
    };
  });
}

// Overlay the assembled narration track onto the final film. Mixes with the
// original audio when present, otherwise replaces. Shared by the narration step
// AND combineFilm so a re-combine never wipes previously generated narration.
// Clamp a volume factor for the narration mix (0–3×); falls back to `def` when unset.
function mixVolume(v, def) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? Math.round(Math.max(0, Math.min(3, n)) * 100) / 100 : def;
}

// Detect whether a video file has an audio stream. Uses the ffmpeg binary via
// ffmpegBin() (ffmpeg-static on Vercel) instead of raw `ffprobe`, which is NOT
// on PATH in Vercel's runtime — `ffmpeg -i` prints stream info to stderr.
function probeHasAudio(videoPath) {
  return new Promise((resolve) => {
    execFile(ffmpegBin(), ['-i', videoPath], { timeout: 15000 }, (e, stdout, stderr) => {
      const out = String(stderr || '') + String(stdout || '');
      resolve(/Stream #\d+:\d+.*Audio|Audio:/.test(out));
    });
  });
}
// Media duration in seconds via the ffmpeg binary (ffmpeg `-i` prints
// "Duration: HH:MM:SS.xx" to stderr). Raw `ffprobe` is NOT on PATH in Vercel's
// runtime — `execFile('ffprobe', …)` fails there and any caller that treats the
// failure as "no audio / zero duration" silently corrupts the output.
function probeDuration(mediaPath) {
  return new Promise((resolve) => {
    execFile(ffmpegBin(), ['-i', mediaPath], { timeout: 15000 }, (e, stdout, stderr) => {
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(stderr || '') + String(stdout || ''));
      resolve(m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0);
    });
  });
}

// Host the assembled narration track publicly. On Vercel every invocation has
// its own /tmp, so the combine invocation CANNOT see full_narration.mp3 written by
// the narration invocation — without this URL the final film came out silent.
async function hostNarrationAudio() {
  const fullAudioPath = path.join(storyPath('video'), 'full_narration.mp3');
  if (!fs.existsSync(fullAudioPath)) return '';
  try { return await uploadVideoClip(fullAudioPath, logLine, 'audio/mpeg', 'narration.mp3'); }
  catch (e) { logLine(`narration audio upload failed: ${e.message} — combine on another instance may miss the voice track`); return ''; }
}

async function overlayNarrationOnFinal(finalPath, fullAudioPath, opts = {}) {
  if (!fs.existsSync(finalPath)) { logLine('narration overlay: final film not found, skipped'); return false; }
  if (!fs.existsSync(fullAudioPath)) { logLine('narration overlay: narration audio not found, skipped'); return false; }
  const narrVol = mixVolume(opts.narrVol, 1.5);
  const origVol = mixVolume(opts.origVol, 0.4);
  const hasAudio = await probeHasAudio(finalPath);
  const tempPath = finalPath + '.narr.mp4';
  let narrationFilter='volume='+narrVol;
  if(opts.fitDuration){
    const videoDuration=await probeDuration(finalPath),audioDuration=await probeDuration(fullAudioPath);
    if(!(videoDuration>0&&audioDuration>0))throw Error('Narration or video has no playable duration.');
    let ratio=audioDuration/videoDuration;const tempo=[];while(ratio>2){tempo.push('atempo=2');ratio/=2;}while(ratio<0.5){tempo.push('atempo=0.5');ratio/=0.5;}tempo.push('atempo='+ratio.toFixed(6));
    narrationFilter=tempo.join(',')+',apad,atrim=duration='+videoDuration+','+narrationFilter;
    logLine('Fitting narration to '+videoDuration.toFixed(1)+' seconds without extending the video.');
  }
  logLine(`overlaying narration on final video (original audio: ${hasAudio ? 'mix' : 'replace'}, narration ${narrVol}×, film audio ${origVol}×)...`);
  const success = await new Promise((resolve) => {
    if (hasAudio) {
      // Mix original audio + narration
      execFile(ffmpegBin(), [
        '-y', '-i', finalPath, '-i', fullAudioPath,
        '-filter_complex', `[0:a]volume=${origVol}[orig];[1:a]${narrationFilter}[narr];[orig][narr]amix=inputs=2:duration=first[a]`,
        '-map', '0:v', '-map', '[a]',
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
        '-shortest', tempPath
      ], {timeout: 120000}, (err) => { resolve(!err); });
    } else {
      // No original audio — add narration, padded with silence so a shorter
      // narration never truncates the film (apad → -shortest cuts at video end).
      execFile(ffmpegBin(), [
        '-y', '-i', finalPath, '-i', fullAudioPath,
        '-filter_complex', '[1:a]'+narrationFilter+',apad[a]',
        '-map', '0:v:0', '-map', '[a]',
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
        '-shortest', tempPath
      ], {timeout: 120000}, (err) => { resolve(!err); });
    }
  });
  if (success && fs.existsSync(tempPath)) {
    try { fs.unlinkSync(finalPath); fs.renameSync(tempPath, finalPath); } catch {}
    const size = (fs.statSync(finalPath).size / 1048576).toFixed(1);
    logLine(`full narration: OVERLAY COMPLETE — final film ${size}MB with narration`);
    return true;
  }
  logLine('full narration: overlay failed');
  try { fs.unlinkSync(tempPath); } catch {}
  return false;
}

// Generate ONE TTS for the entire film narration and overlay it on the final video
async function generateFullNarration(frames, voice = DEFAULT_VOICE, language = DEFAULT_LANGUAGE, engine = DEFAULT_NARRATION_ENGINE, opts = {}) {
  if(isGiz(engine,'speech')) {
    const task=await gizProvider.submit(engine,{text:buildNarrationText(frames),voice,language});
    const url=await gizProvider.wait(task,25),file=path.join(storyPath('video'),'full_narration.mp3');
    if(!await download(url,file))throw Error('Giz narration download failed. No replacement task was submitted.');
    const narrationUrl=await hostNarrationAudio();
    return {ok:true,narrationUrl};
  }
  const withSpeech = frames.filter(f => f.narration || f.dialogue);
  if (!withSpeech.length) { logLine('no narration text found'); return false; }

  const voiceLabel = voice === 'male' ? 'male' : 'female';
  const langObj = LANGUAGES.find(l => l.id === language);
  const langName = langObj ? langObj.label : 'English';
  const baseInstructions = TTS_VOICE_INSTRUCTIONS[voice] || TTS_VOICE_INSTRUCTIONS.female;
  const langInstructions = ` Speak entirely in ${langName}. Pronounce all ${langName} words naturally and fluently. Do not switch to any other language.`;
  const instructions = baseInstructions + langInstructions;
  // MIMO fallback voice — English uses English-native MIMO voices; other languages keep the default.
  const ttsVoice = language === 'en' ? (TTS_MIMO_VOICES[voice] || TTS_MIMO_VOICES.female) : 'mimo_default';

  const fullText = buildNarrationText(frames);

  if (engine && !['fish', 'mimo', 'logfare'].includes(engine)) logLine(`note: narration engine "${engine}" was removed — using ${DEFAULT_NARRATION_ENGINE}`);
  logLine(`full narration: ${fullText.length} chars from ${withSpeech.length} frames — ${voiceLabel} voice, ${langName} — engine: ${engine || DEFAULT_NARRATION_ENGINE}`);

  // Split into chunks if text is long
  const chunks = splitTextIntoChunks(fullText);
  logLine(`split into ${chunks.length} chunk(s)`);

  // Stale-chunk guard: cached narr_chunk_*.mp3 files are only reusable when the
  // exact narration request (voice + language + engine + narration text hash) is
  // unchanged. If ANYTHING differs — a new script, a different voice, another
  // language/engine — delete the old chunks so we never overlay a previous film's
  // audio on the new film (the "same female speech every time" bug). The signature
  // is written only after all chunks for THIS request succeed.
  const sig = JSON.stringify({
    voice: voice || DEFAULT_VOICE,
    language: language || DEFAULT_LANGUAGE,
    engine: engine || DEFAULT_NARRATION_ENGINE,
    hash: crypto.createHash('sha1').update(fullText).digest('hex')
  });
  const sigFile = path.join(storyPath('video'), 'narr_chunk_sig.txt');
  let sigMatches = false;
  try { sigMatches = fs.readFileSync(sigFile, 'utf8') === sig; } catch {}
  if (!sigMatches) {
    let cleared = 0;
    for (const f of fs.readdirSync(storyPath('video'))) {
      if (f.startsWith('narr_chunk_') && f.endsWith('.mp3')) {
        try { fs.unlinkSync(path.join(storyPath('video'), f)); cleared++; } catch {}
      }
    }
    if (cleared) logLine(`stale narration chunks cleared (${cleared}) — regenerating for current voice/text`);
  }

  // Fish Audio (default engine, free s2.1-pro-free): synchronous POST that returns
  // the mp3 bytes directly. Model goes in a custom header; voice via reference_id
  // (female/male reference picked by the voice dropdown). Retries with backoff on
  // rate limits (429) and transient 5xx before handing off to the fallback engine.
  const tryFish = async (chunkPath, text) => {
    if (!FISH_API_KEY) { logLine('fish: FISH_API_KEY not set (env FISH_API_KEY or pipeline/fish_apikey.txt)'); return false; }
    const referenceId = fishReferenceId(voice, language);
    for (let attempt = 1; attempt <= 3; attempt++) {
      const body = { text: String(text), reference_id: referenceId, format: 'mp3' };
      // Fish Audio understands ISO language codes; only needed for non-English narration.
      if (langObj && langObj.ttsCode && langObj.ttsCode !== 'en') body.language = langObj.ttsCode;
      try {
        const res = await fetch(`${FISH_API}/v1/tts`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${FISH_API_KEY}`, 'Content-Type': 'application/json', model: FISH_TTS_MODEL },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(120000)
        });
        if (res.ok) {
          const ct = res.headers.get('content-type') || '';
          if (!/audio|octet-stream/i.test(ct)) {
            logLine(`fish TTS: unexpected content-type "${ct}" — ${(await res.text().catch(() => '')).slice(0, 200)}`);
            return false;
          }
          const buf = Buffer.from(await res.arrayBuffer());
          await fsp.writeFile(chunkPath, buf);
          return fs.existsSync(chunkPath);
        }
        const j = await res.json().catch(() => ({}));
        if (res.status === 429) {
          if (attempt < 3) {
            const wait = 10000 * attempt;
            logLine(`fish TTS: rate limited (429), waiting ${wait / 1000}s (attempt ${attempt}/3)...`);
            await new Promise(r => setTimeout(r, wait));
          } else {
            logLine('fish TTS: rate limited (429) after 3 attempts — falling back');
          }
        } else {
          logLine(`fish TTS failed: HTTP ${res.status} ${JSON.stringify(j).slice(0, 200)}`);
          if (attempt < 3) await new Promise(r => setTimeout(r, 3000 * attempt));
        }
      } catch (e) {
        logLine(`fish TTS error: ${e.message}`);
        if (attempt < 3) await new Promise(r => setTimeout(r, 3000 * attempt));
      }
    }
    return false;
  };

  // MIMO (AquaDevs) — the primary engine when selected, otherwise the fallback.
  const tryMIMO = async (chunkPath, text) => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        logLine(`chunk fallback: MIMO TTS (attempt ${attempt})...`);
        const res = await fetch(`${AQUA_API}/v1/audio/speech`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${AQUA_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: TTS_MODEL, input: text, instructions, audio: { voice: ttsVoice } }),
          signal: AbortSignal.timeout(300000)
        });
        const j = await res.json().catch(() => ({}));
        if (res.ok && j.success && j.url) return await download(j.url, chunkPath);
        if (res.status === 429) {
          const wait = 15000 * attempt;
          logLine(`chunk fallback: MIMO rate limited (429), waiting ${wait / 1000}s...`);
          await new Promise(r => setTimeout(r, wait));
        } else {
          logLine(`chunk fallback: MIMO failed — ${JSON.stringify(j).slice(0, 100)}`);
          return false;
        }
      } catch (e) {
        logLine(`chunk fallback: MIMO error — ${e.message}`);
        if (attempt < 3) await new Promise(r => setTimeout(r, 5000 * attempt));
      }
    }
    return false;
  };

  // Logfare (Deepgram Aura-2) — English-only, so non-English narration skips it
  // and lands on Fish Audio / MIMO instead.
  const tryLogfare = async (chunkPath, text) => {
    if (language !== 'en') { logLine('logfare TTS: Aura-2 is English-only — falling through'); return false; }
    logLine('chunk TTS: Logfare Deepgram Aura-2 (aura-2-en)...');
    return logfareTtsChunk(chunkPath, text, voice);
  };

  // Engine chain: the engine picked in the dropdown first, then every other engine
  // as an automatic fallback, so narration never breaks.
  const narrationEngineFns = { fish: tryFish, mimo: tryMIMO, logfare: tryLogfare };
  const NARRATION_ENGINE_LABELS = { fish: 'Fish Audio', mimo: 'MIMO', logfare: 'Logfare Aura-2' };
  const selectedEngine = narrationEngineFns[engine] ? engine : DEFAULT_NARRATION_ENGINE;
  const narrationChain = [selectedEngine, ...Object.keys(narrationEngineFns)].filter((e, i, a) => a.indexOf(e) === i);

  const chunkFiles = [];
  for (let i = 0; i < chunks.length; i++) {
    if (job.cancelRequested) { logLine('narration cancelled by user'); break; }
    const chunkPath = path.join(storyPath('video'), `narr_chunk_${String(i + 1).padStart(2, '0')}.mp3`);
    if (fs.existsSync(chunkPath)) { chunkFiles.push(chunkPath); logLine(`chunk ${i+1}: exists, skip`); continue; }

    let chunkSaved = false;
    for (let k = 0; k < narrationChain.length && !chunkSaved; k++) {
      const which = narrationChain[k];
      logLine(`chunk ${i+1}/${chunks.length}: ${NARRATION_ENGINE_LABELS[which]} TTS${k === 0 ? '' : ' (fallback ' + k + ')'}...`);
      chunkSaved = await narrationEngineFns[which](chunkPath, chunks[i]);
      if (chunkSaved) logLine(`chunk ${i+1}: DONE (${NARRATION_ENGINE_LABELS[which]})`);
    }
    if (chunkSaved) chunkFiles.push(chunkPath);
    else logLine(`chunk ${i+1}: FAILED (all narration engines)`);

    // Longer delay between chunks to avoid rate limiting
    if (i < chunks.length - 1) await new Promise(r => setTimeout(r, 3000));
  }

  if (chunkFiles.length === 0) { logLine('full narration: all chunks failed'); return false; }
  // Persist the signature so a truly identical re-run can resume cached chunks
  // (a failed chunk leaves no file behind, so it regenerates on the next run
  // even when the signature matches — resume stays safe).
  try { fs.writeFileSync(sigFile, sig); } catch {}// Concatenate all chunk audio files into one narration file
  const fullAudioPath = path.join(storyPath('video'), 'full_narration.mp3');
  if (chunkFiles.length === 1) {
    fs.copyFileSync(chunkFiles[0], fullAudioPath);
  } else {
    logLine(`concatenating ${chunkFiles.length} narration chunks...`);
    const listPath = path.join(storyPath('video'), 'narr_concat.txt');
    await fsp.writeFile(listPath, chunkFiles.map(p => `file '${path.basename(p)}'`).join('\n'));
    await new Promise((resolve) => {
      execFile(ffmpegBin(), ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', fullAudioPath],
        { cwd: storyPath('video'), timeout: 30000 }, () => { try { fs.unlinkSync(listPath); } catch {} resolve(); });
    });
  }

  if (!fs.existsSync(fullAudioPath)) { logLine('full narration: concat failed'); return false; }
  logLine('full narration: audio assembled');
  // Host the track so a combine on ANOTHER instance can still overlay it.
  const narrationUrl = await hostNarrationAudio();

  const overlaid = await overlayNarrationOnFinal(path.join(storyPath('video'), 'final_story.mp4'), fullAudioPath, opts);
  if (overlaid) await archiveToVault({ filePath: path.join(storyPath('video'), 'final_story.mp4'), title: 'Finished film with narration', frames });
  return { ok: !!overlaid, narrationUrl };
}

// Overlay TTS audio onto a video clip (returns path to narrated video or null)
function overlayAudioOnClip(videoPath, audioPath, outPath) {
  return new Promise((resolve) => {
    execFile(ffmpegBin(), [
      '-y', '-i', videoPath, '-i', audioPath,
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
      '-map', '0:v:0', '-map', '1:a:0',
      '-shortest', outPath
    ], { timeout: 120000 }, (err) => {
      if (err) { logLine(`audio overlay failed: ${err.message}`); resolve(null); }
      else resolve(outPath);
    });
  });
}

// Pad a video to a target duration by freezing the last frame (or create from still image)
function padVideoToDuration(inputPath, targetSec, outputPath) {
  return new Promise((resolve) => {
    probeDuration(inputPath).then((actual) => {
      const gap = targetSec - actual;
      if (gap <= 0.5) {
        // Close enough — copy and ensure audio track exists
        execFile(ffmpegBin(), ['-y', '-i', inputPath, '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
          '-t', String(actual), '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k',
          '-map', '0:v:0', '-map', '1:a:0', '-shortest', outputPath], { timeout: 60000 }, (e) => {
          if (e) try { fs.copyFileSync(inputPath, outputPath); } catch {}
          resolve(actual);
        });
        return;
      }
      // Pad: freeze last frame for the gap duration
      execFile(ffmpegBin(), [
        '-y', '-i', inputPath,
        '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
        '-vf', `tpad=stop_mode=clone:stop_duration=${gap.toFixed(1)}`,
        '-c:v', 'libx264', '-crf', '18', '-preset', 'fast',
        '-c:a', 'aac', '-b:a', '128k',
        '-map', '0:v:0', '-map', '1:a:0', '-shortest',
        outputPath
      ], { timeout: 120000 }, (e) => {
        if (e) {
          logLine(`tpad failed for ${path.basename(inputPath)}, trying stream_loop fallback: ${e.message.slice(0,80)}`);
          // Fallback: loop the video
          execFile(ffmpegBin(), [
            '-y', '-stream_loop', '-1', '-i', inputPath,
            '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
            '-t', String(targetSec),
            '-c:v', 'libx264', '-crf', '18', '-preset', 'fast',
            '-c:a', 'aac', '-b:a', '128k',
            '-map', '0:v:0', '-map', '1:a:0',
            outputPath
          ], { timeout: 120000 }, (e2) => {
            if (e2) { logLine(`loop fallback also failed: ${e2.message.slice(0,80)}`); try { fs.copyFileSync(inputPath, outputPath); } catch {} resolve(actual); }
            else resolve(targetSec);
          });
        } else {
          resolve(targetSec);
        }
      });
    });
  });
}

// Add a silent audio track to a video (for consistent concat when no TTS available)
function addSilentAudio(inputPath, outputPath) {
  return new Promise((resolve) => {
    execFile(ffmpegBin(), [
      '-y', '-i', inputPath,
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k',
      '-map', '0:v:0', '-map', '1:a:0', '-shortest',
      outputPath
    ], { timeout: 60000 }, (err) => {
      if (err) { logLine(`addSilentAudio failed: ${err.message.slice(0,80)}`); try { fs.copyFileSync(inputPath, outputPath); } catch {} }
      resolve(!err);
    });
  });
}

// Create a video from a still image for a given duration (placeholder for missing video)
function stillImageToVideo(imagePath, targetSec, outputPath) {
  return new Promise((resolve) => {
    execFile(ffmpegBin(), [
      '-y', '-loop', '1', '-i', imagePath,
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
      '-c:v', 'libx264', '-crf', '18', '-preset', 'fast',
      '-t', String(targetSec), '-pix_fmt', 'yuv420p',
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-c:a', 'aac', '-b:a', '128k',
      '-map', '0:v:0', '-map', '1:a:0',
      outputPath
    ], { timeout: 120000 }, (err) => {
      if (err) { logLine(`still-to-video failed: ${err.message}`); resolve(0); }
      else resolve(targetSec);
    });
  });
}

// IMAGE MODEL CHAIN for the combine phase's emergency still. The user's selected
// image model comes first; then a Logfare model (an INDEPENDENT quota — it keeps
// working on a day when PaxSenix answers `image_quota_exceeded`); then the
// PaxSenix default. submitTask() already routes Logfare/novita ids (finishing them
// behind the `logfare-local:` marker), so every chain member goes through the same
// submit → wait → download path.
function emergencyImageChain(preferred) {
  if(isGiz(preferred,'image'))return [preferred];
  if (isAquaImageModel(preferred) || isFlamaImageModel(preferred)) return [preferred]; // Preserve the explicitly selected provider.
  const chain = [preferred, 'flux-2-klein-9b', 'nano-banana-pro'].filter(Boolean);
  return chain.filter((m, i) => chain.indexOf(m) === i &&
    (IMAGE_MODELS.includes(m) || isModelscopeImageModel(m) || isLogfareImageModel(m) || isNovitaImageModel(m) || isAquaImageModel(m)));
}

// Finished films use the same immutable, account-scoped vault as every other output.
async function archiveToVault({ title = '', filePath = '', frames = [], ratio = '16:9' } = {}) {
  if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).size) return null;
  return assetVault.captureFile(filePath, 'video', title || 'Finished film', {
    stage: 'final', frame_count: frames.length, ratio,
    duration_sec: frames.reduce((sum, f) => sum + (Number(f.duration_sec) || 6), 0)
  });
}

// ================================ FINAL FILM CONCATENATION ================================

async function combineFilm(frames, ratio = '16:9', narrationMode = 'tts', opts = {}) {
  setPhase('combining', 1);
  const finalPath = path.join(storyPath('video'), 'final_story.mp4');
  try { fs.unlinkSync(finalPath); } catch {}

  if (frames.length === 0) { logLine('no frames to combine'); job.phase = 'idle'; return null; }

  // Re-fetch clips this instance does not have. Each Vercel invocation has its own
  // /tmp, so a clip rendered by another instance is simply absent here — that was
  // the silent cause of a final film made of stills. clip_url is recorded when the
  // clip is rendered; opts.clipUrls can also carry them from the client.
  const urlByFrame = new Map();
  for (const f of frames) if (f.clip_url) urlByFrame.set(Number(f.frame), String(f.clip_url));
  if (opts.clipUrls && typeof opts.clipUrls === 'object') {
    for (const [k, v] of Object.entries(opts.clipUrls)) if (v) urlByFrame.set(Number(k), String(v));
  }
  let refetched = 0;
  for (const f of frames) {
    if (job.cancelRequested) break;
    const vf = videoFile(f.frame);
    if (fs.existsSync(vf)) continue;            // already local
    const url = urlByFrame.get(Number(f.frame));
    if (!url) continue;
    try {
      fs.mkdirSync(path.dirname(vf), { recursive: true });
      if (await download(url, vf)) { refetched++; logLine(`frame ${f.frame}: re-fetched clip from host (not on this instance)`); }
    } catch (e) { logLine(`frame ${f.frame}: clip re-fetch failed (${e.message})`); }
  }
  if (refetched) logLine(`combine: recovered ${refetched} clip(s) from remote hosts`);

  // Calculate target dimensions from ratio
  const ratioParts = ratio.split(':');
  const rw = parseInt(ratioParts[0]) || 16;
  const rh = parseInt(ratioParts[1]) || 9;
  const videoResolution = normalizeVideoResolution(opts.resolution);
  // Ratio-exact base dimensions, scaled 1.5x for 1080P. (The previous
  // long-side/short-side derivation flattened 4:3 and 3:4 boards to 16:9/9:16.)
  const COMBINE_DIMS = {
    '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [1024, 1024],
    '4:3': [1024, 768], '3:4': [768, 1024]
  };
  const scaleFactor = videoResolution === '1080P' ? 1.5 : 1;
  const [baseW, baseH] = COMBINE_DIMS[`${rw}:${rh}`] || [1280, 720];
  const targetW = Math.round(baseW * scaleFactor / 2) * 2;
  const targetH = Math.round(baseH * scaleFactor / 2) * 2;
  logLine(`combine: target resolution ${targetW}x${targetH} (${ratio})`);

  const sorted = [...frames].sort((a, b) => a.frame - b.frame);
  const workDir = path.join(storyPath('video'), 'clips');
  fs.mkdirSync(workDir, { recursive: true });
  // Wipe stale clips from previous storyboards — every clip is rebuilt below, so
  // a combine can never mix old footage with the current board.
  for (const f of fs.readdirSync(workDir)) { try { fs.unlinkSync(path.join(workDir, f)); } catch {} }
  const normClips = [];

  logLine(`preparing ${sorted.length} clips (audio + normalize in one pass)...`);
  for (const f of sorted) {
    if (job.cancelRequested) { logLine('combine cancelled by user'); job.phase = 'idle'; return null; }
    const vf = videoFile(f.frame);
    const tf = ttsFile(f.frame);
    const clipPath = path.join(workDir, `clip_${String(f.frame).padStart(2, '0')}.mp4`);
    const targetDur = f.duration_sec || 6;  // Grok Video generates 6-second clips
    const vfArgs = [`scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease`, `pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2`, 'setsar=1', 'fps=24'];

    let sourceVideo = null;
    if (fs.existsSync(vf)) {
      sourceVideo = vf;
    } else {
      let img = frameFile(f.frame);
      // LAST-RESORT BLANK GUARD: the frame has neither video nor image locally (all
      // render attempts failed, OR the image was rendered on ANOTHER Vercel instance
      // whose /tmp this invocation cannot see). Instead of skipping the frame — a
      // blank hole in the film — restore it in two steps:
      //   1) re-download the frame's OWN stored image URL (the real rendered still —
      //      this alone fixes cold-instance combines and costs nothing);
      //   2) only when that fails, generate an emergency still through the IMAGE
      //      MODEL CHAIN (user's selected model → Logfare → PaxSenix). The old code
      //      hardcoded PaxSenix nano-banana, which dies with "image_quota_exceeded"
      //      while the user's selected Logfare model still renders fine.
      if (!fs.existsSync(img)) {
        const stored = f.generated_image_url || f.chain_image_url;
        if (stored && /^https?:\/\//i.test(stored)) {
          logLine(`frame ${f.frame}: no local image — restoring from stored URL`);
          try { await download(stored, img); } catch (e) { logLine(`frame ${f.frame}: stored image restore failed: ${e.message}`); }
        }
        if (!fs.existsSync(img)) logLine(`frame ${f.frame}: no video AND no image — generating emergency fallback still`);
      }
      if (!fs.existsSync(img)) {
        const essPrompt = `cinematic film still of ${f.summary || f.image_prompt?.slice(0, 200) || 'the scene'}${(f.characters_present || []).length ? `, featuring ${f.characters_present.join(' and ')}` : ''}, dramatic lighting, ${ratio}`;
        for (const chainModel of emergencyImageChain(opts.imageModel)) {
          if (job.cancelRequested) break;
          try {
            const fbModel = safeImageModel(chainModel);
            const q = `${imageEndpoint(fbModel)}?prompt=${encodeURIComponent(sanitizeImagePrompt(essPrompt))}&model=${encodeURIComponent(fbModel)}&ratio=${encodeURIComponent(ratio)}`;
            const task = await submitTask(q);
            const url = task ? await waitTask(task, 10) : null;
            if (url) await download(url, img);
            if (fs.existsSync(img)) { logLine(`frame ${f.frame}: emergency still generated via ${fbModel}`); break; }
          } catch (e) { logLine(`frame ${f.frame}: emergency image via ${chainModel} failed: ${e.message}`); }
        }
      }
      if (fs.existsSync(img)) {
        logLine(`frame ${f.frame}: no video${f.animation_prompt ? ' (all render attempts failed)' : ' (no animation prompt)'}, using still image`);
        // Still image → normalized video with silent audio
        await new Promise((resolve) => {
          execFile(ffmpegBin(), [
            '-y', '-loop', '1', '-i', img,
            '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
            '-t', String(targetDur), '-vf', vfArgs.join(','),
            '-c:v', 'libx264', '-crf', '20', '-preset', 'ultrafast',
            '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '128k',
            '-map', '0:v:0', '-map', '1:a:0',
            clipPath
          ], { timeout: 60000 }, (e) => {
            if (e) logLine(`frame ${f.frame}: still-to-video failed: ${e.message.slice(0,80)}`);
            resolve();
          });
        });
        if (fs.existsSync(clipPath)) normClips.push(clipPath);
        else logLine(`frame ${f.frame}: skipped — still image creation failed`);
        continue;
      }
      logLine(`frame ${f.frame}: skipped — no video or image`);
      continue;
    }

    // ONE pass: normalize video + audio (keep original or add silent)
    // TTS narration is now added AFTER combine, not per-frame
    // ffmpegBin()-based probe: raw `ffprobe` is not on PATH in the serverless
    // runtime, and its failure resolved to `hasAudio = false` — which REPLACED the
    // clips' real audio (veo/omni generate sound) with silence in the final film.
    const hasAudio = await probeHasAudio(sourceVideo);
    if (hasAudio) {
      logLine(`frame ${f.frame}: normalize + original audio`);
      await new Promise((resolve) => {
        execFile(ffmpegBin(), [
          '-y', '-i', sourceVideo,
          '-vf', vfArgs.join(','),
          '-c:v', 'libx264', '-crf', '20', '-preset', 'ultrafast',
          '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
          '-map', '0:v:0', '-map', '0:a:0',
          clipPath
        ], { timeout: 60000 }, (e) => { if (e) logLine(`frame ${f.frame}: normalize failed: ${e.message.slice(0,80)}`); resolve(); });
      });
    } else {
      logLine(`frame ${f.frame}: normalize + silent audio`);
      await new Promise((resolve) => {
        execFile(ffmpegBin(), [
          '-y', '-i', sourceVideo,
          '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
          '-vf', vfArgs.join(','),
          '-c:v', 'libx264', '-crf', '20', '-preset', 'ultrafast',
          '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-b:a', '128k',
          '-map', '0:v:0', '-map', '1:a:0', '-shortest',
          clipPath
        ], { timeout: 60000 }, (e) => { if (e) logLine(`frame ${f.frame}: normalize failed: ${e.message.slice(0,80)}`); resolve(); });
      });
    }
    if (fs.existsSync(clipPath)) normClips.push(clipPath);
  }

  if (normClips.length === 0) { logLine('no clips to combine'); job.phase = 'idle'; return null; }

  // Final concat — copy mode (instant, no re-encoding)
  logLine(`concatenating ${normClips.length} clips (copy mode)...`);
  const listPath = path.join(storyPath('video'), 'concat_list.txt');
  await fsp.writeFile(listPath, normClips.map(p => `file '${path.relative(storyPath('video'), p).replace(/\\/g, '/')}'`).join('\n'));

  const built = await new Promise((resolve) => {
    execFile(ffmpegBin(), [
      '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
      '-c', 'copy', '-movflags', '+faststart',
      finalPath
    ], { cwd: storyPath('video'), timeout: 120000 }, async (err) => {
      const outExists = !err && fs.existsSync(finalPath) && fs.statSync(finalPath).size > 0 && await probeDuration(finalPath) > 0;
      if (outExists) {
        const stats = await fsp.stat(finalPath).catch(() => null);
        const dur = await probeDuration(finalPath);
        logLine(`final film: ${stats ? (stats.size/1048576).toFixed(1)+'MB' : 'created'} — ${normClips.length} clips — ${dur.toFixed(1)}s`);
        job.done = 1; job.ok = 1;
      } else {
        logLine(`concat copy failed, trying re-encode: ${err ? err.message.slice(0,80) : 'output was not a playable video'}`);
        // Fallback: re-encode concat
        execFile(ffmpegBin(), ['-y','-f','concat','-safe','0','-i',listPath,
          '-c:v','libx264','-crf','20','-preset','ultrafast',
          '-c:a','aac','-b:a','128k','-movflags','+faststart', finalPath],
          { cwd: storyPath('video'), timeout: 120000 }, async (e2) => {
            const valid = !e2 && fs.existsSync(finalPath) && fs.statSync(finalPath).size > 0 && await probeDuration(finalPath) > 0;
            if (!valid) { logLine(`final film failed: ${e2 ? e2.message.slice(0,120) : 'output was not a playable video'}`); job.failed.push('final'); try { fs.unlinkSync(finalPath); } catch {} }
            else { const s = await fsp.stat(finalPath).catch(()=>null); logLine(`final film created (re-encode mode): ${s?(s.size/1048576).toFixed(1)+'MB':''} — ${normClips.length} clips`); }
            job.done = 1; job.ok = job.failed.length ? 0 : 1;
            resolve(valid ? finalPath : null);
          });
        return;
      }
      resolve(finalPath);
    });
  }).finally(() => { try { fs.unlinkSync(listPath); } catch {} });

  // Re-apply previously generated narration so re-combines never wipe the voice
  // track. On Vercel the narration was assembled on ANOTHER instance, so the
  // client passes its hosted URL (`narrationUrl`) — an explicit URL IS the voice
  // track for the current board and needs no sig file to vouch for it. Locally,
  // the stored narration is used only when it matches the current storyboard text
  // (sig hash). Narration mode 'prompt' has no separate TTS audio.
  if (built && narrationMode !== 'prompt') {
    try {
      const fullAudioPath = path.join(storyPath('video'), 'full_narration.mp3');
      const narrUrl = String(opts.narrationUrl || opts.narration_url || '');
      if (!fs.existsSync(fullAudioPath) && /^https?:\/\//i.test(narrUrl)) {
        logLine('combine: narration audio missing on this instance — recovering from hosted URL');
        await download(narrUrl, fullAudioPath);
      }
      if (fs.existsSync(fullAudioPath)) {
        let match = !!narrUrl;
        if (!match) {
          const sig = JSON.parse(fs.readFileSync(path.join(storyPath('video'), 'narr_chunk_sig.txt'), 'utf8'));
          match = sig && sig.hash === crypto.createHash('sha1').update(buildNarrationText(frames)).digest('hex');
        }
        if (match) {
          logLine('combine: matching narration found — re-overlaying voice track');
          await overlayNarrationOnFinal(built, fullAudioPath, opts);
        } else {
          logLine('combine: stored narration does not match this storyboard — keeping the film audio as-is');
        }
      } else {
        logLine('combine: no narration audio available — keeping the film audio as-is (run 🔊 Narration to add a voice track)');
      }
    } catch (e) { logLine(`combine: narration re-overlay skipped (${e.message})`); }
  }
  job.phase = 'idle';
  return built;
}

// ================================ CLEAN STALE OUTPUTS ================================

function patternToRegex(pattern) {
  const re = pattern
    .replace(/\./g, '\\.')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp('^' + re + '$', 'i');
}

function moveMatches(dir, pattern, destDir) {
  const regex = patternToRegex(pattern);
  const moved = [];
  for (const item of fs.readdirSync(dir)) {
    if (regex.test(item)) {
      try {
        fs.renameSync(path.join(dir, item), path.join(destDir, item));
        moved.push(item);
      } catch (e) { logLine(`clean: could not move ${item}: ${e.message}`); }
    }
  }
  return moved;
}

async function cleanOutputs() {
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const fb = path.join(storyPath('frames'), `backup_${ts}`);
  const vb = path.join(storyPath('video'), `backup_${ts}`);
  fs.mkdirSync(fb, { recursive: true });
  fs.mkdirSync(vb, { recursive: true });

  const movedFrames = [];
  for (const pat of ['frame_*.png', 'char_*.png', 'chain_*.png']) {
    movedFrames.push(...moveMatches(storyPath('frames'), pat, fb));
  }
  const movedVideo = [];
  // Include the full-film narration artifacts: the per-chunk TTS files
  // (narr_chunk_*.mp3) and the assembled track (full_narration.mp3). If these
  // are NOT archived here, a new film reuses the previous film's cached audio
  // chunks — the classic "same speech every time" bug. The old per-frame
  // narration_*.mp3 naming is kept for back-compat cleanup.
  for (const pat of ['frame_*.mp4', 'narrated_*.mp4', 'narration_*.mp3', 'narr_chunk_*.mp3', 'full_narration.mp3', 'narr_chunk_sig.txt', 'final_story.mp4']) {
    movedVideo.push(...moveMatches(storyPath('video'), pat, vb));
  }

  logLine(`cleaned outputs -> ${fb} (${movedFrames.length} files), ${vb} (${movedVideo.length} files)`);
  return { backedUpTo: { frames: fb, video: vb }, moved: { frames: movedFrames, video: movedVideo } };
}

// ================================ AI INFLUENCER STUDIO ================================

const INFLUENCER_PROMPT = `You are a character designer for AI influencer generation. Given simple profile inputs, write ONE hyper-detailed physical description paragraph (200-300 words) that will be used VERBATIM in every image prompt to keep the person identical across all photos.

Include: exact face shape, ethnicity/skin tone with undertone, precise hair color+style+length, eye color+shape+lash detail, age, height/build/body shape, nose/lip/ jawline specifics, any distinguishing marks (moles, freckles, scars, tattoos), EXACT default wardrobe from top to bottom with colors/materials, accessories (jewelry, watches, piercings), and a one-line personality vibe. Do NOT include the character's name or backstory. Write as a continuous descriptive paragraph of physical appearance only. No preamble, no markdown, no headings — just the description text.`;

// LLM-expand the profile inputs into a locked physical description
async function expandInfluencerDescription(profile, model) {
  const inputs = Object.entries(profile).filter(([k]) => !['description', 'id', 'createdAt'].includes(k)).map(([k, v]) => `${k}: ${v}`).join('\n');
  const messages = [
    { role: 'system', content: INFLUENCER_PROMPT },
    { role: 'user', content: `Profile inputs:\n${inputs}\n\nWrite the locked physical description paragraph now.` }
  ];
  let content = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try { content = await chatCompletion(model, messages, 2000); if (content && content.length > 100) break; }
    catch (e) { inflLogLine(`influencer expand attempt ${attempt}: ${e.message}`); }
  }
  return content.trim();
}

// Generate 4 reference portraits to lock the character's look
async function generateInfluencerRefs(infl) {
  fs.mkdirSync(influencerDir(infl.id), { recursive: true });
  const refPrompts = [
    `candid smartphone selfie portrait, natural daylight, looking at camera with a soft genuine smile, slight head tilt, casual real-life influencer vibe, shot on iPhone front camera, shallow depth of field`,
    `candid 3/4 body street-style photo, natural window light from the left, relaxed confident pose, everyday influencer outfit, shot on phone, 50mm equivalent`,
    `candid full body outfit-of-the-day photo standing outdoors, golden hour glow, confident natural pose, real-life influencer aesthetic, photorealistic phone photography`,
    `candid close-up beauty portrait, head tilted slightly, soft golden-hour glow, freckle and pore detail visible, intimate warm real-life photo, 100mm macro look`
  ];
  inflSetPhase('infl-refs', refPrompts.length);
  inflLogLine(`generating ${refPrompts.length} reference portraits for "${infl.name}"`);
  infl.refs = infl.refs || [];
  for (let i = 0; i < refPrompts.length; i++) {
    const out = inflRefFile(infl.id, i + 1);
    if (fs.existsSync(out)) { inflLogLine(`ref ${i + 1}: exists, skip`); if (!infl.refs[i] || !infl.refs[i].path) infl.refs[i] = { path: `ref_${String(i + 1).padStart(2, '0')}.png` }; inflJob.done++; inflJob.ok++; continue; }
    const rawPrompt = `${infl.description} ${refPrompts[i]}, ultra realistic photorealistic 8K, natural skin texture, professional photography`;
    const prompt = sanitizePrompt(rawPrompt);
    const q = `${imageEndpoint(IMAGE_MODELS[0])}?prompt=${encodeURIComponent(prompt)}&model=${encodeURIComponent(IMAGE_MODELS[0])}&ratio=1:1`;
    let url = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const task = await submitTask(q, inflLogLine);
      if (!task) { inflLogLine(`ref ${i + 1}: submit attempt ${attempt} failed, retrying in 10s...`); await new Promise(r => setTimeout(r, 10000)); continue; }
      inflLogLine(`ref ${i + 1}: rendering (attempt ${attempt})...`);
      url = await waitTask(task, 25, inflLogLine);
      if (url) break;
      inflLogLine(`ref ${i + 1}: attempt ${attempt} failed, retrying in 10s...`);
      await new Promise(r => setTimeout(r, 10000));
    }
    if (url && await download(url, out)) { infl.refs[i] = { path: `ref_${String(i + 1).padStart(2, '0')}.png`, url }; inflJob.ok++; inflLogLine(`ref ${i + 1}: DONE`); }
    else { inflJob.failed.push(i + 1); inflLogLine(`ref ${i + 1}: FAILED`); }
    inflJob.done++;
    await saveInfluencer(infl);  // save after each ref so progress isn't lost on crash
  }
  await saveInfluencer(infl);
  inflLogLine(`influencer refs finished: ${inflJob.ok} ok, ${inflJob.failed.length} failed`);
  inflJob.phase = 'idle';
}

// Generate a content image for an influencer (with verbatim character description prepended)
async function generateInfluencerContent(infl, userPrompt, style, ratio, imageModel) {
  fs.mkdirSync(influencerDir(infl.id), { recursive: true });
  inflSetPhase('infl-image', 1);
  inflLogLine(`generating content image for "${infl.name}"`);
  const styled = applyStyle(userPrompt, style);
  const hasDesc = userPrompt.includes(infl.description.slice(0, 50));
  const imgQuality = ' Photorealistic smartphone photo quality. Natural lighting and shadows. Realistic human anatomy and hand interactions. No beauty filters. No artificial effects. No AI artifacts. Unpolished home phone recording aesthetics. Indistinguishable from a genuine smartphone photo taken by a real lifestyle influencer.';
  const rawPrompt = hasDesc ? `${styled}, ultra realistic photorealistic 8K, natural skin texture${imgQuality}` : `${infl.description} ${styled}, ultra realistic photorealistic 8K, natural skin texture${imgQuality}`;
  const fullPrompt = sanitizePrompt(rawPrompt);
  inflLogLine(`prompt length: ${fullPrompt.length} chars`);
  const q = `${imageEndpoint(imageModel)}?prompt=${encodeURIComponent(fullPrompt)}&model=${encodeURIComponent(imageModel)}&ratio=${encodeURIComponent(ratio)}`;

  // Retry up to 4 times — "All providers failed" is intermittent on PaxSenix
  let url = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const task = await submitTask(q, inflLogLine);
    if (!task) { inflLogLine(`content image: submit attempt ${attempt} failed, retrying in 10s...`); await new Promise(r => setTimeout(r, 10000)); continue; }
    inflLogLine(`content image: rendering (attempt ${attempt})...`);
    url = await waitTask(task, 25, inflLogLine);
    if (url) break;
    inflLogLine(`content image: attempt ${attempt} failed, retrying in 10s...`);
    await new Promise(r => setTimeout(r, 10000));
  }
  if (!url) { inflJob.failed.push('content'); inflJob.done = 1; inflLogLine('content image: FAILED after 4 attempts'); inflJob.phase = 'idle'; return null; }
  const cid = `c_${Date.now()}`;
  const out = inflContentFile(infl.id, cid, 'png');
  if (await download(url, out)) {
    // Upload to catbox.moe for a stable public URL (Grok video requires .png/.jpg URL)
    let publicUrl = url;
    try { publicUrl = await uploadToCatbox(out); } catch (e) { inflLogLine(`upload failed: ${e.message}, using original URL`); }
    infl.content = infl.content || [];
    infl.content.unshift({ id: cid, prompt: userPrompt, style, ratio, imagePath: `${cid}.png`, imageUrl: publicUrl, videoPath: null, createdAt: Date.now() });
    await saveInfluencer(infl);
    inflJob.ok = 1; inflJob.done = 1; inflLogLine(`content image: DONE — ${cid}`);
  } else { inflJob.failed.push('content'); inflJob.done = 1; inflLogLine('content image: DOWNLOAD FAILED'); }
  inflJob.phase = 'idle';
  return cid;
}

// Generate content using img2img (transform a reference image based on prompt)
// The reference IMAGE is the ground truth for appearance. The text prompt must
// ONLY describe the scene/action — NEVER the person's face/body, or the text
// overrides the image and breaks likeness preservation.
async function generateInfluencerContentImg2Img(infl, refUrl, userPrompt, style, ratio, imageModel) {
  fs.mkdirSync(influencerDir(infl.id), { recursive: true });
  inflSetPhase('infl-img2img', 1);
  inflLogLine(`generating img2img content for "${infl.name}"`);
  inflLogLine(`reference image: ${refUrl.slice(0, 80)}`);

  // The reference IMAGE is the identity. Strip any "Identity Consistency" blocks
  // (which often contain detailed text descriptions that override the photo)
  // and keep only scene/camera/lighting/outfit/photography instructions.
  let sceneOnly = userPrompt
    .replace(/Identity Consistency:?[\s\S]*?(?=\n\n[A-Z][a-zA-Z ]*:|$)/i, '')
    .replace(/Negative Prompt:?[\s\S]*?(?=\n\n[A-Z][a-zA-Z ]*:|$)/i, '')
    .trim();
  // Also remove hardcoded facial-feature paragraphs the LLM sometimes injects
  sceneOnly = sceneOnly.replace(/A woman in her (late twenties|twenties|.*?) with[\s\S]*?(?=\n\n|Scene:|Pose:|Camera:|Lighting:|Outfit:|Environment:|Photography:)/gi, '');
  sceneOnly = applyStyle(sceneOnly || 'doing an everyday lifestyle activity', style);
  const identityLock = 'CRITICAL: Preserve the EXACT face, hair, skin tone, and identity from the provided reference image. Do not alter or beautify facial features. ';
  const imgQuality = 'Photorealistic smartphone photo. Natural lighting. Realistic anatomy. No beauty filters. No AI artifacts.';
  const fullPrompt = sanitizePrompt(identityLock + sceneOnly + ' ' + imgQuality);
  inflLogLine(`cleaned scene prompt length: ${fullPrompt.length} chars`);

  let url = null;
  const i2iModel = (imageModel && img2ImgEndpoint(imageModel)) ? imageModel : 'seedream-5';
  const i2iEndpoint = img2ImgEndpoint(i2iModel);
  // Try the selected img2img model up to 3 times. Add image_strength to keep output close to ref.
  for (let attempt = 1; attempt <= 3; attempt++) {
    inflLogLine(`img2img: ${i2iModel} attempt ${attempt}/3...`);
    const postBody = JSON.stringify({ prompt: fullPrompt, model: i2iModel, ratio, image_urls: [refUrl], strength: 0.35, image_strength: 0.35 });
    let task = null;
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 30000);
      const res = await fetch(`${API}${i2iEndpoint}`, {
        method: 'POST', headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' }, body: postBody, signal: ac.signal
      });
      clearTimeout(timer);
      const j = await res.json().catch(() => ({}));
      if (res.ok && j.ok && j.task_url) { task = j.task_url; }
      else { inflLogLine(`img2img submit: ${JSON.stringify(j).slice(0, 120)}`); }
    } catch (e) { inflLogLine(`img2img submit: ${e.message}`); }

    if (task) {
      inflLogLine(`img2img: rendering...`);
      url = await waitTask(task, 15, inflLogLine);
      if (url) { inflLogLine(`img2img: SUCCESS`); break; }
      inflLogLine(`img2img: render failed`);
    }
    if (attempt < 3) await new Promise(r => setTimeout(r, 10000));
  }

  if (!url) {
    inflLogLine('img2img failed — falling back to text-to-image with character description...');
    return await generateInfluencerContent(infl, userPrompt, style, ratio, imageModel);
  }

  const cid = `c_${Date.now()}`;
  const out = inflContentFile(infl.id, cid, 'png');
  if (await download(url, out)) {
    infl.content = infl.content || [];
    infl.content.unshift({ id: cid, prompt: userPrompt, style, ratio, imagePath: `${cid}.png`, imageUrl: url, videoPath: null, img2img: true, createdAt: Date.now() });
    await saveInfluencer(infl);
    inflJob.ok = 1; inflJob.done = 1; inflLogLine(`img2img content: DONE — ${cid}`);
  } else { inflJob.failed.push('img2img'); inflJob.done = 1; inflLogLine('img2img: DOWNLOAD FAILED'); }
  inflJob.phase = 'idle';
  return cid;
}

// Animate an existing influencer content image into video via Grok Video
async function generateInfluencerVideo(infl, contentId, ratio, videoDuration = 6, customVideoPrompt = '') {
  const item = (infl.content || []).find(c => c.id === contentId);
  if (!item) { inflLogLine('video: content not found'); return; }
  fs.mkdirSync(influencerDir(infl.id), { recursive: true });
  inflSetPhase('infl-video', 1);
  inflLogLine(`generating ${videoDuration}s video for "${infl.name}" — ${contentId}`);

  let videoImageUrl = item.imageUrl;
  const localImagePath = inflContentFile(infl.id, contentId, 'png');
  if (!videoImageUrl && fs.existsSync(localImagePath)) {
    try {
      videoImageUrl = await uploadToImageHost(localImagePath);
      item.imageUrl = videoImageUrl;
      await saveInfluencer(infl);
    } catch (e) {
      inflLogLine(`upload for video failed: ${e.message}, trying stored URL`);
    }
  }

  const mode = videoImageUrl ? 'image-to-video' : 'text-to-video';
  const imgParam = videoImageUrl ? `&imageUrls=${encodeURIComponent(videoImageUrl)}` : '';
  // Keep the same person — emphasize identity preservation in animation
  const mandatoryStyle = ` VISUAL STYLE: Natural smartphone video quality. Slight realistic handheld shake. Smooth normal frame-rate motion. Authentic casual interactions and physics. Realistic sunlight and exposure adaptation. Stable main character consistency. Unpolished home phone recording aesthetics. No professional stabilization. No cinematic color grading. No beauty filters. No artificial effects. No AI artifacts or glitches. IMPORTANT GENERATION REQUIREMENTS: Consistent identity throughout the video. Realistic human anatomy and hand interactions. Natural walking and body movement. Physically correct lighting and shadows. Rapid memory-style jump cuts every 1-2 seconds. No duplicated people or objects. No facial distortions. No impossible movements. Preserve the casual smartphone home-video feeling from beginning to end.`;
  // Use custom video prompt if provided, otherwise build from item prompt
  const basePrompt = customVideoPrompt || `animate this exact person with natural subtle movement. Keep the same face, hair, skin, and clothing exactly as shown. ${item.prompt}. Smooth ${videoDuration}-second camera movement, natural animation, maintain visual consistency.`;
  const animPrompt = sanitizePrompt(basePrompt + mandatoryStyle);
  const mRatio = normalizeVideoRatio(ratio, 'grok-video', inflLogLine);
  const q = `/ai-video/grok-video?prompt=${encodeURIComponent(animPrompt)}&ratio=${encodeURIComponent(mRatio)}&type=${mode}${imgParam}`;
  let url = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const task = await submitTask(q, inflLogLine);
    if (!task) { inflLogLine(`video: submit attempt ${attempt} failed, retrying in 10s...`); await new Promise(r => setTimeout(r, 10000)); continue; }
    inflLogLine(`video: rendering (attempt ${attempt}, targeting ${videoDuration}s clip)...`);
    url = await waitTask(task, 25, inflLogLine);
    if (url) break;
    inflLogLine(`video: attempt ${attempt} failed, retrying in 10s...`);
    await new Promise(r => setTimeout(r, 10000));
  }
  if (!url) { inflJob.failed.push(contentId); inflJob.done = 1; inflLogLine('video: FAILED after 3 attempts'); inflJob.phase = 'idle'; return; }
  if (await download(url, inflContentFile(infl.id, contentId, 'mp4'))) {
    item.videoPath = `${contentId}.mp4`;
    await saveInfluencer(infl);
    inflJob.ok = 1; inflLogLine(`video: DONE — ${contentId}`);
  } else { inflJob.failed.push(contentId); inflJob.done = 1; inflLogLine('video: FAILED'); }
  inflJob.done = 1;
  inflJob.phase = 'idle';
}

// ================================ HTTP SERVER ================================

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.json': 'application/json' };
async function sendJson(res, code, obj) {
  obj = await assetVault.prepareResponse(code, obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

// ================================ AUTH (login / signup) ================================
// Zero-framework auth: scrypt password hashing + random session tokens.
// Users/sessions live in Postgres when DATABASE_URL is set (Vercel Postgres / Neon),
// otherwise a local JSON file fallback keeps local dev working with zero setup.
const AUTH_COOKIE = 'sb_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
// Stable secret used to sign session tokens. On serverless platforms (Vercel) every
// instance must share the same secret so a token minted by one instance verifies on
// any other. Derived from existing stable env vars; set SESSION_SECRET explicitly to
// control/rotate it. NOTE: rotating any of these env vars invalidates every session.
// Tokens validate without any server-side session store, which is what keeps logins
// working across Vercel cold starts and instance switches.
const SESSION_SECRET = process.env.SESSION_SECRET
  || process.env.PAXSENIX_API_KEY
  || process.env.AQUA_API_KEY
  || process.env.TAVILY_API_KEY
  || process.env.DATABASE_URL
  || 'storyboard-local-session-secret';
const trey6Frames=require('./trey6-frames').createTrey6Frames({
  secret:process.env.SESSION_SECRET||process.env.TREY6_API_KEY?.trim()||(SESSION_SECRET!=='storyboard-local-session-secret'?SESSION_SECRET:undefined),
  origin:process.env.TREY6_MEDIA_ORIGIN||(process.env.VERCEL_PROJECT_PRODUCTION_URL&&`https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`)
});
const USERS_FILE = path.join(storyPath('storyboard'), 'users.json');
const studioFrames = require('./studio-frames').createStudioFrames({
  getDb:async()=>{await initAuthStore();return authPool;},
  origin:process.env.TREY6_MEDIA_ORIGIN || (process.env.VERCEL_PROJECT_PRODUCTION_URL && `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`) || (process.env.VERCEL_URL && `https://${process.env.VERCEL_URL}`)
});
const SESSIONS_FILE = path.join(storyPath('storyboard'), 'sessions.json');

let authPool = null;      // pg.Pool when DATABASE_URL present
let authMode = 'file';    // 'pg' | 'file'
let authInitPromise = null;
const refreshMediaioUpload = createMediaioOAuth({
  getConfig: mediaioOAuthConfig, getDb: async () => { await initAuthStore(); return authPool; },
  file: IS_VERCEL ? null : path.join(ROOT, 'studio-jobs', 'mediaio-oauth.enc')
});

async function initAuthStore() {
  if (authInitPromise) return authInitPromise;
  authInitPromise = (async () => {
    const DATABASE_URL = process.env.DATABASE_URL || '';
    if (DATABASE_URL) {
      try {
        const { Pool } = require('pg');
        authPool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
        // Lazy-safe: verify connectivity + create tables
        await authPool.query(`CREATE TABLE IF NOT EXISTS sb_users (
          id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
          pass_hash TEXT NOT NULL, created_at BIGINT NOT NULL
        )`);
        // Credits / trial columns — added lazily so existing deployments get them
        // without a manual migration (ADD COLUMN IF NOT EXISTS is no-op once present).
        await authPool.query(`ALTER TABLE sb_users ADD COLUMN IF NOT EXISTS credits INT NOT NULL DEFAULT 0`);
        await authPool.query(`ALTER TABLE sb_users ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'trial'`);
        // One-time backfill: users created BEFORE the credits system shipped get
        // credits=0 from the column default and are locked out of every gated route
        // ("stuck after storyboard" for existing accounts). Grant the trial
        // allowance to any trial-plan user created before the credits launch.
        const CREDITS_LAUNCH_TS = 1756000000000; // ~2026-08-19 — credits system ship date
        const bf = await authPool.query(`UPDATE sb_users SET credits = $1 WHERE plan = 'trial' AND credits = 0 AND created_at < $2`, [TRIAL_CREDITS, CREDITS_LAUNCH_TS]);
        if (bf.rowCount) console.log(`[Auth] backfilled trial credits for ${bf.rowCount} legacy user(s)`);
        await authPool.query(`CREATE TABLE IF NOT EXISTS sb_sessions (
          token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at BIGINT NOT NULL
        )`);
        authMode = 'pg';
        console.log('[Auth] Postgres store ready (DATABASE_URL)');
      } catch (e) {
        console.log('[Auth] Postgres unavailable, using file fallback: ' + e.message);
        authPool = null; authMode = 'file';
      }
    } else {
      authMode = 'file';
      console.log('[Auth] file store (no DATABASE_URL)');
      if (IS_VERCEL) {
        // LAUNCH CRITICAL: on Vercel without Postgres, users.json lives in
        // per-instance /tmp — accounts VANISH across instances/cold starts and the
        // credit ledger is per-instance only, so the free-trial limit cannot
        // actually enforce. Logins still work (stateless tokens) but set up
        // Vercel Postgres/Neon + DATABASE_URL before launch.
        console.log('[Auth] ⚠ WARNING: no DATABASE_URL on Vercel — the free-trial credit system is per-instance only and user accounts do not persist. Add a Postgres database (Vercel Storage → Postgres) and set DATABASE_URL before launching.');
      }
    }
    await fsp.mkdir(storyPath('storyboard'), { recursive: true }).catch(() => {});
  })();
  return authInitPromise;
}

async function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const key = await new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, 64, (e, k) => e ? reject(e) : resolve(k)));
  return salt + ':' + key.toString('hex');
}

async function verifyPassword(password, stored) {
  const [salt, hex] = String(stored || '').split(':');
  if (!salt || !hex) return false;
  const storedBuf = Buffer.from(hex, 'hex');
  const key = await new Promise((resolve) =>
    crypto.scrypt(password, salt, 64, (e, k) => resolve(e ? null : k)));
  return key && key.length === storedBuf.length && crypto.timingSafeEqual(key, storedBuf);
}

async function findUserByEmail(email) {
  await initAuthStore();
  const e = String(email || '').toLowerCase().trim();
  if (authMode === 'pg') {
    const r = await authPool.query('SELECT * FROM sb_users WHERE email = $1', [e]);
    return r.rows[0] || null;
  }
  const users = await readJson(USERS_FILE) || [];
  return users.find(u => u.email === e) || null;
}

// ================================ CREDITS / TRIAL ================================
// Every new account gets a one-time trial allowance (TRIAL_CREDITS) — enough to
// generate roughly ONE short (~30s) film end-to-end. After that, generation
// routes refuse with 402 'out of credits' until an admin grants more (real
// billing plugs into the same chargeCredits / grantCredits seam later).
// FREE TRIAL: every new user gets enough credits for ONE ~30s film generated
// with omni-flash (8s clips): a 30s board = 4 frames → 4 images (16) + 4 videos
// (32) = 48 credits, plus headroom for one failed retry. Override via env.
const TRIAL_CREDITS = Number(process.env.TRIAL_CREDITS || 60);
const CREDIT_COSTS = {
  // video seconds are the base unit — 1 credit ≈ 1s of generated motion
  videosPerSec: 1,
  imagesPerSec: 0.5,
  flashloopI2I: 15,                  // one 15s scene first-frame image
  flashloopVideo: 8,                 // one ~8s omni-flash scene clip (image-to-video + chain anchor)
  influencerImage: 3,
  influencerRefs: 3,                 // per portrait, but capped inside the handler
  influencerVideo: 6,
  influencerAutoCreate: 30,
  generateFromTrend: 30,
  trendPrompts: 10,
  flashloopScript: 5                 // multi-scene LLM script (cheap but real)
};

// ===== PERSISTENT STORYBOARD JOB CACHE (Vercel cross-instance survival) =====
// Completed storyboards live here keyed by userId so a refresh after async job
// completion retrieves the result. Postgres or JSON fallback. 24h TTL.
const SB_JOBS_FILE = path.join(storyPath('storyboard'), 'sb_jobs.json');

async function saveStoryboardJob(userId, result) {
  userId=storyboardCacheKey(userId);
  const jobFile=storyboardScope.getStore()?path.join(storyPath('storyboard'),'sb_jobs.json'):SB_JOBS_FILE;
  await initAuthStore();
  const expires = Date.now() + 24 * 3600 * 1000; // 24h TTL
  if (authMode === 'pg') {
    try {
      await authPool.query(
        'CREATE TABLE IF NOT EXISTS sb_jobs (user_id TEXT PRIMARY KEY, result JSONB NOT NULL, expires_at BIGINT NOT NULL)'
      );
      await authPool.query(
        'INSERT INTO sb_jobs (user_id, result, expires_at) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO UPDATE SET result = $2, expires_at = $3',
        [userId, result, expires]
      );
    } catch (e) { logLine(`saveStoryboardJob pg failed: ${e.message}`); }
    return;
  }
  // FILE MODE
  const jobs = await readJson(jobFile) || {};
  jobs[userId] = { result, expires };
  await writeJson(jobFile, jobs);
}

async function loadStoryboardJob(userId) {
  userId=storyboardCacheKey(userId);
  const jobFile=storyboardScope.getStore()?path.join(storyPath('storyboard'),'sb_jobs.json'):SB_JOBS_FILE;
  await initAuthStore();
  const now = Date.now();
  if (authMode === 'pg') {
    try {
      const r = await authPool.query('SELECT result, expires_at FROM sb_jobs WHERE user_id = $1', [userId]);
      if (!r.rows[0]) return null;
      if (r.rows[0].expires_at < now) {
        await authPool.query('DELETE FROM sb_jobs WHERE user_id = $1', [userId]);
        return null;
      }
      return r.rows[0].result;
    } catch (e) { return null; }
  }
  // FILE MODE
  const jobs = await readJson(jobFile) || {};
  const entry = jobs[userId];
  if (!entry || entry.expires < now) {
    if (entry) { delete jobs[userId]; await writeJson(jobFile, jobs); }
    return null;
  }
  return entry.result;
}

async function clearStoryboardJob(userId) {
  userId=storyboardCacheKey(userId);
  const jobFile=storyboardScope.getStore()?path.join(storyPath('storyboard'),'sb_jobs.json'):SB_JOBS_FILE;
  await initAuthStore();
  if (authMode === 'pg') {
    try { await authPool.query('DELETE FROM sb_jobs WHERE user_id = $1', [userId]); } catch {}
    return;
  }
  const jobs = await readJson(jobFile) || {};
  delete jobs[userId];
  await writeJson(jobFile, jobs);
}

async function loadUserMeta(userId) {
  await initAuthStore();
  if (authMode === 'pg') {
    const r = await authPool.query('SELECT credits, plan FROM sb_users WHERE id = $1', [userId]);
    if (!r.rows[0]) return { credits: 0, plan: 'trial' };
    return { credits: Number(r.rows[0].credits) || 0, plan: r.rows[0].plan || 'trial' };
  }
  // FILE MODE on Vercel: /tmp/users.json is per-instance and wiped on cold
  // starts, so a user who signed up on instance A is INVISIBLE on instance B —
  // loadUserMeta returned 0 credits and every gated route 402'd, freezing the
  // app after the storyboard phase. Fix: a missing user in file mode gets the
  // fresh trial allowance (stateless tokens carry identity; the store can be
  // rebuilt). This is permissive but never blocks a paying flow incorrectly.
  const users = await readJson(USERS_FILE) || [];
  const u = users.find(x => x.id === userId);
  if (!u) {
    if (IS_VERCEL) return { credits: TRIAL_CREDITS, plan: 'trial' };
    return { credits: 0, plan: 'trial' };
  }
  // Backfill older file users that predate the credits field.
  if (typeof u.credits !== 'number') { u.credits = TRIAL_CREDITS; u.plan = u.plan || 'trial'; await writeJson(USERS_FILE, users); }
  return { credits: Number(u.credits) || 0, plan: u.plan || 'trial' };
}

// Atomically check + decrement credits. Returns {ok, remaining} — ok:false when
// the balance is too low (caller must abort BEFORE doing any generation work).
// Idempotent-ish: on failure nothing is debited.
async function chargeCredits(userId, amount) {
  await initAuthStore();
  const amt = Math.max(0, Math.round(Number(amount) || 0));
  if (amt === 0) return { ok: true, remaining: (await loadUserMeta(userId)).credits };
  if (authMode === 'pg') {
    const r = await authPool.query(
      'UPDATE sb_users SET credits = credits - $1 WHERE id = $2 AND credits >= $1 RETURNING credits',
      [amt, userId]);
    if (!r.rows.length) return { ok: false, remaining: (await loadUserMeta(userId)).credits };
    return { ok: true, remaining: Number(r.rows[0].credits) || 0 };
  }
  // FILE MODE on Vercel: user may legitimately be missing from this instance's
  // /tmp users.json (see loadUserMeta). Allow the charge and re-seed the record
  // locally so the balance tracks from here on.
  const users = await readJson(USERS_FILE) || [];
  let u = users.find(x => x.id === userId);
  if (!u) {
    if (IS_VERCEL) {
      u = { id: userId, credits: TRIAL_CREDITS, plan: 'trial' };
      users.push(u);
    } else return { ok: false, remaining: 0 };
  }
  if (typeof u.credits !== 'number') { u.credits = TRIAL_CREDITS; u.plan = u.plan || 'trial'; }
  if (u.credits < amt) return { ok: false, remaining: u.credits };
  u.credits -= amt;
  await writeJson(USERS_FILE, users);
  return { ok: true, remaining: u.credits };
}

// Refund credits (e.g. when a pre-charged async pipeline aborts before working).
async function refundCredits(userId, amount) {
  await initAuthStore();
  const amt = Math.max(0, Math.round(Number(amount) || 0));
  if (amt === 0) return;
  if (authMode === 'pg') {
    await authPool.query('UPDATE sb_users SET credits = credits + $1 WHERE id = $2', [amt, userId]).catch(() => {});
    return;
  }
  const users = await readJson(USERS_FILE) || [];
  const u = users.find(x => x.id === userId);
  if (u) { if (typeof u.credits !== 'number') u.credits = 0; u.credits += amt; await writeJson(USERS_FILE, users); }
}

// Admin grant (no real billing yet — operator grants credits manually via
// POST /api/admin/topup with the ADMIN_TOPUP_SECRET).
async function grantCredits(userId, amount) {
  await initAuthStore();
  const amt = Math.max(0, Math.round(Number(amount) || 0));
  if (authMode === 'pg') {
    await authPool.query('UPDATE sb_users SET credits = credits + $1 WHERE id = $2', [amt, userId]).catch(() => {});
    return loadUserMeta(userId);
  }
  const users = await readJson(USERS_FILE) || [];
  const u = users.find(x => x.id === userId);
  if (u) { if (typeof u.credits !== 'number') u.credits = 0; u.credits += amt; await writeJson(USERS_FILE, users); return loadUserMeta(userId); }
  return { credits: 0, plan: 'trial' };
}

async function createUser(email, name, password) {
  await initAuthStore();
  const e = String(email || '').toLowerCase().trim();
  const user = {
    id: crypto.randomBytes(16).toString('hex'),
    email: e, name: String(name || '').trim(),
    pass_hash: await hashPassword(password),
    created_at: Date.now(),
    credits: TRIAL_CREDITS,
    plan: 'trial'
  };
  if (authMode === 'pg') {
    await authPool.query('INSERT INTO sb_users (id, email, name, pass_hash, created_at, credits, plan) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [user.id, e, user.name, user.pass_hash, user.created_at, TRIAL_CREDITS, 'trial']);
  } else {
    const users = await readJson(USERS_FILE) || [];
    users.push(user);
    await writeJson(USERS_FILE, users);
  }
  return user;
}

// Mint a STATELESS session token. The token itself carries identity + expiry and is
// HMAC-signed with a stable shared secret, so validating it never needs a server-side
// session store. On Vercel the /tmp filesystem is per-instance and can be wiped between
// requests — stateless tokens keep sessions alive across cold starts / instance switches.
async function createSession(user) {
  const payload = { id: user.id, email: user.email, name: user.name, exp: Date.now() + SESSION_TTL_MS };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return body + '.' + sig;
}

// Verify a stateless session token: timing-safe HMAC signature check + expiry check,
// then decode the embedded identity. Returns {id,email,name} or null.
function verifySessionToken(token) {
  if (!token) return null;
  const i = token.lastIndexOf('.');
  if (i < 1) return null;
  const body = token.slice(0, i);
  const sig = token.slice(i + 1);
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  const a = Buffer.from(sig, 'base64url');
  const b = Buffer.from(expected, 'base64url');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!payload || !payload.id || typeof payload.exp !== 'number' || payload.exp <= Date.now()) return null;
  return { id: payload.id, email: payload.email || '', name: payload.name || '' };
}

async function getUserBySessionToken(token) {
  if (!token) return null;
  await initAuthStore();
  // Stateless path first — verifies on any instance with no shared storage.
  const signed = verifySessionToken(token);
  if (signed) return signed;
  // Legacy path: tokens minted by older builds that stored sessions server-side.
  if (authMode === 'pg') {
    const r = await authPool.query(
      'SELECT u.id, u.email, u.name FROM sb_sessions s JOIN sb_users u ON u.id = s.user_id WHERE s.token = $1 AND s.expires_at > $2',
      [token, Date.now()]);
    return r.rows[0] || null;
  }
  const sessions = await readJson(SESSIONS_FILE) || [];
  const s = sessions.find(x => x.token === token && x.expires_at > Date.now());
  if (!s) return null;
  const users = await readJson(USERS_FILE) || [];
  const u = users.find(x => x.id === s.user_id);
  return u ? { id: u.id, email: u.email, name: u.name } : null;
}

async function deleteSession(token) {
  if (!token) return;
  if (authMode === 'pg') {
    await authPool.query('DELETE FROM sb_sessions WHERE token = $1', [token]).catch(() => {});
  } else {
    const sessions = await readJson(SESSIONS_FILE) || [];
    await writeJson(SESSIONS_FILE, sessions.filter(s => s.token !== token));
  }
}

function readCookie(req, name) {
  const hdr = req.headers.cookie || '';
  for (const part of hdr.split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

// Session token from either the HttpOnly cookie (normal path) or an Authorization:
// Bearer header (client-side fallback). The cookie can be dropped by privacy
// settings / cross-site navigation, which used to bounce logged-in users back to
// the login form; the bearer fallback keeps the session alive.
function authToken(req) {
  return readCookie(req, AUTH_COOKIE) || bearerToken(req);
}

function setAuthCookie(res, token) {
  const secure = IS_VERCEL ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${AUTH_COOKIE}=${token}; HttpOnly; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}; SameSite=Lax${secure}`);
}

function clearAuthCookie(res) {
  res.setHeader('Set-Cookie', `${AUTH_COOKIE}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`);
}

// Redirect a page visitor to /login if they have no valid session (used for protected pages locally).
// New visitors land on the Create-account tab; the page still allows switching to "Log in".
async function requirePageAuth(req, res) {
  const user = await getUserBySessionToken(authToken(req));
  if (!user) {
    res.writeHead(302, { Location: '/login?mode=signup&next=' + encodeURIComponent((req.url || '/').split('?')[0]) });
    res.end();
    return null;
  }
  return user;
}

// Reject API calls without a valid session (returns 401). Also attaches the
// user's current credit balance + plan to req.user so the request can be gated
// downstream.
async function requireApiAuth(req, res) {
  if (req[STUDIO_WORKER]) return { ...req[STUDIO_WORKER].user };
  const user = await getUserBySessionToken(authToken(req));
  if (!user) { sendJson(res, 401, { error: 'auth required' }); return null; }
  try { const meta = await loadUserMeta(user.id); user.credits = meta.credits; user.plan = meta.plan; } catch (e) { user.credits = 0; user.plan = 'trial'; }
  return user;
}

// Charge `amount` credits to req.user. Aborts the request with 402 if the
// balance is too low. Returns true when the debit succeeded (caller proceeds),
// false when it sent the 402 and the caller should `return`.
// True for the site owner: either their email is in ADMIN_EMAILS (comma-separated
// env), OR they are the FIRST account ever created (owner = whoever signed up first).
// Owners never hit the credit limiter — the trial model is for new users only.
async function isOwnerUser(reqUser) {
  try {
    const admins = (process.env.ADMIN_EMAILS || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
    if (admins.length && admins.includes((reqUser.email || '').toLowerCase())) return true;
    // First-created account = owner
    if (authMode === 'pg') {
      const r = await authPool.query('SELECT id FROM sb_users ORDER BY created_at ASC LIMIT 1');
      return r.rows[0] && r.rows[0].id === reqUser.id;
    }
    const users = await readJson(USERS_FILE) || [];
    if (!users.length) return false;
    const first = [...users].sort((a, b) => (a.created_at || 0) - (b.created_at || 0))[0];
    return first && first.id === reqUser.id;
  } catch (e) { return false; }
}

async function requireCredits(req, res, amount, label) {
  // Local dev is unlimited — the trial/credit system only enforces on Vercel
  // (production). This keeps localhost friction-free for development.
  if (!IS_VERCEL) { req.user.credits = Infinity; return true; }
  // Owner bypass: ADMIN_EMAILS env OR first-created account never runs out.
  if (await isOwnerUser(req.user)) { req.user.credits = Infinity; return true; }
  const { ok, remaining } = await chargeCredits(req.user.id, amount);
  if (ok) { req.user.credits = remaining; return true; }
  req.user.credits = remaining;
  const need = Math.max(0, Math.round(Number(amount) || 0));
  sendJson(res, 402, {
    error: `Free trial used up — this action needs ${need} more credits. Your trial covered one free 30s video (omni-flash). Upgrade to keep creating.`,
    credits: remaining, needed: need, label: label || '',
    outOfCredits: true
  });
  return false;
}

// API clients can also authenticate with `Authorization: Bearer <token>` (the browser
// SPA itself authenticates via the HttpOnly sb_session cookie).
function bearerToken(req) { return (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim() || null; }
async function readBody(req) {
  const body = await new Promise((resolve, reject) => {
    let text = '';
    req.on('data', chunk => { text += chunk; if (text.length > 15e6) req.destroy(); });
    req.on('end', () => { try { resolve(text ? JSON.parse(text) : {}); } catch (error) { reject(error); } });
    req.on('error', reject);
  });
  // Resume in the request's async context before updating per-account settings.
  assetVault.setBody(body);
  modelscopeImages.setOptions(body?.modelscope);
  gizProvider.setOptions(body?.giz);
  return body;
}
async function runJobOnVercel(res, jobFn, successData = { ok: true }) {
  try {
    // jobFn may return extra response fields (e.g. the hosted narration URL) —
    // merge them into the success payload.
    const extra = await jobFn();
    return sendJson(res, 200, Object.assign({}, successData, (extra && typeof extra === 'object') ? extra : {}));
  }
  catch (e) { return sendJson(res, 500, { error: String(e.message || e) }); }
}

// Save uploaded base64 image as a reference photo.
// Uploads to catbox.moe for a permanent public URL that PaxSenix img2img can use directly.
async function saveUploadedRef(infl, dataUrl) {
  const match = dataUrl.match(/^data:image\/(\w+);base64,(.+)/);
  if (!match) throw new Error('invalid image data URL');
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  fs.mkdirSync(influencerDir(infl.id), { recursive: true });
  const filename = `ref_01.${ext}`;
  const outPath = path.join(influencerDir(infl.id), filename);
  const buf = Buffer.from(match[2], 'base64');
  await fsp.writeFile(outPath, buf);
  inflLogLine(`photo saved: ${filename} (${(buf.length / 1024).toFixed(0)}KB)`);

  // Upload to catbox.moe for a permanent public URL
  let publicUrl = null;
  try {
    publicUrl = await uploadToImageHost(outPath);
    inflLogLine(`uploaded to catbox: ${publicUrl}`);
  } catch (e) {
    inflLogLine(`catbox upload failed: ${e.message}`);
  }

  // Clear ALL old refs — replace with this one uploaded photo + its public URL
  infl.refs = [{ path: filename, uploaded: true, ...(publicUrl ? { url: publicUrl } : {}) }];
  await saveInfluencer(infl);
  return filename;
}

// ---------------- trend templates (Flashloop / SJinn grounding) ----------------
// Reads each trend's OWN example material (example videos + the real prompts that
// produced them, or SJinn's demo video + prose) and distils one template that every
// generated prompt must follow. Implementation lives in web/trend-template.js.
const trendTemplates = require('./trend-template')({
  fs, fsp, path, execFile, ffmpegBin, STORYBOARD_DIR: storyPath('storyboard'),
  logLine, isVercel: IS_VERCEL, parseJsonLenient, extractTrendContent,
  resolveTrendConcept, kebabToTitle, scrapeFlashloop, scrapeSjinn,
  chatText: (messages, maxTokens = 4000, temperature = 0.7) => chatWithLogfareFallback('logfare:auto', messages, maxTokens, temperature)
});

// Aliases used by the Flashloop/SJinn prompt writers.
const trendTemplateBlock = (t) => trendTemplates.trendTemplateBlock(t);
const enforceTrendTemplate = (prompt, template, kind) => trendTemplates.enforceTrendTemplate(prompt, template, kind);

const routeRequest = async (req, res) => {
  // Normalize URL for Vercel (catch-all / rewrites may alter req.url)
  let rawUrl = req.url || '/';
  if (IS_VERCEL) {
    // Prefer rewritten original path from vercel.json (?p=/api/a/b)
    try {
      const tmp = new URL(rawUrl, `http://localhost:${PORT}`);
      const rewritten = tmp.searchParams.get('p');
      if (rewritten && rewritten.startsWith('/')) {
        // Keep any extra query params (drop only p)
        tmp.searchParams.delete('p');
        const extra = tmp.searchParams.toString();
        rawUrl = rewritten + (extra ? (rewritten.includes('?') ? '&' : '?') + extra : '');
      }
    } catch {}
    const hdrPath = req.headers['x-invoke-path'] || req.headers['x-matched-path'] || req.headers['x-vercel-original-path'] || req.headers['x-forwarded-uri'];
    // Only use header path when we still look like the proxy endpoint
    if (hdrPath && typeof hdrPath === 'string' && (rawUrl.startsWith('/api/_route') || rawUrl.includes('[...path]') || rawUrl.startsWith('/api?'))) {
      const qs = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?')) : '';
      const cleanHdr = hdrPath.split('?')[0];
      rawUrl = (cleanHdr.startsWith('/') ? cleanHdr : '/' + cleanHdr) + qs;
    }
    // Catch-all sometimes yields /api/[...path] or path without /api prefix
    if (!rawUrl.startsWith('/api') && !rawUrl.startsWith('/frames') && !rawUrl.startsWith('/video') && !rawUrl.startsWith('/public')) {
      const bare = rawUrl.startsWith('/') ? rawUrl : '/' + rawUrl;
      if (bare !== '/' && !bare.startsWith('/?')) rawUrl = '/api' + bare;
    }
  }
  const u = new URL(rawUrl, `http://localhost:${PORT}`);
  let p = u.pathname;
  // Strip trailing slash except root
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  try {
    if (p === '/api/vault-cleanup') return assetVault.handleCleanup(req,res,IS_VERCEL?deadline=>Promise.all([studioFrames.cleanup(),trey6Frames.cleanup(deadline)]):undefined);
    if (IS_VERCEL&&p.startsWith('/api/studio-frame/')) return await studioFrames.handle(req,res,p);
    if (IS_VERCEL&&p.startsWith('/api/trey6/opening/')) return await trey6Frames.handle(req,res,u);
    // --- API ---
    if (p === '/api/status') {
      const statusUser = await getUserBySessionToken(authToken(req));
      if (statusUser) assetVault.setUser(statusUser, p);
      reapStaleJob();
      // A cancelled job stays "cancelling" until it goes quiet, so the UI can say
      // so instead of pretending the run finished. Once nothing has logged for a
      // while the unwind is over and the flag can drop.
      if (job.cancelling && job.lastProgressAt && Date.now() - job.lastProgressAt > 15000) job.cancelling = false;
      return sendJson(res, 200, job);
    }
    // Narration status for the UI badge: does a voice track exist, and does it
    // match the current storyboard's narration text (sig hash)?
    if (p === '/api/narration-status' && req.method === 'GET') {
      try {
        const { frames } = await storyDataFrom({});
        const sigFile = path.join(storyPath('video'), 'narr_chunk_sig.txt');
        const fullAudioPath = path.join(storyPath('video'), 'full_narration.mp3');
        const status = { hasAudio: fs.existsSync(fullAudioPath), matchesCurrent: false, withSpeech: frames.filter(f => f.narration || f.dialogue).length };
        if (status.hasAudio) {
          try {
            const sig = JSON.parse(fs.readFileSync(sigFile, 'utf8'));
            status.matchesCurrent = !!(sig && sig.hash === crypto.createHash('sha1').update(buildNarrationText(frames)).digest('hex'));
          } catch {}
        }
        return sendJson(res, 200, status);
      } catch (e) { return sendJson(res, 200, { hasAudio: false, matchesCurrent: false, withSpeech: 0, error: e.message }); }
    }
    if (p === '/api/health' || p === '/api/ping') return sendJson(res, 200, { ok: true, vercel: IS_VERCEL, path: p, url: rawUrl, hasKey: !!API_KEY, commit: (process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7) || 'local', deployedAt: process.env.VERCEL_DEPLOYMENT_ID ? 'vercel' : 'local', logfare: { key: !!LOGFARE_API_KEY, lastOkAt: logfareStatus.lastOkAt, lastModel: logfareStatus.lastModel, lastError: logfareStatus.lastError }, aqua: { key: !!AQUA_API_KEY, lastOkAt: aquaStatus.lastOkAt, lastModel: aquaStatus.lastModel, lastError: aquaStatus.lastError } });
    if (p === '/api/models') return sendJson(res, 200, { chat: MODELS, image: IMAGE_MODELS.concat([MODELSCOPE_IMAGE_MODEL, FLAMA_IMAGE_MODEL, ...XCLIS_IMAGE_MODELS.map(m => 'xclis:' + m), 'aqua:nanobanana-pro', 'aqua:agnes-image', 'aqua:qwen-image-3.0-pro', 'aqua:gpt-image-2.5-flare', 'aqua:gpt-image-2.5-sunburst'], LOGFARE_IMAGE_MODELS, NOVITA_IMAGE_MODELS.map(m => m.id),giz.models.filter(m=>m.kind==='image').map(m=>m.id),trey6.models.filter(m=>m.kind==='image').map(m=>m.id)), video: VIDEO_MODELS, trey6Models:trey6.models, gizModels:giz.models, musicModels:giz.models.filter(m=>m.kind==='music').map(m=>({id:m.id,label:m.label})), voices: VOICES, languages: LANGUAGES, narrationModes: NARRATION_MODES, narrationEngines: NARRATION_ENGINES, narrationVoices: { fish: VOICES, mimo: VOICES, logfare: LOGFARE_VOICES, ...Object.fromEntries(giz.models.filter(m=>m.kind==='speech').map(m=>[m.id,(m.input.properties.voice?.enum||['female','male']).map(id=>({id,label:id}))])) }, styles: STYLE_KEYS.map(k => ({ key: k, label: STYLES[k].label })) });

    // --- CREDITS ---
    if (p === '/api/credits' && req.method === 'GET') {
      const meta = await loadUserMeta(req.user.id);
      return sendJson(res, 200, { credits: meta.credits, plan: meta.plan, trialCredits: TRIAL_CREDITS });
    }
    // Operator-only manual grant (real billing plugs in here later). Requires the
    // ADMIN_TOPUP_SECRET env var (defaults to a local dev string).
    if (p === '/api/admin/topup' && req.method === 'POST') {
      const adminSecret = process.env.ADMIN_TOPUP_SECRET || 'sb-local-admin';
      if ((req.headers['x-admin-secret'] || '') !== adminSecret) return sendJson(res, 403, { error: 'forbidden' });
      const { userId, amount } = await readBody(req);
      if (!userId || !Number(amount)) return sendJson(res, 400, { error: 'userId + amount required' });
      const meta = await grantCredits(String(userId), Number(amount));
      return sendJson(res, 200, { ok: true, ...meta });
    }

    // --- AUTH ---
    if (p === '/api/auth/me' && req.method === 'GET') {
      const user = await getUserBySessionToken(authToken(req));
      if (!user) return sendJson(res, 401, { error: 'not logged in' });
      const meta = await loadUserMeta(user.id);
      return sendJson(res, 200, { user: { id: user.id, email: user.email, name: user.name, credits: meta.credits, plan: meta.plan, trialCredits: TRIAL_CREDITS } });
    }
    if (p === '/api/auth/signup' && req.method === 'POST') {
      const b = await readBody(req).catch(() => ({}));
      const email = String(b.email || '').toLowerCase().trim();
      const name = String(b.name || '').trim();
      const password = String(b.password || '');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(res, 400, { error: 'enter a valid email' });
      if (name.length < 2) return sendJson(res, 400, { error: 'enter your name' });
      if (password.length < 6) return sendJson(res, 400, { error: 'password must be at least 6 characters' });
      try {
        if (await findUserByEmail(email)) return sendJson(res, 409, { error: 'an account with this email already exists — try logging in' });
        const user = await createUser(email, name, password);
        const token = await createSession(user);
        setAuthCookie(res, token);
        return sendJson(res, 200, { ok: true, token, user: { id: user.id, email: user.email, name: user.name } });
      } catch (e) { return sendJson(res, 500, { error: 'signup failed: ' + (e.message || e) }); }
    }
    if (p === '/api/auth/login' && req.method === 'POST') {
      const b = await readBody(req).catch(() => ({}));
      const email = String(b.email || '').toLowerCase().trim();
      const password = String(b.password || '');
      const user = await findUserByEmail(email);
      if (!user || !(await verifyPassword(password, user.pass_hash))) return sendJson(res, 401, { error: 'invalid email or password' });
      const token = await createSession(user);
      setAuthCookie(res, token);
      return sendJson(res, 200, { ok: true, token, user: { id: user.id, email: user.email, name: user.name } });
    }
    if (p === '/api/auth/logout' && req.method === 'POST') {
      const token = authToken(req);
      await deleteSession(token);
      clearAuthCookie(res);
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/auth/user' && req.method === 'PUT') {
      const user = await requireApiAuth(req, res);
      if (!user) return;
      const b = await readBody(req).catch(() => ({}));
      const name = String(b.name || '').trim();
      if (name.length < 2) return sendJson(res, 400, { error: 'name too short' });
      if (authMode === 'pg') await authPool.query('UPDATE sb_users SET name = $1 WHERE id = $2', [name, user.id]);
      else {
        const users = await readJson(USERS_FILE) || [];
        const u = users.find(x => x.id === user.id); if (u) u.name = name;
        await writeJson(USERS_FILE, users);
      }
      // Re-issue the stateless session so the name embedded in the token stays current.
      setAuthCookie(res, await createSession({ id: user.id, email: user.email, name }));
      return sendJson(res, 200, { ok: true, user: { id: user.id, email: user.email, name } });
    }

    // Gate the rest of the API behind auth (all /api/* except auth + public endpoints above)
    if (p.startsWith('/api/') && req.method !== 'OPTIONS') {
      const user = await requireApiAuth(req, res);
      if (!user) return;
      req.user = user;
      assetVault.setUser(user, p);
    }

    if (await assetVault.handle(req, res, u)) return;

    // Only the private durable worker may submit/poll these checkpoints. Public
    // callers submit account-owned studio jobs, never another account's task ID.
    if(p==='/api/trey6/image'&&req.method==='POST'){
      if(!req[STUDIO_WORKER])return sendJson(res,403,{error:'Use the authenticated studio job queue.'});
      const body=await readBody(req),m=trey6.meta(body.model);
      if(m?.kind!=='image')return sendJson(res,400,{error:'Unsupported Trey6 image model.'});
      if(body.pollTask){
        const result=await trey6Provider.poll(body.pollTask);
        if(result.failed)return sendJson(res,502,{error:result.error});
        return result.url?sendJson(res,200,{imageUrl:result.url}):sendJson(res,202,{pending:true,task:body.pollTask});
      }
      const params={...body.params};
      trey6.shape(m.id,params);
      if(!String(process.env.TREY6_API_KEY||'').trim())return sendJson(res,503,{error:'Set TREY6_API_KEY on the server to use Trey6.'});
      if(body.applyVisualStyle){const identity=m.maxRefs&&params.references?.length?'Preserve the exact identity and wardrobe from the reference portraits. ':'';params.prompt=capProviderImagePrompt(applyStyle(identity+params.prompt,body.style));}
      if(!await requireCredits(req,res,CREDIT_COSTS.flashloopI2I,'Trey6 image'))return;
      const task=await trey6Provider.submit(m.id,params);
      return sendJson(res,202,{pending:true,task});
    }
    if(p==='/api/giz/media'&&req.method==='POST') {
      if(!req[STUDIO_WORKER])return sendJson(res,403,{error:'Use the authenticated studio job queue.'});
      const body=await readBody(req),m=giz.meta(body.model);
      if(!m)return sendJson(res,400,{error:'Unsupported Giz model.'});
      if(!body.pollTask){
        const params={...(body.params||{})};if(body.applyVisualStyle&&params.prompt){if(params.references?.length)params.prompt='Preserve the exact faces, hair, skin tone and wardrobe from all reference portraits. '+params.prompt;params.prompt=capProviderImagePrompt(applyStyle(params.prompt,body.style));}
        const settings={...(body.giz?.[m.id]||{})};if(body.referencePortrait){if(m.input.properties.size)settings.size='1024x1024';else if(m.input.properties.aspect)settings.aspect='1:1';}
        giz.shape(m.id,params,settings);
        if(!await requireCredits(req,res,m.kind==='image'?CREDIT_COSTS.flashloopI2I:m.kind==='video'?CREDIT_COSTS.flashloopVideo:1,'Giz '+m.kind))return;
        const task=await gizProvider.submit(m.id,params,settings);
        return sendJson(res,202,{ok:true,pending:true,task,taskUrl:task});
      }
      let result;try{result=await gizProvider.poll(body.pollTask);}catch(e){if(e.permanent)throw e;return sendJson(res,202,{ok:true,pending:true,task:body.pollTask,taskUrl:body.pollTask});}
      if(result.failed)return sendJson(res,502,{error:result.error});
      if(!result.url)return sendJson(res,202,{ok:true,pending:true,task:body.pollTask,taskUrl:body.pollTask});
      // Speech and music checkpoints read audioUrl; image checkpoints read imageUrl.
      return sendJson(res,200,{ok:true,imageUrl:m.kind==='image'?result.url:undefined,audioUrl:['speech','music'].includes(m.kind)?result.url:undefined,urls:result.urls,output:result.output});
    }

    if (p === '/api/tasks' || p.startsWith('/api/tasks/')) {
      try {
        if(p==='/api/tasks'&&req.method==='GET')return sendJson(res,200,await taskHub.list(req.user));
        if(p==='/api/tasks/heartbeat'&&req.method==='POST')return sendJson(res,200,await taskHub.heartbeat(req.user,(await readBody(req)).tasks));
        if(req.method==='DELETE'){
          const task=await taskHub.cancel(req.user,decodeURIComponent(p.slice('/api/tasks/'.length)));
          return sendJson(res,task?200:404,task?{ok:true,task}:{error:'Task not found.'});
        }
        return sendJson(res,404,{error:'Task endpoint not found.'});
      }catch(e){return sendJson(res,e.statusCode||503,{error:e.message});}
    }

    if (p === '/api/workspaces' || p.startsWith('/api/workspaces/')) {
      try {
        if (p === '/api/workspaces' && req.method === 'GET') {
          return sendJson(res, 200, { ok: true, workspaces: await workspaceStore.list(req.user.id), persistence: authMode === 'pg' ? 'pg' : (IS_VERCEL ? 'client' : 'file') });
        }
        if (p === '/api/workspaces' && req.method === 'POST') {
          const body = await readBody(req);
          const workspace = await workspaceStore.create(req.user, body);
          return sendJson(res, 201, { ok: true, workspace });
        }
        const match = /^\/api\/workspaces\/([a-zA-Z0-9_-]{4,80})$/.exec(p);
        if (match && req.method === 'PATCH') {
          const body = await readBody(req);
          const workspace = await workspaceStore.update(req.user, match[1], body);
          return sendJson(res, workspace ? 200 : 404, workspace ? { ok: true, workspace } : { error: 'Workspace not found.' });
        }
        if (match && req.method === 'DELETE') {
          const deleted = await workspaceStore.remove(req.user, match[1]);
          return sendJson(res, deleted ? 200 : 404, deleted ? { ok: true } : { error: 'Workspace not found.' });
        }
        return sendJson(res, 405, { error: 'Method not allowed.' });
      } catch (e) { return sendJson(res, e.statusCode || 500, { error: e.message }); }
    }

    if (p === '/api/studio-jobs' || p.startsWith('/api/studio-jobs/')) {
      try {
        if (p === '/api/studio-jobs' && req.method === 'POST') {
          const body = await readBody(req);
          if ((body?.kind === 'storyboard' && body.videoModel === flama.VIDEO_MODEL && !['combine','references','images','narration'].includes(body.mode)) || (body?.model === flama.VIDEO_MODEL && !['storyboard','prompt','image'].includes(body.kind))) flamaVideo.requireKey();
          if ((body?.kind === 'storyboard' && body.videoModel === mediaio.VIDEO_MODEL && !['combine','references','images','narration'].includes(body.mode)) || (body?.model === mediaio.VIDEO_MODEL && !['storyboard','prompt','image'].includes(body.kind))) mediaioVideo.requireConfig();
          const result = await studioJobs.start(req.user, body);
          return sendJson(res,202,{ok:true,job:result});
        }
        if (p === '/api/studio-jobs' && req.method === 'GET') return sendJson(res,200,{ok:true,jobs:await studioJobs.list(req.user,u.searchParams.get('source'))});
        const match = /^\/api\/studio-jobs\/([a-f0-9-]{36})$/.exec(p);
        if (match && ['GET','DELETE'].includes(req.method)) {
          const result = req.method === 'DELETE' ? await studioJobs.cancel(req.user,match[1]) : await studioJobs.get(req.user,match[1]);
          return sendJson(res,result ? 200 : 404,result ? {ok:true,job:result} : {error:'Job not found.'});
        }
        return sendJson(res,404,{error:'Job endpoint not found.'});
      } catch(e) { return sendJson(res,e.statusCode||503,{error:e.message}); }
    }

    if (p === '/api/cancel' && req.method === 'POST') {
      reapStaleJob();
      if (job.phase !== 'idle') {
        job.cancelRequested = true;
        const was = job.phase;
        logLine('cancel requested — stopping current task...');
        // Release the busy flag so a new run is not blocked, but record that work
        // may still be unwinding. Reporting a plain idle here is what let a second
        // job stack on top of a still-running one: the UI showed idle while frames
        // were rendering, so the user clicked again immediately.
        releaseJob({ cancelling: true });
        return sendJson(res, 200, { ok: true, cancelled: was, cancelling: true });
      }
      return sendJson(res, 200, { ok: true, cancelled: null });
    }

    if (p === '/api/force-clean' && req.method === 'POST') {
      await clearStoryboardJob(req.user.id);
      if (!IS_VERCEL || storyboardScope.getStore()) {
        releaseJob();
        job.cancelRequested = true;
        await cleanOutputs();
        await Promise.all(['charsJson', 'framesJson'].map(key => fsp.rm(storyPath(key), { force: true })));
        Object.assign(job, { total:0, done:0, ok:0, failed:[], log:[], startedAt:null, lastProgressAt:null });
      }
      return sendJson(res, 200, { ok: true, cleaned: true });
    }

    if (p === '/api/characters') {
      if (IS_VERCEL) return sendJson(res, 200, { characters: [], clientBoard: true });
      const chars = await readJson(storyPath('charsJson')) || [];
      for (const c of chars) { c.hasRef = fs.existsSync(charRefFile(c.id)); }
      return sendJson(res, 200, { characters: chars });
    }

    if (p === '/api/frames') {
      if (IS_VERCEL) return sendJson(res, 200, { characters: [], frames: [], hasFinal: false, clientBoard: true });
      const frames = await readJson(storyPath('framesJson')) || [];
      const chars = await readJson(storyPath('charsJson')) || [];
      for (const f of frames) { f.hasImage = fs.existsSync(frameFile(f.frame)); f.hasVideo = fs.existsSync(videoFile(f.frame)); }
      const finalStat = await fsp.stat(path.join(storyPath('video'), 'final_story.mp4')).catch(() => null);
      const hasFinal = !!finalStat && finalStat.size > 0;
      return sendJson(res, 200, { characters: chars, frames, hasFinal, finalVersion: finalStat?.mtimeMs || null });
    }

    if (p === '/api/storyboard' && req.method === 'POST') {
      reapStaleJob();
      if (job.phase !== 'idle') return sendJson(res, 409, { error: 'busy' });
      const { script, model, duration, look, language, clipDuration, style, workspaceCharacters } = await readBody(req);
      if (!script || script.trim().length < 10) return sendJson(res, 400, { error: 'script too short' });
      const targetDuration = Math.max(10, Math.min(600, Number(duration) || 120));
      const secPerFrame = Number(clipDuration) || 6;
      setPhase('storyboard', 1); logLine(`storyboard generation: ${model || MODELS[0]} — target ${targetDuration}s — ${secPerFrame}s per clip — style: ${STYLES[style]?.label || 'Cinematic'} — language: ${LANGUAGES.find(l => l.id === language)?.label || 'English'}`);
  if (IS_VERCEL || req[STUDIO_WORKER]) return (async () => {
    try {
      const { characters, frames } = await generateStoryboard(script, model || MODELS[0], targetDuration, look || '', language || DEFAULT_LANGUAGE, secPerFrame, style, { workspaceCharacters });
      job.ok = 1; job.done = 1;
      const totalDur = frames.reduce((s, f) => s + (f.duration_sec || 0), 0);
      logLine(`storyboard ready: ${characters.length} characters, ${frames.length} frames (${totalDur}s total)`);
      job.phase = 'idle';
      // Return this run's board inline. The browser owns the copy used across
      // Vercel instances; unscoped /tmp files never hydrate another request.
      return sendJson(res, 200, { ok: true, characters, frames });
    } catch (e) {
      job.phase = 'idle';
      return sendJson(res, 500, { error: String(e.message || e) });
    }
  })();
      (async () => {
        try {
          const { characters, frames } = await generateStoryboard(script, model || MODELS[0], targetDuration, look || '', language || DEFAULT_LANGUAGE, secPerFrame, style, { workspaceCharacters });
          job.ok = 1; job.done = 1;
          const totalDur = frames.reduce((s, f) => s + (f.duration_sec || 0), 0);
          logLine(`storyboard ready: ${characters.length} characters, ${frames.length} frames (${totalDur}s total)`);
        } catch (e) { job.failed.push(0); logLine(`storyboard FAILED: ${e.message}`); }
        job.phase = 'idle';
      })();
      return sendJson(res, 202, { started: true });
    }

    if (p === '/api/run-all' && req.method === 'POST') {
      const body = await readBody(req);
      if ([flama.VIDEO_MODEL, mediaio.VIDEO_MODEL].includes(body.videoModel)) return sendJson(res, 409, { error: 'Submit this video model through the saved studio job queue.' });
        // POLL requests must NEVER be rejected as busy. Polling is how the client
        // WAITS for a job, and the poll branch below has its own state machine
        // (pending / result / timeout). Applying the submit-time busy guard here
        // meant a poll landing on any instance with a stale non-idle phase got a
        // 409 {error:'busy'}, which the client surfaced as "pipeline failed: busy"
        // — killing runs that were progressing perfectly.
        // Submit mode still force-reaps first: the user clicking run is an explicit
        // signal to clear a stuck job.
        if (!body.pollStoryboard) {
          reapStaleJob(true);
          if (job.phase !== 'idle') return sendJson(res, 409, { error: 'busy' });
        }
      const script = (body.script || '').trim();
      // Script validation is SUBMIT-only: a poll request carries no script, so
      // checking it here returned 400 "script too short" for every poll (masked
      // until now by the busy guard firing first).
      if (!body.pollStoryboard && script.length < 10) return sendJson(res, 400, { error: 'script too short' });
      const targetDuration = Math.max(10, Math.min(600, Number(body.duration) || 120));
      const narrationMode = body.narrationMode || DEFAULT_NARRATION_MODE;
      const language = body.language || DEFAULT_LANGUAGE;
      const secPerFrame = Number(body.clipDuration) || 6;

      // ==================== VERCEL AUTO PIPELINE ====================
      // Async storyboard job pattern: submit returns job ID immediately, client polls
      // for completion. Completed jobs are saved to persistent storage (Postgres or JSON)
      // so they survive page refreshes and cross-instance requests.
      if (IS_VERCEL) {
        const pipelineCost = Math.ceil(targetDuration * (CREDIT_COSTS.imagesPerSec + CREDIT_COSTS.videosPerSec));
        
        // Poll mode: check persistent storage first, then ephemeral job state.
        // A poll can land on ANY Vercel instance while the job runs on another, so
        // the "running" state must live in storage too. Without this marker a poll
        // on a foreign instance sees no saved result and no in-memory sbJobId and
        // answers 404 — which the client treats as a fatal failure and kills a
        // perfectly healthy run.
        if (body.pollStoryboard) {
          const saved = await loadStoryboardJob(req.user.id);
          if (saved) {
            // A pending marker means the job is still running (on some instance).
            if (saved.pending) {
              const age = Date.now() - (Number(saved.startedAt) || 0);
              if (age < STORYBOARD_JOB_TIMEOUT_MS) {
                return sendJson(res, 202, { pending: true, jobId: saved.jobId || null, elapsed: Math.round(age / 1000) });
              }
              // Ran past the timeout — the worker died (frozen invocation, killed
              // function). Clear the marker so the UI stops polling a corpse.
              await clearStoryboardJob(req.user.id);
              return sendJson(res, 500, { error: `storyboard job timed out after ${Math.round(STORYBOARD_JOB_TIMEOUT_MS / 60000)}m` });
            }
            // Completed or failed earlier — consume it.
            await clearStoryboardJob(req.user.id);
            if (saved.ok === false) {
              return sendJson(res, 500, { error: saved.error || 'Storyboard generation failed' });
            }
            return sendJson(res, 200, saved);
          }
          // No storage marker. Fall back to same-instance ephemeral state.
          if (job.sbJobId) {
            if (job.phase === 'storyboard') {
              return sendJson(res, 202, { pending: true, jobId: job.sbJobId });
            } else if (job.sbResult) {
              const result = job.sbResult;
              job.sbJobId = null;
              job.sbResult = null;
              job.phase = 'idle';
              await saveStoryboardJob(req.user.id, result);
              return sendJson(res, 200, result);
            }
          }
          // Nothing in storage and nothing here. If this is the FIRST poll (the
          // client probes before submitting) there is genuinely no job, so 404 is
          // correct — the client uses that to start a new run.
          return sendJson(res, 404, { error: 'No storyboard job found' });
        }
        
        // Submit mode: generate the storyboard SYNCHRONOUSLY in this request.
        //
        // This used to return 202 and run the work in a detached promise, with the
        // client polling for the result. That pattern depends on two things this
        // deployment does not have:
        //   1. work started after the response is allowed to finish (Vercel freezes
        //      it), and
        //   2. job state shared across instances (it is stored in Postgres only when
        //      DATABASE_URL is set; otherwise it is a per-instance /tmp file).
        // With neither, the client polled forever: some instances returned the
        // pending marker, others 404'd, and the storyboard never arrived.
        //
        // /api/storyboard already generates synchronously on Vercel with a 270s
        // internal budget, and the client waits up to 285s, so this fits the
        // function limit without any cross-instance state at all.
        if (!(await requireCredits(req, res, pipelineCost, 'create full film'))) return;
        const chargedAmount = pipelineCost;
        const jobId = `sb_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
        job.cancelRequested = false;
        job.cancelling = false;
        setPhase('storyboard', 1);
        logLine(`auto pipeline (vercel sync): storyboard — ${body.model || MODELS[0]} — target ${targetDuration}s — ${secPerFrame}s per clip — job ${jobId}`);
        try {
          const sb = await generateStoryboard(script, body.model || MODELS[0], targetDuration, body.look || '', language, secPerFrame, body.style, { workspaceCharacters: body.workspaceCharacters });
          const characters = sb.characters, frames = sb.frames;
          if (job.cancelRequested) {
            logLine(`auto pipeline: cancelled during storyboard — discarding result (job ${jobId})`);
            job.phase = 'idle';
            await refundCredits(req.user.id, chargedAmount);
            return sendJson(res, 409, { error: 'cancelled' });
          }
          logLine(`auto pipeline: storyboard ready — ${characters.length} characters, ${frames.length} frames — job ${jobId}`);
          job.phase = 'idle';
          // Return the storyboard inline. No marker, no polling, no shared state.
          return sendJson(res, 200, {
            ok: true, phase: 'storyboard-done', characters, frames,
            remaining: ['char-refs', 'images', 'videos', 'narration', 'combine'],
            pipelineCost: chargedAmount, jobId
          });
        } catch (e) {
          logLine(`auto pipeline: storyboard failed — ${e.message} — job ${jobId}`);
          job.phase = 'idle';
          await refundCredits(req.user.id, chargedAmount);
          return sendJson(res, 500, { error: String(e.message || e) });
        }
      }

      // ==================== LOCAL / SELF-HOSTED AUTO PIPELINE ====================
      // Pre-charge the whole pipeline up front (storyboard is free; images +
      // videos make up the bulk). Refunded if the pipeline aborts at storyboard.
      const pipelineCost = Math.ceil(targetDuration * (CREDIT_COSTS.imagesPerSec + CREDIT_COSTS.videosPerSec));
      if (!(await requireCredits(req, res, pipelineCost, 'create full film'))) return;
      const chargedAmount = pipelineCost;
      (async () => {
        let characters = [], frames = [];
        try {
          setPhase('cleanup', 1); logLine('auto pipeline: archiving old outputs...');
          await cleanOutputs(); job.done = 1; job.ok = 1;

          setPhase('storyboard', 1); logLine(`auto pipeline: storyboard — ${body.model || MODELS[0]} — target ${targetDuration}s — ${secPerFrame}s per clip — narration: ${narrationMode} — language: ${language}`);
          const sb = await generateStoryboard(script, body.model || MODELS[0], targetDuration, body.look || '', language, secPerFrame, body.style, { workspaceCharacters: body.workspaceCharacters });
          characters = sb.characters; frames = sb.frames;
          job.done = 1; job.ok = 1;
          logLine(`auto pipeline: storyboard ready — ${characters.length} characters, ${frames.length} frames`);
        } catch (e) { logLine(`auto pipeline FAILED at storyboard: ${e.message}`); await refundCredits(req.user.id, chargedAmount); job.phase = 'idle'; return; }

        // If prompt-vocalized mode: embed narration into video animation prompts
        let videoFrames = frames;
        if (narrationMode === 'prompt') {
          logLine('prompt-vocalized mode: embedding narration into video prompts');
          videoFrames = vocalizeAnimationPrompts(frames);
        }

        const steps = [
          ['char-refs', () => generateCharRefs(characters, body.imageModel || IMAGE_MODELS[0], body.style || 'cinematic')],
          ['images', () => generateImages(frames, body.imageModel || IMAGE_MODELS[0], body.ratio || '16:9', body.style || 'cinematic', body.consistency !== false, characters)]
        ];
        if (narrationMode === 'prompt') {
          logLine('prompt-vocalized mode: narration embedded in video prompts, no TTS');
        }
        steps.push(['videos', () => generateVideos(videoFrames, body.ratio || '16:9', body.videoModel || DEFAULT_VIDEO_MODEL, body.chainContinuity === true, { resolution: body.resolution })]);          steps.push(['combine', () => combineFilm(frames, body.ratio || '16:9', narrationMode, { resolution: body.resolution, narrVol: body.narrVolume, origVol: body.origVolume, clipUrls: body.clipUrls, imageModel: body.imageModel, narrationUrl: body.narrationUrl })]);
        // After combine: generate full narration TTS and overlay on final video
        if (narrationMode === 'tts') {
          const engine = body.narrationEngine || body.engine || DEFAULT_NARRATION_ENGINE;
          steps.push(['narration', () => { setPhase('narration', 1); return generateFullNarration(frames, body.voice || DEFAULT_VOICE, language, engine, { narrVol: body.narrVolume, origVol: body.origVolume, clipUrls: body.clipUrls }).then(() => { job.phase = 'idle'; }); }]);
        }
        // Vault: archive LAST so the saved copy is the final cut — the narration
        // step rewrites final_story.mp4 after combine. archiveToVault no-ops when
        // no finished film exists (a failed combine never adds a vault entry).
        steps.push(['vault', () => archiveToVault({ title: body.title || script, filePath: path.join(storyPath('video'), 'final_story.mp4'), frames, ratio: body.ratio || '16:9' })]);

        for (const [name, fn] of steps) {
          if (job.cancelRequested) { logLine('auto pipeline cancelled by user'); break; }
          try { await fn(); }
          catch (e) { logLine(`auto pipeline: ${name} failed: ${e.message} — continuing`); job.phase = 'idle'; }
        }
        const finalPath = path.join(storyPath('video'), 'final_story.mp4');
        logLine(fs.existsSync(finalPath)
          ? `auto pipeline COMPLETE — final film ready (${(fs.statSync(finalPath).size / 1048576).toFixed(1)} MB)`
          : 'auto pipeline finished but final film is missing');
        job.phase = 'idle';
      })();
      return sendJson(res, 202, { started: true });
    }

    if (p === '/api/char-refs' && req.method === 'POST') {
      reapStaleJob();
      if (job.phase !== 'idle') return sendJson(res, 409, { error: 'busy' });
      const body = await readBody(req).catch(() => ({}));
      if (isFlamaImageModel(body.imageModel) && !getFlamaKey()) return sendJson(res, 503, { error: 'Set FLAMA_API_KEY (or AI_API_KEY) to use Nano Banana 2.1 via Flama.' });
      let { chars } = await storyDataFrom(body);
      if (!chars.length) return sendJson(res, 400, { error: 'no characters — generate storyboard first' });
      const requestedIds = Array.isArray(body.force) ? body.force.map(String) : null;
      const targets = requestedIds ? chars.filter(c => requestedIds.includes(c.id)) : chars;
      if (!targets.length) return sendJson(res, 400, { error: 'no matching characters' });
      if (IS_VERCEL && (isAquaImageModel(body.imageModel) || isModelscopeImageModel(body.imageModel) || isFlamaImageModel(body.imageModel)) && targets.length > 1) {
        return sendJson(res, 409, { code: 'STORYBOARD_CLIENT_UPDATE_REQUIRED',
          error: 'Refresh Storyboard with Ctrl+Shift+R to load the current image workflow, reselect your image model, then retry Character References. Your storyboard is retained.',
          max_images_per_request: 1, commit: (process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0,7) });
      }
      if (body.force === true) { for (const c of chars) { if (hasLockedCameoRef(c, null)) continue; try { fs.unlinkSync(charRefFile(c.id)); } catch {} } }
      else if (Array.isArray(body.force)) { for (const id of body.force) { try { fs.unlinkSync(charRefFile(id)); } catch {} } }
      if (IS_VERCEL || req[STUDIO_WORKER]) return (async () => {
        try {
          await generateCharRefs(chars, body.imageModel || IMAGE_MODELS[0], body.style || 'cinematic', { only: requestedIds });
          job.phase = 'idle';
          // Return refreshed characters (incl. reference_image_url) so the client keeps
          // its copy in sync even though /api/status is per-instance on Vercel.
          const failed = targets.filter(c => c.reference_error || (!fs.existsSync(charRefFile(c.id)) && !hasLockedCameoRef(c, requestedIds))).map(c => c.id);
          const errors = targets.filter(c => c.reference_error).map(c => ({ character: c.id, ...c.reference_error }));
          return sendJson(res, 200, { ok: !failed.length, failed, errors, characters: chars,
            ...(failed.length ? { error: errors.map(e => `${e.character}: ${e.message}`).join('; ') || `Character references failed: ${failed.join(', ')}` } : {}) });
        } catch (e) { job.phase = 'idle'; return sendJson(res, 500, { error: String(e.message || e) }); }
      })();
      generateCharRefs(chars, body.imageModel || IMAGE_MODELS[0], body.style || 'cinematic', { only: requestedIds }).catch(e => { logLine(`char-refs crash: ${e.message}`); job.phase = 'idle'; });
      return sendJson(res, 202, { started: true, count: targets.length });
    }

    if (p === '/api/images' && req.method === 'POST') {
      reapStaleJob();
      if (job.phase !== 'idle') return sendJson(res, 409, { error: 'busy' });
      const body = await readBody(req).catch(() => ({}));
      if (isFlamaImageModel(body.imageModel) && !getFlamaKey()) return sendJson(res, 503, { error: 'Set FLAMA_API_KEY (or AI_API_KEY) to use Nano Banana 2.1 via Flama.' });
      let { frames } = await storyDataFrom(body);
      if (!frames.length) return sendJson(res, 400, { error: 'no frames — generate storyboard first' });
      if (Array.isArray(body.frames) && body.frames.length) {
        const wanted = new Set(body.frames.map(Number));
        frames = frames.filter(f => wanted.has(f.frame));
      }
      if (IS_VERCEL && (isAquaImageModel(body.imageModel) || isModelscopeImageModel(body.imageModel) || isFlamaImageModel(body.imageModel)) && frames.length > 1) {
        return sendJson(res, 409, { code: 'STORYBOARD_CLIENT_UPDATE_REQUIRED',
          error: 'Refresh Storyboard with Ctrl+Shift+R to load the current image workflow, reselect your image model, then retry Images. Your storyboard is retained.',
          max_images_per_request: 1, commit: (process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0,7) });
      }
      if (Array.isArray(body.frames) && body.frames.length) {
        for (const f of frames) { try { fs.unlinkSync(frameFile(f.frame)); } catch {} }
      }
      // Credit gate: ~1 image per second of footage (imagesPerSec).
      const imgCost = Math.max(1, Math.round(frames.reduce((s, f) => s + (f.duration_sec || 6), 0) * CREDIT_COSTS.imagesPerSec));
      if (!(await requireCredits(req, res, imgCost, 'generate images'))) return;
      const { chars } = await storyDataFrom(body);
      if (IS_VERCEL || req[STUDIO_WORKER]) return runJobOnVercel(res, async () => {
        await generateImages(frames, body.imageModel || IMAGE_MODELS[0], body.ratio || '16:9', body.style || 'cinematic', body.consistency !== false, chars);
        job.phase = 'idle';
        // Truth-check: only claim success for frames whose PNG actually landed on
        // disk — report the rest as `failed` so the client retries them.
        const failed = frames.filter(f => f.image_error || !fs.existsSync(frameFile(f.frame))).map(f => f.frame);
        const errors = frames.filter(f => f.image_error).map(f => ({ frame: f.frame, ...f.image_error }));
        return { ok: !failed.length, failed, errors, frames };
      });
      generateImages(frames, body.imageModel || IMAGE_MODELS[0], body.ratio || '16:9', body.style || 'cinematic', body.consistency !== false, chars).catch(e => { logLine(`images crash: ${e.message}`); job.phase = 'idle'; });
      return sendJson(res, 202, { started: true, count: frames.length });
    }

    if (p === '/api/videos' && req.method === 'POST') {
      reapStaleJob();
      const body = await readBody(req).catch(() => ({}));
      if ([flama.VIDEO_MODEL, mediaio.VIDEO_MODEL].includes(body.videoModel)) return sendJson(res, 409, { error: 'Submit this video model through the saved studio job queue.' });
      // POLL requests must NEVER be rejected as busy: on Vercel each poll is a
      // fresh invocation finishing a Novita task submitted earlier (two-phase
      // render below), and the submit-time busy guard would kill healthy renders.
      if (!body.pollTask && job.phase !== 'idle') return sendJson(res, 409, { error: 'busy' });
      let { frames } = await storyDataFrom(body);
      if (!frames.length) return sendJson(res, 400, { error: 'no frames' });
      // Optional per-frame scope — on Vercel the client renders ONE frame per request
      // so each serverless invocation stays inside the 300s maxDuration budget.
      const isPartial = Array.isArray(body.frames) && body.frames.length > 0;
      if (isPartial) {
        const wanted = new Set(body.frames.map(Number));
        frames = frames.filter(f => wanted.has(f.frame));
        if (!frames.length) return sendJson(res, 400, { error: 'no matching frames' });
      }
      // Seamless-chaining anchor supplied by the client: per-frame requests can't see
      // the previous frame's chain URL on disk (each call is a fresh invocation), so
      // the client tracks the anchor across calls and passes it along explicitly.
      if (body.chainAnchor && isPartial) { for (const f of frames) f._chainAnchor = String(body.chainAnchor); }
      // Prompt-vocalized narration mode: the video model voices the narration, so
      // the spoken text must be part of EVERY video render request — the manual
      // Videos button and the client-driven auto pipeline both land here (the old
      // code only embedded it in the local /api/run-all pipeline, so those paths
      // rendered silent clips and the combined film had no vocals at all).
      if(!body.pollTask&&body.style)frames=frames.map(f=>({...f,animation_prompt:applyStyle(f.animation_prompt,body.style)}));
      if (!body.pollTask && body.narrationMode === 'prompt') {
        const before = frames.length;
        frames = vocalizeAnimationPrompts(frames);
        const voiced = frames.filter(f => /narrates aloud/i.test(String(f.animation_prompt || ''))).length;
        logLine(`prompt-vocalized mode: narration/dialogue embedded in ${voiced}/${before} video prompt(s)`);
      }
      if (!body.pollTask && body.force) { for (const f of frames) { if (f.animation_prompt) { try { fs.unlinkSync(videoFile(f.frame)); } catch {} } } }
      // Credit gate on the SUBMIT only — polling an already-charged task must
      // never charge twice (mirrors the Flashloop two-phase route).
      const vidCost = Math.max(1, Math.round(frames.reduce((s, f) => s + (f.duration_sec || 6), 0) * CREDIT_COSTS.videosPerSec));
      if (!body.pollTask && !(await requireCredits(req, res, vidCost, 'generate videos'))) return;
      if (IS_VERCEL) {
        const vidModel = body.videoModel || DEFAULT_VIDEO_MODEL;
        // ---- SERVERLESS-SAFE two-phase flow for Novita (wan) models ----
        // A wan clip renders 4-30 minutes — far past the 300s function budget — so
        // it is NEVER awaited inside one request (mirrors /api/flashloop/generate-video):
        //   1. submit → 202 {pending:true, task} immediately (Novita keeps rendering)
        //   2. {pollTask} → poll that task, download, host the clip + chain anchor,
        //      answer exactly like the synchronous route
        // The old sync path burned the whole request and the client saw
        // "/videos: timed out (n/12) — retrying…" — which resubmitted a NEW paid
        // render every retry and could never finish a long clip.
        if (isNovitaVideoModel(vidModel) && frames[0] && frames[0].animation_prompt) {
          const f = frames[0];
          const mRatio = normalizeVideoRatio(body.ratio || '16:9', vidModel);
          const dur = novitaDurationFor(vidModel, f.duration_sec);
          return (async () => {
            try {
              fs.mkdirSync(storyPath('video'), { recursive: true });
              fs.mkdirSync(storyPath('frames'), { recursive: true });
              // ---- phase 2: finish a task submitted earlier ----
              if (body.pollTask) {
                const st = await novitaPollOnce(body.pollTask);
                if (st.failed) return sendJson(res, 200, { ok: false, failed: [f.frame], error: st.error || `${vidModel} render failed (${st.status})` });
                if (!st.url) return sendJson(res, 202, { pending: true, task: body.pollTask, status: st.status });
                if (!(await download(st.url, videoFile(f.frame)))) return sendJson(res, 500, { error: 'clip download failed' });
              } else {
                // ---- phase 1: submit and hand the task back for polling ----
                if (!NOVITA_API_KEY) {
                  return sendJson(res, 500, { error: 'Novita API key is not set on this deployment — add NOVITA_API_KEY (and NOVITA_BASE_URL) to the Vercel environment variables and redeploy' });
                }
                // Text-only wan models take no start frame — note it and continue
                // via prompt (same behaviour as the synchronous render path).
                if (!novitaAcceptsImage(vidModel) && f._chainAnchor) {
                  logLine(`frame ${f.frame}: ${vidModel} is text-only — image anchor/chaining not applicable, continuing via prompt`);
                }
                // Anchor = client-tracked chain anchor (previous scene's last frame)
                // or the frame's own image; wan3.0 accepts a top-level imageUrls start.
                let anchor = f._chainAnchor || null;
                if (!anchor && novitaAcceptsImage(vidModel)) anchor = await resolveVideoImage(f, vidModel);
                const useImg = novitaAcceptsImage(vidModel) && !!anchor;
                const task = await novitaSubmit({
                  model: vidModel,
                  input: { prompt: f.animation_prompt || f.summary || 'cinematic story scene, dramatic lighting' },
                  parameters: { duration: dur, resolution: normalizeVideoResolution(body.resolution), ratio: mRatio },
                  ...(useImg ? { imageUrls: [anchor] } : {})
                }, logLine);
                if (!task) return sendJson(res, 502, { error: `${vidModel} submit failed` });
                logLine(`frame ${f.frame}: ${vidModel} submitted (${dur}s, ${useImg ? 'image-to-video' : 'text-to-video'}) — returning task for polling`);
                return sendJson(res, 202, { ok: true, pending: true, task, frame: f.frame, model: vidModel });
              }
              // ---- shared finish: chain anchor + hosted clip + frame payload ----
              // (identical to the synchronous path so seamless chaining and the
              // clipUrls handoff to combine work unchanged)
              if (body.chainContinuity === true) {
                try {
                  const png = chainRefFile(f.frame);
                  await extractLastFrame(videoFile(f.frame), png);
                  const cUrl = await uploadVideoImage(png, vidModel, logLine);
                  if (cUrl) {
                    f.chain_image_url = cUrl;
                    await persistChainImage(f);
                    logLine(`frame ${f.frame}: chain anchor saved → next scene starts from its last frame`);
                  }
                } catch (e) { logLine(`frame ${f.frame}: chain anchor extract/upload failed: ${e.message}`); }
              }
              let clipUrl = '';
              try {
                clipUrl = await uploadVideoClip(videoFile(f.frame));
                f.clip_url = clipUrl;
              } catch (e) { logLine(`frame ${f.frame}: clip upload failed: ${e.message} — combine may miss it`); }
              logLine(`frame ${f.frame}: VIDEO DONE (${vidModel})`);
              f.video_path = '/video/' + path.basename(videoFile(f.frame));
              return sendJson(res, 200, { ok: true, frame: f, clipUrl });
            } catch (e) { return sendJson(res, 500, { error: String(e.message || e) }); }
          })();
        }
        // PaxSenix models (grok / omni-flash / veo) render inside the 300s budget
        // and keep the synchronous per-frame path.
        return (async () => {
          try {
            await generateVideos(frames, body.ratio || '16:9', body.videoModel || DEFAULT_VIDEO_MODEL, body.chainContinuity === true, { skipPurge: isPartial, resolution: body.resolution });
            job.phase = 'idle';
            // Truth-check: only claim success when the mp4 actually landed on disk —
            // a render can exhaust the 300s Vercel budget without throwing.
            for (const f of frames) {
              if (fs.existsSync(videoFile(f.frame))) f.video_path = '/video/' + path.basename(videoFile(f.frame));
            }
            // Publish the rendered clip to a public host. Every instance has its OWN
            // /tmp, so the mp4 rendered here is invisible to the invocation that runs
            // combine — which then found no video and silently fell back to stills
            // ("where did my video go"). The client carries this URL to combine,
            // which re-downloads anything missing locally. Mirrors the Flashloop
            // combine's clipUrls handling.
            let clipUrl = '';
            try {
              if (frames[0] && fs.existsSync(videoFile(frames[0].frame))) {
                clipUrl = await uploadVideoClip(videoFile(frames[0].frame));
                frames[0].clip_url = clipUrl;
                // Only persist the board when this call covered the whole board —
                // in per-frame (partial) mode `frames` is one entry and writing it
                // would clobber frames.json with a single frame.
                if (!isPartial) await writeJson(storyPath('framesJson'), frames);
              }
            } catch (e) { logLine(`frame ${frames[0] && frames[0].frame}: clip upload failed: ${e.message} — combine may miss it`); }
            const failed = (job.failed || []).filter(n => frames.some(f => f.frame === n));
            if (failed.length) {
              return sendJson(res, 200, { ok: false, failed, error: `frame ${failed.join(', ')}: all render attempts failed` });
            }
            return sendJson(res, 200, { ok: true, frame: frames[0] || null, clipUrl });
          } catch (e) { job.phase = 'idle'; return sendJson(res, 500, { error: String(e.message || e) }); }
        })();
      }
      generateVideos(frames, body.ratio || '16:9', body.videoModel || DEFAULT_VIDEO_MODEL, body.chainContinuity === true, { skipPurge: isPartial, resolution: body.resolution }).catch(e => { logLine(`videos crash: ${e.message}`); job.phase = 'idle'; });
      return sendJson(res, 202, { started: true, count: frames.filter(f => f.animation_prompt).length });
    }

if (p === '/api/combine' && req.method === 'POST') {
      reapStaleJob();
      if (job.phase !== 'idle') return sendJson(res, 409, { error: 'busy' });
      const body = await readBody(req).catch(() => ({}));
      let { frames } = await storyDataFrom(body);
      if (IS_VERCEL) return (async () => {
        const combineDeadline = Date.now() + 270000;
        try {
          const fp = await combineFilm(frames, body.ratio || '16:9', body.narrationMode, { resolution: body.resolution, narrVol: body.narrVolume, origVol: body.origVolume, clipUrls: body.clipUrls, imageModel: body.imageModel, narrationUrl: body.narrationUrl });
          job.phase = 'idle';
          if (!fp || !fs.existsSync(fp) || !fs.statSync(fp).size) {
            return sendJson(res, 422, { ok: false, error: 'No final film was created. Finish rendering the scene clips or images, then retry Combine.' });
          }
          // Publish the finished film and return its URL. The file lives only in
          // THIS instance's /tmp, so the browser's request for /video/final_story.mp4
          // usually lands elsewhere and 404s — the player then shows nothing. The
          // Flashloop combine already solved this by hosting the film; the
          // storyboard plays the local path. Return a hosted URL instead.
          let finalUrl;
          try {
            finalUrl = await uploadVideoClip(fp, logLine, 'video/mp4', 'final_story.mp4', { deadline: combineDeadline });
            logLine(`final film hosted: ${finalUrl}`);
          } catch (e) {
            logLine(`final film upload failed: ${e.message}`);
            return sendJson(res, 502, { ok: false, code: 'FINAL_UPLOAD_FAILED', error: 'The film was combined, but its playable link could not be published. Retry Combine to publish it.' });
          }
          // Vault: archive the finished film before the next combine overwrites
          // final_story.mp4. On Vercel the hosted URL is the durable copy; the
          // local file copy lives in this instance's /tmp only.
          await archiveToVault({ title: body.title, filePath: fp, hostedUrl: finalUrl, frames, ratio: body.ratio || '16:9' });
          return sendJson(res, 200, { ok: true, finalUrl });
        } catch (e) { job.phase = 'idle'; return sendJson(res, 500, { error: String(e.message || e) }); }
      })();
      combineFilm(frames, body.ratio || '16:9', body.narrationMode, { resolution: body.resolution, narrVol: body.narrVolume, origVol: body.origVolume, clipUrls: body.clipUrls, imageModel: body.imageModel, narrationUrl: body.narrationUrl }).then(async fp => {
        if (fp) await archiveToVault({ title: body.title, filePath: fp, frames, ratio: body.ratio || '16:9' });
        else logLine('combine: no output');
      }).catch(e => { logLine(`combine crash: ${e.message}`); job.phase = 'idle'; });
      return sendJson(res, 202, { started: true });
    }

    if (p === '/api/clean-outputs' && req.method === 'POST') {
      const info = await cleanOutputs();
      return sendJson(res, 200, info);
    }

    if (p === '/api/narration' && req.method === 'POST') {
      reapStaleJob();
      if (job.phase !== 'idle') return sendJson(res, 409, { error: 'busy' });
      const body = await readBody(req).catch(() => ({}));
      let { frames } = await storyDataFrom(body);
      if (!frames.length) return sendJson(res, 400, { error: 'no frames' });
      for (const f of frames) { try { fs.unlinkSync(ttsFile(f.frame)); } catch {} }
      for (const f of fs.readdirSync(storyPath('video')).filter(f => f.startsWith('narr_chunk_') || f === 'full_narration.mp3')) { try { fs.unlinkSync(path.join(storyPath('video'), f)); } catch {} }
      setPhase('narration', 1);
      const engine = body.narrationEngine || body.engine || DEFAULT_NARRATION_ENGINE;
      const narrOpts = { narrVol: body.narrVolume, origVol: body.origVolume, clipUrls: body.clipUrls };
      if (IS_VERCEL || req[STUDIO_WORKER]) return runJobOnVercel(res, async () => {
        const nr = await generateFullNarration(frames, body.voice || DEFAULT_VOICE, body.language || DEFAULT_LANGUAGE, engine, narrOpts);
        job.phase = 'idle';
        // Hand the hosted narration URL back so the client can pass it to combine
        // (another instance cannot see this one's /tmp).
        return { ok: true, narrationUrl: (nr && nr.narrationUrl) || '' };
      });
      (async () => {
        try { await generateFullNarration(frames, body.voice || DEFAULT_VOICE, body.language || DEFAULT_LANGUAGE, engine, narrOpts); }
        catch (e) { logLine(`narration crash: ${e.message}`); }
        job.phase = 'idle';
      })();
      return sendJson(res, 202, { started: true, count: frames.filter(f => f.narration || f.dialogue).length });
    }

    // =================== AI INFLUENCER ROUTES ===================
    if (p === '/api/influencers' && req.method === 'GET') {
      const all = await readInfluencers();
      const list = all.map(i => ({
        id: i.id, name: i.name, age: i.age, vibe: i.vibe,
        hasRefs: i.refs && i.refs.length > 0 && fs.existsSync(inflRefFile(i.id, 1)),
        refCount: (i.refs || []).filter(r => fs.existsSync(influencerDir(i.id) + '/' + r.path)).length,
        contentCount: (i.content || []).filter(c => fs.existsSync(inflContentFile(i.id, c.id, 'png'))).length,
        videoCount: (i.content || []).filter(c => c.videoPath && fs.existsSync(inflContentFile(i.id, c.id, 'mp4'))).length,
        createdAt: i.createdAt
      }));
      return sendJson(res, 200, { influencers: list });
    }

    if (p === '/api/influencer' && req.method === 'GET') {
      const id = u.searchParams.get('id');
      if (!id) return sendJson(res, 400, { error: 'id required' });
      const infl = await findInfluencer(id);
      if (!infl) return sendJson(res, 404, { error: 'not found' });
      // attach exists flags
      for (const r of (infl.refs || [])) r.exists = fs.existsSync(influencerDir(id) + '/' + r.path);
      for (const c of (infl.content || [])) { c.hasImage = fs.existsSync(inflContentFile(id, c.id, 'png')); c.hasVideo = c.videoPath && fs.existsSync(inflContentFile(id, c.id, 'mp4')); }
      return sendJson(res, 200, { influencer: infl });
    }

    if (p === '/api/influencer/save' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.name) return sendJson(res, 400, { error: 'name required' });
      let infl;
      if (body.id) {
        infl = await findInfluencer(body.id);
        if (!infl) {
          // New influencer with a client-generated ID — create it instead of 404
          infl = { id: body.id, createdAt: Date.now(), refs: [], content: [] };
        }
        for (const k of ['name', 'age', 'gender', 'ethnicity', 'hair', 'eyes', 'bodyType', 'defaultWardrobe', 'signatureTrait', 'vibe', 'description', 'model']) {
          if (body[k] !== undefined) infl[k] = body[k];
        }
        if (!infl.refs) infl.refs = [];
        if (!infl.content) infl.content = [];
      } else {
        infl = { id: `infl_${Date.now()}`, createdAt: Date.now(), refs: [], content: [] };
        for (const k of ['name', 'age', 'gender', 'ethnicity', 'hair', 'eyes', 'bodyType', 'defaultWardrobe', 'signatureTrait', 'vibe', 'description', 'model']) {
          if (body[k] !== undefined) infl[k] = body[k];
        }
      }
      await saveInfluencer(infl);
      return sendJson(res, 200, { influencer: infl });
    }

    if (p === '/api/influencer/expand' && req.method === 'POST') {
      if (inflJob.phase !== 'idle') return sendJson(res, 409, { error: 'busy' });
      const body = await readBody(req);
      const { profile, model } = body;
      if (!profile || !profile.name) return sendJson(res, 400, { error: 'profile.name required' });
      // Credit gate: LLM description expansion (cheap but real).
      if (!(await requireCredits(req, res, 1, 'expand profile'))) return;
      inflSetPhase('infl-expand', 1);
      inflLogLine(`expanding character description for "${profile.name}"`);
      if (IS_VERCEL) return runJobOnVercel(res, async () => {
        const description = await expandInfluencerDescription(profile, model || 'gemini-2.5-pro');
        if (description) { profile.description = description; }
        if (body.id) { let infl = await findInfluencer(body.id); if (!infl) { infl = { id: body.id, createdAt: Date.now(), refs: [], content: [] }; Object.assign(infl, profile); } infl.description = description; infl.model = model; await saveInfluencer(infl); }
        inflJob.done = 1; inflJob.ok = 1; inflJob.phase = 'idle';
      });
      (async () => {
        try {
          const description = await expandInfluencerDescription(profile, model || 'gemini-2.5-pro');
          if (description) { profile.description = description; inflLogLine(`description expanded (${description.length} chars)`); }
          else { inflLogLine('description expand: empty'); }
          if (body.id) {
            let infl = await findInfluencer(body.id);
            if (!infl) {
              infl = { id: body.id, createdAt: Date.now(), refs: [], content: [] };
              Object.assign(infl, profile);
            }
            infl.description = description;
            infl.model = model;
            await saveInfluencer(infl);
          }
        } catch (e) { inflLogLine(`expand crash: ${e.message}`); }
        inflJob.done = 1; inflJob.ok = 1; inflJob.phase = 'idle';
      })();
      return sendJson(res, 202, { started: true });
    }

    if (p === '/api/influencer/refs' && req.method === 'POST') {
      if (inflJob.phase !== 'idle') return sendJson(res, 409, { error: 'busy' });
      const body = await readBody(req);
      if (!body.id) return sendJson(res, 400, { error: 'id required' });
      const infl = await findInfluencer(body.id);
      if (!infl) return sendJson(res, 404, { error: 'not found' });
      if (!infl.description) return sendJson(res, 400, { error: 'no description — expand profile first' });
      // Credit gate: 4 character reference portraits.
      if (!(await requireCredits(req, res, CREDIT_COSTS.influencerRefs, 'generate refs'))) return;
      if (body.force) { for (let i = 1; i <= 4; i++) { try { fs.unlinkSync(inflRefFile(body.id, i)); } catch {} } infl.refs = []; }
      if (IS_VERCEL) return runJobOnVercel(res, async () => { await generateInfluencerRefs(infl); inflJob.phase = 'idle'; });
      generateInfluencerRefs(infl).catch(e => { inflLogLine(`infl-refs crash: ${e.message}`); inflJob.phase = 'idle'; });
      return sendJson(res, 202, { started: true });
    }

    if (p === '/api/influencer/upload-ref' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.id) return sendJson(res, 400, { error: 'id required' });
      if (!body.image || !body.image.startsWith('data:image/')) return sendJson(res, 400, { error: 'image data URL required' });
      let infl = await findInfluencer(body.id);
      if (!infl) {
        infl = { id: body.id, createdAt: Date.now(), name: body.name || 'Untitled', refs: [], content: [] };
        await saveInfluencer(infl);
        inflLogLine(`created influencer ${body.id} on upload`);
      }
      try {
        const filename = await saveUploadedRef(infl, body.image);
        inflLogLine(`uploaded ref ${filename} for ${body.id}`);
        // Re-read the influencer to get updated description
        const updated = await findInfluencer(body.id) || infl;
        return sendJson(res, 200, { ok: true, filename, influencer: updated });
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }

    if (p === '/api/influencer/delete-ref' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.id || !body.index) return sendJson(res, 400, { error: 'id and index required' });
      const infl = await findInfluencer(body.id);
      if (!infl) return sendJson(res, 404, { error: 'not found' });
      const idx = body.index - 1;
      if (infl.refs && infl.refs[idx]) {
        try { fs.unlinkSync(path.join(influencerDir(body.id), infl.refs[idx].path)); } catch {}
        infl.refs.splice(idx, 1);
        await saveInfluencer(infl);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/influencer/image' && req.method === 'POST') {
      if (inflJob.phase !== 'idle') return sendJson(res, 409, { error: 'busy' });
      const body = await readBody(req);
      if (!body.id || !body.prompt) return sendJson(res, 400, { error: 'id and prompt required' });
      const infl = await findInfluencer(body.id);
      if (!infl) return sendJson(res, 404, { error: 'not found' });
      if (!infl.description) return sendJson(res, 400, { error: 'no description' });
      // Credit gate: one content image.
      if (!(await requireCredits(req, res, CREDIT_COSTS.influencerImage, 'generate image'))) return;
      const refUrl = body.refUrl || await resolveInfluencerRefUrl(infl);
      if (IS_VERCEL) return runJobOnVercel(res, async () => {
        if (refUrl) { await generateInfluencerContentImg2Img(infl, refUrl, body.prompt, body.style || 'realistic', body.ratio || '1:1', body.imageModel || IMAGE_MODELS[0]); }
        else { await generateInfluencerContent(infl, body.prompt, body.style || 'realistic', body.ratio || '1:1', body.imageModel || IMAGE_MODELS[0]); }
        inflJob.phase = 'idle';
      });
      if (refUrl) {
        inflLogLine(`image: auto-upgrading to img2img (ref found: ${refUrl.slice(0, 60)})`);
        generateInfluencerContentImg2Img(infl, refUrl, body.prompt, body.style || 'realistic', body.ratio || '1:1', body.imageModel || IMAGE_MODELS[0]).catch(e => { inflLogLine(`infl-img2img crash: ${e.message}`); inflJob.phase = 'idle'; });
      } else {
        inflLogLine('image: no reference available — using text-to-image');
        generateInfluencerContent(infl, body.prompt, body.style || 'realistic', body.ratio || '1:1', body.imageModel || IMAGE_MODELS[0]).catch(e => { inflLogLine(`infl-image crash: ${e.message}`); inflJob.phase = 'idle'; });
      }
      return sendJson(res, 202, { started: true });
    }

    // ---- img2img: transform a reference image ----
    if (p === '/api/influencer/img2img' && req.method === 'POST') {
      if (inflJob.phase !== 'idle') return sendJson(res, 409, { error: 'busy' });
      const body = await readBody(req);
      if (!body.id || !body.prompt) return sendJson(res, 400, { error: 'id and prompt required' });
      const infl = await findInfluencer(body.id);
      if (!infl) return sendJson(res, 404, { error: 'not found' });
      let refUrl = body.refUrl;
      if (!refUrl) { refUrl = await resolveInfluencerRefUrl(infl); }
      if (IS_VERCEL) return runJobOnVercel(res, async () => {
        if (refUrl) { await generateInfluencerContentImg2Img(infl, refUrl, body.prompt, body.style || 'realistic', body.ratio || '1:1', body.imageModel || IMAGE_MODELS[0]); }
        else { await generateInfluencerContent(infl, body.prompt, body.style || 'realistic', body.ratio || '1:1', body.imageModel || IMAGE_MODELS[0]); }
        inflJob.phase = 'idle';
      });
      if (refUrl) {
        // img2img with the uploaded photo's public URL (uguu.se)
        inflLogLine(`img2img using reference: ${refUrl.slice(0, 60)}`);
        generateInfluencerContentImg2Img(infl, refUrl, body.prompt, body.style || 'realistic', body.ratio || '1:1', body.imageModel || IMAGE_MODELS[0]).catch(e => { inflLogLine(`infl-img2img crash: ${e.message}`); inflJob.phase = 'idle'; });
      } else {
        // No reference URL — use text-to-image with character description
        inflLogLine('no reference URL — using text-to-image with character description');
        generateInfluencerContent(infl, body.prompt, body.style || 'realistic', body.ratio || '1:1', body.imageModel || IMAGE_MODELS[0]).catch(e => { inflLogLine(`infl-image crash: ${e.message}`); inflJob.phase = 'idle'; });
      }
      return sendJson(res, 202, { started: true });
    }

    if (p === '/api/influencer/video' && req.method === 'POST') {
      if (inflJob.phase !== 'idle') return sendJson(res, 409, { error: 'busy' });
      const body = await readBody(req);
      if (!body.id || !body.contentId) return sendJson(res, 400, { error: 'id and contentId required' });
      const infl = await findInfluencer(body.id);
      if (!infl) return sendJson(res, 404, { error: 'not found' });
      // Credit gate: one influencer video render.
      if (!(await requireCredits(req, res, CREDIT_COSTS.influencerVideo, 'generate video'))) return;
      if (IS_VERCEL) return runJobOnVercel(res, async () => { await generateInfluencerVideo(infl, body.contentId, body.ratio || '1:1', 6, body.videoPrompt || ''); inflJob.phase = 'idle'; });
      generateInfluencerVideo(infl, body.contentId, body.ratio || '1:1', 6, body.videoPrompt || '').catch(e => { inflLogLine(`infl-video crash: ${e.message}`); inflJob.phase = 'idle'; });
      return sendJson(res, 202, { started: true });
    }

    // ---- AUTO CREATE: one-click full pipeline (desc → refs → scene → img2img → video) ----
    if (p === '/api/influencer/auto-create' && req.method === 'POST') {
      if (inflJob.phase !== 'idle') return sendJson(res, 409, { error: 'busy' });
      const body = await readBody(req);
      if (!body.id) return sendJson(res, 400, { error: 'id required' });
      const infl = await findInfluencer(body.id);
      if (!infl) return sendJson(res, 404, { error: 'not found' });
      // Credit gate (pre-charged for the whole auto pipeline: desc + 4 refs + image + video).
      if (!(await requireCredits(req, res, CREDIT_COSTS.influencerAutoCreate, 'auto-create influencer'))) return;
      const style = body.style || 'realistic';
      const ratio = body.ratio || '1:1';
      const imageModel = body.imageModel || IMAGE_MODELS[0];
      const fallbackModels = ['kimi-2.7-code', 'glm-5.2', 'mimo-v2.5', 'gemini-2.5-pro'];
      function nextModel(prev) { return fallbackModels.find(m => m !== prev) || fallbackModels[0]; }
      inflSetPhase('auto-create', 5);
      const restorePhase = (step) => { inflJob.phase = 'auto-create'; inflJob.total = 5; inflJob.done = step; };
      (async () => {
        try {
          // --- STEP 1: Generate description if missing ---
          if (!infl.description) {
            inflLogLine('step 1/5: generating character description...');
            const profile = {
              name: infl.name, age: infl.age, gender: infl.gender, ethnicity: infl.ethnicity,
              hair: infl.hair, eyes: infl.eyes, bodyType: infl.bodyType,
              defaultWardrobe: infl.defaultWardrobe, signatureTrait: infl.signatureTrait, vibe: infl.vibe
            };
            let model = 'gemini-3.1-pro';
            let desc = '';
            for (let attempt = 0; attempt < 4; attempt++) {
              try { desc = await expandInfluencerDescription(profile, model); if (desc && desc.length > 100) break; }
              catch (e) { inflLogLine(`desc attempt ${attempt+1} (${model}): ${e.message}`); }
              model = nextModel(model);
            }
            if (!desc) throw new Error('failed to generate description on all models');
            infl.description = desc;
            await saveInfluencer(infl);
            inflLogLine(`description generated (${desc.length} chars)`);
          } else { inflLogLine('step 1/5: description exists, skip'); }
          restorePhase(1);

          // --- STEP 2: Generate reference portraits if missing URLs ---
          const hasRefUrl = (infl.refs || []).some(r => r && r.url);
          if (!hasRefUrl) {
            inflLogLine('step 2/5: generating reference portraits (no URLs found, regenerating)...');
            // Force regeneration: delete old ref files so they aren't skipped
            for (let i = 1; i <= 4; i++) { try { fs.unlinkSync(inflRefFile(infl.id, i)); } catch {} }
            infl.refs = [];
            await generateInfluencerRefs(infl);
          } else { inflLogLine('step 2/5: refs with URLs exist, skip'); }
          restorePhase(2);

          // --- STEP 3: Generate real-life influencer scene via LLM ---
          inflLogLine('step 3/5: generating scene concept...');
          const scenePrompt = `You are a creative director for real-life social media influencers on Instagram/TikTok.
Given a character description, write ONE candid everyday scene that looks like a REAL influencer post — NOT cinematic, NOT staged, NOT movie-like.
Think: morning coffee routine, golden hour street walk, cozy cafe work session, gym mirror selfie, shopping haul, sunset balcony moment, weekend brunch, casual mirror selfie, park picnic, rainy window vibes, lazy morning in bed, cooking in kitchen, yoga in garden.

Return ONLY a JSON object:
{
  "scene_prompt": "60-120 words. Photorealistic smartphone photo quality. Candid, natural, everyday-life feel. Describe the character doing a casual real-life activity. Include the character description verbatim. Mention natural lighting (window light, golden hour, overcast, cafe ambient).",
  "animation_prompt": "one sentence: describe natural subtle motion for a 6s smartphone video (e.g., she lifts the coffee cup, takes a sip, smiles softly; gentle handheld phone sway)",
  "caption": "a short Instagram caption with 2-3 relevant hashtags"
}`;
          const sceneMsgs = [
            { role: 'system', content: scenePrompt },
            { role: 'user', content: `Character description:\n${infl.description}\n\nCreate ONE real-life influencer scene. Return ONLY the JSON.` }
          ];
          let sceneContent = '', sceneModel = 'gemini-3.1-pro';
          for (let attempt = 0; attempt < 4; attempt++) {
            try { sceneContent = await chatCompletion(sceneModel, sceneMsgs, 3000); if (sceneContent) break; }
            catch (e) { inflLogLine(`scene attempt ${attempt+1} (${sceneModel}): ${e.message}`); sceneModel = nextModel(sceneModel); }
          }
          if (!sceneContent) throw new Error('LLM returned no scene');
          let scene;
          try {
            const s = sceneContent.indexOf('{');
            const e = sceneContent.lastIndexOf('}');
            scene = JSON.parse(sceneContent.slice(s, e + 1));
          } catch { throw new Error('failed to parse scene JSON'); }
          inflLogLine(`scene: "${scene.scene_prompt?.slice(0, 80)}..."`);
          restorePhase(3);

          // --- STEP 4: Generate image ---
          inflLogLine('step 4/5: generating image...');
          let cid = null;
          // Use custom prompt if provided, otherwise use scene prompt
          const finalImgPrompt = customImgPrompt || scene.scene_prompt;
          const resolvedRefUrl = await resolveInfluencerRefUrl(infl);
          if (resolvedRefUrl) {
            cid = await generateInfluencerContentImg2Img(infl, resolvedRefUrl, finalImgPrompt, style, ratio, imageModel);
          }
          if (!cid) {
            inflLogLine('img2img failed — using text-to-image with character description');
            cid = await generateInfluencerContent(infl, finalImgPrompt, style, ratio, imageModel);
          }
          if (!cid) throw new Error('image generation failed');
          inflLogLine('step 4/5: image DONE');
          restorePhase(4);

          // --- STEP 5: Animate to video ---
          inflLogLine('step 5/5: generating video...');
          const animItem = infl.content.find(c => c.id === cid);
          if (animItem) {
            animItem.animation_prompt = customVidPrompt || scene.animation_prompt;
            if (scene.caption) animItem.caption = scene.caption;
            await saveInfluencer(infl);
          }
          await generateInfluencerVideo(infl, cid, ratio, 6);
          inflLogLine('auto-create COMPLETE — scene → image → video done');
          inflJob.done = 5; inflJob.ok = 5;
        } catch (e) {
          inflLogLine(`auto-create FAILED: ${e.message}`);
        }
        inflJob.phase = 'idle';
      })();
      return sendJson(res, 202, { started: true });
    }

    if (p === '/api/influencer/delete' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.id) return sendJson(res, 400, { error: 'id required' });
      const all = await readInfluencers();
      const filtered = all.filter(i => i.id !== body.id);
      await writeInfluencers(filtered);
      try { fs.rmSync(influencerDir(body.id), { recursive: true, force: true }); } catch {}
      return sendJson(res, 200, { ok: true });
    }

    // Separate status endpoint for influencer jobs (independent from storyboard)
    if (p === '/api/infl/status') return sendJson(res, 200, inflJob);

    // ================================ TRENDING SYSTEM (TikTok AI Influencer + Instagram) ================================

        // Live TikTok trends only — no hardcoded query lists.
    // Primary: Tavily live trend discovery. Optional: omkar video search using those live terms.
    const mapTrendRows = (rows, platform = 'tiktok') => (rows || []).map(([rank, name]) => ({
      id: platform + '_trend_' + rank + '_' + Date.now(),
      platform,
      caption: name,
      title: name,
      author: 'trending',
      authorName: 'Live Trends',
      views: null, likes: null, comments: null,
      cover: null, videoUrl: null, duration: null,
      fresh: true,
      fetchedAt: Date.now()
    }));

        // Live trending influencer content — no hardcoded lists, fresh every call
    if (p === '/api/trending/tiktok' && req.method === 'GET') {
      const max = Math.min(parseInt(u.searchParams.get('max') || '12'), 20);
      const daysParam = parseInt(u.searchParams.get('days') || '7', 10);
      const freshDays = [3, 7, 14].includes(daysParam) ? daysParam : 7;
      try {
        if (IS_VERCEL) {
          const queries = ['beauty influencer grwm', 'fashion haul ootd', 'lifestyle influencer vlog', 'get ready with me'];
          const [searchResults, feed] = await Promise.all([
            Promise.all(queries.map(q => ttSearch(q, Math.ceil(max / 4) + 1))).then(r => r.flat()).catch(() => []),
            ttTrendingFeed(max).catch(() => [])
          ]);
          const seen = new Set();
          const all = [];
          for (const v of [...searchResults, ...feed]) {
            if (!v || !v.id || seen.has(v.id)) continue;
            seen.add(v.id);
            all.push(v);
          }
          return sendJson(res, 200, {
            source: 'tiktok',
            videos: all.slice(0, max).map(v => ({
              id: v.id, platform: v.platform || 'tiktok', caption: v.title, title: v.title,
              author: v.author, authorName: v.author, views: v.views, likes: v.likes,
              duration: v.duration, cover: v.thumbnail, videoUrl: v.url, fresh: true, fetchedAt: Date.now()
            }))
          });
        }
        // 1) Get LIVE trending topics from Tavily to build search queries
        let liveTerms = [];
        let liveAsOf = null;
        if (TAVILY_API_KEY) {
          try {
            liveTerms = await tavilyTrendTerms('TikTok influencer trending', 20, freshDays);
            liveAsOf = new Date().toISOString();
          } catch (e) { logLine('Tavily: ' + e.message); }
        }

        // 2) Build influencer-focused queries from LIVE trends
        const influencerQueries = [
          'beauty influencer grwm trending ' + new Date().getFullYear(),
          'fashion haul ootd female influencer trending',
          'female lifestyle influencer vlog trending',
          'makeup tutorial viral beauty trend ' + new Date().getFullYear(),
          'get ready with me trending influencer'
        ];
        // Mix live trend terms into influencer queries for freshness
        if (liveTerms.length) {
          const top3 = liveTerms.slice(0, 3);
          for (const t of top3) {
            influencerQueries.push(t + ' influencer beauty');
            influencerQueries.push(t + ' grwm makeup');
          }
        }

        // 3) Search BOTH YouTube Shorts and TikTok-style shorts (via yt-dlp, free, no API key)
        const perQ = Math.max(2, Math.ceil(max / Math.min(influencerQueries.length, 5)) + 1);
        const topQueries = influencerQueries.slice(0, 5);
        const [ytResults, ttResultsRaw] = await Promise.all([
          Promise.all(topQueries.map(q => ytSearch(q, perQ))).then(r => r.flat()),
          Promise.all(topQueries.map(q => ttSearch(q, perQ))).then(r => r.flat())
        ]);
        let ttResults = [...ttResultsRaw];

        // Optional: supplement with omkar if a key is configured, but merge instead of replace
        if (OMKAR_KEY) {
          try {
            const omkarResults = await Promise.allSettled(topQueries.map(async (q) => {
              const r = await fetch(`${OMKAR_API}/tiktok/videos/search?search_query=${encodeURIComponent(q)}&market=us&max_results=${perQ + 2}&sort_by=most_liked`, { headers: { 'API-Key': OMKAR_KEY }, signal: AbortSignal.timeout(VERCEL_TIMEOUT) });
              const j = await r.json().catch(() => ({}));
              return (j.videos || []).filter(v => (v.duration_seconds || 0) <= 60).map(v => ({
                id: v.video_id, platform: 'tiktok',
                title: v.caption || '', caption: v.caption,
                author: v.author?.display_name || v.author?.handle,
                views: v.stats?.views, likes: v.stats?.likes,
                duration: v.duration_seconds,
                thumbnail: v.thumbnails?.cover_url,
                url: v.media?.video_url,
                fetchedAt: Date.now()
              }));
            }));
            const omkarVideos = omkarResults.filter(r => r.status === 'fulfilled').flatMap(r => r.value);
            const seenIds = new Set(ttResults.map(v => v.id));
            for (const v of omkarVideos) { if (!seenIds.has(v.id)) { seenIds.add(v.id); ttResults.push(v); } }
          } catch (e) { logLine('omkar /api/trending/tiktok: ' + e.message); }
        }

        // 4) Interleave YouTube Shorts + TikTok-style shorts, dedupe, sort by views, take top N
        const seen = new Set();
        const allVideos = [];
        const ytPool = [...ytResults].sort((a, b) => (b.views || 0) - (a.views || 0));
        const ttPool = [...ttResults].sort((a, b) => (b.views || 0) - (a.views || 0));
        while (allVideos.length < max && (ytPool.length || ttPool.length)) {
          if (ytPool.length) {
            const v = ytPool.shift();
            if (!seen.has(v.id)) { seen.add(v.id); allVideos.push(v); }
          }
          if (allVideos.length >= max) break;
          if (ttPool.length) {
            const v = ttPool.shift();
            if (!seen.has(v.id)) { seen.add(v.id); allVideos.push(v); }
          }
        }

        return sendJson(res, 200, {
          source: 'tavily-live+yt-shorts+tiktok-shorts',
          as_of_ts: liveAsOf || null,
          liveTerms: liveTerms.slice(0, 5),
          videos: allVideos.map(v => ({
            id: v.id, platform: v.platform || 'tiktok', caption: v.title, title: v.title,
            author: v.author, authorName: v.author,
            views: v.views, likes: v.likes, comments: null, shares: null,
            duration: v.duration, cover: v.thumbnail, videoUrl: v.url,
            audio: null, createdAt: null, fresh: true, fetchedAt: Date.now()
          }))
        });
      } catch (e) {
        return sendJson(res, 500, { error: e.message });
      }
    }
    if (p === '/api/trending/tiktok/search' && req.method === 'GET') {
      const q = u.searchParams.get('q') || '';
      const max = Math.min(parseInt(u.searchParams.get('max') || '12'), 30);
      if (!q) return sendJson(res, 400, { error: 'q (query) required' });

      // Try omkar.cloud first if a key is configured; otherwise go straight to yt-dlp short-form fallback.
      if (OMKAR_KEY) {
        try {
          const sort = u.searchParams.get('sort') || 'most_liked';
          const market = u.searchParams.get('market') || 'us';
          const r = await fetch(`${OMKAR_API}/tiktok/videos/search?search_query=${encodeURIComponent(q)}&market=${market}&max_results=${max}&sort_by=${sort}`, { headers: { 'API-Key': OMKAR_KEY } });
          const j = await r.json();
          if (j.videos && j.videos.length) {
            return sendJson(res, 200, {
              videos: (j.videos || []).map(v => ({
                id: v.video_id, platform: 'tiktok', caption: v.caption,
                author: v.author?.handle, authorName: v.author?.display_name,
                views: v.stats?.views, likes: v.stats?.likes, comments: v.stats?.comments, shares: v.stats?.shares,
                duration: v.duration_seconds, cover: v.thumbnails?.cover_url, videoUrl: v.media?.video_url,
                audio: v.audio?.title, createdAt: v.created_at
              })),
              source: 'omkar'
            });
          }
        } catch (e) { logLine('omkar search failed: ' + e.message); }
      }

      // Fallback: short-form results from yt-dlp (YouTube Shorts + TikTok-style shorts)
      try {
        const [tt, yt] = await Promise.all([
          ttSearch(q, Math.ceil(max / 2) + 2),
          ytSearch(q, Math.ceil(max / 2) + 2)
        ]);
        const seen = new Set();
        const videos = [];
        const ytPool = [...yt].sort((a, b) => (b.views || 0) - (a.views || 0));
        const ttPool = [...tt].sort((a, b) => (b.views || 0) - (a.views || 0));
        while (videos.length < max && (ytPool.length || ttPool.length)) {
          if (ytPool.length) { const v = ytPool.shift(); if (!seen.has(v.id)) { seen.add(v.id); videos.push(v); } }
          if (videos.length >= max) break;
          if (ttPool.length) { const v = ttPool.shift(); if (!seen.has(v.id)) { seen.add(v.id); videos.push(v); } }
        }
        return sendJson(res, 200, {
          videos: videos.map(v => ({
            id: v.id, platform: v.platform || 'youtube', caption: v.title, title: v.title,
            author: v.author, authorName: v.author,
            views: v.views, likes: v.likes, comments: null, shares: null,
            duration: v.duration, cover: v.thumbnail, videoUrl: v.url,
            audio: null, createdAt: null, fresh: true, fetchedAt: Date.now()
          })),
          source: 'yt-dlp-shorts'
        });
      } catch (e) {
        return sendJson(res, 500, { error: e.message });
      }
    }

    // ================================ TRENDS TAB (anime, AI-generated, lifestyle, etc.) ================================
    // Pulls LIVE trending terms from Tavily and finds real short-form videos via yt-dlp.
    // Works without login, no rate limits. No server-side cache.
    if (p === '/api/trends' && req.method === 'GET') {
      try {
      const category = (u.searchParams.get('category') || 'anime').toLowerCase();
      const max = Math.min(parseInt(u.searchParams.get('max') || '20'), 30);
      const forceRefresh = u.searchParams.get('refresh') === '1' || u.searchParams.get('nocache') === '1';
      const searchQuery = (u.searchParams.get('q') || '').trim();
      // Freshness window for Tavily trend discovery (3/7/14 days)
      const daysParam = parseInt(u.searchParams.get('days') || '7', 10);
      const freshDays = [3, 7, 14].includes(daysParam) ? daysParam : 7;

      if (IS_VERCEL) {
        // Trend Loop (flashloop category): scrape Flashloop formats — not TikTok search
        if (category === 'flashloop' || category === 'ai-formats') {
          let flashloopFormats = [];
          try { flashloopFormats = await scrapeFlashloop(); } catch (e) { logLine('vercel flashloop: ' + e.message); }
          if (!flashloopFormats.length) {
            // Minimal fallback so UI is never empty if scrape is blocked
            flashloopFormats = [
              { slug: 'crystal-fruit-cv', name: 'Crystal Fruit', thumbnail: '', tagline: 'ASMR crystal fruit cut' },
              { slug: 'claymation-cv', name: 'Claymation', thumbnail: '', tagline: '3D clay viral style' },
              { slug: 'anime-edit-cv', name: 'Anime Edit', thumbnail: '', tagline: 'Viral anime edit format' },
              { slug: 'product-reveal-cv', name: 'Product Reveal', thumbnail: '', tagline: 'Cinematic product unbox' },
              { slug: 'face-morph-cv', name: 'Face Morph', thumbnail: '', tagline: 'Identity morph trend' },
              { slug: 'mini-world-cv', name: 'Mini World', thumbnail: '', tagline: 'Tiny world diorama' },
              { slug: 'food-asmr-cv', name: 'Food ASMR', thumbnail: '', tagline: 'Macro food ASMR' },
              { slug: 'outfit-transform-cv', name: 'Outfit Transform', thumbnail: '', tagline: 'Wardrobe change viral' }
            ];
          }
          return sendJson(res, 200, {
            source: 'flashloop',
            category,
            as_of_ts: new Date().toISOString(),
            liveTerms: [],
            videos: flashloopFormats.slice(0, max).map(flashloopAsVideo),
            flashloopFormats: flashloopFormats.slice(0, 30),
            tavilyConnected: !!TAVILY_API_KEY,
            flashloopConnected: flashloopFormats.length > 0
          });
        }
        // SJinn viral prompts: scrape SJinn trend-prompts — not TikTok search
        if (category === 'sjinn') {
          let sjinnTrends = [];
          try { sjinnTrends = await scrapeSjinn(); } catch (e) { logLine('vercel sjinn: ' + e.message); }
          if (!sjinnTrends.length) sjinnTrends = SJINN_FALLBACK;
          return sendJson(res, 200, {
            source: 'sjinn',
            category,
            as_of_ts: new Date().toISOString(),
            liveTerms: [],
            videos: sjinnTrends.slice(0, max).map(sjinnAsVideo),
            sjinnTrends: sjinnTrends.slice(0, 30),
            tavilyConnected: !!TAVILY_API_KEY,
            sjinnConnected: sjinnTrends.length > 0
          });
        }
        // Regular trends: TikWM search + trending feed in parallel (short timeout)
        const queries = searchQuery
          ? [searchQuery]
          : (category === 'trending'
            ? ['viral', 'fyp', 'trending']
            : [category, category + ' shorts', category + ' viral']);
        let ttVideos = [];
        try {
          const [searchResults, feed] = await Promise.all([
            Promise.all(queries.slice(0, 3).map(q => ttSearch(q, Math.ceil(max / 2) + 1))).then(r => r.flat()).catch(() => []),
            ttTrendingFeed(max).catch(() => [])
          ]);
          const seen = new Set();
          for (const v of [...searchResults, ...feed]) {
            if (!v || !v.id || seen.has(v.id)) continue;
            seen.add(v.id);
            ttVideos.push(v);
          }
        } catch (e) { logLine('vercel trends: ' + e.message); }
        return sendJson(res, 200, {
          source: 'tiktok',
          category,
          as_of_ts: new Date().toISOString(),
          videos: ttVideos.slice(0, max),
          liveTerms: [],
          flashloopFormats: [],
          tavilyConnected: !!TAVILY_API_KEY,
          flashloopConnected: false
        });
      }

      // Category-specific search queries tuned for yt-dlp + Tavily
      // Short-form queries for both TikTok and YouTube Shorts (<= 60s)
      const CATEGORY_QUERIES = {
        anime: ['anime edits', 'anime amv', 'anime dance trend', 'anime cosplay', 'anime meme', 'anime opening'],
        'ai-generated': ['ai generated video', 'ai art trend', 'ai animation', 'midjourney animation', 'ai influencer', 'sora ai'],
        'ai-formats': [], // populated dynamically from flashloop scrape below
        grwm: ['grwm', 'get ready with me', 'morning routine', 'makeup routine', 'grwm viral'],
        ootd: ['ootd', 'outfit of the day', 'fashion haul', 'styling outfit', 'fit check'],
        lifestyle: ['lifestyle influencer', 'aesthetic vlog', 'day in my life', 'morning routine viral', 'soft life'],
        fitness: ['gym workout', 'fitness routine', 'workout motivation', 'gym check', 'home workout'],
        beauty: ['makeup tutorial', 'skincare routine', 'beauty hack', 'glow up', 'get ready with me'],
        food: ['recipe', 'what i eat in a day', 'food aesthetic', 'easy recipe', 'food trend'],
        travel: ['travel vlog', 'travel aesthetic', 'wanderlust', 'weekend trip', 'travel shorts'],
        dance: ['dance trend', 'tiktok dance', 'dance challenge', 'choreo trend', 'dance viral'],
        trending: ['trending', 'viral', 'for you page', 'trending now', 'popular']
      };

      // 1) Fetch LIVE trending terms from Tavily for this category
      let liveTerms = [];
      let liveAsOf = null;
      if (TAVILY_API_KEY) {
        try {
          liveTerms = await tavilyTrendTerms(category, 5, freshDays);
          liveAsOf = new Date().toISOString();
        } catch (e) { logLine('Tavily fetch: ' + e.message); }
      }

      // For 'flashloop' tab: return the curated Flashloop formats directly.
      if (category === 'flashloop') {
        const flashloopFormats = await scrapeFlashloop();
        return sendJson(res, 200, {
          source: 'flashloop',
          category,
          as_of_ts: liveAsOf || new Date().toISOString(),
          liveTerms,
          videos: flashloopFormats.slice(0, max).map(flashloopAsVideo),
          flashloopFormats: flashloopFormats.slice(0, 30)
        });
      }

      // For 'sjinn' tab: return SJinn viral prompt templates directly.
      if (category === 'sjinn') {
        let sjinnTrends = [];
        try { sjinnTrends = await scrapeSjinn(); } catch (e) { logLine('sjinn trends: ' + e.message); }
        if (!sjinnTrends.length) sjinnTrends = SJINN_FALLBACK;
        return sendJson(res, 200, {
          source: 'sjinn',
          category,
          as_of_ts: liveAsOf || new Date().toISOString(),
          liveTerms,
          videos: sjinnTrends.slice(0, max).map(sjinnAsVideo),
          sjinnTrends: sjinnTrends.slice(0, 30)
        });
      }

      // 3) Search YouTube Shorts (yt-dlp) AND TikTok real shorts in PARALLEL
      // For 'ai-formats': pull the curated viral format catalog from Flashloop and
      // use the top format names as the query list for yt-dlp / TikWM. This gives
      // users both the curated templates AND real matching short-form videos.
      let flashloopFormats = [];
      if (category === 'ai-formats' || category === 'ai-generated') {
        flashloopFormats = await scrapeFlashloop();
      }
      // Build the final query list. For 'ai-formats' override CATEGORY_QUERIES so
      // we search yt-dlp / TikWM with the actual format names from flashloop.
      let queries;
      if (category === 'ai-formats') {
        queries = flashloopFormats.slice(0, Math.min(5, flashloopFormats.length)).map(f => f.name);
        if (queries.length === 0) queries = CATEGORY_QUERIES['ai-generated'];
      } else {
        queries = CATEGORY_QUERIES[category] || CATEGORY_QUERIES.anime;
      }

      const finalQueries = searchQuery
        ? [searchQuery, ...queries, ...liveTerms].slice(0, 5).sort(() => Math.random() - 0.5)
        : [...queries, ...liveTerms].slice(0, 5).sort(() => Math.random() - 0.5);

      let ytVideos = [];
      let ttVideos = [];
      const perQ = Math.max(3, Math.ceil(max / finalQueries.length));
      try {
        if (YOUTUBE_API_KEY) {
          const ytResults = await Promise.all(finalQueries.slice(0, 5).map(q => ytApiSearch(q, perQ)));
          ytVideos = ytResults.flat();
          // Fallback to yt-dlp if the API key is set but returned no shorts
          if (ytVideos.length === 0) {
            const ytResults = await Promise.all(finalQueries.slice(0, 5).map(q => ytSearch(q, perQ)));
            ytVideos = ytResults.flat();
          }
        } else {
          const ytResults = await Promise.all(finalQueries.slice(0, 5).map(q => ytSearch(q, perQ)));
          ytVideos = ytResults.flat();
        }
      } catch (e) { logLine('ytSearch trends: ' + e.message); }

      try {
        if (category === 'trending') {
          // Dedicated trending tab: use TikWM's real trending feed
          ttVideos = await ttTrendingFeed(max);
        } else {
          const ttResults = await Promise.all(finalQueries.slice(0, 5).map(q => ttSearch(q, perQ)));
          ttVideos = ttResults.flat();
          // Fallback to the real trending feed only if search produced no TikToks
          if (ttVideos.length === 0) {
            const feed = await ttTrendingFeed(max * 2);
            const seen = new Set(ttVideos.map(v => v.id));
            for (const v of feed) if (!seen.has(v.id)) { seen.add(v.id); ttVideos.push(v); }
          }
        }
      } catch (e) { logLine('ttSearch trends: ' + e.message); }

      // Optional: also try omkar if a key is configured, but merge with the yt-dlp fallback
      if (OMKAR_KEY) {
        try {
          const omkarResults = await Promise.allSettled(finalQueries.slice(0, 5).map(async (q) => {
            const r = await fetch(`${OMKAR_API}/tiktok/videos/search?search_query=${encodeURIComponent(q)}&market=us&max_results=${perQ + 2}&sort_by=most_liked`, { headers: { 'API-Key': OMKAR_KEY }, signal: AbortSignal.timeout(VERCEL_TIMEOUT) });
            const j = await r.json().catch(() => ({}));
            if (!j.videos) return [];
            return j.videos.filter(v => (v.duration_seconds || 0) <= 60).map(v => ({
              id: v.video_id, platform: 'tiktok',
              title: v.caption || '', caption: v.caption,
              author: v.author?.display_name || v.author?.handle,
              views: v.stats?.views, likes: v.stats?.likes,
              duration: v.duration_seconds,
              thumbnail: v.thumbnails?.cover_url,
              url: v.media?.video_url,
              fetchedAt: Date.now()
            }));
          }));
          const omkarVideos = omkarResults.filter(r => r.status === 'fulfilled').flatMap(r => r.value);
          const seenIds = new Set(ttVideos.map(v => v.id));
          for (const v of omkarVideos) { if (!seenIds.has(v.id)) { seenIds.add(v.id); ttVideos.push(v); } }
        } catch (e) { logLine('omkar trends: ' + e.message); }
      }

      // 4) Interleave YT Shorts + TikTok shorts, dedupe, shuffle, take top N
      function shuffle(arr) { return arr.sort(() => Math.random() - 0.5); }
      const seen = new Set();
      let allVideos = [];
      const ytPool = shuffle([...ytVideos]);
      const ttPool = shuffle([...ttVideos]);
      // Interleave so each platform gets representation (50/50 balance)
      while (allVideos.length < max && (ytPool.length || ttPool.length)) {
        if (ytPool.length) {
          const v = ytPool.shift();
          if (!seen.has(v.id) && Number(v.duration || 0) > 0 && Number(v.duration || 0) <= 60) { seen.add(v.id); allVideos.push(v); }
        }
        if (allVideos.length >= max) break;
        if (ttPool.length) {
          const v = ttPool.shift();
          if (!seen.has(v.id) && Number(v.duration || 0) > 0 && Number(v.duration || 0) <= 60) { seen.add(v.id); allVideos.push(v); }
        }
      }
      // Final shuffle so trending feed videos don't always sit at the top
      shuffle(allVideos);

      // Interleave Flashloop curated formats alongside real videos so users see both
      if (flashloopFormats.length) {
        const flashItemsAll = flashloopFormats.map(flashloopAsVideo);
        const tl = [...flashItemsAll, ...allVideos];
        allVideos = shuffle(tl);
      }

      const result = {
        source: (liveTerms.length ? 'tavily+' : '') + (flashloopFormats.length ? 'flashloop+' : '') + 'yt-shorts+tiktok-shorts',
        category,
        as_of_ts: liveAsOf,
        freshDays,
        liveTerms,
        flashloopFormats: flashloopFormats.slice(0, 30),
        videos: allVideos,
        tavilyConnected: !!TAVILY_API_KEY,
        flashloopConnected: flashloopFormats.length > 0
      };
      return sendJson(res, 200, result);
      } catch (trendsErr) { return sendJson(res, 200, { source: 'error', category: (u.searchParams.get('category') || 'anime'), videos: [], liveTerms: [], flashloopFormats: [], error: trendsErr.message }); }
    }

    // Phase 1 of chunked generation: plan the whole story in ONE cheap call so the
    // client can then write every scene in parallel (sequential per-scene calls
    // would take ~14 minutes for a 2-minute video).
    if (p === '/api/flashloop/generate-outline' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        const { slug = '', name = '', tagline = '', idea = '', totalScenes = 8, duration = 15, sceneLength = 8, ratio = '9:16', model = 'logfare:auto', references = [], trendThumbnail = '', source = '' } = body || {};
        // A trend name/slug is OPTIONAL: the studio also runs from the user's own
        // scene description (the idea box) with no trend selected. Deriving the
        // effect name from the idea (its first line) means "generate prompt" no
        // longer 400s with "effect name or slug required" on an idea-only run —
        // and the idea reaches the planner, which otherwise only ever saw the name.
        const effectName = String(name || slug).trim()
          || String(idea || '').trim().split('\n')[0].slice(0, 120)
          || String(tagline || '').trim().slice(0, 120);
        if (!effectName) return sendJson(res, 400, { error: 'effect name or slug required — describe your scene in the idea box or pick a trend first' });
        if (!(await requireCredits(req, res, CREDIT_COSTS.flashloopScript, 'generate script'))) return;
        const selectedModel = isFlashloopPromptModel(model) ? model : 'logfare:auto';
        const refs = Array.isArray(references) ? references.filter(r => r && String(r.name || '').trim()) : [];
        const trendMode = resolveTrendMode(source, slug, effectName, tagline);
        const perScene = [5, 8, 10, 15, 30].includes(Number(sceneLength)) ? Number(sceneLength) : 8;
        const total = Math.max(1, Math.min(req[STUDIO_WORKER] ? 60 : 20, Number(totalScenes) || 8));
        let trendTpl = null;
        try {
          trendTpl = await trendTemplates.buildTrendTemplate({
            source: String(source || (trendMode === 'style' ? 'flashloop' : 'sjinn')),
            slug: String(slug || ''), name: effectName, tagline: String(tagline || ''),
            thumbnail: String(trendThumbnail || ''), concept: resolveTrendConcept(String(slug || ''), effectName, '')
          });
        } catch (e) { logLine('generate-outline: trend template unavailable - ' + e.message); }
        const system = 'You are a top short-form video story planner. Plan an ' + total + '-scene video (' + perScene + 's per scene) for the effect "' + effectName + '" as ONE continuous story.' +
          (refs.length ? '\n\nFEATURED CHARACTERS:\n' + refs.map(r => '- ' + r.name + (r.description ? ': ' + r.description : '')).join('\n') : '') +
          trendTemplateBlock(trendTpl) +
          '\n\nReturn ONLY JSON: {"title":"short film title","scenes":[{"scene":1,"title":"punchy scene title","summary":"one sentence: exactly what happens in this scene and how it follows the previous one"}]}' +
          '\nGive every scene a distinct, escalating beat of the SAME story and keep it unmistakably on this trend. Return exactly ' + total + ' scenes, numbered 1..' + total + '.';
        const raw = await chatWithLogfareFallback(selectedModel, [{ role: 'system', content: system }, { role: 'user', content: 'Plan the story now. Return only the JSON.' }], 6000, 0.9);
        let parsed = {};
        try { parsed = parseJsonLenient(raw); } catch (e) { parsed = {}; }
        let outline = Array.isArray(parsed.scenes) ? parsed.scenes : [];
        outline = outline.slice(0, total).map((sc, i) => ({ scene: i + 1, title: String((sc && sc.title) || ('Scene ' + (i + 1))), summary: String((sc && (sc.summary || sc.beat || sc.description)) || '').trim() }));
        while (outline.length < total) outline.push({ scene: outline.length + 1, title: 'Scene ' + (outline.length + 1), summary: '' });
        logLine('flashloop outline: planned ' + outline.length + ' scene(s) x ' + perScene + 's');
        return sendJson(res, 200, { ok: true, title: String(parsed.title || effectName), outline, sceneLength: perScene, totalScenes: total });
      } catch (e) { logLine('flashloop generate-outline: ' + e.message); return sendJson(res, 500, { error: e.message }); }
    }

    // ONE scene at a time. Vercel caps a function at 300s and a full 1-2 min script
    // (8-15 long prompts) plus the trend-template build exceeds it, so the client
    // loops this endpoint and stitches the scenes - like the video renderer does.
    if (p === '/api/flashloop/generate-scene' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        const { slug = '', name = '', tagline = '', idea = '', sceneIndex = 1, totalScenes = 1, prevEnd = '', sceneBeat = '', prevBeat = '', sceneTitle = '', duration = 15, sceneLength = 8, ratio = '9:16', model = 'logfare:auto', references = [], trendThumbnail = '', source = '' } = body || {};
        // A trend name/slug is OPTIONAL: the studio also runs from the user's own
        // scene description (the idea box) with no trend selected. Deriving the
        // effect name from the idea (its first line) means "generate prompt" no
        // longer 400s with "effect name or slug required" on an idea-only run —
        // and the idea reaches the planner, which otherwise only ever saw the name.
        const effectName = String(name || slug).trim()
          || String(idea || '').trim().split('\n')[0].slice(0, 120)
          || String(tagline || '').trim().slice(0, 120);
        if (!effectName) return sendJson(res, 400, { error: 'effect name or slug required — describe your scene in the idea box or pick a trend first' });
        // The whole script costs flashloopScript credits; a chunked run charges once.
        if (Number(sceneIndex) <= 1 && !(await requireCredits(req, res, CREDIT_COSTS.flashloopScript, 'generate script'))) return;
        const selectedModel = isFlashloopPromptModel(model) ? model : 'logfare:auto';
        const refs = Array.isArray(references) ? references.filter(r => r && String(r.name || '').trim()) : [];
        const trendMode = resolveTrendMode(source, slug, effectName, tagline);
        const perScene = [5, 8, 10, 15, 30].includes(Number(sceneLength)) ? Number(sceneLength) : 8;
        let trendTpl = null;
        try {
          trendTpl = await trendTemplates.buildTrendTemplate({
            source: String(source || (trendMode === 'style' ? 'flashloop' : 'sjinn')),
            slug: String(slug || ''), name: effectName, tagline: String(tagline || ''),
            thumbnail: String(trendThumbnail || ''), concept: resolveTrendConcept(String(slug || ''), effectName, '')
          });
        } catch (e) { logLine('generate-scene: trend template unavailable - ' + e.message); }
        const idx = Number(sceneIndex) || 1;
        const total = Number(totalScenes) || 1;
        const sceneIdea = String(idea || '')
          + (prevBeat ? '\n\nThis story so far (outline beats): ' + String(prevBeat).slice(0, 600) : '')
          + (prevEnd ? '\n\nPrevious scene ends here: ' + String(prevEnd).slice(-600) : '')
          + (sceneBeat ? '\n\nTHIS SCENE (follow its outline beat exactly): ' + String(sceneBeat).slice(0, 600) : '')
          + '\n\nWrite scene ' + idx + ' of ' + total + ' of this story. It must continue directly from the previous scene and follow the trend template.';
        logLine('flashloop scene ' + idx + '/' + total + ': generating (' + perScene + 's, ' + selectedModel + ')');
        const one = await generateFlashloopScene(effectName, String(tagline || ''), sceneIdea, perScene, String(ratio), selectedModel, refs, '', perScene, trendMode, String(slug || ''), trendTpl);
        return sendJson(res, 200, {
          ok: true, sceneLength: perScene, totalScenes: total,
          scene: { scene: idx, title: String(sceneTitle || one.title || ('Scene ' + idx)), hook: '', imagePrompt: one.imagePrompt, videoPrompt: one.videoPrompt }
        });
      } catch (e) { logLine('flashloop generate-scene: ' + e.message); return sendJson(res, 500, { error: e.message }); }
    }

    // Generate detailed image + video prompts for a selected Flashloop viral AI format.
    if (p === '/api/flashloop/generate-prompt' && req.method === 'POST') {
      try {
        const body = await readBody(req);
const { slug = '', name = '', tagline = '', idea = '', duration, sceneDuration, sceneLength = 8, ratio = '9:16', model = 'gpt-5.5', references = [], trendThumbnail = '', source = '' } = body || {};
        // A trend name/slug is OPTIONAL: the studio also runs from the user's own
        // scene description (the idea box) with no trend selected. Deriving the
        // effect name from the idea (its first line) means "generate prompt" no
        // longer 400s with "effect name or slug required" on an idea-only run —
        // and the idea reaches the planner, which otherwise only ever saw the name.
        const effectName = String(name || slug).trim()
          || String(idea || '').trim().split('\n')[0].slice(0, 120)
          || String(tagline || '').trim().slice(0, 120);
        if (!effectName) return sendJson(res, 400, { error: 'effect name or slug required — describe your scene in the idea box or pick a trend first' });
        const selectedModel = isFlashloopPromptModel(model) ? model : 'logfare:auto';
        const refs = Array.isArray(references) ? references.filter(r => r && String(r.name || '').trim()) : [];
        // Flashloop formats are visual STYLES; SJinn trends are viral CONCEPTS.
        // Branching keeps generated prompts on-trend instead of inventing a scene.
        const trendMode = resolveTrendMode(source, slug, effectName, tagline);
        logLine(`flashloop generate-prompt: "${effectName}" source=${source || 'n/a'} → mode=${trendMode}`);
        // Credit gate: writing a full multi-scene script is a real multi-LLM call.
        if (!(await requireCredits(req, res, CREDIT_COSTS.flashloopScript, 'generate script'))) return;
      // The UI posts the TOTAL Video Length dropdown as `sceneDuration`; older
      // callers use `duration`. Reading only `duration` meant the dropdown was
      // ignored and every run fell back to the ~64s default. Accept either.
      // sceneLength is the PER-SCENE seconds (5/8/10/15/30); the scene count adapts.
        const mode = Number(sceneDuration ?? duration) || 15;
        const perScene = flashloopScenePlan(mode, sceneLength, body?.videoModel).perScene;
        // Reuse verified cached examples; never spend this script worker's budget
        // on scraping, frame downloads or extra template/vision LLM requests.
        let trendTpl = null;
        try {
          trendTpl = await trendTemplates.buildTrendTemplate({
            source: String(source || (trendMode === 'style' ? 'flashloop' : 'sjinn')),
            slug: String(slug || ''), name: effectName, tagline: String(tagline || ''),
            thumbnail: String(trendThumbnail || ''), concept: resolveTrendConcept(String(slug || ''), effectName, ''), cacheOnly:true
          });
        } catch (e) { logLine('generate-prompt: trend template unavailable — ' + e.message); }
        const script = await generateFlashloopScript(effectName, String(tagline || ''), String(idea || ''), mode, String(ratio), selectedModel, refs, String(trendThumbnail || ''), perScene, trendMode, String(slug || ''), trendTpl, body?.videoModel);
        return sendJson(res, 200, { ok: true, slug, name: effectName, sceneDuration: mode, sceneLength: perScene, ratio, model: selectedModel, trendMode, trendTemplate: trendTpl ? { name: trendTpl.name, concept: trendTpl.concept, beats: trendTpl.beats, grounded: trendTpl.meta && trendTpl.meta.grounded } : null, ...script });
      } catch (e) { logLine('flashloop prompt: ' + e.message); return sendJson(res, 500, { error: e.message }); }
    }

    // AI edit of the full script window — user types what to change, the LLM
    // rewrites the script keeping the exact SCENE/[IMAGE PROMPT]/[VIDEO PROMPT] format.
    if (p === '/api/flashloop/edit-prompt' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        const { script = '', instruction = '', model = 'logfare:auto' } = body || {};
        if (!String(script).trim()) return sendJson(res, 400, { error: 'script required' });
        if (!String(instruction).trim()) return sendJson(res, 400, { error: 'edit instruction required' });
        if (!(await requireCredits(req, res, 1, 'edit script'))) return;
        const selectedModel = isFlashloopPromptModel(model) ? model : 'logfare:auto';
        const system = `You are a precise script editor for short-form AI video prompts. The user gives you their full script and an edit instruction. Apply ONLY the requested changes — keep everything else word-for-word identical.

OUTPUT FORMAT — return the FULL edited script as plain text, nothing else. Preserve the exact structure:
SCENE <n> — <title> (<start>–<end>)
<video prompt timeline text>

RULES:
- Keep every SCENE header exactly as given and keep ONLY the video prompt text beneath it. Do NOT add HOOK lines, [IMAGE PROMPT] sections or any other markers.
- Apply the edit instruction precisely (e.g. "change the cat to a puppy", "make scene 2 faster", "replace all neon colors with warm amber").
- Keep prompts concrete and vivid. Never add commentary, explanations, or markdown — ONLY the edited script text.`;
        const raw = await chatWithLogfareFallback(selectedModel, [
          { role: 'system', content: system },
          { role: 'user', content: `EDIT INSTRUCTION: ${String(instruction).trim()}\n\nFULL SCRIPT:\n${String(script)}` }
        ], 20000, 0.7);
        let edited = String(raw).trim();
        // Strip accidental markdown fences the LLM may add.
        edited = edited.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
        if (!edited) return sendJson(res, 500, { error: 'edit returned empty result' });
        return sendJson(res, 200, { ok: true, script: edited });
      } catch (e) { logLine('flashloop edit-prompt: ' + e.message); return sendJson(res, 500, { error: e.message }); }
    }

    // Upload a character reference photo for the Flashloop/SJinn reference list.
    // The image is stored under frames/ (served at /frames/*, rewritten to the API
    // route on Vercel) AND re-hosted to catbox/uguu, because the image models need
    // a URL they can fetch — the local path is the offline / cold-instance fallback.
    if (p === '/api/flashloop/upload-ref' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        const dataUrl = String((body && (body.dataUrl || body.image)) || '');
        const m = /^data:image\/(png|jpe?g|webp);base64,(.+)$/i.exec(dataUrl);
        if (!m) return sendJson(res, 400, { error: 'image dataUrl required (png / jpg / webp base64)' });
        const buf = Buffer.from(m[2], 'base64');
        if (!buf.length) return sendJson(res, 400, { error: 'empty image' });
        if (buf.length > 8 * 1024 * 1024) return sendJson(res, 400, { error: 'image too large (max 8MB)' });
        if(IS_VERCEL){
          if(!(await getUserBySessionToken(authToken(req))))return sendJson(res,401,{error:'Sign in before adding a reference photo.'});
          if(!imageMime(buf))return sendJson(res,400,{error:'Choose a PNG, JPEG or WebP reference photo.'});
          if(buf.length>4*1024*1024)return sendJson(res,400,{error:'Please resize this reference photo to 4 MB or less.'});
          return sendJson(res,200,{ok:true,url:await studioFrames.save(buf,{reference:true})});
        }
        const fmt = m[1].toLowerCase();
        const ext = fmt === 'png' ? 'png' : (fmt === 'webp' ? 'webp' : 'jpg');
        const name = `ref_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
        const file = path.join(storyPath('frames'), name);
        await fsp.writeFile(file, buf);
        const local = '/frames/' + name;
        let url = local;
        try {
          const hosted = await uploadToImageHost(file, logLine);
          if (hosted) url = hosted;
        } catch (e) { logLine(`ref upload: re-host failed (${e.message}) - serving ${local}`); }
        logLine(`flashloop ref upload: ${name} (${(buf.length / 1024).toFixed(0)}KB) → ${url.slice(0, 80)}`);
        return sendJson(res, 200, { ok: true, url, local });
      } catch (e) { logLine('flashloop ref upload: ' + e.message); return sendJson(res, 500, { error: e.message }); }
    }

    // Generate i2i image anchored to a trend / character reference image
    if (p === '/api/flashloop/generate-i2i' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        if(String(body.model||'').startsWith('giz:')&&!req[STUDIO_WORKER])return sendJson(res,409,{error:'Submit Giz image generation through the saved studio job queue.'});
        const { prompt = '', ratio = '9:16', model = 'seedream-5', trendName = '', tagline = '', slug = '', source = '' } = body || {};
        const refUrls = flashloopReferenceUrls(body.refImageUrl, body.referenceImages);
        const [refImageUrl] = refUrls;
        const hostedRef = url => providerReference(url, { read: refImageBuffer, upload: async file => IS_VERCEL ? studioFrames.save(await fsp.readFile(file)) : uploadToImageHost(file, logLine), dir: req[STUDIO_WORKER]?.framesDir || storyPath('frames') });
        let aquaFailureNote = '';
        if (!prompt) return sendJson(res, 400, { error: 'prompt required' });
        if (isFlamaImageModel(model) && !getFlamaKey()) return sendJson(res, 503, { error: 'Set FLAMA_API_KEY (or AI_API_KEY) to use Nano Banana 2.1 via Flama.' });
        if ((isAquaImageModel(model) || isFlashloopLogfareImage(model) || isLogfareImageModel(model)) && refUrls.length > 1) return sendJson(res, 400, { error: 'This image model accepts only one reference photo. Select one photo or a multi-reference model.' });
        if (isFlamaImageModel(model) && refUrls.length > 3) return sendJson(res, 400, { error: 'Select up to three Flama reference images.' });
        if(isGiz(model,'image'))giz.shape(model,{prompt,ratio,references:refUrls},body.giz?.[model]||{});
        // Credit gate: one first-frame image render.
        if (!(await requireCredits(req, res, CREDIT_COSTS.flashloopI2I, 'generate image'))) return;

        if(isGiz(model,'image')) {
          const taskUrl=await gizProvider.submit(model,{prompt:trendPromptPrefix(source,slug,trendName,tagline)+prompt,ratio,references:refUrls});
          return sendJson(res,202,{ok:true,pending:true,taskUrl,model});
        }

        if (isFlamaImageModel(model)) {
          const local = await generateFlamaImage(trendPromptPrefix(source, slug, trendName, tagline) + prompt, ratio, refUrls, req[STUDIO_WORKER]?.framesDir);
          try {
            const imageUrl = await uploadToImageHost(local, logLine);
            return sendJson(res, 200, { ok: true, imageUrl, model, provider: 'flama', mode: refUrls.length ? 'i2i' : 't2i' });
          } finally { await fsp.unlink(local).catch(() => {}); }
        }

        // Respect the selected image model: PaxSenix ids, "aqua:<id>", a Logfare
        // image model (flux-2-klein-9b / lucid-origin / phoenix-1.0) or "novita:<id>".
        let selectedModel = (model && (IMAGE_MODELS.includes(model) || isModelscopeImageModel(model) || isAquaImageModel(model) || isLogfareImageModel(model) || isFlashloopLogfareImage(model) || isNovitaImageModel(model))) ? model : 'seedream-5';
        if (isFlashloopLogfareImage(selectedModel)) selectedModel = selectedModel.slice(LOGFARE_IMG_PREFIX.length);

        if (isModelscopeImageModel(selectedModel)) {
          const refs = await Promise.all(refUrls.map(url => refImageBuffer(url)));
          if (refs.some(buffer => !buffer?.length)) return sendJson(res, 400, { error: 'A Qwen reference could not be loaded. Re-upload the image.' });
          const promptText = trendPromptPrefix(source, slug, trendName, tagline) + String(prompt);
          const result = await modelscopeImages.generate(promptText, ratio, refs);
          return sendJson(res, 200, { ok: true, imageUrl: result.url, model: selectedModel, provider: 'modelscope', attempts: result.attempts, mode: refs.length ? 'i2i' : 't2i', seed: result.seed, width: result.width, height: result.height, enhancedPrompt: result.enhancedPrompt });
        }

        // ---- Novita provider (qwen-image-3.0-pro / wan2.7-image-pro / wanx2.1) ----
        // Async job: submit → poll /v1/status → direct image URL back to the client
        // (the server awaits it synchronously like the Aqua/logfare branches do).
        // The trend/character reference goes in the TOP-LEVEL imageUrls array.
        if (isNovitaImageModel(selectedModel)) {
          try {
            const refs = await Promise.all(refUrls.map(hostedRef));
            const p = sanitizePrompt(trendPromptPrefix(source, slug, trendName, tagline) + String(prompt));
            logLine(`novita image: ${selectedModel} ${refs.length ? 'i2i' : 't2i'} @ ${ratio}`);
            const task = await novitaSubmit(Object.assign({
              model: selectedModel.slice('novita:'.length),
              input: { prompt: p },
              parameters: { size: novitaImageSize(ratio) }
            }, refs.length ? { imageUrls: refs } : {}), logLine);
            if (!task) throw new Error('submit failed');
            if (req[STUDIO_WORKER]) return sendJson(res,202,{ok:true,taskUrl:task,pending:true,model:selectedModel});
            const imageUrl = await novitaWait(task, IS_VERCEL ? 4 : 8, logLine);
            if (!imageUrl) throw new Error('render failed or timed out');
            return sendJson(res, 200, { ok: true, imageUrl, model: selectedModel, mode: refs.length ? 'i2i' : 't2i', provider: 'novita' });
          } catch (e) {
            if (refImageUrl || req[STUDIO_WORKER]) return sendJson(res,e.statusCode || 502,{error:e.message,provider:'novita',model:selectedModel});
            logLine('novita image failed: ' + e.message + ' — falling back to PaxSenix');
            aquaFailureNote = e.message;
            selectedModel = 'nano-banana-2';
          }
        }

        // ---- Logfare provider (flux-2-klein-9b / lucid-origin / phoenix-1.0) ----
        // Rendered here and re-hosted, so the browser <img> and the video stage
        // both get a public URL they can use directly.
        if (isLogfareImageModel(selectedModel)) {
          try {
            // The anchor can be an uploaded character photo (/frames/ref_*.png), a
            // local Logfare render or the trend thumbnail URL.
            const refBuf = refImageUrl ? await refImageBuffer(refImageUrl) : null;
            if (refImageUrl && !imageMime(refBuf)) return sendJson(res, 400, { error: 'Reference photo is unavailable or unsupported. Re-upload it.', provider: 'logfare' });
            const p = sanitizePrompt(trendPromptPrefix(source, slug, trendName, tagline) + String(prompt));
            logLine('logfare image: ' + selectedModel + ' ' + (refBuf ? 'i2i' : 't2i') + ' @ ' + ratio);
            const local = await generateLogfareImage(selectedModel, p, String(ratio), refBuf);
            const imageUrl = await uploadToImageHost(local, logLine);
            try { fs.unlinkSync(local); } catch {}
            return sendJson(res, 200, { ok: true, imageUrl, model: selectedModel, mode: refBuf ? 'i2i' : 't2i', provider: 'logfare' });
          } catch (e) {
            if (refImageUrl) return sendJson(res, 502, { error: e.message, model: selectedModel, provider: 'logfare' });
            logLine('logfare image failed: ' + e.message + ' — trying another Logfare model');
            aquaFailureNote = e.message;
            const alt = ['flux-2-dev', 'sdxl-lightning', 'gpt-image-2'].find(m2 => m2 !== selectedModel && isLogfareImageModel(m2));
            if (alt) {
              try {
                const p2 = sanitizePrompt(trendPromptPrefix(source, slug, trendName, tagline) + String(prompt));
                const local2 = await generateLogfareImage(alt, p2, String(ratio));
                const url2 = await uploadToImageHost(local2, logLine);
                try { fs.unlinkSync(local2); } catch {}
                return sendJson(res, 200, { ok: true, imageUrl: url2, model: alt, mode: 't2i', provider: 'logfare' });
              } catch (e2) { logLine('logfare alternative ' + alt + ' failed: ' + e2.message); aquaFailureNote = e2.message; }
            }
            selectedModel = 'nano-banana-2';
          }
        }

        // ---- AquaDevs provider (PaxSenix image models are unreliable/down) ----
        // Direct models answer with the image URL, so the client skips polling.
        if (isAquaImageModel(selectedModel)) {
          try {
            const ref = refImageUrl ? await hostedRef(refImageUrl) : '';
            const p = sanitizePrompt(trendPromptPrefix(source, slug, trendName, tagline) + String(prompt));
            logLine('aqua image: ' + selectedModel + (ref ? ' i2i' : ' t2i') + ' @ ' + aquaRatio(ratio));
            const imageUrl = await generateAquaImage(selectedModel, p, ratio, ref);
            return sendJson(res, 200, { ok: true, imageUrl, model: selectedModel, mode: ref ? 'i2i' : 't2i', provider: 'aqua' });
          } catch (e) {
            // Preserve the selected Aqua provider; a fallback can make another
            // studio appear to work while actually generating with PaxSenix.
            logLine('aqua image failed; selected provider retained: ' + e.message);
            return sendJson(res, e.statusCode || 503, { error: e.message, code: e.code || 'AQUA_IMAGE_ERROR', model: selectedModel, provider: 'aqua' });
          }
        }

        // No reference image? Fall back to plain text-to-image so the Generate
        // Image button ALWAYS works — the scene's first-frame image prompt is
        // enough on its own. The returned task polls exactly like i2i.
        if (!refImageUrl) {
          const sanitized = sanitizePrompt(String(prompt));
          const q = `${imageEndpoint(selectedModel)}?prompt=${encodeURIComponent(sanitized)}&model=${encodeURIComponent(selectedModel)}&ratio=${encodeURIComponent(String(ratio))}`;
          logLine(`flashloop image: text-to-image ${selectedModel} (no trend reference)`);
          const taskUrl = await submitTask(q);
          // A Logfare render comes back as an already-finished local file; the
          // browser needs a real URL, so host it instead of returning the marker.
          if (taskUrl && isLogfareLocal(taskUrl)) {
            try {
              const localPath = taskUrl.slice(LOGFARE_LOCAL_PREFIX.length);
              const hosted = await uploadToImageHost(localPath, logLine);
              try { fs.unlinkSync(localPath); } catch {}
              return sendJson(res, 200, { ok: true, imageUrl: hosted, model: selectedModel, mode: 't2i', provider: 'logfare' });
            } catch (e) { logLine('logfare-local host failed: ' + e.message); }
          }
          if (!taskUrl) return sendJson(res, 500, { error: (aquaFailureNote ? `Aqua image failed (${aquaFailureNote}) and PaxSenix fallback failed too. ` : '') + `Failed to submit image task with ${selectedModel} after retries` });
          return sendJson(res, 200, { ok: true, taskUrl, model: selectedModel, mode: 't2i' });
        }

        const endpoint = img2ImgEndpoint(selectedModel);

        const hostedUrls = await Promise.all(refUrls.map(hostedRef));

        // Build a mode-aware anchor prefix. Concept trends must reproduce the trend
        // (subject + action + look); style formats only take the LOOK from the ref.
        let stylePrefix = '';
        if (trendName) {
          const trendMode = resolveTrendMode(source, slug, trendName, tagline);
          stylePrefix = trendMode === 'style'
            ? `MATCH THE REFERENCE IMAGE STYLE EXACTLY. The reference image is from the "${trendName}" style${tagline ? ' — ' + tagline : ''}. Replicate its exact visual style: color palette, lighting, texture, rendering technique, materials, mood, and aesthetic — applied to the subject described below. `
            : `FAITHFULLY RECREATE THE "${trendName}" TREND. The reference image shows this trend${tagline ? ' — ' + tagline : ''}. Keep the same concept, subject type and look so the result is instantly recognisable as "${trendName}", while following the scene description below. `;
        }
        const anchoredPrompt = stylePrefix + prompt;
        const sanitized = sanitizePrompt(anchoredPrompt);
        const postBody = JSON.stringify({ prompt: sanitized, model: selectedModel, ratio: String(ratio), image_urls: hostedUrls });
        logLine(`flashloop i2i: submitting ${selectedModel} with ${hostedUrls.length} reference(s)`);

        let taskUrl = null;
        for (let attempt = 1; attempt <= 5; attempt++) {
          try {
            const res2 = await paxFetch(`${API}${endpoint}`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: postBody
            }, 120000);
            const j2 = await res2.json().catch(() => ({}));
            if (res2.ok && j2.ok && j2.task_url) { taskUrl = j2.task_url; break; }
            logLine(`flashloop i2i ${selectedModel} attempt ${attempt}: HTTP ${res2.status} ${JSON.stringify(j2).slice(0, 120)}`);
          } catch (e2) { logLine(`flashloop i2i ${selectedModel} attempt ${attempt}: ${e2.message}`); }
          await new Promise(r => setTimeout(r, 3000 * attempt));
        }

        if (!taskUrl) return sendJson(res, 500, { error: (aquaFailureNote ? `Aqua image failed (${aquaFailureNote}) and PaxSenix fallback failed too. ` : '') + `Failed to submit i2i task with ${selectedModel} after 5 attempts` });
        return sendJson(res, 200, { ok: true, taskUrl, model: selectedModel, mode: 'i2i' });
      } catch (e) { logLine('flashloop i2i: ' + e.message); return sendJson(res, e.statusCode || 500, { error: e.message }); }
    }

    // ---- Flashloop / SJinn "Make Video" — one scene per request, seamlessly
    // chained: each scene's video is anchored to the LAST FRAME of the previous
    // scene's video (the client passes it back as chainAnchor), exactly like
    // the storyboard pipeline. Engine: omni-flash (default) or a Novita wan model
    // (client passes `model` + per-scene `duration`).
    //
    // SERVERLESS-SAFE two-phase flow. A wan3.0 clip renders for 100-300s and a
    // serverless request dies at ~60-300s (HTTP 504), so a Novita render is never
    // awaited inside one request:
    //   1. no `pollTask` in the body  -> submit the job, return {pending:true, task}
    //      immediately (Novita keeps rendering after we respond)
    //   2. `pollTask` in the body      -> poll that Novita task, download the clip,
    //      host it (clip_url) and answer like the old synchronous route
    // Omni-flash keeps the old synchronous behaviour (its clips render fast enough).
    if(p==='/api/storyboard/chain-anchor'&&req.method==='POST'){
      const worker=req[STUDIO_WORKER];
      if(!worker)return sendJson(res,403,{error:'Use the saved studio job queue.'});
      const body=await readBody(req);
      try{
        const anchor=await recoverStoryboardAnchor(worker,body.clipUrl,body.duration,body.model);
        return sendJson(res,200,{chain_image_url:anchor});
      }catch(e){return sendJson(res,502,{error:`Seamless chaining stopped: ${e.message} Saved clips were retained.`});}
    }
    if (p === '/api/flashloop/generate-video' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const worker = req[STUDIO_WORKER];
      if(!worker&&(body.model===mediaio.VIDEO_MODEL||String(body.pollTask||'').startsWith(mediaio.TASK_PREFIX)))return sendJson(res,409,{error:'Submit and observe Media.io videos through the saved studio job queue.'});
      if(!worker&&(body.model===flama.VIDEO_MODEL||String(body.pollTask||'').startsWith(flama.TASK_PREFIX)))return sendJson(res,409,{error:'Submit and observe Flama videos through the saved studio job queue.'});
       if((String(body.model||'').startsWith('giz:')||String(body.pollTask||'').startsWith(giz.PREFIX)||String(body.model||'').startsWith('trey6:')||String(body.pollTask||'').startsWith(trey6.PREFIX))&&!worker)return sendJson(res,409,{error:'Submit and observe these videos through the saved studio job queue.'});
      const flashVideoDir = worker ? worker.videoDir : path.join(ROOT,'video');
      const flashFramesDir = worker ? worker.framesDir : path.join(ROOT,'frames');
       const { prompt:rawPrompt = '', imageUrl = '', ratio = '9:16', resolution = '720P', model: bodyModel = '', duration: bodyDuration = 0, pollTask: pollTaskId = '' } = body || {};
       let chainAnchor=body.chainAnchor||'';
      let prompt=rawPrompt;
      if(worker?.source==='storyboard'){prompt=applyStyle(prompt,body.style);if(body.narrationMode==='prompt')prompt=vocalizeAnimationPrompts([{animation_prompt:prompt,narration:body.narration,dialogue:body.dialogue}])[0].animation_prompt;}
      const sceneN = Math.max(1, Number(body.scene) || 1);
      // A POLL request only carries the task id (the prompt went with the submit),
      // so the prompt check only applies when submitting a new render.
      if (!pollTaskId && !prompt) return sendJson(res, 400, { error: 'prompt required' });
       const MODEL = [flama.VIDEO_MODEL,mediaio.VIDEO_MODEL].includes(bodyModel) || isGiz(bodyModel,'video') || trey6.is(bodyModel,'video') || isNovitaVideoModel(bodyModel) || (worker?.source==='storyboard'&&['grok-video','veo-3.1','omni-flash'].includes(bodyModel)) ? bodyModel : 'omni-flash';
       const strictChain=Boolean(worker)&&body.requiresChain===true;
       if(strictChain&&!pollTaskId){
         if((isNovitaVideoModel(MODEL)&&!novitaAcceptsImage(MODEL))||(trey6.is(MODEL,'video')&&!trey6.meta(MODEL).frames))return sendJson(res,400,{error:`${MODEL} does not support an explicit opening frame. Choose an image-to-video model or disable Seamless Scene Chaining. No new render was submitted.`});
         if(!/^https:\/\//i.test(chainAnchor))return sendJson(res,400,{error:'The previous cut frame is unavailable. No unchained render was submitted.'});
         if(!(await refImageBuffer(chainAnchor))?.length){
           const recovered=await recoverStoryboardAnchor(worker,body.previousClip,body.previousDuration,MODEL).catch(()=>null);
           if(!recovered)return sendJson(res,502,{error:'The previous cut frame could not be recovered from the saved clip. No unchained render was submitted.'});
           chainAnchor=recovered;
         }
         prompt='Continue directly from the supplied opening frame. Preserve character identity, wardrobe, setting and camera continuity at the cut. Begin new action after that opening.\n'+prompt;
       }
      const isNov = isNovitaVideoModel(MODEL);
      const novDur = isNov ? novitaDurationFor(MODEL, Number(bodyDuration) || 8) : 0;
      const out = path.join(flashVideoDir, `flash_scene_${String(sceneN).padStart(2, '0')}.mp4`);
      const anchorPng = path.join(flashFramesDir, `flash_chain_${String(sceneN).padStart(2, '0')}.png`);
      const characterReferences=worker?.source==='storyboard'&&body.consistency!==false
        ? (body.characters||[]).filter(c=>(body.framesData?.[0]?.characters_present||[]).includes(c.id)&&(!c.reference_style||c.reference_style===body.style)).map(c=>c.reference_image_url).filter(Boolean)
        : (body.referenceImages||[]);
       if(!pollTaskId&&isGiz(MODEL,'video'))giz.shape(MODEL,{prompt,ratio,duration:Number(bodyDuration)||8,image:imageUrl||undefined,chainAnchor:chainAnchor||undefined,references:characterReferences},body.giz?.[MODEL]||{});
       const treyParams={prompt,ratio,resolution,duration:bodyDuration,image:imageUrl,chainAnchor,references:characterReferences};
       if(!pollTaskId&&trey6.is(MODEL,'video')){
         trey6.shape(MODEL,treyParams);
         if(!String(process.env.TREY6_API_KEY||'').trim())return sendJson(res,503,{error:'Set TREY6_API_KEY on the server to use Trey6.'});
         const anchor=chainAnchor||imageUrl;
         const shouldNormalizeTreyAnchor=anchor&&(MODEL==='trey6:minimax-h3'||(trey6.meta(MODEL)?.frames&&Number(body.promptRetryAttempt)>0));
         if(shouldNormalizeTreyAnchor){
           try{
             const bytes=/^https:\/\//i.test(anchor)&&await refImageBuffer(anchor);
             if(!bytes?.length||!imageMime(bytes))throw Error('The saved image could not be downloaded or is not a supported image.');
             await fsp.mkdir(flashFramesDir,{recursive:true});
             const source=path.join(flashFramesDir,'trey6-opening-source'),jpeg=path.join(flashFramesDir,'trey6-opening.jpg');
             await fsp.writeFile(source,bytes);
             const [rw,rh]=trey6.videoSettings(MODEL,treyParams).ratio.split(':').map(Number);
             const unit=2*Math.floor(1920/(2*Math.max(rw,rh))),w=rw*unit,h=rh*unit;
             const filter=`showinfo,setsar=1,scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
             const stderr=await new Promise((resolve,reject)=>execFile(ffmpegBin(),['-y','-i',source,'-vf',filter,'-frames:v','1','-q:v','2',jpeg],{timeout:studioTimeout(25000)},(e,stdout,stderr)=>e?reject(Error('The saved opening frame could not be decoded and normalized.')):resolve(stderr)));
             try{
               const hosted=await hostWorkerJpeg(jpeg);
               if(!/^https:\/\//i.test(hosted))throw Error('Image hosting did not return a usable HTTPS link.');
               treyParams.image=hosted;treyParams.chainAnchor=chainAnchor?hosted:'';
             }catch{
               if(MODEL==='trey6:minimax-h3'){
                 // MiniMax derives I2V aspect ratio from the image, not the ratio field.
                 const [,iw,ih]=stderr.match(/Parsed_showinfo[^\r\n]*\bs:(\d+)x(\d+)/)||[];
                 if(Math.min(Number(iw),Number(ih))<256||Math.max(Number(iw),Number(ih))>5760||Number(iw)*rh!==Number(ih)*rw||bytes.length>30000000)throw Error('Could not host the normalized opening image, and the original does not match the selected ratio or image limits.');
               }
               logLine(`Trey6 scene ${sceneN}: JPEG re-host unavailable; using the verified original opening frame URL.`);
             }
           }catch(e){
             if(MODEL==='trey6:minimax-h3')return sendJson(res,502,{error:`Scene ${sceneN}: Could not prepare the saved opening frame for Trey6 MiniMax H3. ${e.message.split('\n')[0].slice(0,180)} No render was submitted.`});
             logLine(`Trey6 scene ${sceneN}: retry anchor normalization skipped (${e.message.split('\n')[0].slice(0,120)})`);
           }
         }
       }
      // Credit gate on the SUBMIT only — polling or retrying a refunded Trey6 task must not charge twice.
      if (!pollTaskId && !(worker && body.refundedRetry === true) && !(await requireCredits(req, res, CREDIT_COSTS.flashloopVideo, 'flashloop video'))) return;
      return (async () => {
        try {
          fs.mkdirSync(flashVideoDir, { recursive: true });
          fs.mkdirSync(flashFramesDir, { recursive: true });
          let providerClipUrl = '';

          // ---- phase 2: finish a job submitted earlier ----
           if (MODEL === mediaio.VIDEO_MODEL) {
             let result;
             if (pollTaskId) result = await mediaioVideo.poll(pollTaskId);
             else {
               const anchor = String(chainAnchor || imageUrl).trim();
               if (!/^https:\/\//i.test(anchor)) return sendJson(res, 400, { error: 'Media.io image-to-video needs a hosted scene image. Generate the scene image first.' });
               const image = await refImageBuffer(anchor);
               if (!image?.length) return sendJson(res, 400, { error: 'Could not download the Media.io starting image. Regenerate or re-upload it before retrying.' });
               result = await mediaioVideo.submit({ prompt, image });
             }
              if (result.pending) return sendJson(res, 202, { ok: true, ...result, model: MODEL, scene: sceneN });
              providerClipUrl = result.url || '';
              if (!(await download(result.url, out))) return sendJson(res, 502, { error: 'Media.io clip download failed. No render was resubmitted.' });
           } else if (MODEL === flama.VIDEO_MODEL) {
             let result;
             if (pollTaskId) result = await flamaVideo.poll(pollTaskId);
             else {
               const anchor = String(chainAnchor || imageUrl).trim();
               let image;
               if (anchor) {
                 const bytes = /^https:\/\//i.test(anchor) && await refImageBuffer(anchor);
                 const mime = bytes && (bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg'
                   : bytes.toString('hex', 0, 8) === '89504e470d0a1a0a' ? 'image/png'
                   : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : '');
                 if (!mime || bytes.length > 8 * 1024 * 1024) throw new Error('Flama could not read the starting image. Use a hosted PNG, JPEG or WebP under 8 MB.');
                 image = { type: 'image', data: bytes.toString('base64'), mime_type: mime };
               }
               result = await flamaVideo.submit({ prompt, ratio, resolution, duration: bodyDuration, image });
             }
             if (result.failed) return sendJson(res, 502, { error: result.error });
              if (result.pending) return sendJson(res, 202, { ok: true, ...result, model: MODEL, scene: sceneN });
              providerClipUrl = result.url || '';
              if (result.bytes) await fsp.writeFile(out, result.bytes);
             else if (!(await download(result.url, out))) return sendJson(res, 502, { error: 'Flama clip download failed. No render was resubmitted.' });
           } else if (pollTaskId) {
            logLine(`flashloop video scene ${sceneN}: polling novita job for ${MODEL}…`);
            let url;
            if (worker) {
               const status = await pollStudioTask(pollTaskId);
               if(status.failed&&String(pollTaskId).startsWith(trey6.PREFIX)){
                 const v=trey6.videoSettings(MODEL,treyParams);
                 const retries=Number(body.promptRetryAttempt)||0;
                 const retryNote=retries>0?` after ${retries} refined-prompt ${retries===1?'retry':'retries'}`:'';
                 return sendJson(res,502,{error:`Scene ${sceneN}: ${status.error} (${MODEL}, ${v.resolution}, ${v.ratio}, ${v.duration}s; task ${pollTaskId.slice(trey6.PREFIX.length)}${retryNote}). Saved assets were retained. No retry was submitted.`,trey6Failed:true,refunded:status.refunded===true,providerError:status.providerError||''});
               }
               if (status.failed) return sendJson(res,502,{error:status.error||'Provider render failed'});
              if (!status.url) return sendJson(res,202,{ok:true,pending:true,task:pollTaskId});
              url=status.url;
            } else url = String(pollTaskId).startsWith(giz.PREFIX) ? await gizProvider.wait(pollTaskId,4) : await novitaWait(pollTaskId, IS_VERCEL ? 4 : 25, logLine);
             if (!url) return sendJson(res, 504, { error: `${MODEL} render still running or failed — try this scene again`, pending: true, task: pollTaskId });
             providerClipUrl = url;
            if (!(await download(url, out))) return sendJson(res, 500, { error: 'clip download failed' });
          } else {
             if(isGiz(MODEL,'video')) {
               const task=await gizProvider.submit(MODEL,{prompt,ratio,duration:Number(bodyDuration)||8,image:imageUrl||undefined,chainAnchor:chainAnchor||undefined,references:characterReferences});
              return sendJson(res,202,{ok:true,pending:true,task,model:MODEL,scene:sceneN});
             }
             if(trey6.is(MODEL,'video')){
               let refinedPrompt='';
               if(worker&&Number(body.promptRetryAttempt)>0){
                 refinedPrompt=await refineTrey6VideoPrompt(treyParams.prompt,Number(body.promptRetryAttempt),body.previousVideoError||'',MODEL,body.previousVideoPrompt||'');
                 treyParams.prompt=refinedPrompt;
                 logLine(`Trey6 scene ${sceneN}: retrying refunded task with refined prompt (retry ${Number(body.promptRetryAttempt)})…`);
               }
               const task=await trey6Provider.submit(MODEL,treyParams);
               return sendJson(res,202,{ok:true,pending:true,task,model:MODEL,scene:sceneN,...(refinedPrompt?{refinedPrompt}:{})});
             }
            // ---- phase 1: submit (and, off-Vercel, wait as before) ----
            // Anchor: chainAnchor (seamless chain) > imageUrl (scene's first frame).
            // Always re-host through ffmpeg → JPG because omni-flash's i2v asset
            // pipeline REJECTS PNG, and old PaxSenix/tmpfiles URLs expire.
            let anchor = String(chainAnchor || '').trim() || String(imageUrl || '').trim() || null;
            let anchorTmp = null;                 // deleted after hosting — never leak these
            if (anchor) {
              try {
                const tmp = path.join(flashFramesDir, `flash_anchor_${Date.now()}.img`);
                anchorTmp = tmp;
                await download(anchor, tmp);
                const jpg = tmp + '.jpg';
                await new Promise((resolve, reject) => {
                  execFile(ffmpegBin(), ['-y', '-i', tmp, '-q:v', '2', jpg], { timeout: 60000 }, err => err ? reject(err) : resolve());
                });
                anchor = IS_VERCEL && worker ? await studioFrames.save(await fsp.readFile(jpg)) : await uploadToImageHost(jpg, logLine);
                logLine(`flashloop video scene ${sceneN}: anchor re-hosted as JPG`);
              } catch (e) { if(strictChain&&MODEL==='omni-flash')throw Error('Could not prepare the previous frame for Omni Flash. No unchained render was submitted.');logLine(`flashloop video scene ${sceneN}: anchor re-host failed (${e.message}) — trying as-is`); }
              finally { for (const f of [anchorTmp, anchorTmp && anchorTmp + '.jpg']) { try { if (f) fs.unlinkSync(f); } catch {} } }
            }
            const mRatio = normalizeVideoRatio(ratio, MODEL);
            // omni-flash's text filter needs softened wording; Novita wan models
            // take the prompt raw (they accept the same language veo/grok do).
            const softened = MODEL === 'omni-flash' ? softenOmniPrompt(prompt) : prompt;
            const submitBody = (useImg) => {
              const useAnchor = novitaAcceptsImage(MODEL) && useImg && anchor;
              return {
                model: MODEL,
                input: { prompt: softened },
                parameters: { duration: novDur, resolution: normalizeVideoResolution(resolution), ratio: mRatio },
                ...(useAnchor ? { imageUrls: [anchor] } : {})
              };
            };
            if (isNov && (IS_VERCEL || worker)) {
              // Never block the request on a 100-300s render: submit, hand the
              // task back, let the client poll it in a fresh invocation.
              if (!NOVITA_API_KEY) {
                logLine('flashloop video: NO Novita key on this instance — set NOVITA_API_KEY in the Vercel environment variables');
                return sendJson(res, 500, { error: 'Novita API key is not set on this deployment — add NOVITA_API_KEY (and NOVITA_BASE_URL) to the Vercel environment variables and redeploy' });
              }
              const task = await novitaSubmit(submitBody(true), logLine);
              if (!task) return sendJson(res, 502, { error: `${MODEL} submit failed` });
              logLine(`flashloop video scene ${sceneN}: ${MODEL} submitted (${novDur}s) — returning task for polling`);
              return sendJson(res, 202, { ok: true, pending: true, scene: sceneN, task, model: MODEL });
            }
            if (worker && !isNov) {
              const mode = anchor ? 'image-to-video' : 'text-to-video';
              const imgParam = anchor ? '&'+videoImgKey(MODEL)+'='+encodeURIComponent(anchor) : '';
              // One submit attempt only. A lost response must not buy a second render.
              const response = await paxFetch(API+'/ai-video/'+MODEL+'?prompt='+encodeURIComponent(softened)+'&ratio='+mRatio+'&type='+mode+imgParam,{},45000);
              const submitted = await response.json().catch(()=>({}));
              if (!response.ok || !submitted.ok || !submitted.task_url) return sendJson(res,502,{error:submitted.message||submitted.error||'Video submission failed'});
              return sendJson(res,202,{ok:true,pending:true,task:submitted.task_url,model:MODEL,scene:sceneN});
            }
            const attempt = async (useImg) => {
              if (isNov) {
                const task = await novitaSubmit(submitBody(useImg), logLine);
                if (!task) return false;
                const url = await novitaWait(task, IS_VERCEL ? 4 : 25, logLine);
                return !!(url && await download(url, out));
              }
              const mode = useImg && anchor ? 'image-to-video' : 'text-to-video';
              const imgParam = useImg && anchor ? `&${videoImgKey(MODEL)}=${encodeURIComponent(anchor)}` : '';
              const q = `/ai-video/${MODEL}?prompt=${encodeURIComponent(softened)}&ratio=${mRatio}&type=${mode}${imgParam}`;
              const task = await submitTask(q);
              if (!task) return false;
              const url = await waitTask(task, IS_VERCEL ? 4 : 25);
              return !!(url && await download(url, out));
            };
            // Retry ladder: i2v (chained) → text-to-video. Never leaves a scene blank.
            let ok = await attempt(true);
            if (!ok) { logLine(`flashloop video scene ${sceneN}: i2v failed — retrying as text-to-video`); ok = await attempt(false); }
            if (!ok) return sendJson(res, 500, { error: `${MODEL} failed for scene ${sceneN}` });
          }
          // Save essential media before spending the remaining budget on a chain anchor.
          let clipUrl = '';
          try { clipUrl = await uploadVideoClip(out, logLine); }
          catch (e) {
            if (/^https:\/\//i.test(providerClipUrl)) {
              clipUrl = providerClipUrl;
              logLine(`flashloop video scene ${sceneN}: clip re-host failed (${e.message}); retaining completed provider URL. No render resubmitted.`);
            } else if (worker) throw Error(`Rendered clip could not be saved: ${e.message}. No render was resubmitted.`);
            else logLine(`flashloop video scene ${sceneN}: clip upload failed (${e.message}) - local combine fallback only`);
          }
          if(worker&&!/^https:\/\//i.test(clipUrl))throw Error('Rendered clip has no downloadable HTTPS URL. No render was resubmitted.');
          // Extract the final frame → host it as the chain anchor for the NEXT scene.
          let chainUrl = '';
           try {
             if(worker)await extractStoryboardCutFrame(out,anchorPng,bodyDuration);
             else await extractLastFrame(out, anchorPng);
            chainUrl = (worker ? await hostStudioCutFrame(anchorPng, MODEL) : await uploadVideoImage(anchorPng, MODEL)) || '';
          } catch (e) { logLine(`flashloop video scene ${sceneN}: chain anchor extraction failed: ${e.message}`); }
          // Vercel invocations do not share /tmp. Upload the finished clip so the
          // later combine request can fetch it even when it lands on another
          // serverless instance.
          logLine(`flashloop video scene ${sceneN}: DONE`);
          return sendJson(res, 200, { ok: true, scene: sceneN, video_path: '/video/' + path.relative(path.join(ROOT,'video'),out).replace(/\\/g,'/'), clip_url: clipUrl, chain_image_url: chainUrl });
        } catch (e) {
          logLine(`flashloop video scene ${sceneN}: FAILED — ${e.message}`);
          return sendJson(res, 500, { error: String(e.message || e) });
        }
      })();
    }

    // ---- Flashloop / SJinn "Make Video" — combine the per-scene omni-flash clips
    // into one film (normalize → concat, copy mode with re-encode fallback).
    if (p === '/api/flashloop/combine' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const worker = req[STUDIO_WORKER];
      const flashVideoDir = worker ? worker.videoDir : path.join(ROOT,'video');
      const normalizeOnly = worker && body.normalizeOnly === true;
      const preNormalized = worker && body.preNormalized === true;
      const sceneList = (Array.isArray(body.scenes) ? body.scenes : []).map(Number).filter(Boolean);
      const clipUrls = Array.isArray(body.clipUrls) ? body.clipUrls.map(String).filter(Boolean) : [];
      if (!sceneList.length) return sendJson(res, 400, { error: 'scenes list required' });
      if (!normalizeOnly && !(await requireCredits(req, res, 1, 'combine video'))) return;
      return (async () => {
        try {
          // Ratios are honoured per value (Novita renders 1:1, 4:3 and 3:4 too).
          // Anything unknown falls back to 16:9. `resolution` (720P/1080P, sent by
          // the Make Video picker) scales the ratio-exact base dimensions — a
          // 1080P wan render is no longer downscaled back to 720P at combine.
           const ratio = trey6.is(body.model,'video')?trey6.videoSettings(body.model,body).ratio:worker?.source==='storyboard'&&['16:9','9:16','1:1','4:3','3:4'].includes(body.ratio)?body.ratio:normalizeVideoRatio(body.ratio || '9:16', body.model && isNovitaVideoModel(body.model) ? body.model : 'omni-flash');
          const DIM_BY_RATIO = {
            '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [1024, 1024],
            '4:3': [1024, 768], '3:4': [768, 1024]
          };
            const treyHeight=trey6.is(body.model,'video')?({'720p':720,'768p':768,'1080p':1080,'2k':1440,'4k':2160})[trey6.videoSettings(body.model,body).resolution.toLowerCase()]:0;
            const flashScale = treyHeight?treyHeight/720:body.model === mediaio.VIDEO_MODEL ? (body.resolution === '480P' ? 2 / 3 : 768 / 720) : normalizeVideoResolution(body.resolution) === '1080P' ? 1.5 : 1;
          const [w, h] = (DIM_BY_RATIO[ratio] || [1280, 720]).map(d => Math.round(d * flashScale / 2) * 2);
          fs.mkdirSync(flashVideoDir,{recursive:true});
          const clipsDir = path.join(flashVideoDir, 'flash_clips');
          fs.mkdirSync(clipsDir, { recursive: true });
          const normClips = [];
          let idx = 0;
          for (let sceneIndex = 0; sceneIndex < sceneList.length; sceneIndex++) {
            const n = sceneList[sceneIndex];
            const src = path.join(flashVideoDir, `flash_scene_${String(n).padStart(2, '0')}.mp4`);
            let source = src;
            if (!fs.existsSync(source) && clipUrls[sceneIndex]) {
              try {
                const remote = clipUrls[sceneIndex];
                if(studioMedia.isReference(remote)){
                  if(!worker)throw Error('Private prepared clips require a background worker.');
                  source=path.join(flashVideoDir,`flash_remote_${String(n).padStart(2,'0')}.mp4`);
                  await studioMedia.download(remote,source,worker.user.id,worker.jobId);
                }else{
                const fetched = await fetch(remote, { signal: AbortSignal.timeout(studioTimeout(180000)) });
                if (!fetched.ok) throw new Error(`HTTP ${fetched.status}`);
                source = path.join(flashVideoDir, `flash_remote_${String(n).padStart(2, '0')}.mp4`);
                await fsp.writeFile(source, Buffer.from(await fetched.arrayBuffer()));
                }
                logLine(`flashloop combine: downloaded scene ${n} from public clip URL`);
              } catch (e) { logLine(`flashloop combine: scene ${n} remote clip download failed (${e.message})`); }
            }
            if (worker && !fs.existsSync(source)) return sendJson(res,502,{error:'Scene '+n+' could not be downloaded. Completed scenes retained.'});
            if (preNormalized) { normClips.push(source); continue; }
            if (!fs.existsSync(source)) { logLine(`flashloop combine: scene ${n} mp4 missing — skipping`); continue; }
idx++;
            const clip = path.join(clipsDir, `clip_${String(idx).padStart(2, '0')}.mp4`);
            // Does the source clip carry a REAL audio stream? Generated clips often
            // have none, and concat needs every clip to expose the same streams.
            // Uses the shared probeHasAudio() helper (ffmpeg-static, not ffprobe —
            // ffprobe is not on PATH in Vercel's runtime).
            const hasAudio = await probeHasAudio(source);
            const sourceDuration=worker?.source==='storyboard'?await probeDuration(source):0;
const normalizedOk=await new Promise((resolve) => {
              // Normalize (scale/pad/fps) so every clip is concat-safe. KEEP the
              // source audio when it exists; only add a silent track for clips
              // that have none, so no audio is ever thrown away.
              const args = ['-y', '-i', source];
              if (!hasAudio) args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
              args.push(
                '-vf', `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24`,
                '-c:v', 'libx264', '-crf', '20', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
                '-video_track_timescale', '24000',
                ...(hasAudio ? ['-af', 'aresample=async=1:first_pts=0,apad'] : []),
                '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
                // video is always mapped explicitly — once any -map is present,
                // ffmpeg keeps ONLY the mapped streams.
                '-map', '0:v:0',
                // hasAudio: the clip's own track (optional map); else the silent one.
                '-map', hasAudio ? '0:a:0?' : '1:a:0',
                '-shortest',
                '-movflags', '+faststart'
              );
              if(worker?.source==='storyboard'){
                const target=Math.min(sourceDuration,Number(body.targetDuration)||sourceDuration);
                args.push('-t',String(target));
              }
              args.push(clip);
              execFile(ffmpegBin(), args, { timeout: 120000 }, err => resolve(!err));
            });
            if(worker&&!normalizedOk)throw Error('Scene '+n+' preparation failed. Completed scenes were retained.');
            if(worker?.source==='storyboard'&&body.narrationUrl&&fs.existsSync(clip)){
              const voice=path.join(flashVideoDir,'voice.mp3');if(!await download(body.narrationUrl,voice))throw Error('Scene narration could not be downloaded.');
              if(!await overlayNarrationOnFinal(clip,voice,{narrVol:body.narrVolume,origVol:body.origVolume,fitDuration:true}))throw Error('Scene narration could not be mixed.');
            }
            if (fs.existsSync(clip)) { normClips.push(clip); logLine(`flashloop combine: scene ${n} normalized (${hasAudio ? 'audio kept' : 'silent'})`); }
          }
          if (!normClips.length) {
            logLine(`flashloop combine: no clips resolved — asked for scenes [${sceneList.join(', ')}], received ${clipUrls.filter(Boolean).length} clip URL(s), local files present: ${sceneList.filter(n => fs.existsSync(path.join(flashVideoDir, `flash_scene_${String(n).padStart(2, '0')}.mp4`))).join(', ') || 'none'}`);
            return sendJson(res, 500, {
              error: 'no scene clips found on this instance',
              detail: `scenes [${sceneList.join(', ')}] — this serverless instance has no local copies and no usable clip URL was supplied. Re-render the video clips (each scene request returns a hosted clip_url that combine re-downloads).`
            });
          }
          if (worker && normClips.length !== sceneList.length) return sendJson(res,502,{error:'Scene normalization failed. The final film was not shortened.'});
          if (normalizeOnly) {
            const clipUrl=worker
              ? await studioMedia.save(normClips[0],worker.user.id,worker.jobId)
              : await uploadVideoClip(normClips[0],logLine);
            if (!clipUrl) return sendJson(res,502,{error:'Normalized scene upload failed'});
            return sendJson(res,200,{ok:true,clip_url:clipUrl});
          }
          const listFile = path.join(flashVideoDir, 'flash_concat.txt');
          // Entries relative to flashVideoDir (concat -safe 0 resolves them against the list's dir)
          fs.writeFileSync(listFile, normClips.map(c => `file '${path.relative(flashVideoDir, c).replace(/\\/g, '/')}'`).join('\n'));
          const finalPath = path.join(flashVideoDir, 'flash_final.mp4');
          const okConcat = await new Promise((resolve) => {
            execFile(ffmpegBin(), ['-y', '-f', 'concat', '-safe', '0', '-i', 'flash_concat.txt', '-c', 'copy', '-movflags', '+faststart', 'flash_final.mp4'],
              { cwd: flashVideoDir, timeout: 180000 }, err => resolve(!err));
          });
          const concatDur = okConcat && fs.existsSync(finalPath) ? await probeDuration(finalPath) : 0;
          if (!okConcat || !fs.existsSync(finalPath) || !(concatDur > 0)) {
            logLine('flashloop combine: copy-concat failed — re-encoding');
            await new Promise((resolve) => {
              execFile(ffmpegBin(), ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c:v', 'libx264', '-crf', '20', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', finalPath],
                { timeout: 300000 }, () => resolve());
            });
          }
          if (!fs.existsSync(finalPath)) return sendJson(res, 500, { error: 'combine failed' });
          if(preNormalized&&body.narrationUrl){const voice=path.join(flashVideoDir,'full_voice.mp3');if(!await download(body.narrationUrl,voice)||!await overlayNarrationOnFinal(finalPath,voice,{narrVol:body.narrVolume,origVol:body.origVolume,fitDuration:true}))throw Error('Saved narration could not be mixed.');}
          if(body.musicUrl)await mixSoundtrack(finalPath,body.musicUrl,body.musicVolume);
          // Same serverless trap as the scene clips: /video/flash_final.mp4 only
          // exists on THIS instance, so the browser's next request (possibly a
          // different instance) would 404. Host the finished film too and return
          // that URL; the local path is kept for the local pipeline.
          let finalUrl = '';
          try { finalUrl = await uploadVideoClip(finalPath, logLine); }
          catch (e) { logLine(`flashloop combine: final upload failed (${e.message}) — local path only`); }
          const vaultEntry = await assetVault.captureFile(finalPath, 'video', body.title || 'Finished film', { stage: 'final', scene_count: normClips.length, ratio });
          if(worker&&(vaultEntry||finalUrl))for(const ref of clipUrls.filter(ref=>studioMedia.isReference(ref)))await studioMedia.remove(ref,worker.user.id,worker.jobId).catch(e=>logLine('Prepared clip cleanup deferred: '+e.message));
          logLine(`flashloop combine: final video ready (${normClips.length} clips, ${(fs.statSync(finalPath).size / 1048576).toFixed(1)} MB)${finalUrl ? ', hosted' : ''}`);
          return sendJson(res, 200, { ok: true, video_path: '/video/' + path.relative(path.join(ROOT,'video'),finalPath).replace(/\\/g,'/'), vault_url: vaultEntry ? '/api/vault/'+vaultEntry.id+'/content' : '', clip_url: finalUrl, hosted_url: finalUrl, clips: normClips.length });
        } catch (e) { return sendJson(res, 500, { error: String(e.message || e), ...(normalizeOnly?{retryable:true}:{}) }); }
      })();
    }


    // Instagram reel fetch — uses parth-dl Python module (no login required)
    if (p === '/api/trending/instagram' && req.method === 'POST') {
      const body = await readBody(req);
      const reelUrl = body.url;
      if (!reelUrl || !reelUrl.includes('instagram.com')) return sendJson(res, 400, { error: 'Instagram reel URL required' });
      try {
const { execFile, execFileSync } = require('child_process');
        const script = `import json\nfrom parth_dl.core import InstagramDownloader\ndl = InstagramDownloader()\ninfo = dl.get_info(${JSON.stringify(reelUrl)})\nprint(json.dumps({\"ok\": True, \"data\": str(info)[:2000]}) if info else json.dumps({\"ok\": False}))`;
        const result = await new Promise((resolve) => {
          execFile('python3', ['-c', script], { timeout: 25000 }, (err, stdout, stderr) => {
            if (err) { resolve({ ok: false, error: (stderr || err.message || '').slice(0, 200) }); return; }
            try { resolve(JSON.parse(stdout.trim().split('\n').pop())); }
            catch { resolve({ ok: false, error: 'parse failed: ' + stdout.slice(0, 200) }); }
          });
        });
        return sendJson(res, 200, result);
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }

    // Get local viral templates (fallback when no API)
    if (p === '/api/templates' && req.method === 'GET') {
      const TPL_FILE = path.join(storyPath('storyboard'), 'viral-templates.json');
      try {
        const templates = JSON.parse(await fsp.readFile(TPL_FILE, 'utf8'));
        return sendJson(res, 200, { templates });
      } catch { return sendJson(res, 200, { templates: [] }); }
    }

        // Instagram Reels trends from Later.com blog (free, no login)
    if (p === '/api/trending/instagram' && req.method === 'GET') {
      try {
        const r = await fetch('https://later.com/blog/instagram-reels-trends/', {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
        });
        const html = await r.text();
        const trends = [];
        const h3Matches = html.match(/<h3[^>]*>[\s\S]*?<\/h3>/gi) || [];
        for (const h3 of h3Matches) {
          const text = h3.replace(/<[^>]+>/g, '').trim();
          if (!text.toLowerCase().includes('trend')) continue;
          const parts = text.split('—');
          if (parts.length < 2) continue;
          const name = parts[0].replace(/^trend:\s*/i, '').trim();
          const dateStr = parts[1].trim();
          const idx = html.indexOf(h3);
          const after = html.slice(idx, idx + 2000);
          const dm = after.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
          const desc = dm ? dm[1].replace(/<[^>]+>/g, '').trim().slice(0, 300) : '';
          trends.push({ name, date: dateStr, description: desc, platform: 'instagram' });
        }
        return sendJson(res, 200, { videos: trends });
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }

// Generate content from a trending video or template
        // Analyze video with Gemini 3.1 Pro vision — downloads video, extracts frames + subtitles,
    // sends everything to Gemini for a complete visual + audio analysis
    async function analyzeVideo(videoUrl) {
      const tempDir = path.join(ROOT, 'storyboard', '.va_' + Date.now());
      fs.mkdirSync(tempDir, { recursive: true });
      const videoPath = path.join(tempDir, 'video.mp4');
      let transcription = '';
      let visualAnalysis = '';

      try {
        // 1. Download video (first 20 seconds, 480p to keep it small and fast)
        inflLogLine('video analysis: downloading...');
        await new Promise((resolve, reject) => {
          execFile('python3', ['-m', 'yt_dlp',
            '-f', 'best[height<=480]',
            '--download-sections', '*0:00-0:20',
            '--max-filesize', '30M',
            '-o', videoPath,
            '--no-playlist', '--no-warnings',
            videoUrl
          ], { timeout: 90000 }, (err, stdout, stderr) => {
            if (err) { inflLogLine('yt-dlp error: ' + (stderr || err.message).slice(0, 200)); reject(err); }
            else resolve();
          });
        });
        if (!fs.existsSync(videoPath)) throw new Error('video file not created');
        inflLogLine('video analysis: downloaded ' + (fs.statSync(videoPath).size / 1024 / 1024).toFixed(1) + 'MB');

        // 2. Extract subtitles (YouTube auto-captions)
        inflLogLine('video analysis: extracting subtitles...');
        try {
          const subPath = path.join(tempDir, 'subs');
          await new Promise((resolve) => {
            execFile('python3', ['-m', 'yt_dlp',
              '--write-auto-sub', '--sub-lang', 'en,hi',
              '--skip-download', '--sub-format', 'vtt',
              '-o', subPath, '--no-playlist', '--no-warnings',
              videoUrl
            ], { timeout: 30000 }, () => resolve());
          });
          const files = fs.readdirSync(tempDir);
          const subFile = files.find(f => f.endsWith('.vtt'));
          if (subFile) {
            const vtt = fs.readFileSync(path.join(tempDir, subFile), 'utf8');
            const lines = vtt.split('\n')
              .filter(l => l.trim() && !l.includes('-->') && !l.startsWith('WEBVTT') && !l.startsWith('NOTE') && !/^\d+$/.test(l.trim()) && !l.includes('align:') && !l.includes('position:'))
              .map(l => l.replace(/<[^>]+>/g, '').trim())
              .filter((l, i, arr) => l && l !== arr[i - 1]);
            transcription = lines.join(' ').slice(0, 3000);
            inflLogLine('video analysis: transcription ' + transcription.length + ' chars');
          }
        } catch (e) { inflLogLine('video analysis: subtitle extraction failed: ' + e.message); }

        // 3. Extract 10 key frames (1 every 2 seconds for 20s video)
        inflLogLine('video analysis: extracting frames...');
        const framesDir = path.join(tempDir, 'frames');
        fs.mkdirSync(framesDir, { recursive: true });
        await new Promise((resolve, reject) => {
          execFile(ffmpegBin(), ['-y', '-i', videoPath,
            '-vf', 'fps=0.5,scale=640:-2',
            '-q:v', '3',
            path.join(framesDir, 'frame_%03d.jpg')
          ], { timeout: 30000 }, (err) => err ? reject(err) : resolve());
        });
        const frameFiles = fs.readdirSync(framesDir).filter(f => f.endsWith('.jpg')).sort().slice(0, 10);
        inflLogLine('video analysis: extracted ' + frameFiles.length + ' frames');

        if (!frameFiles.length) throw new Error('no frames extracted');

        // 4. Send frames to Gemini 3.1 Pro vision for complete analysis
        inflLogLine('video analysis: sending to Gemini 3.1 Pro vision...');
        const content = [
          { type: 'text', text: 'You are a professional video analyst. I am showing you ' + frameFiles.length + ' sequential frames extracted from a 20-second influencer video (1 frame every 2 seconds). Frame 1 is at 0:00, Frame 2 at 0:02, Frame 3 at 0:04, etc.\n\n' +
            (transcription ? 'TRANSCRIPTION (what the person says):\n"' + transcription + '"\n\n' : '') +
            'Analyze this video COMPLETELY and write a detailed report covering:\n\n' +
            '1. SETTING & ENVIRONMENT: Exact location, background details, props, colors, architecture, nature elements\n' +
            '2. PERSON\'S ACTIONS (frame by frame): What they do in EACH frame — describe the progression chronologically\n' +
            '3. EXPRESSIONS: How their facial expressions change throughout the video\n' +
            '4. CAMERA WORK: Angle, distance, movement style (selfie/tripod/handheld), framing\n' +
            '5. LIGHTING: Type, direction, color temperature, time of day feel\n' +
            '6. CONTENT TYPE: What kind of influencer content is this? (GRWM, OOTD, vlog, tutorial, haul, etc.)\n' +
            '7. MOOD & ENERGY: The overall vibe and energy level\n' +
            '8. KEY MOMENTS: The most important/interesting moments in the video\n\n' +
            'Be extremely specific and detailed. This analysis will be used to recreate similar content with AI.' }
        ];
        for (const f of frameFiles) {
          const buf = fs.readFileSync(path.join(framesDir, f));
          content.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + buf.toString('base64') } });
        }

        const visionModels = ['gemini-3.1-pro', 'gemini-2.5-pro', 'gpt-5.5'];
        for (const model of visionModels) {
          try {
            visualAnalysis = await chatCompletion(model, [{ role: 'user', content }], 4000);
            if (visualAnalysis && visualAnalysis.length > 200) {
              inflLogLine('video analysis: Gemini vision analysis done (' + visualAnalysis.length + ' chars) via ' + model);
              break;
            }
          } catch (e) { inflLogLine('video analysis: ' + model + ' failed: ' + e.message); }
        }

      } catch (e) {
        inflLogLine('video analysis FAILED: ' + e.message);
      }

      // Cleanup
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
      return { transcription, visualAnalysis };
    }

    // Generate img2img + img2video prompts for an AI influencer activity (random if none given)
    if (p === '/api/influencer/generate-prompt' && req.method === 'POST') {
      const body = await readBody(req);
      const { id, activity = '', idea = '', ratio = '1:1', model = 'gemini-2.5-pro' } = body || {};
      if (!id) return sendJson(res, 400, { error: 'influencer id required' });
      // Credit gate: two LLM prompt generations (cheap but real).
      if (!(await requireCredits(req, res, 2, 'generate prompts'))) return;

      const randomActivities = [
        'morning skincare routine in bathroom mirror — applying moisturizer and serum, natural window light, messy bun hair, cozy robe',
        'poolside selfie at luxury resort — lying on pool lounger, sunglasses, summer vibes, turquoise water background',
        'GRWM makeup routine — sitting at vanity mirror, applying foundation and lip gloss, ring light glow',
        'coffee shop laptop session — sitting by window with iced latte, typing on MacBook, cozy cafe interior',
        'gym mirror selfie after workout — sweaty post-exercise glow, sports bra and leggings, gym equipment background',
        'cooking pasta in kitchen — stirring pot, tasting sauce, casual home clothes, warm kitchen lighting',
        'outfit of the day full body mirror — standing in bedroom, showing full outfit, natural daylight from window',
        'beach sunset walk — walking along shoreline, barefoot on sand, golden hour backlight, summer dress',
        'car singing selfie — driving with window down, singing to camera, golden hour sunlight through windshield',
        'reading on cozy couch — curled up with book, blanket, rainy window, warm lamp light, hot tea',
        'travel airport selfie — pulling suitcase, terminal background, excited expression, travel outfit',
        'night skincare routine — face mask on, bathroom counter, candles lit, cozy pajamas, self-care energy',
        'grocery store haul reaction — unpacking bags on kitchen counter, excited face showing products',
        'study with me desk setup — notebooks open, coffee cup, desk lamp, focused concentration face',
        'dancing in bedroom — moving to music, phone propped on desk, fun energy, casual clothes',
        'smoothie making tutorial — blending fruits, kitchen counter, pouring into glass, healthy lifestyle',
        'trying on thrift finds — bedroom mirror, holding up vintage clothes, excited reaction faces',
        'plant watering morning — tending to indoor plants, apartment window, natural sunlight, peaceful vibes',
        'getting ready for date night — doing hair in mirror, applying perfume, jewelry, excited energy',
        'sunset balcony moment — sitting on apartment balcony, golden hour, city skyline, peaceful expression',
        'flat lay product organizing — top-down view on bed, arranging skincare or makeup products aesthetically',
        'pet cuddle time — sitting on couch with dog or cat, cozy living room, genuine smile',
        'rainy day window aesthetic — watching rain, holding hot chocolate, blanket wrapped, cozy indoor vibes',
        'after gym protein shake — gym bathroom mirror selfie, proud post-workout energy, water bottle',
        'breakfast making morning — scrambling eggs or making pancakes, kitchen morning sunlight, casual clothes',
        'bookstore browsing — walking between shelves, picking up books, cozy aesthetic, tote bag',
        'flower market shopping — carrying bouquet, exploring stalls, natural daylight, happy expression',
        'packing for vacation — bed covered with clothes, open suitcase, deciding outfits, excited energy',
        'late night fridge raid — kitchen at midnight, fridge light illuminating face, guilty pleasure snack',
        'yoga stretching on mat — living room floor, morning sunlight through window, peaceful mindfulness',
        'hair styling tutorial — bathroom mirror, blow drying or curling, before and after energy',
        'car trunk grocery unload — carrying bags, driveway, casual errand run outfit',
        'selfie with morning coffee — holding mug, kitchen counter, just woke up look, natural light',
        'mirror outfit check — turning to check back of outfit, hallway mirror, confident energy',
        'applying sunscreen at beach — pool or beach, summer vibes, casual swimwear, vacation mood',
        'desk snack break — eating chips or fruit at desk, laptop in background, casual work-from-home',
        'walking dog neighborhood — sidewalk, autumn leaves or sunny day, casual athleisure, leash in hand',
        'trying viral recipe — following phone tutorial in kitchen, reaction to taste, authentic excitement',
        'nail painting close-up — focused expression, nail polish, desk with products, detail shot',
        'sunset rooftop moment — standing on rooftop, city skyline, wind in hair, golden hour glow'
      ];

      let actInput = (activity || idea || '').trim();
      if (!actInput) {
        actInput = randomActivities[Math.floor(Math.random() * randomActivities.length)];
        inflLogLine('random activity picked: ' + actInput.slice(0, 60));
      }

      try {
        const infl = await findInfluencer(id);
        if (!infl) return sendJson(res, 404, { error: 'influencer not found' });

        const charDesc = infl.description || '';
        const charName = infl.name || 'the person';
        const wardrobe = infl.defaultWardrobe || '';
        const vibe = infl.vibe || '';
        const hasUploadedRef = (infl.refs || []).some(r => r && r.path && r.uploaded);
        // If the user uploaded a real reference photo, the image IS the identity.
        // Do NOT inject a text character description — it overrides the reference image.
        const profileBlock = hasUploadedRef
          ? `Name: ${charName}\nNOTE: A real reference photo of ${charName} is supplied. The prompt must ONLY describe the scene, pose, camera, lighting and outfit. NEVER describe the face, hair, skin tone or body proportions in text.`
          : `Name: ${charName}${charDesc ? '\nDescription:\n' + charDesc : ''}${wardrobe ? '\nDefault Wardrobe: ' + wardrobe : ''}${vibe ? '\nVibe: ' + vibe : ''}`;

        // ---- STEP 1: Generate IMAGE prompt (first frame) ----
        inflLogLine('generating image prompt for: ' + actInput.slice(0, 50));
        const identityBlock = hasUploadedRef
          ? `Identity Consistency:\nA real reference photo of the influencer is supplied. Preserve the EXACT face, hair, skin tone and identity from that reference image. Do not describe or change facial features in the prompt text. Do not beautify or stylize.\n`
          : `Identity Consistency:\nUse the provided reference image as the exact identity reference. Preserve exact facial features, hairstyle, skin tone, body proportions, and overall appearance. Do not beautify or stylize the face.\n`;
        const imgSystem = `You are an expert prompt engineer for AI influencer content. Write one detailed first-frame image prompt for img2img generation.

THE PERSON IS THE MAIN SUBJECT. The prompt must describe a REAL PERSON (the influencer) doing the activity. This is a selfie or phone recording OF the person — NOT a still life or object shot. The person MUST be visible in the frame.

CHARACTER PROFILE:
${profileBlock}

ACTIVITY: ${actInput}
ASPECT RATIO: ${ratio}

Write the prompt using EXACTLY this structure:

${identityBlock}
Scene:
[Where is the person? What environment are they in? What's visible behind them?]

Pose:
[What is the person DOING? Their exact body position. What are they holding? How are they sitting/standing? Be very specific about their physical action.]

Expression:
[What facial expression do they have? Smile, focused, relaxed, excited, laughing?]

Camera:
[Is this a selfie front-camera shot? Mirror selfie? Phone propped up? Describe the camera angle relative to the person.]

Lighting:
[What kind of light hits the person? Natural sunlight, indoor warm light, golden hour? How do shadows fall on their face/body?]

Hair:
[How does their hair look? Natural, loose, tied up, wind-blown?]

Outfit:
[What are they wearing? Describe the clothing style — casual, athleisure, dress, etc. Keep it general, no brands.]

Environment:
[What's in the background? Furniture, nature, architecture? Secondary to the person.]

Photography:
Smartphone photo quality. Ultra-realistic. Natural skin texture. Visible pores. No beauty filter. No CGI. No AI look. Shot on iPhone front camera.

Negative Prompt:
cartoon, CGI, painting, anime, overprocessed skin, beauty filter, doll face, plastic skin, extra fingers, deformed hands, warped anatomy, low quality, blurry, watermark, text, logo, unrealistic lighting, still life, no people, empty scene, object-only shot`;

        let imgPrompt = '';
        const selectedModel = MODELS.includes(model) ? model : 'gemini-2.5-pro';
        const inflVariation = randomCreativeDirection();
        for (const m of [selectedModel, 'gemini-2.5-pro', 'gemini-3.1-pro']) {
          try {
            const raw = await chatCompletion(m, [{ role: 'user', content: imgSystem + inflVariation }], 12000, 1.0);
            imgPrompt = raw.trim();
            if (imgPrompt.length > 50) break;
          } catch (e) { inflLogLine('img prompt gen ' + m + ' failed: ' + e.message); }
        }

        if (!imgPrompt) {
          imgPrompt = `Use the provided reference image as the exact identity reference. Preserve exact facial features, hairstyle, skin tone, body proportions.\n\nScene:\n${actInput} — the person is the main subject, visible in frame.\n\nPose:\nThe person is performing the activity in a natural candid moment, holding phone in selfie mode.\n\nExpression:\nRelaxed, genuine, natural smile.\n\nCamera:\nReal iPhone front-camera perspective. Close-up selfie framing from chest upward. Slight handheld angle.\n\nLighting:\nNatural lighting. Warm realistic skin highlights. Soft shadows.\n\nOutfit:\nCasual everyday clothing appropriate for the activity.\n\nPhotography:\nSmartphone photo quality. Ultra-realistic. Natural skin texture. No beauty filter. No CGI. No AI look.\n\nNegative Prompt:\ncartoon, CGI, painting, anime, beauty filter, doll face, plastic skin, extra fingers, deformed hands, warped anatomy, low quality, blurry, still life, no people`;
        }

        // ---- STEP 2: Generate VIDEO prompt (second-by-second timeline) ----
        inflLogLine('generating video prompt...');
        const vidSystem = `You are an expert prompt engineer for AI influencer content. Write one detailed img2video prompt with a second-by-second action timeline.

THE PERSON IS THE MAIN SUBJECT. The video must show a REAL PERSON (the influencer) doing the activity. This is a phone video OF the person — NOT a scenery or object video. The person MUST be visible and active throughout.

CHARACTER PROFILE:
${profileBlock}

ACTIVITY: ${actInput}
ASPECT RATIO: ${ratio}
DURATION: 5-6 seconds

FIRST FRAME CONTEXT:
${imgPrompt.slice(0, 600)}

Write the prompt using EXACTLY this structure:

Use the provided reference image as the exact identity reference.
Maintain identical facial features, hairstyle, skin tone, body proportions, and appearance throughout. Do not change identity.

Duration:
5-6 seconds

Style:
Ultra-photorealistic lifestyle influencer vlog. ${ratio}. 4K.

Scene:
[What is the person doing? Full description of their activity. They are the main focus.]

Action Sequence:

00:00-00:01
[What is the person doing RIGHT NOW? Body position, expression, action, what they say/do.]

00:01-00:02
[What movement do they make? A gesture, glance, shift. Be very specific about body mechanics.]

00:02-00:03
[Next action. Real people blink, breathe, shift weight. Describe it.]

00:03-00:04
[Continuation of activity. Any natural gesture — tucking hair, adjusting position, speaking.]

00:04-00:05
[Activity continues. Expression change? Reaction?]

00:05-00:06
[Final moment — natural conclusion. Smile, look away, stop recording, put something down.]

Facial Animation:
[Lip movement if speaking, blinking pattern, micro-expressions, cheek movement, eyebrow motion.]

Camera Motion:
Handheld iPhone selfie. Tiny wrist corrections. Natural breathing movement. Small vertical bobbing. No robotic stabilization.

Hair Physics:
[How does hair move naturally? Breeze? When they move their head?]

Body Motion:
Natural breathing. Shoulder movement. Arm movement. Small posture adjustments. Realistic finger movement.

Lighting:
[Consistent lighting on the person. Realistic highlights on skin.]

Environment:
[Same environment as first frame. Background visible but secondary to person.]

Quality:
Looks like authentic Instagram Story footage shot on an iPhone by a real lifestyle influencer.

Negative Prompt:
AI motion, robotic movement, jitter, morphing face, frozen smile, bad lip-sync, extra fingers, deformed hands, flickering, warped anatomy, unrealistic physics, low quality, beauty filter, CGI appearance, still life, no people, object-only shot, empty scene`;

        let vidPrompt = '';
        const vidVariation = randomCreativeDirection();
        for (const m of [selectedModel, 'gemini-2.5-pro', 'gemini-3.1-pro']) {
          try {
            const raw = await chatCompletion(m, [{ role: 'user', content: vidSystem + vidVariation }], 16000, 1.0);
            vidPrompt = raw.trim();
            if (vidPrompt.length > 50) break;
          } catch (e) { inflLogLine('vid prompt gen ' + m + ' failed: ' + e.message); }
        }

        if (!vidPrompt) {
          vidPrompt = `Use the provided reference image as the exact identity reference. Maintain identical identity throughout.\n\nDuration: 5-6 seconds\nStyle: Ultra-photorealistic lifestyle influencer vlog. ${ratio}.\n\nScene:\n${actInput} — captured casually on phone.\n\n00:00-00:01: Person is at the start of the activity, natural relaxed position, looking at camera, begins speaking naturally.\n00:01-00:02: Begins the activity, slight movement, natural expression change, blinks once.\n00:02-00:03: Mid-action, body shifting naturally, genuine expression, hair moves slightly.\n00:03-00:04: Continuing activity, small gesture like tucking hair or adjusting position.\n00:04-00:05: Activity peak moment, authentic reaction, slight smile.\n00:05-00:06: Final moment, natural laugh or look away, reaching to stop recording.\n\nCamera: Handheld iPhone selfie. Tiny wrist corrections. Natural breathing movement.\nHair: Natural movement from breeze or motion.\nBody: Natural breathing. Shoulder movement. Small posture adjustments.\n\nQuality: Looks like authentic Instagram Story footage.\n\nNegative Prompt: AI motion, robotic movement, jitter, morphing face, frozen smile, bad lip-sync, extra fingers, deformed hands, flickering, warped anatomy, low quality, beauty filter, CGI appearance`;
        }

        // Enforce mandatory blocks if LLM skipped them
        const mandatoryBlock = `\n\nVISUAL STYLE:\nNatural smartphone video quality. Slight realistic handheld shake. Smooth normal frame-rate motion. Authentic casual interactions and physics. Realistic sunlight and exposure adaptation. Stable main character consistency. Unpolished home phone recording aesthetics. No professional stabilization. No cinematic color grading. No beauty filters. No artificial effects. No AI artifacts or glitches.\n\nIMPORTANT GENERATION REQUIREMENTS:\nConsistent identity throughout the video. Realistic human anatomy and hand interactions. Natural walking and body movement. Physically correct lighting and shadows. No duplicated people or objects. No facial distortions. No impossible movements. Preserve the casual smartphone home-video feeling from beginning to end. Photorealistic. Indistinguishable from a genuine smartphone selfie video recorded by a real lifestyle influencer.`;

        if (imgPrompt && !imgPrompt.includes('VISUAL STYLE')) imgPrompt += mandatoryBlock;
        if (vidPrompt && !vidPrompt.includes('VISUAL STYLE')) vidPrompt += mandatoryBlock;

        inflLogLine('prompts generated OK — img: ' + imgPrompt.length + ' chars, vid: ' + vidPrompt.length + ' chars');
        return sendJson(res, 200, { ok: true, imgPrompt, vidPrompt, activity: actInput });
      } catch (e) { inflLogLine('influencer generate-prompt: ' + e.message); return sendJson(res, 500, { error: e.message }); }
    }

    // Generate img2img + img2video prompts for a trend video (user can edit before generating)
    // Generate img2img + img2video prompts for a trend video (user can edit before generating)
    // Generate img2img + img2video prompts — analyzes actual video content (transcription + visuals)
    if (p === '/api/influencer/trend-prompts' && req.method === 'POST') {
      const body = await readBody(req);
      const caption = body.caption || '';
      const author = body.author || '';
      const views = body.views || 0;
      const platform = body.platform || 'tiktok';
      const videoUrl = body.videoUrl || '';
      if (!caption && !body.cover && !videoUrl) return sendJson(res, 400, { error: 'No trend data provided' });
      // Credit gate: video analysis (yt-dlp + multi Gemini vision) + prompt gen.
      if (!(await requireCredits(req, res, CREDIT_COSTS.trendPrompts, 'analyze trend video'))) return;

      try {
        // 1. Analyze the actual video if URL is available
        let transcription = '';
        let frameDescs = '';
        if (videoUrl) {
          inflLogLine('analyzing video content for prompt generation...');
          const analysis = await analyzeVideo(videoUrl);
          transcription = analysis.transcription || '';
          frameDescs = analysis.visualAnalysis || '';
          inflLogLine('video analysis complete — transcription: ' + transcription.length + ' chars, visuals: ' + frameDescs.length + ' chars');
        }

        // 2. Build the prompt generation request with all available info
        const analysisBlock = (transcription ? '\n\nTRANSCRIPTION (what the person actually says in the video):\n' + transcription : '') +
          (frameDescs ? '\n\nVISUAL ANALYSIS (detailed description of what happens in the video):\n' + frameDescs : '');

        const sysPrompt = `You are an expert AI influencer content prompt engineer. Given detailed analysis of a trending video, generate TWO prompts that recreate the exact same content format, vibe, and style.

CRITICAL RULES:
- Do NOT describe how the person looks — the user will provide their own reference image
- Do NOT mention specific clothing items, brands, or restricted/suggestive content
- Focus on: scene, setting, atmosphere, pose, action, expression, lighting, camera style
- Make it feel like authentic influencer user-generated content, not studio photography
- The person should be performing a natural, candid activity
- If transcription is provided, incorporate what they say into the img2video prompt's action sequence
- Match the EXACT format and energy of the analyzed video

For the IMG2IMG prompt, use this format:
Use the provided reference image as the exact identity reference.
Maintain identical facial features, hairstyle, skin tone, body proportions, accessories, and overall appearance. Preserve identity perfectly.

Scene:
[Detailed environment description matching the analyzed video]

Pose:
[What the person is doing — match the analyzed video's actions]

Expression:
[Match the expressions from the visual analysis]

Lighting:
[Match the lighting from the visual analysis]

Photography:
[Match the camera style from the visual analysis]

For the IMG2VIDEO prompt, use this format:
Use the provided reference image as the exact identity reference.
Maintain identical identity throughout the animation.

Duration:
5-6 seconds

Style:
[Match the video style from analysis]

Scene:
[What the person is doing]

Action Sequence:
[CRITICAL: Break down into 6 timecoded segments (00:00-00:01 through 00:05-00:06). If transcription is available, include what they're saying at each moment. Match the actual video's progression.]

00:00-00:01
[action + speech if available]

00:01-00:02
[action + speech if available]

... through 00:05-00:06

Facial Animation:
[Match what you see in the frames]

Camera Motion:
[Match the actual camera style]

Hair Physics:
[Describe hair movement if visible]

VISUAL STYLE (MANDATORY - include this ENTIRE section VERBATIM in BOTH prompts):
Natural smartphone video quality. Slight realistic handheld shake. Smooth normal frame-rate motion. Authentic casual interactions and physics. Realistic sunlight and exposure adaptation. Stable main character consistency. Unpolished home phone recording aesthetics. No professional stabilization. No cinematic color grading. No beauty filters. No artificial effects. No AI artifacts or glitches.

IMPORTANT GENERATION REQUIREMENTS (MANDATORY - include this ENTIRE section VERBATIM in BOTH prompts):
Consistent identity throughout the video. Realistic human anatomy and hand interactions. Natural walking and body movement. Physically correct lighting and shadows. Rapid memory-style jump cuts every 1-2 seconds. No duplicated people or objects. No facial distortions. No impossible movements. Preserve the casual smartphone home-video feeling from beginning to end. Photorealistic. Indistinguishable from a genuine smartphone selfie video recorded by a real lifestyle influencer.

Quality:
Looks exactly like a real Instagram Story recorded by a lifestyle influencer. No robotic movement. No AI artifacts.

${analysisBlock}

TREND INFO:
- Caption: ${caption}
- Creator: ${author}
- Platform: ${platform}
- Views: ${views}

Return ONLY valid JSON: {"imgPrompt":"...","vidPrompt":"..."}
`;

        const models = ['gemini-2.5-pro', 'gemini-3.1-pro', 'gpt-5.5'];
        let imgPrompt = '';
        let vidPrompt = '';
        for (const model of models) {
          try {
            const messages = [{ role: 'user', content: sysPrompt }];
            const raw = await chatCompletion(model, messages, 4000);
            const s = raw.indexOf('{');
            const e = raw.lastIndexOf('}');
            if (s !== -1 && e > s) {
              const parsed = JSON.parse(raw.slice(s, e + 1));
              imgPrompt = parsed.imgPrompt || '';
              vidPrompt = parsed.vidPrompt || '';
              if (imgPrompt && vidPrompt) break;
            }
          } catch (e) { inflLogLine('prompt gen ' + model + ' failed: ' + e.message); }
        }

        if (!imgPrompt) {
          imgPrompt = 'Use the provided reference image as the exact identity reference.\nMaintain identical facial features, hairstyle, skin tone, body proportions. Preserve identity perfectly.\n\nScene:\nA stylish urban cafe with warm ambient lighting, exposed brick walls, and lush green plants.\n\nPose:\nSitting comfortably at a table, holding phone in selfie mode, body relaxed.\n\nExpression:\nConfident. Friendly. Relaxed. Natural genuine smile.\n\nLighting:\nWarm natural sunlight through large windows. Soft golden tones.\n\nPhotography:\nUltra realistic. Lifestyle influencer. Natural iPhone selfie. No studio lighting.';
          vidPrompt = 'Use the provided reference image as the exact identity reference.\nMaintain identical identity throughout.\n\nDuration: 5-6 seconds\nStyle: Ultra-realistic lifestyle influencer vlog. Vertical 9:16.\n\n00:00-00:01: Begins speaking naturally while smiling at camera.\n00:01-00:02: Lightly laughs. Shoulders relax naturally.\n00:02-00:03: Glances away briefly then looks back.\n00:03-00:04: Tucks loose strand of hair behind ear.\n00:04-00:05: Nods naturally. Smile becomes bigger.\n00:05-00:06: Gives playful wink and ends recording.\n\nCamera Motion: Handheld selfie. Small wrist adjustments.\nQuality: Looks like a real Instagram Story.';
        }

        // Enforce mandatory VISUAL STYLE + GENERATION REQUIREMENTS blocks in both prompts
        const mandatoryBlock = `\n\nVISUAL STYLE:\nNatural smartphone video quality. Slight realistic handheld shake. Smooth normal frame-rate motion. Authentic casual interactions and physics. Realistic sunlight and exposure adaptation. Stable main character consistency. Unpolished home phone recording aesthetics. No professional stabilization. No cinematic color grading. No beauty filters. No artificial effects. No AI artifacts or glitches.\n\nIMPORTANT GENERATION REQUIREMENTS:\nConsistent identity throughout the video. Realistic human anatomy and hand interactions. Natural walking and body movement. Physically correct lighting and shadows. Rapid memory-style jump cuts every 1-2 seconds. No duplicated people or objects. No facial distortions. No impossible movements. Preserve the casual smartphone home-video feeling from beginning to end. Photorealistic. Indistinguishable from a genuine smartphone selfie video recorded by a real lifestyle influencer.`;

        if (imgPrompt && !imgPrompt.includes('VISUAL STYLE')) imgPrompt += mandatoryBlock;
        if (vidPrompt && !vidPrompt.includes('VISUAL STYLE')) vidPrompt += mandatoryBlock;

        return sendJson(res, 200, { imgPrompt, vidPrompt, hasTranscription: !!transcription, hasVisualAnalysis: !!frameDescs });
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }

    if (p === '/api/influencer/generate-from-trend' && req.method === 'POST') {
      if (inflJob.phase !== 'idle') return sendJson(res, 409, { error: 'busy' });
      const body = await readBody(req);
      if (!body.id) return sendJson(res, 400, { error: 'influencer id required' });
      const infl = await findInfluencer(body.id);
      if (!infl) return sendJson(res, 404, { error: 'influencer not found' });
      // Credit gate (pre-charged: tavily + vision analysis + scene LLM + image + video).
      if (!(await requireCredits(req, res, CREDIT_COSTS.generateFromTrend, 'generate from trend'))) return;
      const style = body.style || 'realistic';
      const ratio = body.ratio || '1:1';
      const imageModel = body.imageModel || IMAGE_MODELS[0];
      let trendCaption = body.caption || '';
      let trendHashtags = body.hashtags || '';
      let trendDuration = body.duration || 0;
      let trendViews = body.views || 0;
      let trendPlatform = body.platform || 'tiktok';
      let trendCover = body.cover || '';
      let trendVideoUrl = body.videoUrl || '';
      const customImgPrompt = body.customImgPrompt || '';
      const customVidPrompt = body.customVidPrompt || '';
      const fallbackModels = ['kimi-2.7-code', 'glm-5.2', 'mimo-v2.5', 'gemini-2.5-pro'];
      function nextModel(prev) { return fallbackModels.find(m => m !== prev) || fallbackModels[0]; }

      if (IS_VERCEL) {
        inflSetPhase('trend-create', 3);
        return runJobOnVercel(res, async () => {
          try {
            if (!infl.description) {
              const profile = { name: infl.name, age: infl.age, gender: infl.gender, ethnicity: infl.ethnicity, hair: infl.hair, eyes: infl.eyes, bodyType: infl.bodyType, defaultWardrobe: infl.defaultWardrobe, signatureTrait: infl.signatureTrait, vibe: infl.vibe };
              let model = 'gemini-3.1-pro'; let desc = '';
              for (let i = 0; i < 3; i++) { try { desc = await expandInfluencerDescription(profile, model); if (desc && desc.length > 100) break; } catch { model = nextModel(model); } }
              if (!desc) throw new Error('could not generate locked influencer description');
              infl.description = desc; await saveInfluencer(infl);
            }
            if (!trendCaption && !trendCover) {
              if (TAVILY_API_KEY) { try { const terms = await tavilyTrendTerms('TikTok trending', 20); if (terms.length) trendCaption = terms[Math.floor(Math.random() * terms.length)]; } catch {} }
              if (!trendCaption) throw new Error('could not fetch a fresh live trend');
              trendPlatform = 'tiktok';
            }
            const analyzePrompt = `Create a matching scene for an AI influencer. Platform: ${trendPlatform}. Caption: "${trendCaption}". Return ONLY JSON: {"scene_prompt":"60-120 words photorealistic scene","animation_prompt":"one sentence motion","caption":"Instagram caption"}. CHARACTER:\n${infl.description}`;
            const sceneMsgs = [{ role: 'system', content: analyzePrompt }, { role: 'user', content: 'Return ONLY the JSON.' }];
            let sceneContent = '', sceneModel = 'gemini-3.1-pro';
            for (let attempt = 0; attempt < 3; attempt++) { try { sceneContent = await chatCompletion(sceneModel, sceneMsgs, 3000); if (sceneContent) break; } catch { sceneModel = nextModel(sceneModel); } }
            if (!sceneContent) throw new Error('LLM returned no scene');
            let scene; try { const s = sceneContent.indexOf('{'); const e = sceneContent.lastIndexOf('}'); scene = JSON.parse(sceneContent.slice(s, e + 1)); } catch { throw new Error('failed to parse scene JSON'); }
            let cid = null;
            const resolvedRefUrl = await resolveInfluencerRefUrl(infl);
            if (resolvedRefUrl) { cid = await generateInfluencerContentImg2Img(infl, resolvedRefUrl, scene.scene_prompt, style, ratio, imageModel); }
            if (!cid) { cid = await generateInfluencerContent(infl, scene.scene_prompt, style, ratio, imageModel); }
            if (!cid) throw new Error('image generation failed');
            const animItem = infl.content.find(c => c.id === cid);
            if (animItem) { animItem.animation_prompt = scene.animation_prompt; if (scene.caption) animItem.caption = scene.caption; await saveInfluencer(infl); }
            await generateInfluencerVideo(infl, cid, ratio, 6);
            inflJob.done = 3; inflJob.ok = 3;
          } catch (e) { inflLogLine(`trend generation FAILED: ${e.message}`); throw e; }
          inflJob.phase = 'idle';
        });
      }

      inflSetPhase('trend-create', 3);
      (async () => {
        try {
                    // Nothing selected: pick a FRESH live Tavily term (no hardcoded list)
          if (!trendCaption && !trendCover) {
            inflLogLine('no trend selected — fetching live Tavily trends...');
            let liveTerm = '';
            if (TAVILY_API_KEY) {
              try {
                const terms = await tavilyTrendTerms('TikTok trending', 20);
                if (terms.length) liveTerm = terms[Math.floor(Math.random() * terms.length)];
              } catch (e) { inflLogLine('Tavily live pick failed: ' + e.message); }
            }
            if (!liveTerm) throw new Error('could not fetch a fresh live trend');
            inflLogLine('live trend picked: "' + liveTerm + '"');
            trendCaption = liveTerm;
            trendPlatform = 'tiktok';
            if (OMKAR_KEY) {
              try {
                const r = await fetch(`${OMKAR_API}/tiktok/videos/search?search_query=${encodeURIComponent(liveTerm)}&market=us&max_results=12&sort_by=most_liked`, { headers: { 'API-Key': OMKAR_KEY }, signal: AbortSignal.timeout(10000) });
                const j = await r.json();
                const candidates = (j.videos || []).filter(v => v.thumbnails?.cover_url);
                const chosen = candidates[Math.floor(Math.random() * candidates.length)];
                if (chosen) {
                  trendCaption = chosen.caption || liveTerm;
                  trendDuration = chosen.duration_seconds || 0;
                  trendViews = chosen.stats?.views || 0;
                  trendCover = chosen.thumbnails?.cover_url || '';
                  trendVideoUrl = chosen.media?.video_url || '';
                }
              } catch (e) { inflLogLine('omkar live video fetch failed: ' + e.message); }
            }
          }

          // Lock identity before visual analysis so Gemini can adapt the real
          // source format to the selected influencer in one prompt.
          if (!infl.description) {
            inflLogLine('no locked description — generating identity first...');
            const profile = { name: infl.name, age: infl.age, gender: infl.gender, ethnicity: infl.ethnicity, hair: infl.hair, eyes: infl.eyes, bodyType: infl.bodyType, defaultWardrobe: infl.defaultWardrobe, signatureTrait: infl.signatureTrait, vibe: infl.vibe };
            let model = 'gemini-3.1-pro';
            let desc = '';
            for (let i = 0; i < 3; i++) {
              try { desc = await expandInfluencerDescription(profile, model); if (desc && desc.length > 100) break; }
              catch { model = nextModel(model); }
            }
            if (!desc) throw new Error('could not generate locked influencer description');
            infl.description = desc;
            await saveInfluencer(infl);
          }

          // --- STEP 1: LLM analyzes the trending video → generates matching scene ---
          inflLogLine(`step 1/3: analyzing trending ${trendPlatform} video...`);
          if (trendViews > 0) inflLogLine(`  trend: ${trendViews.toLocaleString()} views, "${trendCaption.slice(0, 60)}..."`);
          const trendDetails = `Platform: ${trendPlatform}\nCaption: ${trendCaption}\nHashtags: ${trendHashtags}\nDuration: ${trendDuration}s\nViews: ${trendViews.toLocaleString()}`;
          const visualScene = await analyzeTrendVisual(trendCover, trendDetails, infl.description || '(no description - describe a beautiful confident influencer)', inflLogLine, trendVideoUrl);
          const analyzePrompt = `You are a creative director for real-life Instagram/TikTok influencers.
A trending ${trendPlatform} video has these details:
- Caption: "${trendCaption}"
- Hashtags: "${trendHashtags}"
- Duration: ${trendDuration}s
- Views: ${trendViews.toLocaleString()}

Analyze this viral content and create a MATCHING scene for an AI influencer that captures the same viral appeal.
Make it look like a REAL-LIFE influencer post — candid, everyday, natural. NOT cinematic or staged.

Return ONLY a JSON object:
{
  "scene_prompt": "60-120 words. Photorealistic smartphone photo quality. POSING as the influencer character in a scene inspired by the trend. Imagine the character description is the paragraph below. Natural/daylight lighting. Candid phone-photo aesthetic.",
  "animation_prompt": "one sentence: natural subtle motion for a 6s video matching the trend's vibe",
  "caption": "a short Instagram caption echoing the viral caption style"
}

CHARACTER DESCRIPTION (use verbatim in scene_prompt):
${infl.description || '(no description - describe a beautiful confident influencer)'}`;
          let scene = visualScene;
          if (scene) {
            inflLogLine(`Gemini visual analysis: ${scene.visual_analysis?.slice(0, 120) || 'cover analyzed'}`);
          } else {
            inflLogLine('cover analysis unavailable — using caption/hashtag analysis fallback');
            const sceneMsgs = [{ role: 'system', content: analyzePrompt }, { role: 'user', content: 'Return ONLY the JSON object now.' }];
            let sceneContent = '', sceneModel = 'gemini-3.1-pro';
            for (let attempt = 0; attempt < 4; attempt++) {
              try { sceneContent = await chatCompletion(sceneModel, sceneMsgs, 3000); if (sceneContent) break; }
              catch (e) { inflLogLine(`scene attempt ${attempt+1} (${sceneModel}): ${e.message}`); sceneModel = nextModel(sceneModel); }
            }
            if (!sceneContent) throw new Error('LLM returned no scene');
            try { const s = sceneContent.indexOf('{'); const e = sceneContent.lastIndexOf('}'); scene = JSON.parse(sceneContent.slice(s, e + 1)); }
            catch { throw new Error('failed to parse scene JSON from LLM'); }
          }
          inflLogLine(`scene generated: "${scene.scene_prompt?.slice(0, 80)}..."`);
          inflJob.phase = 'trend-create'; inflJob.total = 3; inflJob.done = 1;

          // --- STEP 2: Generate image ---
          inflLogLine('step 2/3: generating image...');
          let cid = null;
          const resolvedRefUrl = await resolveInfluencerRefUrl(infl);
          if (resolvedRefUrl) {
            cid = await generateInfluencerContentImg2Img(infl, resolvedRefUrl, scene.scene_prompt, style, ratio, imageModel);
          }
          if (!cid) {
            inflLogLine('img2img failed — using text-to-image with character description');
            cid = await generateInfluencerContent(infl, scene.scene_prompt, style, ratio, imageModel);
          }
          if (!cid) throw new Error('image generation failed');
          inflLogLine('step 2/3: image DONE');
          inflJob.phase = 'trend-create'; inflJob.total = 3; inflJob.done = 2;

          // --- STEP 3: Video ---
          inflLogLine('step 3/3: generating video...');
          const animItem = infl.content.find(c => c.id === cid);
          if (animItem) { animItem.animation_prompt = scene.animation_prompt; if (scene.caption) animItem.caption = scene.caption; if (trendPlatform) animItem.source = `${trendPlatform}_trend`; await saveInfluencer(infl); }
          await generateInfluencerVideo(infl, cid, ratio, 6);
          inflLogLine('trend generation COMPLETE');
          inflJob.done = 3; inflJob.ok = 3;
        } catch (e) { inflLogLine(`trend generation FAILED: ${e.message}`); }
        inflJob.phase = 'idle';
      })();
      return sendJson(res, 202, { started: true });
    }

    if (p === '/api/proxy-image') {
      const imgUrl = u.searchParams.get('url');
      if (!imgUrl) return sendJson(res, 400, { error: 'missing url param' });
      const isInline = u.searchParams.get('inline') === '1';
      try {
        const imgRes = await fetch(imgUrl, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
        if (!imgRes.ok) return sendJson(res, 502, { error: 'upstream ' + imgRes.status });
        const buf = Buffer.from(await imgRes.arrayBuffer());
        // Detect real image type from magic bytes (comfyonline serves octet-stream)
        let ct = 'image/jpeg';
        if (buf[0] === 0x89 && buf[1] === 0x50) ct = 'image/png';
        else if (buf[0] === 0x52 && buf[1] === 0x49) ct = 'image/webp';
        const headers = { 'Content-Type': ct, 'Cache-Control': 'public, max-age=86400' };
        if (!isInline) headers['Content-Disposition'] = 'attachment; filename="reference.jpg"';
        res.writeHead(200, headers);
        return res.end(buf);
      } catch (e) { return sendJson(res, 502, { error: e.message }); }
    }

    // --- static files (supports subdirectories for influencer assets) ---
    let filePath;
    if (p.startsWith('/frames/')) filePath = path.join(storyPath('frames'), decodeURIComponent(p.slice('/frames/'.length)));
    else if (p.startsWith('/video/')) filePath = path.join(storyPath('video'), decodeURIComponent(p.slice('/video/'.length)));
    else if (p.startsWith('/vault/')) { res.writeHead(404); return res.end('Use the authenticated vault library.'); }
    else if (p === '/vault') filePath = path.join(PUBLIC, 'vault.html');
    else if (p === '/' || p === '/home') filePath = path.join(PUBLIC, 'home.html');
    else if (p === '/login' || p === '/signup') filePath = path.join(PUBLIC, 'login.html');
    else if (p === '/storyboard' || p === '/index') filePath = path.join(PUBLIC, 'storyboard.html');
    else if (p === '/tasks') filePath = path.join(PUBLIC, 'tasks.html');
    else if (p === '/generations') filePath = path.join(PUBLIC, 'generations.html');
    else if (p === '/influencer') filePath = path.join(PUBLIC, 'influencer.html');
    else if (p === '/trends') filePath = path.join(PUBLIC, 'trends.html');
    else if (p === '/flashloop-studio' || /^\/effects\/[^/]+$/.test(p)) filePath = path.join(PUBLIC, 'flashloop-studio.html');
    else filePath = path.join(PUBLIC, path.normalize(p).replace(/^([/\\])+/, ''));

    // Protect tool pages (local server): require a valid session, redirect to /login.
    // The landing page (/) is PUBLIC so new visitors can see the product first.
    // On Vercel the static pages are gated client-side via /api/auth/me instead.
    if (!IS_VERCEL && (p === '/vault' || p === '/vault.html' || p === '/storyboard' || p === '/index' || p === '/influencer' || p === '/trends' || p === '/flashloop-studio' || p === '/generations' || p === '/tasks' || p === '/tasks.html' || /^\/effects\/[^/]+$/.test(p))) {
      const pageUser = await requirePageAuth(req, res);
      if (!pageUser) return;
    }

    if (!filePath.startsWith(storyPath('frames')) && !filePath.startsWith(storyPath('video')) && !filePath.startsWith(PUBLIC)) {
      res.writeHead(403); return res.end('forbidden');
    }
    const data = await fsp.readFile(filePath);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch (e) {
    if (p && p.startsWith('/api/')) return sendJson(res, 500, { error: String(e.message || e) });
    if (e.code === 'ENOENT') { res.writeHead(404); res.end('not found'); }
    else { res.writeHead(500); res.end(String(e.message || e)); }
  }
};


// Internal dispatch retains existing credit gates and per-request provider/vault
// contexts. Only this process can set the Symbol: JSON/headers cannot impersonate it.
async function mixSoundtrack(video,musicUrl,volume=0.15) {
  const audio=video+'.music',out=video+'.mixed.mp4';
  if(!await download(musicUrl,audio))throw Error('Soundtrack download failed; final film retained.');
  const gain=Number(volume);if(!Number.isFinite(gain)||gain<0||gain>1)throw Error('Soundtrack volume must be between 0 and 1.');
  const duration=await probeDuration(video),hasAudio=await probeHasAudio(video);
  const filter=hasAudio?`[1:a]volume=${gain}[music];[0:a][music]amix=inputs=2:duration=first:normalize=0[a]`:`[1:a]volume=${gain}[a]`;
  try {
    await new Promise((resolve,reject)=>execFile(ffmpegBin(),['-y','-i',video,'-stream_loop','-1','-i',audio,'-filter_complex',filter,'-map','0:v:0','-map','[a]','-c:v','copy','-c:a','aac','-t',String(duration),'-movflags','+faststart',out],{timeout:studioTimeout(120000)},e=>e?reject(Error('Soundtrack mix failed; original film retained.')):resolve()));
    await fsp.rename(out,video);
  } finally {await fsp.unlink(audio).catch(()=>{});await fsp.unlink(out).catch(()=>{});}
}
async function pollStudioTask(task) {
  if(String(task).startsWith(trey6.PREFIX))return trey6Provider.poll(task);
  if(String(task).startsWith(giz.PREFIX)) { try{return await gizProvider.poll(task);}catch(e){if(e.permanent)throw e;return {pending:true,task};} }
  if (String(task).startsWith(NOVITA_TASK_PREFIX)) return novitaPollOnce(task);
  let parsed;
  try { parsed=new URL(task); } catch { throw new Error('Invalid provider task URL'); }
  const apiHost=new URL(API).hostname;
  if (parsed.protocol!=='https:' || !(parsed.hostname===apiHost || parsed.hostname.endsWith('.paxsenix.org'))) throw new Error('Unrecognized provider task host');
  try {
    const res=await paxFetch(parsed.href,{},45000);
    const data=await res.json();
    if (/fail|error/i.test(data.status||'')) return {failed:true,error:data.message||data.error||'Provider task failed'};
    if (data.status==='done' && data.ok) return {url:data.url||data.urls?.[0]||data.video_url};
    return {pending:true};
  } catch (e) { return {pending:true}; }
}
async function executeStudioStep(job, route, body) {
    if (!['/api/storyboard/chain-anchor','/api/trey6/image','/api/giz/media','/api/storyboard','/api/char-refs','/api/images','/api/narration','/api/flashloop/generate-i2i','/api/flashloop/generate-video','/api/flashloop/combine','/api/flashloop/generate-prompt','/api/flashloop/generate-outline','/api/flashloop/generate-scene'].includes(route)) throw new Error('Invalid internal studio route');
  const runDir='studio_'+job.id+'_'+crypto.randomUUID();
  const scope={user:job.user,jobId:job.id,source:job.input.source,videoDir:path.join(ROOT,'video',runDir),framesDir:path.join(ROOT,'frames',runDir)};
  if(job.input.kind==='storyboard'){const dir=path.join(ROOT,'studio-work',runDir),storyboard=path.join(dir,'storyboard');scope.storyPaths={frames:scope.framesDir,video:scope.videoDir,storyboard,framesJson:path.join(storyboard,'frames.json'),charsJson:path.join(storyboard,'characters.json')};}
  const req=Readable.from([JSON.stringify(body)]);
  Object.assign(req,{method:'POST',url:route,headers:{host:'localhost'},[STUDIO_WORKER]:scope});
  try {
    return await new Promise((resolve,reject)=>{
      const headers={};
      const res={statusCode:200,headersSent:false,setHeader(k,v){headers[k]=v;},getHeader(k){return headers[k];},writeHead(code,h){this.statusCode=code;this.headersSent=true;Object.assign(headers,h);},end(text){
        try { const data=JSON.parse(String(text)); if(this.statusCode>=400 && !data.pending) reject(Object.assign(new Error(data.error||'Studio step HTTP '+this.statusCode),{statusCode:this.statusCode,retryable:data.retryable===true,trey6Failed:data.trey6Failed===true,refunded:data.refunded===true,providerError:data.providerError||''})); else resolve(data); } catch(e){reject(e);}
      }};
      Promise.resolve(studioExecutionContext.run({deadline:Date.now()+255000},()=>requestHandler(req,res))).catch(reject);
    });
  } finally {
    // These invocation-owned directories contain only hosted, temporary media.
    await Promise.all([scope.videoDir,scope.framesDir,...(scope.storyPaths?[scope.storyPaths.storyboard]:[])].map(dir=>fsp.rm(dir,{recursive:true,force:true}).catch(()=>{})));
  }
}
const workspaceStore = createWorkspaceStore({
  root: ROOT,
  isVercel: IS_VERCEL,
  getDb: async () => { await initAuthStore(); return authMode === 'pg' ? authPool : null; }
});
const studioJobs=createStudioJobs({
  store:createJobStore({root:ROOT,isVercel:IS_VERCEL,getDb:async()=>{await initAuthStore();return authMode==='pg'?authPool:null;}}),
  publish:studioQueue.publish,execute:executeStudioStep,
  pollImage:async task=>{const result=await pollStudioTask(task);if(result.failed)throw new Error(result.error);return result.url?{imageUrl:result.url,urls:result.urls,output:result.output}:{pending:true};}
});
studioQueue.setLocalHandler(studioJobs.process);
const taskHub=createTasks({root:ROOT,isVercel:IS_VERCEL,studioJobs,getDb:async()=>{await initAuthStore();return authMode==='pg'?authPool:null;}});

const requestHandler = (req, res) => withStoryboardRun(req,res,()=>gizProvider.run(()=>modelscopeImages.run(() => assetVault.run(() => routeRequest(req, res)))));
module.exports = requestHandler;
module.exports.processStudioJob = studioJobs.process;
// Exposed for the pipeline/test-*.js regression tests.
module.exports.__internal = {
  gizProvider, giz, mixSoundtrack, workspaceStore, mergeWorkspaceCharacters, workspacePromptBlock,
  STYLES, applyStyle, assetVault, modelscopeImages, submitTask, waitTask, studioJobs, executeStudioStep, pollStudioTask, storyPath, storyboardScope, job, withStoryboardRun, frameFile, videoFile, saveStoryboardJob, loadStoryboardJob,
  flashloopScenePlan,
  storyboardFrameCount, emergencyImageChain, vocalizeAnimationPrompts,
  capProviderImagePrompt, lockSacredCharacter, secularizeForImageFilter,
  // Logfare async-job models (wan3.0 video + qwen/wanx image).
  NOVITA_VIDEO_MODELS, NOVITA_IMAGE_MODELS, NOVITA_TASK_PREFIX,
  isNovitaVideoModel, isNovitaI2VModel, isNovitaImageModel, novitaAcceptsImage,
  novitaDurationFor, novitaImageSize, novitaSubmit, novitaWait, novitaResultUrl, novitaPollOnce, novitaPollResult,
  uploadVideoClip,
  // LLM routing (chatCompletion honours "logfare:<model>" ids).
  chatCompletion, chatWithLogfareFallback, logfareStatus,
  // Logfare media (image models + Deepgram Aura-2 narration).
  LOGFARE_IMAGE_MODELS, LOGFARE_TTS_MODEL, LOGFARE_TTS_VOICES, LOGFARE_LOCAL_PREFIX,
  isLogfareImageModel, isLogfareLocal, cropToRatio, generateLogfareImage, logfareTtsChunk, logfareImageError,
  refImageBuffer, submitImg2ImgTask,
  imageModels: IMAGE_MODELS, narrationEngines: NARRATION_ENGINES,
  scrapeFlashloop, scrapeSjinn,
  fetchFlashloopTrendDetail: trendTemplates.fetchFlashloopTrendDetail,
  fetchSjinnTrendDetail: trendTemplates.fetchSjinnTrendDetail,
  sampleTrendFrames: trendTemplates.sampleTrendFrames,
  buildTrendTemplate: trendTemplates.buildTrendTemplate,
  trendTemplateBlock: trendTemplates.trendTemplateBlock,
  enforceTrendTemplate: trendTemplates.enforceTrendTemplate,
  loadTrendTemplateStore: trendTemplates.loadTrendTemplateStore,
  TREND_TEMPLATES_FILE: trendTemplates.TREND_TEMPLATES_FILE
};

if (!IS_VERCEL && require.main === module) {
  studioJobs.recoverLocal().catch(e=>console.error('studio recovery:',e.message));
  const server = http.createServer(requestHandler);
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n❌ Port ${PORT} is already in use.`);
      console.error(`Run one of the following, then try again:`);
      console.error(`  1. Kill the process on port ${PORT}:  lsof -ti :${PORT} | xargs kill -9`);
      console.error(`  2. Start on a different port:          PORT=5174 node web/server.js\n`);
      process.exit(1);
    } else {
      console.error('\n❌ Server error:', err);
      process.exit(1);
    }
  });
  server.listen(PORT, () => {
    console.log(`Storyboard Studio → http://localhost:${PORT}`);
  });
}
