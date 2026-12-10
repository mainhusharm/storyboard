(() => {
  'use strict';
  const STORAGE_KEY = 'sb_workspaces_v1';
  const ACTIVE_KEY = 'sb_active_workspace_v1';
  const DEFAULT_ID = 'ws_default';
  const DRAFT_FIELDS = ['script', 'look', 'chatModel', 'style', 'imageModel', 'videoModel', 'ratio', 'videoResolution', 'duration', 'clipDuration', 'narrationMode', 'narrationEngine', 'voice', 'language', 'consistency', 'chainContinuity'];

  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const norm = s => String(s || '').toLowerCase().replace(/\b(lord|shri|sri|shree|maharaj|ji|the)\b/g, ' ').replace(/[^a-z0-9\p{L}]+/gu, ' ').trim();
  const clone = v => JSON.parse(JSON.stringify(v));

  let state = { workspaces: [], activeId: DEFAULT_ID, persistence: 'client', initialized: false };
  let hooks = null;
  let activeTab = 'cast';
  let editingCharId = null;

  function makeDefaultWorkspace() {
    return {
      id: DEFAULT_ID,
      name: 'Default Workspace',
      isDefault: true,
      defaults: {},
      characters: [],
      stories: [],
      draft: null,
      updatedAt: Date.now()
    };
  }

  function loadLocal() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
      const activeId = localStorage.getItem(ACTIVE_KEY) || DEFAULT_ID;
      const list = Array.isArray(saved) && saved.length ? saved : [makeDefaultWorkspace()];
      if (!list.some(w => w.id === DEFAULT_ID)) list.unshift(makeDefaultWorkspace());
      return { list, activeId: list.some(w => w.id === activeId) ? activeId : DEFAULT_ID };
    } catch {
      return { list: [makeDefaultWorkspace()], activeId: DEFAULT_ID };
    }
  }

  function persistLocal() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.workspaces));
      localStorage.setItem(ACTIVE_KEY, state.activeId);
    } catch {}
  }

  function activeWorkspace() {
    return state.workspaces.find(w => w.id === state.activeId) || state.workspaces[0];
  }

  function captureEditorDraft() {
    const settings = {};
    for (const id of DRAFT_FIELDS) {
      const el = $(id);
      if (!el) continue;
      settings[id] = el.type === 'checkbox' ? el.checked : el.value;
    }
    const b = hooks?.getBoard?.() || { chars: [], frames: [], cloudJobId: '', finalUrl: '' };
    return {
      settings,
      characters: clone(b.chars || []),
      frames: clone(b.frames || []),
      cloudJobId: b.cloudJobId || '',
      finalUrl: b.finalUrl || '',
      updatedAt: Date.now()
    };
  }

  function applyEditorDraft(ws) {
    if (!ws) return;
    const settings = ws.draft?.settings || ws.defaults || {};
    for (const id of DRAFT_FIELDS) {
      const el = $(id);
      if (!el || settings[id] === undefined) continue;
      if (el.type === 'checkbox') el.checked = !!settings[id];
      else if (id === 'script' || id === 'look' || Array.from(el.options || []).some(o => o.value === String(settings[id]))) {
        el.value = String(settings[id]);
      }
    }
    if (ws.draft?.settings?.script === undefined && ws.draft === null && !ws.isDefault) {
      if ($('script')) $('script').value = '';
    }
    $('script')?.dispatchEvent(new Event('input'));
    $('videoModel')?.dispatchEvent(new Event('change'));
    document.dispatchEvent(new Event('giz-video-settings'));
    if (ws.draft) {
      hooks?.setBoard?.({
        chars: clone(ws.draft.characters || []),
        frames: clone(ws.draft.frames || []),
        cloudJobId: ws.draft.cloudJobId || '',
        finalUrl: ws.draft.finalUrl || ''
      });
    } else if (!ws.isDefault) {
      hooks?.setBoard?.({ chars: [], frames: [], cloudJobId: '', finalUrl: '' });
    }
  }

  async function apiJson(url, opts = {}) {
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function syncWorkspaceToServer(ws, extraPatch = {}) {
    persistLocal();
    if (!ws || ws.isDefault) return;
    try {
      const body = {
        name: ws.name,
        description: ws.description || '',
        defaults: ws.defaults || {},
        characters: ws.characters || [],
        stories: ws.stories || [],
        ...extraPatch
      };
      const r = await apiJson(`/api/workspaces/${encodeURIComponent(ws.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (r.workspace) {
        const idx = state.workspaces.findIndex(w => w.id === ws.id);
        if (idx >= 0) state.workspaces[idx] = { ...ws, ...r.workspace, draft: ws.draft };
        persistLocal();
      }
    } catch {}
  }

  function saveCurrentWorkspaceDraft() {
    const ws = activeWorkspace();
    if (!ws) return;
    const draft = captureEditorDraft();
    ws.draft = draft;
    ws.defaults = {
      ...(ws.defaults || {}),
      look: draft.settings.look || '',
      style: draft.settings.style,
      language: draft.settings.language,
      chatModel: draft.settings.chatModel,
      imageModel: draft.settings.imageModel,
      videoModel: draft.settings.videoModel,
      ratio: draft.settings.ratio,
      videoResolution: draft.settings.videoResolution,
      duration: draft.settings.duration,
      clipDuration: draft.settings.clipDuration
    };
    ws.updatedAt = Date.now();
    persistLocal();
  }

  function findWorkspaceCharacter(ws, boardChar) {
    if (!ws || !boardChar) return null;
    if (boardChar.workspace_id) {
      const byId = (ws.characters || []).find(c => c.id === boardChar.workspace_id);
      if (byId) return byId;
    }
    const target = norm(boardChar.name);
    if (!target) return null;
    return (ws.characters || []).find(w => {
      const names = [w.name, ...(w.aliases || [])].map(norm).filter(Boolean);
      return names.some(n => n === target || (n.length > 2 && target.length > 2 && (n.includes(target) || target.includes(n))));
    }) || null;
  }

  function toWorkspaceChar(c, existing = null) {
    const now = Date.now();
    const hasHttpsRef = /^https?:\/\//i.test(c.reference_image_url || '');
    return {
      id: existing?.id || c.workspace_id || ('ws_char_' + Math.random().toString(36).slice(2, 10)),
      name: String(c.name || c.id || 'Character').trim(),
      aliases: existing?.aliases || [],
      age: c.age ?? existing?.age ?? null,
      description: String(c.description || existing?.description || '').trim(),
      reference_prompt: String(c.reference_prompt || existing?.reference_prompt || '').trim(),
      reference_image_url: hasHttpsRef ? c.reference_image_url : (existing?.reference_image_url || ''),
      reference_style: c.reference_style || existing?.reference_style || ($('style')?.value || 'cinematic'),
      locked: existing ? existing.locked !== false : true,
      includeMode: existing?.includeMode || 'auto',
      updatedAt: now
    };
  }

  function upsertCharacterFromBoard(boardChar, opts = {}) {
    const ws = activeWorkspace();
    if (!ws || !boardChar) return null;
    ws.characters = ws.characters || [];
    const existing = findWorkspaceCharacter(ws, boardChar);
    if (existing) {
      const hasHttpsRef = /^https?:\/\//i.test(boardChar.reference_image_url || '');
      if (hasHttpsRef) {
        existing.reference_image_url = boardChar.reference_image_url;
        existing.reference_style = boardChar.reference_style || $('style')?.value || existing.reference_style || '';
      }
      if (opts.overwriteText || !existing.description) existing.description = boardChar.description || existing.description;
      if (opts.overwriteText || !existing.reference_prompt) existing.reference_prompt = boardChar.reference_prompt || existing.reference_prompt;
      existing.updatedAt = Date.now();
      boardChar.workspace_id = existing.id;
      boardChar.cameo_locked = existing.locked !== false;
      boardChar.locked_portrait = !!(existing.locked !== false && existing.reference_image_url);
      if (opts.sync !== false) syncWorkspaceToServer(ws);
      renderBar();
      return existing;
    }
    const created = toWorkspaceChar(boardChar);
    ws.characters.push(created);
    boardChar.workspace_id = created.id;
    boardChar.cameo_locked = true;
    boardChar.locked_portrait = !!created.reference_image_url;
    if (opts.sync !== false) syncWorkspaceToServer(ws);
    renderBar();
    return created;
  }

  function syncBoardCharacters(boardChars = []) {
    const ws = activeWorkspace();
    if (!ws || !Array.isArray(boardChars) || !boardChars.length) return;
    let changed = false;
    for (const c of boardChars) {
      const existing = findWorkspaceCharacter(ws, c);
      if (existing) {
        if (/^https?:\/\//i.test(c.reference_image_url || '') && c.reference_image_url !== existing.reference_image_url) {
          existing.reference_image_url = c.reference_image_url;
          existing.reference_style = c.reference_style || $('style')?.value || existing.reference_style || '';
          existing.updatedAt = Date.now();
          changed = true;
        }
        c.workspace_id = existing.id;
      } else if (!ws.isDefault && /^https?:\/\//i.test(c.reference_image_url || '')) {
        upsertCharacterFromBoard(c, { sync: false });
        changed = true;
      }
    }
    if (changed) {
      syncWorkspaceToServer(ws);
      renderBar();
    }
  }

  function saveAllBoardCharacters() {
    const ws = activeWorkspace();
    const b = hooks?.getBoard?.();
    if (!ws || !b?.chars?.length) return alert('Generate a storyboard with characters first.');
    for (const c of b.chars) upsertCharacterFromBoard(c, { overwriteText: true, sync: false });
    syncWorkspaceToServer(ws);
    renderBar();
    hooks?.refreshBoard?.();
  }

  function toggleBoardCharacterCameo(index) {
    const ws = activeWorkspace();
    const b = hooks?.getBoard?.();
    const c = b?.chars?.[index];
    if (!ws || !c) return;
    const existing = findWorkspaceCharacter(ws, c);
    if (!existing) {
      upsertCharacterFromBoard(c, { overwriteText: true });
    } else {
      existing.locked = existing.locked === false;
      c.cameo_locked = existing.locked;
      c.locked_portrait = !!(existing.locked && existing.reference_image_url);
      syncWorkspaceToServer(ws);
      renderBar();
    }
    hooks?.refreshBoard?.();
  }

  function importCameoToBoard(charId) {
    const ws = activeWorkspace();
    const wc = (ws?.characters || []).find(c => c.id === charId);
    const b = hooks?.getBoard?.();
    if (!wc || !b) return;
    const chars = clone(b.chars || []);
    const existing = chars.find(c => c.workspace_id === wc.id || norm(c.name) === norm(wc.name));
    if (existing) {
      existing.workspace_id = wc.id;
      existing.name = wc.name;
      existing.description = wc.description || existing.description;
      existing.reference_prompt = wc.reference_prompt || existing.reference_prompt;
      if (wc.locked !== false && wc.reference_image_url) {
        existing.reference_image_url = wc.reference_image_url;
        existing.reference_style = wc.reference_style || '';
        existing.locked_portrait = true;
      }
      existing.cameo_locked = wc.locked !== false;
    } else {
      const used = new Set(chars.map(x => x.id));
      let idx = 0, nextId = 'Character A';
      while (true) {
        const suffix = idx < 26 ? String.fromCharCode(65 + idx) : `C${idx - 25}`;
        nextId = `Character ${suffix}`;
        idx++;
        if (!used.has(nextId)) break;
      }
      chars.push({
        id: nextId,
        workspace_id: wc.id,
        name: wc.name,
        age: wc.age ?? null,
        description: wc.description || `${wc.name} — cameo character`,
        reference_prompt: wc.reference_prompt || `character portrait of ${wc.name}, waist-up 3/4 view`,
        reference_image_url: wc.locked !== false ? (wc.reference_image_url || '') : '',
        reference_style: wc.reference_style || '',
        locked_portrait: !!(wc.locked !== false && wc.reference_image_url),
        cameo_locked: wc.locked !== false
      });
    }
    hooks.setBoard({ chars, frames: b.frames || [] });
    if ($('wsModalOverlay')) $('wsModalOverlay').classList.remove('open');
  }

  function storyboardCharactersPayload() {
    const keep = $('wsKeepCameos')?.checked !== false;
    if (!keep) return [];
    const ws = activeWorkspace();
    return (ws?.characters || []).filter(c => c.includeMode !== 'off').map(c => clone(c));
  }

  async function switchWorkspace(id) {
    if (!id || id === state.activeId) return;
    saveCurrentWorkspaceDraft();
    state.activeId = id;
    persistLocal();
    const ws = activeWorkspace();
    applyEditorDraft(ws);
    renderBar();
  }

  async function createWorkspace(name, { carryCurrent = false } = {}) {
    const trimmed = String(name || '').trim();
    if (!trimmed) return alert('Enter a workspace name (for example: Ramayana).');
    saveCurrentWorkspaceDraft();
    const cur = activeWorkspace();
    const draft = carryCurrent ? captureEditorDraft() : null;
    const payload = {
      name: trimmed,
      defaults: draft ? { look: draft.settings.look || '', style: draft.settings.style, language: draft.settings.language } : {},
      characters: carryCurrent ? (cur?.characters || []).map(clone) : []
    };
    let ws;
    try {
      const r = await apiJson('/api/workspaces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      ws = r.workspace;
    } catch {
      ws = {
        id: 'ws_' + Math.random().toString(36).slice(2, 10),
        ...payload,
        stories: [],
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
    }
    ws.draft = draft || { settings: { script: '', look: '' }, characters: [], frames: [] };
    state.workspaces.unshift(ws);
    state.activeId = ws.id;
    persistLocal();
    applyEditorDraft(ws);
    renderBar();
    return ws;
  }

  async function renameActiveWorkspace(newName) {
    const ws = activeWorkspace();
    const trimmed = String(newName || '').trim();
    if (!ws || ws.isDefault || !trimmed) return;
    ws.name = trimmed;
    await syncWorkspaceToServer(ws);
    renderBar();
  }

  async function deleteActiveWorkspace() {
    const ws = activeWorkspace();
    if (!ws || ws.isDefault) return;
    if (!confirm(`Delete workspace "${ws.name}" and its saved cast list?`)) return;
    try { await apiJson(`/api/workspaces/${encodeURIComponent(ws.id)}`, { method: 'DELETE' }); } catch {}
    state.workspaces = state.workspaces.filter(w => w.id !== ws.id);
    state.activeId = DEFAULT_ID;
    persistLocal();
    applyEditorDraft(activeWorkspace());
    renderBar();
  }

  async function saveCurrentStoryToWorkspace(customTitle = '') {
    const ws = activeWorkspace();
    if (!ws) return;
    const b = hooks?.getBoard?.() || { chars: [], frames: [], cloudJobId: '', finalUrl: '' };
    const script = $('script')?.value || '';
    if (!script.trim() && !(b.frames || []).length) return alert('Write a script or generate a storyboard before saving a story.');
    const title = String(customTitle || script.split('\n').find(x => x.trim()) || 'Untitled story').replace(/^#+\s*/, '').slice(0, 140);
    const story = {
      id: 'story_' + Math.random().toString(36).slice(2, 10),
      title,
      script,
      cloudJobId: b.cloudJobId || '',
      finalUrl: b.finalUrl || '',
      characters: clone(b.chars || []),
      frames: clone(b.frames || []),
      updatedAt: Date.now()
    };
    ws.stories = [story, ...(ws.stories || [])].slice(0, 30);
    await syncWorkspaceToServer(ws, { saveStory: story });
    renderBar();
    if ($('wsModalOverlay')?.classList.contains('open')) renderModal();
  }

  function startNewStoryInWorkspace() {
    const ws = activeWorkspace();
    if (!ws) return;
    if (($('script')?.value.trim() || (hooks?.getBoard?.()?.frames || []).length) && !confirm('Start a new blank story inside this workspace? Your workspace cameo cast stays intact.')) return;
    if ($('script')) $('script').value = '';
    $('script')?.dispatchEvent(new Event('input'));
    hooks?.setBoard?.({ chars: [], frames: [], cloudJobId: '', finalUrl: '' });
    saveCurrentWorkspaceDraft();
    renderBar();
  }

  function loadStoryFromWorkspace(storyId) {
    const ws = activeWorkspace();
    const story = (ws?.stories || []).find(s => s.id === storyId);
    if (!story) return;
    if ($('script')) $('script').value = story.script || '';
    $('script')?.dispatchEvent(new Event('input'));
    hooks?.setBoard?.({
      chars: clone(story.characters || []),
      frames: clone(story.frames || []),
      cloudJobId: story.cloudJobId || '',
      finalUrl: story.finalUrl || ''
    });
    saveCurrentWorkspaceDraft();
    if ($('wsModalOverlay')) $('wsModalOverlay').classList.remove('open');
  }

  function removeStoryFromWorkspace(storyId) {
    const ws = activeWorkspace();
    if (!ws) return;
    ws.stories = (ws.stories || []).filter(s => s.id !== storyId);
    syncWorkspaceToServer(ws);
    renderModal();
  }

  function renderBar() {
    const ws = activeWorkspace();
    const sel = $('workspaceSelect');
    if (sel) {
      sel.innerHTML = state.workspaces.map(w => `<option value="${esc(w.id)}">${esc(w.name)}${w.characters?.length ? ` (${w.characters.length} cast)` : ''}</option>`).join('');
      sel.value = ws.id;
    }
    if ($('wsCastCount')) $('wsCastCount').textContent = String((ws?.characters || []).length);
    if ($('btnWsRename')) $('btnWsRename').style.display = ws?.isDefault ? 'none' : '';
    if ($('btnWsDelete')) $('btnWsDelete').style.display = ws?.isDefault ? 'none' : '';
    const strip = $('wsCastStrip');
    if (strip) {
      const chars = ws?.characters || [];
      if (!chars.length) {
        strip.style.display = 'none';
        strip.innerHTML = '';
      } else {
        strip.style.display = 'flex';
        strip.innerHTML = `<span class="ws-strip-lbl">Cast cameos:</span>` + chars.map(c => {
          const modeIcon = c.includeMode === 'off' ? '🚫' : (c.locked !== false ? '🔒' : '✏️');
          const modeTxt = c.includeMode === 'off' ? 'Off' : (c.locked !== false ? 'Keep same' : 'Editable');
          const thumb = c.reference_image_url ? `<img src="${esc(c.reference_image_url)}" alt="">` : `<span class="ws-avatar-txt">${esc((c.name || '?')[0].toUpperCase())}</span>`;
          return `<button type="button" class="ws-chip ${c.includeMode === 'off' ? 'off' : c.locked !== false ? 'locked' : 'editable'}" data-ws-toggle="${esc(c.id)}" title="Click to toggle: Keep same cameo vs Allow changes vs Off">${thumb}<span>${esc(c.name)}</span><small>${modeIcon} ${modeTxt}</small></button>`;
        }).join('');
        strip.querySelectorAll('[data-ws-toggle]').forEach(btn => {
          btn.onclick = () => {
            const id = btn.dataset.wsToggle;
            const c = (ws.characters || []).find(x => x.id === id);
            if (!c) return;
            if (c.includeMode === 'off') { c.includeMode = 'auto'; c.locked = true; }
            else if (c.locked !== false) { c.locked = false; }
            else { c.includeMode = 'off'; }
            syncWorkspaceToServer(ws);
            renderBar();
          };
        });
      }
    }
  }

  function openModal(tab = 'cast') {
    activeTab = tab;
    editingCharId = null;
    renderModal();
    $('wsModalOverlay')?.classList.add('open');
  }

  function renderModal() {
    const ws = activeWorkspace();
    const body = $('wsModalBody');
    if (!body || !ws) return;
    const chars = ws.characters || [];
    const stories = ws.stories || [];
    body.innerHTML = `
      <div class="ws-modal-head">
        <div>
          <h3>PROJECT WORKSPACE: <b>${esc(ws.name)}</b></h3>
          <div style="font-size:11px;color:var(--dim)">Keep recurring cameo characters across stories, or switch any character to editable.</div>
        </div>
        <button type="button" class="ws-close" id="wsModalClose">✕</button>
      </div>
      <div class="ws-tabs">
        <button type="button" class="${activeTab === 'cast' ? 'active' : ''}" id="wsTabBtnCast">🎭 Cameo Cast (${chars.length})</button>
        <button type="button" class="${activeTab === 'stories' ? 'active' : ''}" id="wsTabBtnStories">📚 Saved Stories (${stories.length})</button>
      </div>
      ${activeTab === 'cast' ? `
        <div class="ws-cast-list">
          ${chars.length ? chars.map(c => editingCharId === c.id ? `
            <div class="ws-char-row editing">
              <div class="ws-edit-grid">
                <div><label class="f">Name</label><input type="text" id="wsEditName" value="${esc(c.name)}"></div>
                <div><label class="f">Aliases (comma-separated)</label><input type="text" id="wsEditAliases" value="${esc((c.aliases || []).join(', '))}" placeholder="e.g. Lord Hanuman, Bajrang"></div>
              </div>
              <label class="f">Appearance &amp; costume description</label>
              <textarea id="wsEditDesc" rows="3" style="min-height:70px">${esc(c.description)}</textarea>
              <label class="f">Portrait prompt</label>
              <textarea id="wsEditPrompt" rows="2" style="min-height:54px">${esc(c.reference_prompt)}</textarea>
              <label class="f">Portrait image URL (optional HTTPS link)</label>
              <input type="text" id="wsEditImg" value="${esc(c.reference_image_url || '')}" placeholder="https://...">
              <div style="display:flex;gap:8px;margin-top:8px">
                <button type="button" class="teal-btn" data-ws-save-char="${esc(c.id)}">Save changes</button>
                <button type="button" id="wsCancelEdit">Cancel</button>
              </div>
            </div>
          ` : `
            <div class="ws-char-row">
              <div class="ws-char-thumb" ${c.reference_image_url ? `style="background-image:url('${esc(c.reference_image_url)}')"` : ''}>${c.reference_image_url ? '' : esc((c.name || '?')[0].toUpperCase())}</div>
              <div class="ws-char-info">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <b>${esc(c.name)}</b>
                  ${c.aliases?.length ? `<span class="badge">${esc(c.aliases.join(', '))}</span>` : ''}
                  <span class="badge ${c.locked !== false ? 'hl' : ''}">${c.locked !== false ? '🔒 Locked cameo' : '✏️ Editable look'}</span>
                </div>
                <p>${esc((c.description || '').slice(0, 170))}${(c.description || '').length > 170 ? '…' : ''}</p>
                <div class="ws-char-actions">
                  <select data-ws-lock="${esc(c.id)}" style="width:auto;padding:4px 22px 4px 8px;font-size:11px">
                    <option value="locked" ${c.locked !== false ? 'selected' : ''}>🔒 Keep same look &amp; portrait</option>
                    <option value="adapt" ${c.locked === false ? 'selected' : ''}>✏️ Allow script to change look</option>
                  </select>
                  <select data-ws-include="${esc(c.id)}" style="width:auto;padding:4px 22px 4px 8px;font-size:11px">
                    <option value="auto" ${c.includeMode === 'auto' ? 'selected' : ''}>Auto when mentioned</option>
                    <option value="always" ${c.includeMode === 'always' ? 'selected' : ''}>Always include cameo</option>
                    <option value="off" ${c.includeMode === 'off' ? 'selected' : ''}>Off (skip)</option>
                  </select>
                  <button type="button" data-ws-use="${esc(c.id)}">➕ Add to board</button>
                  <button type="button" data-ws-edit="${esc(c.id)}">✎ Edit</button>
                  <button type="button" data-ws-del="${esc(c.id)}" style="color:var(--red)">✕</button>
                </div>
              </div>
            </div>
          `).join('') : `<div style="padding:18px;border:1px dashed var(--line2);border-radius:10px;color:var(--dim);font-size:12px">No cameo characters saved in <b>${esc(ws.name)}</b> yet. Generate a storyboard and click <b>Save to Cast</b> on any character, or add one below.</div>`}
        </div>
        <details class="ws-add-box" ${!chars.length ? 'open' : ''}>
          <summary>+ Add new cameo character to ${esc(ws.name)}</summary>
          <div class="ws-edit-grid">
            <div><label class="f">Character name</label><input type="text" id="wsNewCharName" placeholder="e.g. Hanuman ji"></div>
            <div><label class="f">Aliases (optional)</label><input type="text" id="wsNewCharAliases" placeholder="e.g. Lord Hanuman, Bajrang"></div>
          </div>
          <label class="f">Locked physical description</label>
          <textarea id="wsNewCharDesc" rows="3" style="min-height:66px" placeholder="Face, fur/skin, attire, ornaments, sacred identity..."></textarea>
          <label class="f">Reference portrait prompt (optional)</label>
          <textarea id="wsNewCharPrompt" rows="2" style="min-height:50px" placeholder="Waist-up 3/4 portrait, neutral studio backdrop..."></textarea>
          <label class="f">Existing portrait URL (optional HTTPS)</label>
          <input type="text" id="wsNewCharImg" placeholder="https://...">
          <button type="button" class="cta" id="wsBtnAddChar" style="margin-top:10px">Add Cameo Character</button>
        </details>
      ` : `
        <div style="display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap">
          <button type="button" class="teal-btn" id="wsModalSaveStory">💾 Save current script &amp; board as story</button>
          <button type="button" id="wsModalNewStory">📄 Start blank story in ${esc(ws.name)}</button>
        </div>
        <div class="ws-cast-list">
          ${stories.length ? stories.map(s => `
            <div class="ws-char-row" style="justify-content:space-between;align-items:center">
              <div>
                <b>${esc(s.title)}</b>
                <div style="font-size:11px;color:var(--dim)">${(s.characters || []).length} characters · ${(s.frames || []).length} shots · ${new Date(s.updatedAt || Date.now()).toLocaleString()}</div>
              </div>
              <div style="display:flex;gap:6px">
                <button type="button" class="teal-btn" data-ws-load-story="${esc(s.id)}">Load</button>
                <button type="button" data-ws-del-story="${esc(s.id)}" style="color:var(--red)">✕</button>
              </div>
            </div>
          `).join('') : `<div style="padding:18px;border:1px dashed var(--line2);border-radius:10px;color:var(--dim);font-size:12px">No stories saved in <b>${esc(ws.name)}</b> yet.</div>`}
        </div>
      `}
    `;

    $('wsModalClose').onclick = () => $('wsModalOverlay').classList.remove('open');
    $('wsTabBtnCast').onclick = () => { activeTab = 'cast'; renderModal(); };
    $('wsTabBtnStories').onclick = () => { activeTab = 'stories'; renderModal(); };
    body.querySelectorAll('[data-ws-lock]').forEach(el => {
      el.onchange = () => {
        const c = chars.find(x => x.id === el.dataset.wsLock);
        if (!c) return;
        c.locked = el.value === 'locked';
        syncWorkspaceToServer(ws);
        renderBar();
        renderModal();
      };
    });
    body.querySelectorAll('[data-ws-include]').forEach(el => {
      el.onchange = () => {
        const c = chars.find(x => x.id === el.dataset.wsInclude);
        if (!c) return;
        c.includeMode = el.value;
        syncWorkspaceToServer(ws);
        renderBar();
      };
    });
    body.querySelectorAll('[data-ws-use]').forEach(btn => { btn.onclick = () => importCameoToBoard(btn.dataset.wsUse); });
    body.querySelectorAll('[data-ws-edit]').forEach(btn => { btn.onclick = () => { editingCharId = btn.dataset.wsEdit; renderModal(); }; });
    body.querySelectorAll('[data-ws-del]').forEach(btn => {
      btn.onclick = () => {
        ws.characters = chars.filter(x => x.id !== btn.dataset.wsDel);
        syncWorkspaceToServer(ws);
        renderBar();
        renderModal();
      };
    });
    if ($('wsCancelEdit')) $('wsCancelEdit').onclick = () => { editingCharId = null; renderModal(); };
    body.querySelectorAll('[data-ws-save-char]').forEach(btn => {
      btn.onclick = () => {
        const c = chars.find(x => x.id === btn.dataset.wsSaveChar);
        if (!c) return;
        const name = $('wsEditName')?.value.trim();
        if (!name) return alert('Character name is required.');
        const img = $('wsEditImg')?.value.trim() || '';
        if (img && !/^https?:\/\//i.test(img)) return alert('Portrait URL must start with http:// or https://');
        c.name = name;
        c.aliases = ($('wsEditAliases')?.value || '').split(',').map(x => x.trim()).filter(Boolean);
        c.description = $('wsEditDesc')?.value.trim() || '';
        c.reference_prompt = $('wsEditPrompt')?.value.trim() || '';
        c.reference_image_url = img;
        c.updatedAt = Date.now();
        editingCharId = null;
        syncWorkspaceToServer(ws);
        renderBar();
        renderModal();
      };
    });
    if ($('wsBtnAddChar')) $('wsBtnAddChar').onclick = () => {
      const name = $('wsNewCharName')?.value.trim();
      if (!name) return alert('Enter a character name.');
      const img = $('wsNewCharImg')?.value.trim() || '';
      if (img && !/^https?:\/\//i.test(img)) return alert('Portrait URL must start with http:// or https://');
      const desc = $('wsNewCharDesc')?.value.trim() || `${name} — recurring character`;
      ws.characters.push({
        id: 'ws_char_' + Math.random().toString(36).slice(2, 10),
        name,
        aliases: ($('wsNewCharAliases')?.value || '').split(',').map(x => x.trim()).filter(Boolean),
        description: desc,
        reference_prompt: $('wsNewCharPrompt')?.value.trim() || `cinematic character portrait of ${desc}, waist-up 3/4 view, neutral studio backdrop`,
        reference_image_url: img,
        reference_style: $('style')?.value || 'cinematic',
        locked: true,
        includeMode: 'auto',
        updatedAt: Date.now()
      });
      syncWorkspaceToServer(ws);
      renderBar();
      renderModal();
    };
    if ($('wsModalSaveStory')) $('wsModalSaveStory').onclick = () => saveCurrentStoryToWorkspace();
    if ($('wsModalNewStory')) $('wsModalNewStory').onclick = () => { $('wsModalOverlay').classList.remove('open'); startNewStoryInWorkspace(); };
    body.querySelectorAll('[data-ws-load-story]').forEach(btn => { btn.onclick = () => loadStoryFromWorkspace(btn.dataset.wsLoadStory); });
    body.querySelectorAll('[data-ws-del-story]').forEach(btn => { btn.onclick = () => removeStoryFromWorkspace(btn.dataset.wsDelStory); });
  }

  function openPromptDialog({ title, label, placeholder, value = '', showCarry = false, onSubmit }) {
    const body = $('wsModalBody');
    if (!body) return;
    body.innerHTML = `
      <div class="ws-modal-head">
        <h3>${esc(title)}</h3>
        <button type="button" class="ws-close" id="wsDlgClose">✕</button>
      </div>
      <label class="f">${esc(label)}</label>
      <input type="text" id="wsDlgInput" value="${esc(value)}" placeholder="${esc(placeholder || '')}">
      ${showCarry ? `<label style="display:flex;align-items:center;gap:8px;margin-top:10px;font-size:12px;color:var(--dim);cursor:pointer"><input type="checkbox" id="wsDlgCarry" style="accent-color:var(--amber)"> Copy current script &amp; cast into the new workspace</label>` : ''}
      <div style="display:flex;gap:8px;margin-top:14px">
        <button type="button" class="cta" id="wsDlgOk" style="margin-top:0">Save</button>
        <button type="button" id="wsDlgCancel">Cancel</button>
      </div>
    `;
    $('wsModalOverlay').classList.add('open');
    $('wsDlgInput')?.focus();
    const close = () => $('wsModalOverlay').classList.remove('open');
    $('wsDlgClose').onclick = close;
    $('wsDlgCancel').onclick = close;
    $('wsDlgOk').onclick = async () => {
      const val = $('wsDlgInput')?.value.trim();
      if (!val) return alert('Please enter a name.');
      const carry = !!$('wsDlgCarry')?.checked;
      close();
      await onSubmit(val, carry);
    };
  }

  async function init(boardHooks) {
    hooks = boardHooks;
    const local = loadLocal();
    state.workspaces = local.list;
    state.activeId = local.activeId;
    try {
      const r = await apiJson('/api/workspaces');
      state.persistence = r.persistence || 'client';
      if (Array.isArray(r.workspaces) && r.workspaces.length) {
        const localById = new Map(state.workspaces.map(w => [w.id, w]));
        const def = localById.get(DEFAULT_ID) || makeDefaultWorkspace();
        const merged = r.workspaces.map(sw => ({ ...sw, draft: localById.get(sw.id)?.draft || null }));
        state.workspaces = [def, ...merged];
        if (!state.workspaces.some(w => w.id === state.activeId)) state.activeId = state.workspaces[0].id;
        persistLocal();
      }
    } catch {}
    renderBar();
    const ws = activeWorkspace();
    if (ws && !ws.isDefault && ws.draft) applyEditorDraft(ws);

    $('workspaceSelect')?.addEventListener('change', e => switchWorkspace(e.target.value));
    $('btnWsNew')?.addEventListener('click', () => openPromptDialog({
      title: 'NEW PROJECT WORKSPACE',
      label: 'Workspace name (e.g. Ramayana, Sci-Fi Series)',
      placeholder: 'Ramayana',
      showCarry: true,
      onSubmit: (name, carry) => createWorkspace(name, { carryCurrent: carry })
    }));
    $('btnWsRename')?.addEventListener('click', () => {
      const cur = activeWorkspace();
      if (!cur || cur.isDefault) return;
      openPromptDialog({
        title: 'RENAME WORKSPACE',
        label: 'Workspace name',
        value: cur.name,
        onSubmit: name => renameActiveWorkspace(name)
      });
    });
    $('btnWsDelete')?.addEventListener('click', deleteActiveWorkspace);
    $('btnWsManage')?.addEventListener('click', () => openModal('cast'));
    $('btnWsSaveStory')?.addEventListener('click', () => saveCurrentStoryToWorkspace());
    $('btnWsNewStory')?.addEventListener('click', startNewStoryInWorkspace);
    $('btnImportCameo')?.addEventListener('click', () => openModal('cast'));
    $('btnSaveAllCast')?.addEventListener('click', saveAllBoardCharacters);
    $('wsModalOverlay')?.addEventListener('click', e => { if (e.target === $('wsModalOverlay')) $('wsModalOverlay').classList.remove('open'); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') $('wsModalOverlay')?.classList.remove('open'); });

    for (const id of DRAFT_FIELDS) {
      $(id)?.addEventListener('change', saveCurrentWorkspaceDraft);
      if (id === 'script' || id === 'look') $(id)?.addEventListener('input', saveCurrentWorkspaceDraft);
    }
    state.initialized = true;
  }

  function characterCardControls(c, index) {
    const ws = activeWorkspace();
    const saved = findWorkspaceCharacter(ws, c);
    const badge = c.locked_portrait || c.cameo_locked ? '<div style="margin:0 10px 6px"><span class="badge hl">🔒 CAMEO LOCKED</span></div>' : '';
    const label = saved
      ? (saved.locked !== false ? '✓ In Cast · 🔒 Keep' : '✓ In Cast · ✏️ Change')
      : '🎭 Save to Workspace Cast';
    return {
      badge,
      button: `<button type="button" onclick="SBWorkspace.toggleBoardCharacterCameo(${index})">${label}</button>`
    };
  }

  window.SBWorkspace = {
    init,
    activeWorkspace,
    activeWorkspaceId: () => activeWorkspace()?.id || DEFAULT_ID,
    storyboardCharactersPayload,
    syncBoardCharacters,
    saveCurrentWorkspaceDraft,
    characterCardControls,
    toggleBoardCharacterCameo,
    saveAllBoardCharacters,
    openModal,
    switchWorkspace,
    createWorkspace
  };
})();
