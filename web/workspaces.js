'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const copy = value => JSON.parse(JSON.stringify(value));
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const str = (v, max = 200) => String(v || '').trim().slice(0, max);
const safeUrl = v => {
  const s = String(v || '').trim().slice(0, 5000);
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) throw fail('Portrait URLs must start with http:// or https://');
  return s;
};

function normalizeName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\b(lord|shri|sri|shree|maharaj|ji|the)\b/g, ' ')
    .replace(/[^a-z0-9\p{L}]+/gu, ' ')
    .trim();
}

function sanitizeCharacter(c, idx = 0) {
  if (!c || typeof c !== 'object') throw fail('Invalid workspace character.');
  const name = str(c.name, 120);
  if (!name) throw fail('Each workspace character needs a name.');
  const aliases = Array.isArray(c.aliases)
    ? c.aliases.map(a => str(a, 120)).filter(Boolean).slice(0, 12)
    : String(c.aliases || '').split(',').map(a => str(a, 120)).filter(Boolean).slice(0, 12);
  const includeMode = ['auto', 'always', 'off'].includes(c.includeMode) ? c.includeMode : 'auto';
  return {
    id: str(c.id, 100) || ('ws_char_' + crypto.randomUUID().slice(0, 8) + '_' + idx),
    name,
    aliases,
    age: c.age === null || c.age === undefined || c.age === '' ? null : Number(c.age) || str(c.age, 40),
    description: str(c.description, 4000),
    reference_prompt: str(c.reference_prompt, 4000),
    reference_image_url: safeUrl(c.reference_image_url),
    reference_style: str(c.reference_style, 60),
    locked: c.locked !== false,
    includeMode,
    updatedAt: Number(c.updatedAt) || Date.now()
  };
}

