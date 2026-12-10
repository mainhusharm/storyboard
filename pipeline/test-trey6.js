'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const trey6=require('../web/trey6');
const storyboard=require('../web/storyboard-jobs');
const {validateInput}=require('../web/studio-jobs');

test('Trey6 exposes media only and never submits 480p',()=>{
 const image='trey6:nano-banana-pro';
 assert.equal(trey6.models.filter(m=>m.kind==='image').length,8);
 const videos=trey6.models.filter(m=>m.kind==='video');assert.equal(videos.length,10);
 for(const m of videos){assert.equal(m.resolutions.some(r=>/480/i.test(r)),false);assert.ok(m.resolutions.includes(trey6.shape(m.id,{prompt:'Scene',resolution:'480p'}).resolution));}
 assert.deepEqual(trey6.shape(image,{prompt:'Person',ratio:'1:1',references:['https://fixture.test/person.png']}),{model:'nano-banana-pro',prompt:'Person',aspect_ratio:'1:1',resolution:'1K',image_urls:['https://fixture.test/person.png']});
 assert.throws(()=>trey6.shape('trey6:gptimg2',{prompt:'Person',references:['https://fixture.test/person.png']}),/cannot use a reference photo/);
 assert.deepEqual(trey6.shape('trey6:minimax-h3',{prompt:'Walk',duration:15,ratio:'9:16',image:'https://fixture.test/image.png',chainAnchor:'https://fixture.test/end.png',resolution:'2K'}),{model:'minimax-h3',prompt:'Walk',aspect_ratio:'9:16',resolution:'2K',duration:15,start_frame:'https://fixture.test/end.png'});
 for(const seconds of [25,30])assert.equal(trey6.shape('trey6:seedance-2.5',{prompt:'Walk',duration:seconds}).duration,seconds);
 assert.deepEqual(trey6.shape('trey6:magi-2',{prompt:'Dance',duration:30,ratio:'9:16',resolution:'720p',references:['https://fixture.test/ref.png']}),{model:'magi-2',prompt:'Dance',aspect_ratio:'9:16',resolution:'1080p',duration:30,image_urls:['https://fixture.test/ref.png']});
 assert.deepEqual(trey6.shape('trey6:happywan',{prompt:'Run',duration:41,ratio:'4:3',resolution:'1080p',image:'https://fixture.test/scene.png'}),{model:'happywan',prompt:'Run',aspect_ratio:'4:3',resolution:'1080p',duration:41,image_urls:['https://fixture.test/scene.png']});
 assert.equal(trey6.meta('trey6:happywan').promptLimit,9999);
});

test('Trey6 submits once, polls the same task, and does not expose credentials',async()=>{
 const calls=[];
 const provider=trey6.createTrey6({getKey:()=> 'mock-key',fetchImpl:async(url,options)=>{
  calls.push({url,method:options.method});assert.equal(options.headers.Authorization,'Bearer mock-key');
  if(calls.length===1)return Response.json({taskId:'original-123'});
  if(calls.length===2)throw Error('connection lost');
  return Response.json({status:'succeeded',url:'https://fixture.test/clip.mp4'});
 }});
 const id=await provider.submit('trey6:seedance-2.5',{prompt:'A forest'});
 assert.deepEqual(await provider.poll(id),{pending:true});assert.equal((await provider.poll(id)).url,'https://fixture.test/clip.mp4');
 assert.deepEqual(calls.map(c=>c.method),['POST','GET','GET']);assert.equal(calls[1].url,calls[2].url);
 await assert.rejects(provider.poll('trey6:task:../models'),/Invalid/);
});

