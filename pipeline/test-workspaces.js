'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { mergeWorkspaceCharacters, workspacePromptBlock } = require('../web/workspaces');
const storyboardJobs = require('../web/storyboard-jobs');

test('mergeWorkspaceCharacters locks cameo portraits or lets editable characters change', () => {
  const wsChars = [
    {
      id: 'ws_hanuman',
      name: 'Hanuman ji',
      aliases: ['Lord Hanuman', 'Bajrang'],
      age: 30,
      description: 'Divine vanara with saffron-red dhoti and gold gada.',
      reference_prompt: 'Devotional portrait of Hanuman ji',
      reference_image_url: 'https://fixture.test/hanuman.png',
      reference_style: 'cinematic',
      locked: true,
      includeMode: 'auto'
    },
    {
      id: 'ws_rama',
      name: 'Ram',
      aliases: ['Lord Rama'],
      description: 'Prince of Ayodhya in royal silk.',
      reference_prompt: 'Portrait of Ram in royal silk',
      reference_image_url: 'https://fixture.test/ram-royal.png',
      locked: false,
      includeMode: 'auto'
    },
    {
      id: 'ws_sita',
      name: 'Sita',
      description: 'Princess of Mithila.',
      reference_image_url: 'https://fixture.test/sita.png',
      locked: true,
      includeMode: 'always'
    },
    {
      id: 'ws_ravana',
      name: 'Ravana',
      description: 'King of Lanka.',
      reference_image_url: 'https://fixture.test/ravana.png',
      locked: true,
      includeMode: 'off'
    }
  ];

  const generated = [
    { id: 'Character A', name: 'Lord Hanuman', description: 'Generic monkey warrior', reference_prompt: 'Generic prompt' },
    { id: 'Character B', name: 'Ram', description: 'Ram wearing simple forest bark garments', reference_prompt: 'Ram in forest attire' }
  ];

  const merged = mergeWorkspaceCharacters(generated, wsChars);
  assert.equal(merged.length, 3, 'Sita (always) is added; Ravana (off) is omitted');

  const hanuman = merged.find(c => c.workspace_id === 'ws_hanuman');
  assert.equal(hanuman.name, 'Hanuman ji');
  assert.equal(hanuman.description, 'Divine vanara with saffron-red dhoti and gold gada.');
  assert.equal(hanuman.reference_image_url, 'https://fixture.test/hanuman.png');
  assert.equal(hanuman.locked_portrait, true);

  const ram = merged.find(c => c.workspace_id === 'ws_rama');
  assert.equal(ram.description, 'Ram wearing simple forest bark garments', 'editable character adopts script update');
  assert.equal(ram.reference_image_url, '', 'editable character clears old portrait so a new one renders');
  assert.equal(ram.locked_portrait, false);

  const sita = merged.find(c => c.workspace_id === 'ws_sita');
  assert.equal(sita.id, 'Character C');
  assert.equal(sita.reference_image_url, 'https://fixture.test/sita.png');

  const block = workspacePromptBlock(wsChars);
  assert.match(block, /Hanuman ji/);
  assert.match(block, /ALWAYS INCLUDE IN CAST/);
  assert.doesNotMatch(block, /Ravana/);
});

test('storyboard-jobs preserves locked workspace cameo portraits across styles and skips re-render', () => {
  const input = storyboardJobs.validate({
    mode: 'full',
    script: 'Hanuman ji leaps across the ocean toward Lanka while a new guard watches.',
    imageModel: 'giz:krea-2',
    style: 'anime',
    characters: [
      { id: 'Character A', name: 'Hanuman ji', description: 'Divine vanara', reference_image_url: 'https://fixture.test/hanuman.png', reference_style: 'cinematic', locked_portrait: true },
      { id: 'Character B', name: 'Lanka Guard', description: 'Armored guard' }
    ],
    framesData: [{ frame: 1, image_prompt: 'Hanuman ji leaps over waves', animation_prompt: 'Leaps forward' }]
  });
  const j = { input };
  storyboardJobs.initialize(j);
  assert.equal(j.board.characters[0].reference_image_url, 'https://fixture.test/hanuman.png');
  const op = storyboardJobs.next(j);
  assert.equal(op.kind, 'reference');
  assert.equal(op.i, 1, 'skips locked cameo Character A and only renders new Character B');
});

