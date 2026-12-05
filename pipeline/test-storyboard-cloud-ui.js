'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),http=require('node:http'),{test}=require('node:test');
test('Storyboard accepts a cloud film, restores it after closing the page, and cancels only its saved job', {timeout:90000},async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'story-cloud-ui-'));process.env.STORYBOARD_DATA_DIR=root;delete process.env.VERCEL;delete process.env.DATABASE_URL;process.env.SESSION_SECRET='cloud-ui-offline-secret';
 require('../web/studio-queue').publish=async()=>{};const handler=require('../web/server');let posts=0,legacyCancels=0;
 const server=http.createServer(async(req,res)=>{const pathname=new URL(req.url,'http://localhost').pathname;if(pathname==='/api/health'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({ok:true,vercel:true}));}if(!pathname.startsWith('/api/')){const file=pathname==='/storyboard'?'storyboard.html':pathname==='/generations'?'generations.html':path.basename(pathname);try{res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':'text/html');return res.end(await fs.readFile(path.join(__dirname,'../web/public',file)));}catch{res.statusCode=404;return res.end();}}if(req.method==='POST'&&req.url==='/api/studio-jobs')posts++;if(req.url==='/api/cancel')legacyCancels++;return handler(req,res);});await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 const user=await(await fetch(base+'/api/auth/signup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'ui@story.test',name:'UI User',password:'offline-pass-12345'})})).json();
 const browser=await require('puppeteer-core').launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-gpu']});t.after(async()=>{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r));await fs.rm(root,{recursive:true,force:true});});const errors=[];
 async function open(url='/storyboard'){const page=await browser.newPage();page.on('pageerror',e=>{errors.push(e.message);console.log('UI error:',e.message);});page.on('dialog',d=>d.accept());await page.setCookie({name:'sb_session',value:user.token,url:base,httpOnly:true});page.setDefaultTimeout(8000);await page.goto(base+url,{waitUntil:'networkidle0'});return page;}
 let page=await open();await page.waitForFunction(()=>document.querySelector('#style').options.length>1);await page.select('#style','animatic');await page.select('#narrationMode','prompt');await page.select('#videoModel','grok-video');await page.type('#script','KRISHNA LEELA — GOVARDHAN\nKrishna protects the village from the rain.');await page.click('#btnAuto');await page.waitForFunction(()=>document.querySelector('#phasetxt').textContent.includes('CLOUD'));
 assert.equal(posts,1);const id=await page.evaluate(()=>localStorage.getItem('sb_cloud_job'));assert.ok(id);await page.close();assert.equal((await handler.__internal.studioJobs.get(user.user,id)).status,'queued');
 await handler.__internal.studioJobs.store.mutate(id,user.user.id,j=>{j.message='Preparing scene for final cut 1/2…';j.status='running';});
 page=await open('/storyboard?job='+id);await page.waitForFunction(()=>document.querySelector('#phasetxt').textContent.includes('Preparing scene'));assert.equal(await page.$eval('#style',el=>el.value),'animatic');assert.equal(posts,1,'reopening only polls saved progress');
 const parallel=await open('/generations');await parallel.waitForSelector('.card');assert.equal(posts,1,'parallel page restores the existing cloud job without submitting it again');await parallel.close();
 await page.click('#btnCancel');await page.waitForFunction(()=>document.querySelector('#phasetxt').textContent.includes('CANCELLED'));assert.equal(legacyCancels,0);assert.equal((await handler.__internal.studioJobs.get(user.user,id)).status,'cancelled');
 await handler.__internal.studioJobs.store.mutate(id,user.user.id,j=>{j.status='completed';j.board.frames=[{frame:1,image_prompt:'Blue child',animation_prompt:'Lifts a hill'}];j.scenes=[{clip:'https://fixture.test/clip.mp4',normalized:'https://fixture.test/prepared.mp4',stage:'ready'}];j.result={url:'/api/vault/offline-final/content'};});
  await page.close();page=await open('/storyboard?job='+id);await page.waitForFunction(()=>document.querySelector('#finalVideo').getAttribute('src')==='/api/vault/offline-final/content');assert.equal(posts,1);
  await page.evaluate(()=>{localStorage.setItem('sb_narr_url','https://fixture.test/old.mp3');localStorage.setItem('sb_clip_urls','{"1":"https://fixture.test/old.mp4"}');});
  await Promise.all([page.waitForNavigation({waitUntil:'networkidle0'}),page.click('#btnForceClean')]);
  assert.equal(new URL(page.url()).searchParams.has('job'),false);
  assert.equal(await page.$eval('#script',el=>el.value.includes('GOVARDHAN')),true);
  assert.equal(await page.$eval('#style',el=>el.value),'animatic');
  assert.equal(await page.$eval('#stFrames',el=>el.textContent),'0');
  assert.equal(await page.$eval('#finalVideo',el=>el.getAttribute('src')),null);
  assert.equal(await page.evaluate(()=>['sb_cloud_job','sb_frames','sb_clip_urls','sb_narr_url','sb_final_url','sb_run_console'].some(key=>localStorage.getItem(key)!==null)),false);
  assert.equal((await handler.__internal.studioJobs.get(user.user,id)).status,'completed');
  await page.click('#btnAuto');await page.waitForFunction(()=>document.querySelector('#phasetxt').textContent.includes('CLOUD'));
  const nextId=await page.evaluate(()=>localStorage.getItem('sb_cloud_job'));assert.notEqual(nextId,id);assert.equal(posts,2);
  await Promise.all([page.waitForNavigation({waitUntil:'networkidle0'}),page.click('#btnForceClean')]);
  assert.equal((await handler.__internal.studioJobs.get(user.user,nextId)).status,'cancelled');assert.equal(legacyCancels,0);
  await page.close();
  page=await open('/generations');await page.waitForFunction(()=>document.querySelector('#videoModel').options.length>1);assert.equal(await page.$eval('#videoModel',el=>[...el.options].some(o=>o.value==='grok-video')),true);assert.equal(posts,2);await page.close();assert.deepEqual(errors,[]);
  for(const [folder,file] of [['storyboard','frames.json'],['storyboard','characters.json'],['frames','chain_01.png'],['video','final_story.mp4']]){
   await fs.mkdir(path.join(root,folder),{recursive:true});await fs.writeFile(path.join(root,folder,file),'[]');
  }
  const result=await fetch(base+'/api/force-clean',{method:'POST',headers:{Authorization:'Bearer '+user.token}});
  assert.equal(result.status,200);assert.equal((await result.json()).cleaned,true);
  await assert.rejects(fs.access(path.join(root,'storyboard','frames.json')),{code:'ENOENT'});
  assert.ok((await fs.readdir(path.join(root,'video'))).some(file=>file.startsWith('backup_')));
   const status=await(await fetch(base+'/api/status')).json();assert.equal(status.done,0);assert.equal(status.total,0);assert.equal(status.phase,'idle');
   const jobs=handler.__internal.studioJobs;
   const render=await jobs.start(user.user,{kind:'storyboard',mode:'videos',requestKey:'ui-saved-videos-123456',videoModel:'giz:minimax-h3-turbo',narrationMode:'prompt',framesData:[{frame:1,animation_prompt:'A new bird flying'}]});
   await jobs.store.mutate(render.id,user.user.id,j=>{const clip='https://fixture.test/new-scene.mp4';j.board.frames[0].clip_url=clip;j.scenes[0].clip=clip;j.status='completed';j.result={phase:'videos'};j.logs=['undefined…','FINAL FILM READY'];});
   page=await open('/storyboard?job='+render.id);
   await page.waitForFunction(()=>document.querySelector('#phasetxt').textContent.includes('Combine Film'));
   assert.doesNotMatch(await page.$eval('#log',el=>el.textContent),/undefined|FINAL FILM READY/);
   await page.click('#btnCombine');await page.waitForFunction(id=>new URL(location.href).searchParams.get('job')!==id,{},render.id);
   const combineId=new URL(page.url()).searchParams.get('job');
   const combine=await jobs.store.get(combineId,user.user.id);assert.equal(combine.input.mode,'combine');assert.equal(combine.scenes[0].clip,'https://fixture.test/new-scene.mp4');
   await jobs.store.mutate(combineId,user.user.id,j=>{j.status='completed';j.result={vault_url:'/api/vault/new-film/content',clip_url:'https://fixture.test/public.mp4'};});
   await page.close();page=await open('/storyboard?job='+combineId);
   try{assert.equal(await page.$eval('#finalVideo',el=>el.getAttribute('src')),'/api/vault/new-film/content');assert.equal(posts,3);assert.deepEqual(errors,[]);}finally{await page.close();}
});


