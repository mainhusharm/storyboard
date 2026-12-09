'use strict';
// Real HTTP auth + real server routes + real ffmpeg, with stubbed paid providers.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');const path=require('node:path');const os=require('node:os');const http=require('node:http');const {execFileSync}=require('node:child_process');
const {test,before,after}=require('node:test');
const {VIDEO_MODEL:flamaModel}=require('../web/flama-video');
const {IMAGE_MODEL:flamaImageModel}=require('../web/flama-image');
const {VIDEO_MODEL:mediaioModel}=require('../web/mediaio-video');
const mediaioBase='https://vapi.media.io';
const mcpUrl='https://mcp.media.io/mcp', uploadUrl='https://fixture.test/signed-upload', mediaioFileId='abcdef00000000000000000000000001';
let mediaioSubmits=0;const mediaioPolls=new Map();
const flamaEndpoint='https://ai.tryflama.com/v1/interactions';
let flamaSubmits=0;const flamaPolls=new Map();
let rejectClipHosting=false;
let rejectImageHosting=false;
let trey6Handler=null;
let root,handler,server,base,alice,bob,video,jobId;const messages=[],external=[],hosted=new Map();const nativeFetch=global.fetch;
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3XcAAAAASUVORK5CYII=','base64');
const body={requestKey:'offline-worker-key-1234',source:'sjinn',title:'Closed laptop test',model:'wan3.0-video-prime',imageModel:'aqua:qwen-image-3.0-pro',ratio:'16:9',resolution:'720P',duration:5,chained:true,scenes:[{imagePrompt:'A landscape',videoPrompt:'Camera moves slowly'}]};
async function listen(){server=http.createServer(handler);await new Promise(r=>server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+server.address().port;}
async function request(route,user,options={}){return nativeFetch(base+route,{...options,headers:{...(user?{Authorization:'Bearer '+user.token}:{}),'Content-Type':'application/json',...options.headers}});}
async function signup(email){return (await request('/api/auth/signup',null,{method:'POST',body:JSON.stringify({name:'Offline User',email,password:'offline-password-12345'})})).json();}
before(async()=>{
 root=await fs.mkdtemp(path.join(os.tmpdir(),'studio-worker-'));process.env.STORYBOARD_DATA_DIR=root;delete process.env.VERCEL;delete process.env.DATABASE_URL;
  process.env.SESSION_SECRET='offline-studio-worker-secret';process.env.AQUA_API_KEY='offline-key';process.env.NOVITA_API_KEY='offline-key';process.env.NOVITA_BASE_URL='https://novita.test';process.env.PAXSENIX_API_KEY='offline-key';
   process.env.FLAMA_API_KEY='offline-flama-key';
   process.env.GIZ_API_KEY='offline-giz-key';
  process.env.MEDIAIO_TOKEN='offline-mediaio-token';process.env.MEDIAIO_CLIENT_SN='offline-client-sn';process.env.MEDIAIO_MCP_TOKEN='offline-oauth-token';
 const ffmpeg=require('ffmpeg-static');const mp4=path.join(root,'fixture.mp4');execFileSync(ffmpeg,['-y','-f','lavfi','-i','color=c=blue:s=64x64:d=0.4','-c:v','libx264','-pix_fmt','yuv420p',mp4],{stdio:'ignore'});video=await fs.readFile(mp4);
 require('../web/studio-queue').publish=async(m,delay)=>{messages.push({m,delay});};
 handler=require('../web/server');await listen();alice=await signup('alice@worker.test');bob=await signup('bob@worker.test');assert.ok(alice.token&&bob.token);
  global.fetch=async(url,options={})=>{
    const u=String(url);external.push({url:u,method:options.method,body:typeof options.body==='string'?options.body:undefined});
    if(u==='https://www.giz.ai/api/tools/model.run')return Response.json({id:'saved-giz-video'},{status:201});
    if(u==='https://www.giz.ai/api/tools/job.get')return Response.json({status:'completed',result:{output:'https://fixture.test/video.mp4'}});
    if(u==='https://api.trey6.dev/v1/submit')return trey6Handler?trey6Handler('submit',JSON.parse(options.body)):Response.json({taskId:'trey6-h3-fixture'});
    if(u.startsWith('https://api.trey6.dev/v1/status/'))return trey6Handler?trey6Handler('status',u.split('/').at(-1)):Response.json({status:'succeeded',url:'https://fixture.test/video.mp4'});
    if(rejectImageHosting&&(u==='https://catbox.moe/user/api.php'||u==='https://uguu.se/upload')){
      const file=options.body.get('fileToUpload')||options.body.get('files[]');
      if(file?.type.startsWith('image/'))return new Response('image host unavailable',{status:503});
    }
    if(rejectClipHosting&&(u==='https://catbox.moe/user/api.php'||u.includes('uguu.se'))){
      const file=options.body?.get('fileToUpload')||options.body?.get('files[]');
      if(file?.name?.endsWith('.mp4'))return new Response('offline clip hosting failure',{status:503});
    }
   if(u===mcpUrl){
    assert.equal(options.headers.Authorization,'Bearer offline-oauth-token');
    const {id,method,params}=JSON.parse(options.body);
    const result=value=>Response.json({jsonrpc:'2.0',id,result:{structuredContent:value}});
    if(method==='initialize')return Response.json({jsonrpc:'2.0',id,result:{protocolVersion:'2025-03-26'}},{headers:{'Mcp-Session-Id':'fixture-session'}});
    assert.equal(options.headers['Mcp-Session-Id'],'fixture-session');
    if(method==='notifications/initialized')return new Response(null,{status:202});
    if(params.name==='create_upload'){
     const hash=require('node:crypto').createHash('sha1').update(png).digest('hex');
     assert.deepEqual(params.arguments,{file_name:`scene-${hash}.png`,file_size:png.length,content_hash:hash,pre_hash:hash,content_type:'image/png'});
     if(mediaioSubmits===1)return result({state:'completed',rapid_upload:true,file_id:mediaioFileId});
     return result({state:'awaiting_bytes',upload_id:'fixture-ticket',upload_url:uploadUrl,upload_method:'PUT',upload_headers:{'Content-Type':'image/png'}});
    }
    assert.equal(params.name,'complete_upload');assert.equal(params.arguments.upload_id,'fixture-ticket');
    return new Response(`data: ${JSON.stringify({jsonrpc:'2.0',id,result:{structuredContent:{file_id:mediaioFileId}}})}\n\n`,{headers:{'Content-Type':'text/event-stream'}});
   }
   if(u===uploadUrl){assert.equal(options.method,'PUT');assert.deepEqual(options.headers,{'Content-Type':'image/png'});assert.deepEqual(options.body,png);return new Response(null,{status:200});}
   if(u.startsWith(mediaioBase+'/')){
    assert.equal(options.method,'POST');assert.equal(options.headers.Authorization,'Bearer offline-mediaio-token');
    assert.equal(options.headers['X-Client-Sn'],'offline-client-sn');
    if(u===mediaioBase+'/v1/mcp/ai/create')return Response.json({code:0,data:{task_id:'short-id',full_id:'video_'+(++mediaioSubmits)}});
    assert.equal(u,mediaioBase+'/v1/ai/result/batch');
    const [id]=JSON.parse(options.body).task_ids,count=(mediaioPolls.get(id)||0)+1;mediaioPolls.set(id,count);
    if(count===1)return new Response(null,{status:503});
    if(count===2)return Response.json({code:0,data:[{task_id:id,status:2}]});
    return Response.json({code:0,data:[{task_id:id,status:id==='video_4'?4:3,result:[{mime_type:'video/mp4',file_link:'https://fixture.test/video.mp4'}]}]});
   }
   if(u===flamaEndpoint){
    assert.equal(options.method,'POST');assert.equal(options.headers.Authorization,'Bearer offline-flama-key');
    const input=JSON.parse(options.body);
    if(input.model==='gemini-nano-banana-2.1'){
     const prompt=typeof input.input==='string'?input.input:input.input.at(-1).text;
     if(prompt.includes('reject-flama'))return new Response(null,{status:503});
     if(prompt.includes('hosted-result'))return Response.json({status:'completed',image_url:'https://fixture.test/image.png'});
     return Response.json({status:'completed',steps:[{type:'model_output',content:[{type:'image',mime_type:'image/png',data:png.toString('base64')}]}]});
    }
    const id='v1_'+(++flamaSubmits);
    return Response.json({status:'in_progress',id},{status:202});
   }
   if(u.startsWith(flamaEndpoint+'/')){
    assert.equal(options.method,'GET');assert.equal(options.headers.Authorization,'Bearer offline-flama-key');
    const id=u.split('/').at(-1),count=(flamaPolls.get(id)||0)+1;flamaPolls.set(id,count);
    if(count===1)return new Response(null,{status:503});
    const part=Number(id.slice(3))%2===0?{uri:'https://fixture.test/video.mp4'}:{data:video.toString('base64')};
    return Response.json({status:'completed',id,steps:[{type:'model_output',content:[{type:'video',mime_type:'video/mp4',...part}]}]});
   }
  if(u==='https://api.aquadevs.com/v1/images/generations')return Response.json({data:[{url:'https://fixture.test/image.png'}]});
  if(u==='https://novita.test/v1/submit')return Response.json({ok:true,taskId:'original-video-task'});
  if(u.includes('/v1/status/'))return Response.json({status:'SUCCEEDED',output:{results:[{url:'https://fixture.test/video.mp4'}]}});
  if(u==='https://fixture.test/image.png')return new Response(png,{headers:{'Content-Type':'image/png'}});
  if(u==='https://fixture.test/video.mp4')return new Response(video);
  if(hosted.has(u))return new Response(hosted.get(u));
  if(u==='https://catbox.moe/user/api.php'){
   const file=options.body.get('fileToUpload');const out='https://fixture.test/hosted/'+hosted.size+'/'+file.name;hosted.set(out,Buffer.from(await file.arrayBuffer()));return new Response(out);
  }
  if(u.startsWith('https://api.paxsenix.org/ai-video/'))return Response.json({ok:true,task_url:'https://api.paxsenix.org/task/original-omni'});
  if(u==='https://api.paxsenix.org/task/original-omni')return Response.json({ok:true,status:'done',url:'https://fixture.test/video.mp4'});
  throw Error('Unexpected external request: '+u);
 };
});
after(async()=>{global.fetch=nativeFetch;if(server?.listening)await new Promise(r=>server.close(r));if(root)await fs.rm(root,{recursive:true,force:true});});
test('jobs API authenticates and stores owner-scoped progress without exposing internal dispatch',async()=>{
 assert.equal((await request('/api/studio-jobs')).status,401);
 const start=await request('/api/studio-jobs',alice,{method:'POST',body:JSON.stringify({...body,ownerId:bob.user.id,normalizeOnly:true})});assert.equal(start.status,202);const response=await start.json();jobId=response.job.id;assert.equal(response.job.status,'queued');assert.equal(response.job.input,undefined);
 assert.equal((await request('/api/studio-jobs/'+jobId,bob)).status,404);
 assert.equal((await request('/api/studio-jobs/'+jobId,bob,{method:'DELETE'})).status,404);
 const list=await(await request('/api/studio-jobs?source=sjinn',alice)).json();assert.equal(list.jobs[0].id,jobId);
 const other=await(await request('/api/studio-jobs',bob)).json();assert.equal(other.jobs.length,0);
});
test('accepted film finishes after all browser/API connections close; final vault owns the real mp4',async()=>{
 await new Promise(r=>server.close(r));assert.equal(server.listening,false);
 let steps=0;while(messages.length){await handler.processStudioJob(messages.shift().m);assert.ok(++steps<15);}
 await listen();const j=(await(await request('/api/studio-jobs/'+jobId,alice)).json()).job;
 assert.equal(j.status,'completed',JSON.stringify(j));assert.equal(j.completedScenes,1);assert.match(j.result.url,/^\/api\/vault\//);
 assert.equal(external.filter(r=>r.url.endsWith('/v1/submit')).length,1,'one paid video submit');
 const vault=await(await request('/api/vault',alice)).json();assert.equal(vault.vault.length,1);assert.equal(vault.vault[0].source,'sjinn');assert.equal(vault.vault[0].kind,'video');
 const movie=await request(j.result.url,alice);assert.equal(movie.status,200);assert.ok((await movie.arrayBuffer()).byteLength>1000);assert.equal((await request(j.result.url,bob)).status,404);
 assert.equal((await fs.readdir(path.join(root,'video'))).some(n=>n.startsWith('studio_')),false,'worker media directories cleaned after hosting');
});
test('Omni Flash submits asynchronously and resumes its original task through the same worker',async()=>{
 const start=await request('/api/studio-jobs',alice,{method:'POST',body:JSON.stringify({...body,requestKey:'offline-omni-key-1234',model:'omni-flash',source:'flashloop',scenes:[{imageUrl:'https://fixture.test/image.png',videoPrompt:'A calm shot'}]})});const {job}=await start.json();assert.equal(start.status,202);
 let steps=0;while(messages.length){await handler.processStudioJob(messages.shift().m);assert.ok(++steps<15);}
 const result=(await(await request('/api/studio-jobs/'+job.id,alice)).json()).job;assert.equal(result.status,'completed',JSON.stringify(result));
 assert.equal(external.filter(r=>r.url.startsWith('https://api.paxsenix.org/ai-video/')).length,1);assert.equal(external.filter(r=>r.url==='https://api.paxsenix.org/task/original-omni').length,1);
});
test('cloud queue trigger and studio UI cannot depend on browser orchestration',async()=>{
 const config=JSON.parse(await fs.readFile(path.join(__dirname,'../vercel.json'),'utf8'));assert.equal(config.functions['api/studio-worker.js'].experimentalTriggers[0].topic,'studio-generation');
 const ui=await fs.readFile(path.join(__dirname,'../web/public/flashloop-studio.html'),'utf8');const makeVideo=ui.slice(ui.indexOf("$('btnMakeVideo').onclick"));assert.match(makeVideo,/queueStudioJob/);assert.match(ui,/\/api\/studio-jobs/);assert.doesNotMatch(makeVideo,/\/api\/flashloop\/(generate-video|combine|generate-i2i)/);assert.match(ui,/restoreStudioJobs\(\)/);
});
test('completed video survives clip hosting failure using its original provider URL without a paid replay',async()=>{
 const offset=external.length;
 const start=await request('/api/studio-jobs',alice,{method:'POST',body:JSON.stringify({kind:'storyboard',mode:'videos',requestKey:'clip-host-fallback-1234',videoModel:'omni-flash',narrationMode:'prompt',framesData:[{frame:1,animation_prompt:'A quiet lake',generated_image_url:'https://fixture.test/image.png'}]})});
 assert.equal(start.status,202);const {job}=await start.json();
 rejectClipHosting=true;
 try{let steps=0;while(messages.length){await handler.processStudioJob(messages.shift().m);assert.ok(++steps<10);}}
 finally{rejectClipHosting=false;}
 const saved=await handler.__internal.studioJobs.get(alice.user,job.id);
 assert.equal(saved.status,'completed',JSON.stringify(saved));assert.equal(saved.scenes[0].clip_url,'https://fixture.test/video.mp4');
 assert.equal(external.slice(offset).filter(r=>r.url.startsWith('https://api.paxsenix.org/ai-video/')).length,1);
});
test('Giz Storyboard automatically supplies character references and retains completed clip when rehosting fails',async()=>{
 const offset=external.length;
 const start=await request('/api/studio-jobs',alice,{method:'POST',body:JSON.stringify({kind:'storyboard',mode:'videos',requestKey:'giz-auto-ref-fallback-1234',videoModel:'giz:minimax-h3-turbo',style:'cinematic',consistency:true,narrationMode:'prompt',characters:[{id:'A',reference_style:'cinematic',reference_image_url:'https://fixture.test/character.png'}],framesData:[{frame:1,characters_present:['A'],animation_prompt:'A walks',generated_image_url:'https://fixture.test/image.png'}]})});
 assert.equal(start.status,202);const {job}=await start.json();rejectClipHosting=true;
 try{let steps=0;while(messages.length){await handler.processStudioJob(messages.shift().m);assert.ok(++steps<10);}}finally{rejectClipHosting=false;}
 const saved=await handler.__internal.studioJobs.get(alice.user,job.id);assert.equal(saved.status,'completed',JSON.stringify(saved));
 assert.equal(saved.scenes[0].clip_url,'https://fixture.test/video.mp4');
 const submits=external.slice(offset).filter(r=>r.url==='https://www.giz.ai/api/tools/model.run');assert.equal(submits.length,1);
 const input=JSON.parse(submits[0].body).input;assert.equal(input.image,'https://fixture.test/image.png');assert.deepEqual(input.subjectReferenceImages,['https://fixture.test/character.png']);
});
test('film preparation and assembly survive both public clip hosts failing',async()=>{
 const offset=external.length;
 const job=await handler.__internal.studioJobs.start(alice.user,{kind:'storyboard',mode:'combine',requestKey:'private-prepare-outage-12345',title:'Private prepared film',narrationMode:'prompt',framesData:[{frame:1,duration_sec:1,clip_url:'https://fixture.test/video.mp4'}]});
 rejectClipHosting=true;
 try{let steps=0;while(messages.length){await handler.processStudioJob(messages.shift().m);assert.ok(++steps<10);}}finally{rejectClipHosting=false;}
 const saved=await handler.__internal.studioJobs.get(alice.user,job.id);assert.equal(saved.status,'completed',JSON.stringify(saved));assert.match(saved.result.url,/^\/api\/vault\//);
 assert.equal(external.slice(offset).filter(r=>r.url.includes('/model.run')||r.url.includes('/ai-video/')).length,0,'No paid work submitted');
 const dirs=await fs.readdir(path.join(root,'studio-media'));assert.equal(dirs.length,1);
 const ownerDir=path.join(root,'studio-media',dirs[0]);assert.deepEqual(await fs.readdir(path.join(ownerDir,job.id)),[],'Prepared clips deleted after final film is saved');
});
test('Storyboard restores a missing cut frame from a saved clip before submitting the next Giz scene',async()=>{
 const offset=external.length;
 const job=await handler.__internal.studioJobs.start(alice.user,{kind:'storyboard',mode:'videos',requestKey:'recover-cut-frame-12345',videoModel:'giz:minimax-h3-turbo',narrationMode:'prompt',chainContinuity:true,frames:[2],framesData:[{frame:1,clip_url:'https://fixture.test/video.mp4'},{frame:2,animation_prompt:'Continue walking',generated_image_url:'https://fixture.test/image.png'}]});
 let steps=0;while(messages.length){await handler.processStudioJob(messages.shift().m);assert.ok(++steps<10);}
 const saved=await handler.__internal.studioJobs.get(alice.user,job.id);assert.equal(saved.status,'completed',JSON.stringify(saved));
 const calls=external.slice(offset),submits=calls.filter(r=>r.url==='https://www.giz.ai/api/tools/model.run');assert.equal(submits.length,1);
 const input=JSON.parse(submits[0].body).input;
 assert.equal(input.image,saved.scenes[0].chain_image_url);assert.match(input.image,/^https:\/\/fixture.test\/hosted\//);assert.notEqual(input.image,'https://fixture.test/image.png');
});

test('Trey6 H3 sends a prepared JPEG and preserves a 15-second Storyboard setting',async t=>{
 const old=process.env.TREY6_API_KEY;process.env.TREY6_API_KEY='fixture-key';t.after(()=>{if(old===undefined)delete process.env.TREY6_API_KEY;else process.env.TREY6_API_KEY=old;});
 const offset=external.length, jobs=handler.__internal.studioJobs;
 const image='https://fixture.test/trey6-opening.png';
 hosted.set(image,execFileSync(require('ffmpeg-static'),['-v','error','-i',path.join(root,'fixture.mp4'),'-frames:v','1','-c:v','png','-f','image2pipe','pipe:1']));
 const job=await jobs.start(alice.user,{kind:'storyboard',mode:'videos',requestKey:'trey6-h3-jpeg-12345',videoModel:'trey6:minimax-h3',clipDuration:15,resolution:'768P',ratio:'9:16',framesData:[{frame:1,animation_prompt:'Camera moves',generated_image_url:image}]});
 let steps=0;while(messages.length){await handler.processStudioJob(messages.shift().m);assert.ok(++steps<10);}
 const saved=await jobs.get(alice.user,job.id);assert.equal(saved.status,'completed',JSON.stringify(saved));assert.equal(saved.board.frames[0].duration_sec,15);
 const calls=external.slice(offset).filter(r=>r.url==='https://api.trey6.dev/v1/submit');assert.equal(calls.length,1);
 const input=JSON.parse(calls[0].body);assert.equal(input.duration,15);assert.equal(input.resolution,'768P');assert.equal(input.aspect_ratio,'9:16');
 assert.match(input.start_frame,/\/image\.jpg$/);assert.equal(hosted.get(input.start_frame)?.subarray(0,2).toString('hex'),'ffd8');
 const decoded=require('node:child_process').spawnSync(require('ffmpeg-static'),['-i','pipe:0','-f','null','-'],{input:hosted.get(input.start_frame),encoding:'utf8'});
 assert.equal(decoded.status,0);assert.match(decoded.stderr,/1080x1920/);
});

test('Trey6 H3 submits the verified saved cut frame when both JPEG hosts fail',async t=>{
 const old=process.env.TREY6_API_KEY;process.env.TREY6_API_KEY='fixture-key';t.after(()=>{if(old===undefined)delete process.env.TREY6_API_KEY;else process.env.TREY6_API_KEY=old;});
 const cut='https://fixture.test/saved-cut.png';
 hosted.set(cut,execFileSync(require('ffmpeg-static'),['-v','error','-i',path.join(root,'fixture.mp4'),'-vf','scale=512:288,setsar=1','-frames:v','1','-c:v','png','-f','image2pipe','pipe:1']));
 const offset=external.length,jobs=handler.__internal.studioJobs;
 const job=await jobs.start(alice.user,{kind:'storyboard',mode:'videos',requestKey:'trey6-h3-host-outage-123',videoModel:'trey6:minimax-h3',chainContinuity:true,frames:[2],framesData:[{frame:1,clip_url:'https://fixture.test/video.mp4',chain_image_url:cut},{frame:2,animation_prompt:'Continue moving',generated_image_url:'https://fixture.test/image.png'}]});
 rejectImageHosting=true;
 try{let steps=0;while(messages.length){await handler.processStudioJob(messages.shift().m);assert.ok(++steps<10);}}finally{rejectImageHosting=false;}
 const saved=await jobs.get(alice.user,job.id);assert.equal(saved.status,'completed',JSON.stringify(saved));
 const submits=external.slice(offset).filter(r=>r.url==='https://api.trey6.dev/v1/submit');assert.equal(submits.length,1);assert.equal(JSON.parse(submits[0].body).start_frame,cut);
 const before=external.length;
 const mismatch=await jobs.start(alice.user,{kind:'storyboard',mode:'videos',requestKey:'trey6-h3-host-ratio-123',videoModel:'trey6:minimax-h3',ratio:'9:16',framesData:[{frame:1,animation_prompt:'Move',generated_image_url:cut}]});
 rejectImageHosting=true;
 try{while(messages.length)await handler.processStudioJob(messages.shift().m);}finally{rejectImageHosting=false;}
 const failed=await jobs.get(alice.user,mismatch.id);assert.equal(failed.status,'failed');assert.match(failed.error,/does not match the selected ratio/);
 assert.ok(!external.slice(before).some(r=>r.url==='https://api.trey6.dev/v1/submit'));
});

test('Flama renders through saved Storyboard, Flashloop and SJinn jobs without resubmitting on a transient poll error',async()=>{
 const models=await(await request('/api/models')).json();assert.ok(models.video.some(m=>m.id===flamaModel));
 const imageUrl='https://fixture.test/image.png';
 for(const source of ['storyboard','flashloop','sjinn']){
  const offset=external.length;
  const options={source,requestKey:'offline-flama-'+source,ratio:'9:16',resolution:'1080P',title:'Flama fixture',duration:15};
  const payload=source==='storyboard'?{...options,kind:'storyboard',mode:'videos',videoModel:flamaModel,framesData:[{frame:1,duration_sec:15,animation_prompt:'Paper boat',generated_image_url:imageUrl}]}:{...options,kind:'film',model:flamaModel,scenes:[{imageUrl,videoPrompt:'Paper boat'}]};
  const response=await request('/api/studio-jobs',alice,{method:'POST',body:JSON.stringify(payload)});assert.equal(response.status,202);
  const {job}=await response.json();
  let steps=0;while(messages.length){await handler.processStudioJob(messages.shift().m);assert.ok(++steps<10);}
  const saved=await handler.__internal.studioJobs.get(alice.user,job.id);assert.equal(saved.status,'completed',JSON.stringify(saved));
  assert.match(saved.scenes[0].clip_url,/^https:\/\/fixture.test\/hosted\//);
  assert.match(saved.scenes[0].chain_image_url,/^https:\/\/fixture.test\/hosted\//);
  const calls=external.slice(offset),post=calls.filter(r=>r.url===flamaEndpoint);
  assert.equal(post.length,1);assert.equal(calls.filter(r=>r.url===`${flamaEndpoint}/v1_${flamaSubmits}`).length,2);
  assert.ok(!calls.some(r=>r.url.includes('/ai-video/')||r.url.includes('novita.test')));
  const sent=JSON.parse(post[0].body);assert.equal(sent.model,'gemini-omni-1.2-flash');
  assert.deepEqual(sent.response_format,{type:'video',aspect_ratio:'9:16',resolution:'1080p',duration:'15s'});
  assert.deepEqual(sent.input[0],{type:'image',mime_type:'image/png',data:png.toString('base64')});
  assert.match(sent.input[1].text,/starting frame.*Paper boat/s);
 }
});

test('Flama Nano Banana 2.1 renders Storyboard portraits and anchored scenes plus Flashloop and SJinn images',async()=>{
 const models=await(await request('/api/models')).json();assert.ok(models.image.includes(flamaImageModel));
 const studio=handler.__internal.studioJobs;
 const board={kind:'storyboard',imageModel:flamaImageModel,style:'cinematic',characters:[{id:'Pup',reference_prompt:'A puppy portrait'}],framesData:[{frame:1,duration_sec:3,image_prompt:'A puppy in a studio',characters_present:['Pup']}]};
 const offset=external.length;
 async function finish(input){
  const job=await studio.start(alice.user,input);
  let steps=0;while(messages.length){await handler.processStudioJob(messages.shift().m);assert.ok(++steps<8);}
  return studio.get(alice.user,job.id);
 }
 const portrait=await finish({...board,mode:'references',requestKey:'flama-nano-portrait'});
 assert.equal(portrait.status,'completed',JSON.stringify(portrait));
 const ref=portrait.board.characters[0];assert.match(ref.reference_image_url,/^https:\/\/fixture.test\/hosted\//);
 const shot=await finish({...board,mode:'images',ratio:'9:16',characters:[ref],requestKey:'flama-nano-storyboard'});
 assert.equal(shot.status,'completed',JSON.stringify(shot));
 assert.match(shot.board.frames[0].generated_image_url,/^https:\/\/fixture.test\/hosted\//);
 for(const source of ['flashloop','sjinn']){
  const image=await finish({kind:'image',source,imageModel:flamaImageModel,ratio:'1:1',scenes:[{imagePrompt:'A paper boat hosted-result'}],requestKey:'flama-nano-'+source});
  assert.equal(image.status,'completed',JSON.stringify(image));assert.match(image.result.imageUrl,/^https:\/\/fixture.test\/hosted\//);
 }
 const failure=await finish({...board,mode:'images',framesData:[{...board.framesData[0],image_prompt:'reject-flama'}],requestKey:'flama-nano-failure'});
 assert.equal(failure.status,'failed');assert.match(failure.error,/Flama image request failed \(HTTP 503\)/);
 const calls=external.slice(offset);
 assert.ok(!calls.some(call=>call.url.includes('/ai-image/')||call.url.includes('/ai-img2img/')));
 const sent=calls.filter(call=>call.url===flamaEndpoint).map(call=>JSON.parse(call.body));
 assert.equal(sent.length,5,'one submit per image, including the failed attempt');
 assert.ok(sent.every(body=>body.model==='gemini-nano-banana-2.1'));
 assert.deepEqual(sent[0].response_format,{type:'image',aspect_ratio:'1:1'});assert.equal(typeof sent[0].input,'string');
 assert.deepEqual(sent[1].response_format,{type:'image',aspect_ratio:'9:16'});
 assert.deepEqual(sent[1].input[0],{type:'image',mime_type:'image/png',data:png.toString('base64')});
 assert.match(sent[1].input[1].text,/same faces/i);
});

test('Media.io MiniMax H3 uploads starting images in all three studios and polls the same task',async()=>{
 const models=await(await request('/api/models')).json();assert.ok(models.video.some(m=>m.id===mediaioModel));
 const missingImage=await request('/api/studio-jobs',alice,{method:'POST',body:JSON.stringify({kind:'storyboard',mode:'videos',videoModel:mediaioModel,requestKey:'offline-mediaio-missing-image',framesData:[{frame:1,animation_prompt:'A candle flame flickers'}]})});
 assert.equal(missingImage.status,400);assert.match((await missingImage.json()).error,/Generate the scene images/);
 for(const source of ['storyboard','flashloop','sjinn','failure']){
  const offset=external.length;
  const options={source,requestKey:'offline-mediaio-'+source,ratio:'9:16',resolution:'1080P',title:'MiniMax candle',duration:25};
  const imageUrl='https://fixture.test/image.png';
  const payload=source==='storyboard'?{...options,kind:'storyboard',mode:'videos',videoModel:mediaioModel,framesData:[{frame:1,duration_sec:25,animation_prompt:'A candle flame flickers',generated_image_url:imageUrl}]}:{...options,kind:'film',model:mediaioModel,scenes:[{videoPrompt:'A candle flame flickers',imageUrl}]};
  const response=await request('/api/studio-jobs',alice,{method:'POST',body:JSON.stringify(payload)});assert.equal(response.status,202);
  const {job}=await response.json();
  let steps=0;while(messages.length){await handler.processStudioJob(messages.shift().m);assert.ok(++steps<12);}
  const saved=await handler.__internal.studioJobs.get(alice.user,job.id);
  assert.equal(saved.status,source==='failure'?'failed':'completed',JSON.stringify(saved));
  if(source==='failure')assert.match(saved.error,/did not complete/);
  else {
   assert.match(saved.scenes[0].clip_url,/^https:\/\/fixture.test\/hosted\//);
   assert.match(saved.scenes[0].chain_image_url,/^https:\/\/fixture.test\/hosted\//);
   if(source==='storyboard')assert.equal(saved.board.frames[0].duration_sec,15);
   else assert.equal(saved.script.sceneLength,15);
  }
  const calls=external.slice(offset),post=calls.filter(r=>r.url===mediaioBase+'/v1/mcp/ai/create');
  assert.equal(post.length,1);assert.ok(!calls.some(r=>r.url.includes('/ai-video/')||r.url.includes('/images/generations')));
  const submitted=JSON.parse(post[0].body);
  assert.equal(submitted.uni_fun_code,'image2video_minimax_h3_switch');
  assert.match(submitted.data.prompt,/candle flame flickers/);
  assert.deepEqual({...submitted.data,prompt:''},{duration:'15',pe_scene:'mi_interesting_i2v',prompt:'',init_image:mediaioFileId,resolution:'768p',unlimit:true});
  assert.equal(calls.filter(r=>r.url===uploadUrl).length,source==='flashloop'?0:1);
  const polls=calls.filter(r=>r.url===mediaioBase+'/v1/ai/result/batch');
  assert.equal(polls.length,3);assert.ok(polls.every(r=>JSON.parse(r.body).task_ids[0]==='video_'+mediaioSubmits));
 }
});

test('Storyboard cloud film survives browser disconnect, locks animatic medium and prepares clips in separate steps',async()=>{
 const start=await request('/api/studio-jobs',alice,{method:'POST',body:JSON.stringify({kind:'storyboard',requestKey:'story-cloud-key-123456',script:'Krishna protects the village.',title:'Govardhan cloud film',imageModel:'aqua:qwen-image-3.0-pro',videoModel:'grok-video',style:'animatic',ratio:'4:3',narrationMode:'prompt',consistency:true,characters:[{id:'A',name:'Krishna',description:'A blue child with yellow dhoti',reference_prompt:'A photorealistic anime portrait of Krishna in yellow dhoti'}],framesData:[1,2].map(frame=>({frame,duration_sec:1,image_prompt:'Photorealistic anime Krishna in yellow dhoti beside a hill',animation_prompt:'Realistic live-action Krishna lifts the hill',characters_present:['A'],narration:'Krishna protects the village.'}))})});
 assert.equal(start.status,202);const id=(await start.json()).job.id;const offset=external.length;
 await new Promise(r=>server.close(r));let steps=0,prepared=0;
 while(messages.length){await handler.processStudioJob(messages.shift().m);const saved=await handler.__internal.studioJobs.get(alice.user,id);if(saved.phase==='normalize')prepared++;assert.ok(++steps<20,JSON.stringify(saved));}
 assert.equal(prepared,2,'each scene gets its own normalization delivery');
 await listen();const final=(await(await request('/api/studio-jobs/'+id,alice)).json()).job;
 assert.equal(final.status,'completed',JSON.stringify(final));assert.equal(final.percent,100);assert.match(final.result.url,/^\/api\/vault\//);assert.equal(final.board.frames.length,2);
 const calls=external.slice(offset);const imageCalls=calls.filter(r=>r.url==='https://api.aquadevs.com/v1/images/generations');assert.equal(imageCalls.length,3,'one reference and two images');
 for(const call of imageCalls){const prompt=JSON.parse(call.body).prompt;assert.match(prompt,/Animatic ONLY/);assert.doesNotMatch(prompt,/photorealistic|live-action|anime portrait/i);assert.match(prompt,/Krishna/);}
 const videos=calls.filter(r=>r.url.includes('/ai-video/'));assert.equal(videos.length,2);for(const c of videos){assert.match(c.url,/\/grok-video\?/);assert.match(new URL(c.url).searchParams.get('prompt'),/Animatic ONLY/);}
 const tasks=(await(await request('/api/tasks',alice)).json()).tasks;const task=tasks.find(t=>t.id==='cloud_'+id);assert.equal(task.background,true);assert.equal(task.openUrl,'/storyboard?job='+id);
 const vault=await(await request('/api/vault',alice)).json();assert.ok(vault.vault.some(e=>e.source==='storyboard'));
});

test('recovering Storyboard Combine fits saved narration without extending the scene or losing its audio',async()=>{
 const ffmpeg=require('ffmpeg-static'),voicePath=path.join(root,'long-narration.mp3');execFileSync(ffmpeg,['-y','-f','lavfi','-i','sine=frequency=440:duration=1.2','-c:a','libmp3lame',voicePath],{stdio:'ignore'});hosted.set('https://fixture.test/long-voice.mp3',await fs.readFile(voicePath));
 const job=await handler.__internal.studioJobs.start(alice.user,{kind:'storyboard',mode:'combine',requestKey:'story-combine-tts-12345',title:'Saved narration recovery',style:'anime',ratio:'4:3',narrationMode:'tts',narrationUrl:'https://fixture.test/long-voice.mp3',framesData:[{frame:1,duration_sec:1,clip_url:'https://fixture.test/video.mp4',narration:'Already recorded'}]});
 let rounds=0;while(messages.length){await handler.processStudioJob(messages.shift().m);assert.ok(++rounds<5);}
 const saved=await handler.__internal.studioJobs.get(alice.user,job.id);assert.equal(saved.status,'completed',JSON.stringify(saved));const result=await request(saved.result.url,alice);assert.equal(result.status,200);const final=path.join(root,'duration-proof.mp4');await fs.writeFile(final,Buffer.from(await result.arrayBuffer()));
 const probe=require('node:child_process').spawnSync(ffmpeg,['-i',final,'-f','null','-'],{encoding:'utf8'});assert.equal(probe.status,0);assert.match(probe.stderr,/Audio: aac/);assert.match(probe.stderr,/1024x768/);const duration=/Duration: (\d+):(\d+):([\d.]+)/.exec(probe.stderr);assert.ok(duration);const seconds=Number(duration[1])*3600+Number(duration[2])*60+Number(duration[3]);assert.ok(seconds<0.8,'the 0.4s clip was not stretched to the 1.2s narration: '+seconds);
});

test('Storyboard character portraits and scene images route cleanly through Giz MiniMax H3-Image',async()=>{
 const offset=external.length;
 const refs=await request('/api/studio-jobs',alice,{method:'POST',body:JSON.stringify({kind:'storyboard',mode:'references',requestKey:'giz-h3-img-refs-12345',imageModel:'giz:h3-image',style:'cinematic',ratio:'9:16',characters:[{id:'A',reference_prompt:'Hero portrait'}],framesData:[{frame:1,image_prompt:'Hero stands in rain',characters_present:['A']}]})});
 assert.equal(refs.status,202);const refJobId=(await refs.json()).job.id;
 let steps=0;while(messages.length){await handler.processStudioJob(messages.shift().m);assert.ok(++steps<15);}
 const afterRefs=await handler.__internal.studioJobs.get(alice.user,refJobId);
 assert.equal(afterRefs.status,'completed',JSON.stringify(afterRefs));
 const refCharUrl=afterRefs.board.characters[0].reference_image_url;assert.ok(refCharUrl);
 const imgs=await request('/api/studio-jobs',alice,{method:'POST',body:JSON.stringify({kind:'storyboard',mode:'images',requestKey:'giz-h3-img-scene-1234',imageModel:'giz:h3-image',style:'cinematic',ratio:'9:16',consistency:true,characters:afterRefs.board.characters,framesData:afterRefs.board.frames,giz:{'giz:h3-image':{resolution:4}}})});
 assert.equal(imgs.status,202);const imgJobId=(await imgs.json()).job.id;
 steps=0;while(messages.length){await handler.processStudioJob(messages.shift().m);assert.ok(++steps<15);}
 const afterImgs=await handler.__internal.studioJobs.get(alice.user,imgJobId);
 assert.equal(afterImgs.status,'completed',JSON.stringify(afterImgs));
 const submits=external.slice(offset).filter(r=>r.url==='https://www.giz.ai/api/tools/model.run').map(r=>JSON.parse(r.body));
 assert.equal(submits.length,2);
 assert.equal(submits[0].model,'h3-image');assert.equal(submits[0].input.aspect,'1:1');assert.equal(submits[0].input.size,undefined);
 assert.equal(submits[1].model,'h3-image');assert.equal(submits[1].input.aspect,'9:16');assert.equal(submits[1].input.resolution,4);assert.deepEqual(submits[1].input.referenceImages,[refCharUrl]);
});

test('Trey6 refunded 9403 failure refines the prompt and completes Storyboard and SJinn films without losing earlier scenes',async t=>{
 const old=process.env.TREY6_API_KEY;process.env.TREY6_API_KEY='fixture-key';
 t.after(()=>{trey6Handler=null;if(old===undefined)delete process.env.TREY6_API_KEY;else process.env.TREY6_API_KEY=old;});
 const img='https://fixture.test/trey6-9403.png';
 hosted.set(img,execFileSync(require('ffmpeg-static'),['-v','error','-i',path.join(root,'fixture.mp4'),'-frames:v','1','-c:v','png','-f','image2pipe','pipe:1']));
 for(const kind of ['storyboard','sjinn']){
  const submitted=[];let seq=0;
  trey6Handler=(op,payload)=>{
   if(op==='submit'){submitted.push(payload);return Response.json({taskId:'t9403_'+(++seq)});}
   if(payload==='t9403_2')return Response.json({status:'failed',error:'Generation failed: System error (code 9403)',refunded:true});
   return Response.json({status:'succeeded',url:'https://fixture.test/video.mp4'});
  };
  const payload=kind==='storyboard'
   ? {kind:'storyboard',mode:'videos',requestKey:'trey6-9403-sb-123456',videoModel:'trey6:minimax-h3',clipDuration:15,resolution:'2K',ratio:'9:16',chainContinuity:true,framesData:[{frame:1,duration_sec:15,animation_prompt:'Hero walks down a sunlit alley',generated_image_url:img},{frame:2,duration_sec:15,animation_prompt:'Hero fights through the crowd and grabs the artifact',generated_image_url:img}]}
   : {kind:'film',source:'sjinn',requestKey:'trey6-9403-sj-123456',model:'trey6:minimax-h3',duration:15,resolution:'2K',ratio:'9:16',chained:true,scenes:[{imageUrl:img,videoPrompt:'Hero walks down a sunlit alley'},{imageUrl:img,videoPrompt:'Hero fights through the crowd and grabs the artifact'}]};
  const start=await request('/api/studio-jobs',alice,{method:'POST',body:JSON.stringify(payload)});assert.equal(start.status,202);
  const {job}=await start.json();
  let steps=0;while(messages.length){await handler.processStudioJob(messages.shift().m);assert.ok(++steps<20);}
  const saved=await handler.__internal.studioJobs.get(alice.user,job.id);
  assert.equal(saved.status,'completed',JSON.stringify(saved));
  assert.equal(submitted.length,3,'scene 1 once + scene 2 failed once + scene 2 refined retry');
  assert.match(submitted[1].prompt,/Hero fights through the crowd and grabs the artifact/);
  assert.notEqual(submitted[2].prompt,submitted[1].prompt);
  assert.doesNotMatch(submitted[2].prompt,/\bfights\b|\bgrabs\b/i);
  assert.deepEqual(hosted.get(submitted[2].start_frame),hosted.get(submitted[1].start_frame));
  assert.equal(submitted[2].duration,15);assert.equal(submitted[2].resolution,'2K');assert.equal(submitted[2].aspect_ratio,'9:16');
 }
 // Non-refunded 9403 must stop without submitting a second paid job.
 const blocked=[];
 trey6Handler=(op)=>{if(op==='submit'){blocked.push(1);return Response.json({taskId:'t9403_nr'});}return Response.json({status:'failed',error:'Generation failed: System error (code 9403)',refunded:false});};
 const failRes=await request('/api/studio-jobs',alice,{method:'POST',body:JSON.stringify({kind:'film',source:'flashloop',requestKey:'trey6-9403-nr-123456',model:'trey6:minimax-h3',duration:15,resolution:'2K',ratio:'9:16',scenes:[{imageUrl:img,videoPrompt:'Hero walks calmly'}]})});
 assert.equal(failRes.status,202);const failJob=(await failRes.json()).job;
 let steps=0;while(messages.length){await handler.processStudioJob(messages.shift().m);assert.ok(++steps<10);}
 const failedSaved=await handler.__internal.studioJobs.get(alice.user,failJob.id);
 assert.equal(failedSaved.status,'failed');assert.equal(blocked.length,1);assert.match(failedSaved.error,/No retry was submitted/);
});