test('Trey6 9302 is a terminal poll result and reports a refund only when confirmed',async()=>{
 let refunded=true;
 const provider=trey6.createTrey6({getKey:()=> 'mock-key',fetchImpl:async(url,options)=>{
  assert.equal(options.method,'GET');
  return Response.json({status:'failed',error:'System error (code 9302)',refunded});
 }});
 const result=await provider.poll('trey6:task:original-123');
 assert.equal(result.failed,true);assert.equal(result.refunded,true);assert.equal(result.providerError,'System error (code 9302)');assert.match(result.error,/9302.*refunded/);
 refunded=false;
 const unconfirmed=await provider.poll('trey6:task:original-123');
 assert.equal(unconfirmed.failed,true);assert.equal(unconfirmed.refunded,false);assert.doesNotMatch(unconfirmed.error,/refunded/);
});

test('saved Storyboard and Flashloop/SJinn jobs preserve selected Trey6 models and valid settings',async()=>{
 const videoModel='trey6:seedance-2.5',imageModel='trey6:nano-banana-2';
 const input=storyboard.validate({videoModel,imageModel,mode:'videos',clipDuration:25,resolution:'480P',framesData:[{frame:1,animation_prompt:'Move',generated_image_url:'https://fixture.test/scene.png'}]});
 assert.equal(input.clipDuration,25);assert.equal(input.framesData[0].duration_sec,25);assert.equal(input.resolution,'720p');
 const magi=storyboard.validate({videoModel:'trey6:magi-2',mode:'videos',clipDuration:30,resolution:'720P',framesData:[{frame:1,animation_prompt:'Move',generated_image_url:'https://fixture.test/scene.png'}]});
 assert.equal(magi.clipDuration,30);assert.equal(magi.framesData[0].duration_sec,30);assert.equal(magi.resolution,'1080p');
 const happywan=storyboard.validate({videoModel:'trey6:happywan',mode:'videos',clipDuration:41,resolution:'1080P',framesData:[{frame:1,animation_prompt:'Move',generated_image_url:'https://fixture.test/scene.png'}]});
 assert.equal(happywan.clipDuration,41);assert.equal(happywan.framesData[0].duration_sec,41);assert.equal(happywan.resolution,'1080p');
 for(const source of ['flashloop','sjinn']){
  const job=validateInput({kind:'film',source,model:videoModel,imageModel,scenes:[{imagePrompt:'Still',videoPrompt:'Move'}],duration:25,resolution:'1080P'});
  assert.equal(job.duration,25);assert.equal(job.resolution,'1080p');assert.equal(job.model,videoModel);
  const hw=validateInput({kind:'film',source,model:'trey6:happywan',imageModel,scenes:[{imagePrompt:'Still',videoPrompt:'Move'}],duration:41,resolution:'1080P'});
  assert.equal(hw.duration,41);assert.equal(hw.resolution,'1080p');
 }
 const board=storyboard.validate({mode:'images',imageModel,framesData:[{frame:1,image_prompt:'Still'}]});
 const job={input:board};storyboard.initialize(job);
 const op=storyboard.next(job);assert.equal(op.kind,'frame-image');
 const result=await storyboard.execute(job,op,async(j,route,body)=>{assert.equal(route,'/api/trey6/image');assert.equal(body.model,imageModel);return {pending:true,task:'trey6:task:img'};});
 storyboard.apply(job,op,result);assert.equal(storyboard.next(job).kind,'frame-image-poll');
});

test('Storyboard retries only missing Trey6 clips and reuses the saved scene and chain images',async()=>{
 const image='https://fixture.test/scene.png',chain='https://fixture.test/chain.png';
 const input=storyboard.validate({mode:'videos',videoModel:'trey6:minimax-h3',frames:[2],framesData:[{frame:1,clip_url:'https://fixture.test/finished.mp4',chain_image_url:chain},{frame:2,animation_prompt:'Move',generated_image_url:image}]});
 const job={input};storyboard.initialize(job);
 const op=storyboard.next(job);assert.equal(op.kind,'video');assert.equal(op.i,1);
 await storyboard.execute(job,op,async(j,route,body)=>{assert.match(route,/generate-video$/);assert.equal(body.imageUrl,'');assert.equal(body.chainAnchor,chain);assert.equal(body.requiresChain,true);return {};});
 assert.equal(job.scenes[0].clip,'https://fixture.test/finished.mp4');
});
