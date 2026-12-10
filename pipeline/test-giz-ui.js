'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),http=require('node:http');
test('Giz model discovery, advanced controls and selections work across all studios on desktop/mobile', {timeout:150000},async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'giz-ui-'));process.env.STORYBOARD_DATA_DIR=root;delete process.env.VERCEL;delete process.env.DATABASE_URL;process.env.SESSION_SECRET='giz-ui-mock-secret';require('../web/studio-queue').publish=async()=>{};const handler=require('../web/server');const posts=[];
 const server=http.createServer(async(req,res)=>{const p=new URL(req.url,'http://localhost').pathname;if(!p.startsWith('/api/')){try{const file=p==='/storyboard'?'storyboard.html':p==='/flashloop-studio'?'flashloop-studio.html':p==='/generations'?'generations.html':path.basename(p);res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':'text/html');return res.end(await fs.readFile(path.join(__dirname,'../web/public',file)));}catch{res.statusCode=404;return res.end();}}if(p==='/api/studio-jobs'&&req.method==='POST')posts.push(p);return handler(req,res);});await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 const user=await(await fetch(base+'/api/auth/signup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'giz@ui.test',name:'Giz UI',password:'offline-password-12345'})})).json();
 const discovered=await(await fetch(base+'/api/models')).json();
 assert.equal(discovered.gizModels.length,18,'ten image/video, five speech and three music models');
 assert.ok(discovered.image.includes('giz:krea-2'));
 assert.ok(discovered.image.includes('giz:h3-image'));
 assert.ok(discovered.video.some(m=>m.id==='giz:minimax-h3-turbo'));
 assert.deepEqual(discovered.narrationEngines.filter(m=>m.id.startsWith('giz:')).map(m=>m.id),['giz:omnivoice','giz:inworld-tts-1-5-mini','giz:xai-tts','giz:tts-1','giz:gateway/heygen:voice@1.0']);
 assert.deepEqual(discovered.musicModels.map(m=>m.id),['giz:acestep','giz:stable-audio','giz:minimax-music']);
 assert.deepEqual(discovered.narrationVoices['giz:tts-1'].map(v=>v.id),['alloy','echo','fable','onyx','nova','shimmer']);
 const browser=await require('puppeteer-core').launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-gpu']});t.after(async()=>{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r));await fs.rm(root,{recursive:true,force:true});});const errors=[];
 for(const route of ['/storyboard','/flashloop-studio?source=flashloop','/flashloop-studio?source=sjinn','/generations']){
  const page=await browser.newPage();page.on('pageerror',e=>errors.push(e.message));await page.setCookie({name:'sb_session',value:user.token,url:base,httpOnly:true});await page.goto(base+route,{waitUntil:'networkidle0'});const studio=route.startsWith('/flashloop');const image=studio?'i2iModel':'imageModel',video=studio?'mvModel':'videoModel';
  await page.waitForFunction(id=>[...document.getElementById(id).options].some(o=>o.value==='giz:krea-2'),{},image);await page.select('#'+image,'giz:krea-2');await page.select('#'+video,'giz:minimax-h3-turbo');
   assert.equal(await page.$eval('[data-giz-field="steps"]',e=>e.value),'6',route);
   assert.equal(await page.$$eval('[data-giz-field="upscale"]',els=>els.at(-1).value),'true',route);
    assert.equal(await page.$eval('[data-giz-field="resolution"] option[value="480x832"]',e=>e.textContent),'960p portrait (960×1664)',route);
    assert.equal(await page.$eval('[data-giz-field="resolution"] option[value="__auto__"]',e=>e.textContent),`Automatic high resolution (${await page.$eval('#ratio',e=>({'9:16':'1152×2048','3:4':'1152×2048','1:1':'1408×1408'})[e.value]||'2560×1472')})`,route);
   assert.equal(await page.$eval('[data-giz-field="frames"] option[value="481"]',e=>e.textContent),'20.0 sec · 481 frames',route);
   assert.equal(await page.$eval('[data-giz-field="audioMode"]',e=>e.value),'text',route);
    assert.equal(await page.$('input[type="file"][aria-label="Upload first frame"]'),null,route);
    assert.equal(await page.$eval('[data-giz-field="steps"]',e=>e.closest('details').querySelectorAll('input[type="file"]').length),0,route);
    assert.equal(await page.$('[data-giz-field="generateImage"]'),null,route);
    await page.evaluate(()=>{const options=SBGiz.payload();options.giz['giz:minimax-h3-turbo']={image:'https://fixture.test/old.png',generateImage:true,referenceImages:['https://fixture.test/old-ref.png'],audioMode:'soundtrack',frames:481};SBGiz.restore({...options,[document.getElementById('mvModel')?'model':'videoModel']:'giz:minimax-h3-turbo'});});
    const automatic=await page.evaluate(()=>SBGiz.payload().giz['giz:minimax-h3-turbo']);
    assert.equal(automatic.image,undefined);assert.equal(automatic.generateImage,undefined);assert.equal(automatic.referenceImages,undefined);assert.equal(automatic.audioMode,'text');
   await page.select('[data-giz-field="resolution"]','480x832');await page.select('[data-giz-field="frames"]','481');
   assert.deepEqual(await page.evaluate(()=>SBGiz.videoSettings(8)),{duration:20,size:'960×1664'},route);
   await page.select('#'+video,'giz:ltx2-5-distilled');
   assert.equal(await page.$eval('[data-giz-field="renderMode"]',e=>e.closest('details').querySelectorAll('input[type="file"]').length),0,route);

  // Spoken narration and soundtrack pickers: the native narration dropdown hosts Giz
  // speech on Storyboard, so Flashloop/generations get their own Giz-only selector.
  const hasEngine=!!(await page.$('#narrationEngine'));
  assert.ok(await page.$('#musicModel'),'soundtrack picker exists on '+route);
  assert.equal(!!(await page.$('#gizSpeechEngine')),!hasEngine,'speech picker mirrors the native narration engine on '+route);
  const speechValues=await page.$$eval('select#narrationEngine,select#gizSpeechEngine',els=>els.flatMap(e=>[...e.options].map(o=>o.value)));
  assert.ok(speechValues.includes('giz:omnivoice')&&speechValues.includes('giz:tts-1'),'Giz speech models offered on '+route);
  assert.deepEqual(await page.$$eval('#musicModel option',o=>o.map(x=>x.value)),['','giz:acestep','giz:stable-audio','giz:minimax-music']);
  await page.select('#musicModel','giz:stable-audio');
  if(hasEngine)await page.select('#narrationEngine','giz:omnivoice');else await page.select('#gizSpeechEngine','giz:omnivoice');

  await page.waitForSelector('[data-giz-field="maskImage"]');
  await page.waitForSelector('[data-giz-field="prompt"]',{timeout:5000});
  await page.waitForSelector('[data-giz-field="text"]',{timeout:5000});
  await page.evaluate(()=>{const el=document.querySelector('[data-giz-field="seed"]');el.value='42';el.dispatchEvent(new Event('input'));});
  const payload=await page.evaluate(()=>SBGiz.payload());
  assert.equal(payload.giz['giz:krea-2'].seed,42);
  assert.equal(payload.musicModel,'giz:stable-audio');
  assert.equal(payload.narrationEngine,'giz:omnivoice');
  assert.equal(typeof payload.musicVolume,'number');
   const keys=await page.$$eval('[data-giz-field]',els=>els.map(e=>e.dataset.gizField));for(const key of ['renderMode','negativePrompt','negative_prompt','duration','text'])assert.ok(keys.includes(key),key);
   for(const key of ['imageEnd','controlVideo','videoMask','injectedFrames','subjectReferenceImages','generateImage'])assert.ok(!keys.includes(key),key+' must be automatic');
  assert.equal(await page.$eval('[data-giz-field="renderMode"]',e=>e.value),'quality',route);
  assert.equal(await page.$eval('[data-giz-field="decoder"]',e=>e.value),'fidelity',route);
  const savedSelections=await page.evaluate(()=>localStorage.getItem('sb_giz_selections'));const selections=JSON.parse(savedSelections);
  assert.equal(selections[video],'giz:ltx2-5-distilled','Giz model selection saved before reload: '+savedSelections);
  assert.equal(selections.musicModel,'giz:stable-audio');
  assert.equal(selections[hasEngine?'narrationEngine':'gizSpeechEngine'],'giz:omnivoice');

  await page.reload({waitUntil:'networkidle0'});
  assert.equal(await page.$eval('#'+image,e=>e.value),'giz:krea-2',route);
  assert.equal(await page.$eval('#'+video,e=>e.value),'giz:ltx2-5-distilled',route);
  assert.equal(await page.$eval('#musicModel',e=>e.value),'giz:stable-audio',route);
  assert.equal(await page.$eval(hasEngine?'#narrationEngine':'#gizSpeechEngine',e=>e.value),'giz:omnivoice',route);

  // The studios only reveal their render sections once a job exists — open them the way
  // a user does before checking that every advanced field fits a 390px screen.
  await page.setViewport({width:390,height:844});
  await page.evaluate(()=>{const out=document.getElementById('outputPanel');if(out)out.classList.add('visible');for(const id of ['i2iSection','makeVideoSection']){const el=document.getElementById(id);if(el)el.style.display='block';}});
  await page.$$eval('details',els=>els.forEach(e=>{if(e.querySelector('[data-giz-field]'))e.open=true;}));
  const bad=await page.$$eval('[data-giz-field]',els=>els.filter(e=>{const r=e.getBoundingClientRect();return !(r.width>0&&r.width<=390);}).map(e=>e.dataset.gizField+':'+Math.round(e.getBoundingClientRect().width)));
  assert.deepEqual(bad,[]);
   for(const [model,expected] of Object.entries({'seedance-2.5':['720p','1080p'],'seedance-2.0':['720p','1080p','4k'],'seedance-2.0-mini':['720p'],'minimax-h3':['768P','2K'],'hidream-video-1.1':['720p','1080p','2K','4K'],happyhorse:['720p'],'magi-2':['1080p'],happywan:['720p','1080p'],'kling-3-omni':['720p','1080p'],'omni-flash-video':['720p','1080p','4k']})){
     await page.select('#'+video,'trey6:'+model);
     assert.deepEqual(await page.$$eval('#mvResolution option,#videoResolution option',opts=>opts.map(o=>o.value)),expected,route+' '+model);
   }
   await page.select('#'+video,'trey6:magi-2');
   if(await page.$eval('#mvDuration,#clipDuration',el=>el.tagName)==='SELECT'){
     assert.ok(await page.$('#mvDuration option[value="30"],#clipDuration option[value="30"]'),route+' magi-2 offers 30s');
   }
   await page.select('#'+video,'trey6:happywan');
   if(await page.$eval('#mvDuration,#clipDuration',el=>el.tagName)==='SELECT'){
     assert.ok(await page.$('#mvDuration option[value="41"],#clipDuration option[value="41"]'),route+' happywan offers 41s');
   }
   await page.select('#'+video,'trey6:minimax-h3');
   assert.equal(await page.$eval('#mvResolution,#videoResolution',el=>el.value),'768P',route);
   if(route==='/storyboard'||studio){
     const durId=studio?'#mvDuration':'#clipDuration';
     const noticeId=studio?'#mvDurationNotice':'#clipDurationNotice';
     for(const s of ['20','25','30'])assert.ok(await page.$(durId+' option[value="'+s+'"]'),route+' keeps '+s+'s option on minimax-h3');
     await page.select(durId,'30');
     await page.waitForSelector(noticeId+' button');
     await page.click(noticeId+' button');
     assert.equal(await page.$eval('#'+video,el=>el.value),'trey6:seedance-2.5',route+' quick-switches to 30s model');
     assert.equal(await page.$eval(durId,el=>el.value),'30',route+' preserves 30s selection after switch');
     await page.select('#'+video,'mediaio:minimax-h3');
     await page.select(durId,'30');
     assert.equal(await page.$eval(durId,el=>el.value),'30',route+' keeps 30s on mediaio instead of snapping to 15s');
     await page.waitForSelector(noticeId+' button');
     await page.select('#'+video,'trey6:minimax-h3');
   }
   if(studio){
     for(const s of ['20','25','30'])assert.ok(await page.$('#sceneLength option[value="'+s+'"]'),route+' sceneLength keeps '+s+'s');
   }
   const duration=await page.$eval('#mvDuration,#clipDuration',el=>el.tagName);
   const resolutionSelector=studio?'#mvResolution':'#videoResolution';
   await page.select(resolutionSelector,'2K');
   if(duration==='SELECT') await page.select(studio?'#mvDuration':'#clipDuration','15');
   else await page.$eval('#clipDuration',el=>{el.value='15';el.dispatchEvent(new Event('change',{bubbles:true}));});
   assert.equal(await page.$eval('#mvDuration,#clipDuration',el=>el.value),'15',route);
   assert.equal(await page.$eval(resolutionSelector,el=>el.value),'2K',route);
   await page.evaluate(()=>document.dispatchEvent(new Event('trey6-video-restore')));
   assert.equal(await page.$eval(resolutionSelector,el=>el.value),'2K',route);
   await page.select('#'+video,'giz:ltx2-5-distilled');
   await page.select('#'+video,'trey6:minimax-h3');
   assert.equal(await page.$eval('#mvResolution,#videoResolution',el=>el.value),'768P',route);
  assert.ok(await page.$('#'+image+' option[value="trey6:nano-banana-2"]'),route);
  assert.ok(await page.$('#'+image+' option[value="giz:h3-image"]'),route);
  await page.select('#'+image,'giz:h3-image');
  await page.waitForSelector('[data-giz-field="resolution"]');
  await page.select('[data-giz-field="resolution"]','4');
  assert.equal(await page.evaluate(()=>SBGiz.payload().giz['giz:h3-image'].resolution),4,route);
  await page.close();
 }
 assert.equal(posts.length,0,'discovery, edits and reload never submit provider jobs');assert.deepEqual(errors,[]);
});