function sanitizeStory(s) {
  if (!s || typeof s !== 'object') throw fail('Invalid workspace story.');
  const id = str(s.id, 100) || ('story_' + crypto.randomUUID().slice(0, 12));
  const script = String(s.script || '').slice(0, 60000);
  const title = str(s.title || script.split('\n').find(x => x.trim()) || 'Untitled story', 160).replace(/^#+\s*/, '');
  const characters = Array.isArray(s.characters) ? copy(s.characters).slice(0, 40) : [];
  const frames = Array.isArray(s.frames) ? copy(s.frames).slice(0, 100) : [];
  return {
    id,
    title: title || 'Untitled story',
    script,
    cloudJobId: str(s.cloudJobId, 120),
    finalUrl: safeUrl(s.finalUrl),
    characters,
    frames,
    updatedAt: Number(s.updatedAt) || Date.now()
  };
}

function sanitizeDefaults(d) {
  if (!d || typeof d !== 'object') return {};
  const allowed = ['look', 'style', 'language', 'chatModel', 'imageModel', 'videoModel', 'ratio', 'videoResolution', 'duration', 'clipDuration', 'narrationMode', 'narrationEngine', 'voice', 'consistency', 'chainContinuity', 'narrVolume', 'origVolume'];
  const out = {};
  for (const k of allowed) {
    if (d[k] === undefined) continue;
    out[k] = typeof d[k] === 'boolean' || typeof d[k] === 'number' ? d[k] : String(d[k]).slice(0, k === 'look' ? 6000 : 120);
  }
  return out;
}

/**
 * Match and merge generated storyboard characters against saved workspace cameo characters.
 * Locked characters preserve their canonical appearance and portrait URL; adaptable ones allow script updates.
 */
function mergeWorkspaceCharacters(generatedChars = [], workspaceChars = []) {
  const active = (Array.isArray(workspaceChars) ? workspaceChars : [])
    .filter(w => w && w.includeMode !== 'off' && w.name);
  if (!active.length) return generatedChars;

  const matchedWsIds = new Set();
  const findMatch = (c) => {
    if (c.workspace_id) {
      const byId = active.find(w => w.id === c.workspace_id && !matchedWsIds.has(w.id));
      if (byId) return byId;
    }
    const candidates = [c.name, c.id].map(normalizeName).filter(Boolean);
    for (const w of active) {
      if (matchedWsIds.has(w.id)) continue;
      const names = [w.name, ...(w.aliases || [])].map(normalizeName).filter(Boolean);
      if (candidates.some(cn => names.some(wn => wn === cn || (cn.length > 2 && wn.length > 2 && (wn.includes(cn) || cn.includes(wn)))))) {
        return w;
      }
    }
    return null;
  };

  const merged = generatedChars.map((c) => {
    const w = findMatch(c);
    if (!w) return c;
    matchedWsIds.add(w.id);
    const keep = w.locked !== false;
    return {
      ...c,
      workspace_id: w.id,
      name: keep ? w.name : (c.name || w.name),
      age: keep ? (w.age ?? c.age ?? null) : (c.age ?? w.age ?? null),
      description: keep && w.description ? w.description : c.description,
      reference_prompt: keep && w.reference_prompt ? w.reference_prompt : c.reference_prompt,
      reference_image_url: keep && w.reference_image_url ? w.reference_image_url : '',
      reference_style: keep && w.reference_style ? w.reference_style : '',
      locked_portrait: !!(keep && w.reference_image_url),
      cameo_locked: keep
    };
  });

  // Ensure any workspace character set to 'always' appears even if omitted by the script parser.
  const usedIds = new Set(merged.map(c => c.id));
  let alpha = 0;
  const nextCharId = () => {
    while (true) {
      const letter = alpha < 26 ? String.fromCharCode(65 + alpha) : `C${alpha - 25}`;
      alpha++;
      const candidate = `Character ${letter}`;
      if (!usedIds.has(candidate)) { usedIds.add(candidate); return candidate; }
    }
  };
  for (const w of active) {
    if (w.includeMode !== 'always' || matchedWsIds.has(w.id)) continue;
    const keep = w.locked !== false;
    merged.push({
      id: nextCharId(),
      workspace_id: w.id,
      name: w.name,
      age: w.age ?? null,
      description: w.description || `${w.name} — recurring cameo character`,
      reference_prompt: w.reference_prompt || `character portrait of ${w.description || w.name}, waist-up 3/4 view, neutral background, soft directional key light`,
      reference_image_url: keep && w.reference_image_url ? w.reference_image_url : '',
      reference_style: keep && w.reference_style ? w.reference_style : '',
      locked_portrait: !!(keep && w.reference_image_url),
      cameo_locked: keep
    });
  }
  return merged;
}

function workspacePromptBlock(workspaceChars = []) {
  const active = (Array.isArray(workspaceChars) ? workspaceChars : []).filter(w => w && w.includeMode !== 'off' && w.name);
  if (!active.length) return '';
  const lines = active.map(w => {
    const mode = w.locked !== false ? 'LOCKED CAMEO (keep exact name, physical traits, face & wardrobe)' : 'ADAPTABLE CAMEO (keep core facial identity, update outfit/age only if script requires)';
    const force = w.includeMode === 'always' ? ' [ALWAYS INCLUDE IN CAST]' : '';
    const alias = w.aliases?.length ? ` (also known as: ${w.aliases.join(', ')})` : '';
    return `- workspace_id="${w.id}" | ${w.name}${alias} — ${mode}${force}: ${w.description || 'Recurring character'}`;
  });
  return `\n\nWORKSPACE CAST / CAMEO CHARACTERS:\nWhen any of these recurring project characters appear in the script (or are marked [ALWAYS INCLUDE IN CAST]), reuse their exact "name" and set "workspace_id" to their workspace_id in the JSON output. For LOCKED CAMEO characters, keep their exact physical description and reference_prompt intact.\n${lines.join('\n')}`;
}

function createWorkspaceStore({ root, getDb, isVercel }) {
  let schema;
  let serial = Promise.resolve();
  const file = path.join(root, 'studio-jobs', 'workspaces.json');

  async function db() {
    const pool = await getDb();
    if (pool) {
      if (!schema) {
        schema = pool.query('CREATE TABLE IF NOT EXISTS sb_workspaces (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, updated_at BIGINT NOT NULL, data JSONB NOT NULL)').catch(e => { schema = null; throw e; });
      }
      await schema;
    }
    return pool;
  }

  async function local(fn) {
    const run = serial.then(async () => {
      let rows = [];
      try { rows = JSON.parse(await fs.readFile(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const result = await fn(rows);
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = file + '.' + crypto.randomUUID() + '.tmp';
      await fs.writeFile(tmp, JSON.stringify(rows));
      await fs.rename(tmp, file);
      return copy(result);
    });
    serial = run.catch(() => {});
    return run;
  }

  return {
    async list(ownerId) {
      const pool = await db();
      if (!pool) {
        if (isVercel) return [];
        const rows = await local(r => r.filter(w => w.ownerId === ownerId).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)));
        return rows;
      }
      const res = await pool.query('SELECT data FROM sb_workspaces WHERE owner_id = $1 ORDER BY updated_at DESC LIMIT 50', [ownerId]);
      return res.rows.map(r => r.data);
    },

    async create(user, body = {}) {
      const name = str(body.name, 100);
      if (!name) throw fail('Workspace name is required.');
      const now = Date.now();
      const ws = {
        id: 'ws_' + crypto.randomUUID().slice(0, 12),
        ownerId: user.id,
        name,
        description: str(body.description, 500),
        defaults: sanitizeDefaults(body.defaults),
        characters: Array.isArray(body.characters) ? body.characters.slice(0, 50).map((c, i) => sanitizeCharacter(c, i)) : [],
        stories: Array.isArray(body.stories) ? body.stories.slice(0, 30).map(sanitizeStory) : [],
        createdAt: now,
        updatedAt: now
      };
      const pool = await db();
      if (!pool) {
        if (isVercel) return ws;
        return local(rows => { rows.push(ws); return ws; });
      }
      await pool.query('INSERT INTO sb_workspaces (id, owner_id, updated_at, data) VALUES ($1, $2, $3, $4)', [ws.id, ws.ownerId, ws.updatedAt, ws]);
      return ws;
    },

    async update(user, id, patch = {}) {
      const applyPatch = (ws) => {
        if (patch.name !== undefined) {
          const name = str(patch.name, 100);
          if (!name) throw fail('Workspace name cannot be empty.');
          ws.name = name;
        }
        if (patch.description !== undefined) ws.description = str(patch.description, 500);
        if (patch.defaults !== undefined) ws.defaults = { ...(ws.defaults || {}), ...sanitizeDefaults(patch.defaults) };
        if (Array.isArray(patch.characters)) ws.characters = patch.characters.slice(0, 50).map((c, i) => sanitizeCharacter(c, i));
        if (Array.isArray(patch.stories)) ws.stories = patch.stories.slice(0, 30).map(sanitizeStory);
        if (patch.saveStory && typeof patch.saveStory === 'object') {
          const story = sanitizeStory(patch.saveStory);
          ws.stories = [story, ...(ws.stories || []).filter(s => s.id !== story.id)].slice(0, 30);
        }
        ws.updatedAt = Date.now();
        return ws;
      };
      const pool = await db();
      if (!pool) {
        if (isVercel) return null;
        return local(rows => {
          const ws = rows.find(r => r.id === id && r.ownerId === user.id);
          if (!ws) return null;
          return applyPatch(ws);
        });
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const found = await client.query('SELECT data FROM sb_workspaces WHERE id = $1 AND owner_id = $2 FOR UPDATE', [id, user.id]);
        const ws = found.rows[0]?.data;
        if (!ws) { await client.query('COMMIT'); return null; }
        applyPatch(ws);
        await client.query('UPDATE sb_workspaces SET updated_at = $3, data = $4 WHERE id = $1 AND owner_id = $2', [id, user.id, ws.updatedAt, ws]);
        await client.query('COMMIT');
        return ws;
      } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    },

    async remove(user, id) {
      const pool = await db();
      if (!pool) {
        if (isVercel) return true;
        return local(rows => {
          const idx = rows.findIndex(r => r.id === id && r.ownerId === user.id);
          if (idx < 0) return false;
          rows.splice(idx, 1);
          return true;
        });
      }
      const res = await pool.query('DELETE FROM sb_workspaces WHERE id = $1 AND owner_id = $2 RETURNING id', [id, user.id]);
      return res.rowCount > 0;
    }
  };
}

module.exports = {
  createWorkspaceStore,
  mergeWorkspaceCharacters,
  workspacePromptBlock,
  sanitizeCharacter,
  sanitizeStory
};