test('Workspaces API enforces owner isolation and Storyboard UI manages Ramayana workspace & cameos', { timeout: 60000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-ws-'));
  process.env.STORYBOARD_DATA_DIR = root;
  delete process.env.VERCEL;
  delete process.env.DATABASE_URL;
  process.env.SESSION_SECRET = 'ws-test-secret';
  const handler = require('../web/server');

  const server = http.createServer(async (req, res) => {
    const p = new URL(req.url, 'http://localhost').pathname;
    if (!p.startsWith('/api/')) {
      try {
        const file = p === '/storyboard' ? 'storyboard.html' : path.basename(p);
        res.setHeader('Content-Type', file.endsWith('.js') ? 'application/javascript' : 'text/html');
        return res.end(await fs.readFile(path.join(__dirname, '../web/public', file)));
      } catch { res.statusCode = 404; return res.end(); }
    }
    return handler(req, res);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;

  const signup = async (email) => (await fetch(base + '/api/auth/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, name: email, password: 'test-password-12345' })
  })).json();
  const alice = await signup('alice@ws.test');
  const bob = await signup('bob@ws.test');

  const created = await (await fetch(base + '/api/workspaces', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `sb_session=${alice.token}` },
    body: JSON.stringify({ name: 'Ramayana', characters: [{ name: 'Hanuman ji', description: 'Divine vanara', reference_image_url: 'https://fixture.test/hanuman.png' }] })
  })).json();
  assert.equal(created.ok, true);
  assert.equal(created.workspace.name, 'Ramayana');

  const bobList = await (await fetch(base + '/api/workspaces', { headers: { Cookie: `sb_session=${bob.token}` } })).json();
  assert.equal(bobList.workspaces.length, 0);
  const bobPatch = await fetch(base + '/api/workspaces/' + created.workspace.id, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: `sb_session=${bob.token}` },
    body: JSON.stringify({ name: 'Hijacked' })
  });
  assert.equal(bobPatch.status, 404);

  const browser = await require('puppeteer-core').launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  t.after(async () => {
    await browser.close();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  });

  const errors = [];
  const page = await browser.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.setCookie({ name: 'sb_session', value: alice.token, url: base, httpOnly: true });
  await page.goto(base + '/storyboard', { waitUntil: 'networkidle0' });

  await page.waitForFunction(() => [...document.getElementById('workspaceSelect').options].some(o => o.textContent.includes('Ramayana')));
  const ramaId = created.workspace.id;
  await page.select('#workspaceSelect', ramaId);
  await page.waitForSelector('#wsCastStrip button[data-ws-toggle]');
  assert.match(await page.$eval('#wsCastStrip', el => el.textContent), /Hanuman ji/);

  await page.type('#script', 'Hanuman ji reaches Ashok Vatika with Lord Ram ring.');
  await page.click('#btnWsSaveStory');
  await page.click('#btnWsManage');
  await page.waitForSelector('#wsTabBtnStories');
  await page.click('#wsTabBtnStories');
  assert.match(await page.$eval('#wsModalBody', el => el.textContent), /Hanuman ji reaches Ashok Vatika/);
  await page.click('#wsModalClose');

  await page.select('#workspaceSelect', 'ws_default');
  assert.equal(await page.$eval('#wsCastStrip', el => el.style.display), 'none');
  await page.select('#workspaceSelect', ramaId);
  assert.match(await page.$eval('#script', el => el.value), /Ashok Vatika/);

  const payload = await page.evaluate(() => SBWorkspace.storyboardCharactersPayload());
  assert.equal(payload.length, 1);
  assert.equal(payload[0].name, 'Hanuman ji');
  assert.equal(payload[0].reference_image_url, 'https://fixture.test/hanuman.png');

  await page.close();
  assert.deepEqual(errors, []);
});
