'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const giz=require('../web/giz');
const image='giz:krea-2',video='giz:minimax-h3-turbo',speech='giz:omnivoice',music='giz:acestep';
function fixture(respond){const calls=[];return {calls,provider:giz.createGizProvider({getKey:()=> 'mock-secret',fetchImpl:async(url,options)=>{const call={url,body:JSON.parse(options.body)};calls.push(call);assert.equal(options.headers.Authorization,'Bearer mock-secret');assert.equal(options.redirect,'error');return respond?respond(call,calls.length):Response.json({id:'original-job'},{status:201});}})};}
test('all supported IDs are discoverable and advanced values are validated',()=>{
 assert.deepEqual(giz.models.map(m=>m.id),[video,'giz:ltx2-5-distilled',image,'giz:gpt-image-2-lite','giz:omnivoice','giz:inworld-tts-1-5-mini','giz:xai-tts','giz:tts-1','giz:gateway/heygen:voice@1.0','giz:acestep','giz:stable-audio','giz:minimax-music','giz:gpt-image','giz:gpt-image-2-5-flare','giz:gpt-image-2-5-sunburst','giz:flux3-klein','giz:z-image-turbo','giz:h3-image']);
 assert.deepEqual(giz.options({'giz:tts-1':{}}),{'giz:tts-1':{}});
 assert.throws(()=>giz.options({'giz:tts-1':{voice:'baritone'}}),/Unsupported/);
 assert.throws(()=>giz.shape('giz:tts-1',{}),/text/);
 assert.throws(()=>giz.shape('giz:stable-audio',{}),/prompt/);
 assert.throws(()=>giz.shape('giz:omnivoice',{text:'Hi'},{ref_audio:'https://x/voice.mp3'}),/transcript/);
 assert.throws(()=>giz.shape(image,{prompt:'Scene'},{seed:-1}),/seed/);
 assert.throws(()=>giz.shape(video,{prompt:'Scene'},{frames:120}),/frames/);
 assert.throws(()=>giz.shape(image,{prompt:'Scene'},{apiKey:'secret'}),/Unknown/);
 assert.throws(()=>giz.shape(image,{prompt:'Scene',references:['https://x/1','https://x/2','https://x/3']}),/none were dropped/);
 assert.throws(()=>giz.shape(video,{prompt:'Scene'},{controlVideo:'file:///secret'}),/HTTPS/);
});
test('GPT 2.5 aliases send the verified gpt-image variant without resubmitting',async()=>{
 const {provider,calls}=fixture();
 for(const variant of ['flare','sunburst']){
  await provider.submit('giz:gpt-image-2-5-'+variant,{prompt:'Portrait',references:['https://x/ref.png']});
  const call=calls.at(-1);assert.match(call.url,/model.run$/);assert.equal(call.body.model,'gpt-image');assert.equal(call.body.input.variant,variant);assert.deepEqual(call.body.input.image,['https://x/ref.png']);
 }
});
test('MiniMax H3-Image uses verified aspect, resolution and up to 16 referenceImages on model.run',async()=>{
 const {provider,calls}=fixture();
 const refs=Array.from({length:6},(_,i)=>'https://x/ref-'+i+'.png');
 await provider.submit('giz:h3-image',{prompt:'Group portrait',ratio:'9:16',references:refs},{resolution:4,outputFormat:'png'});
 assert.match(calls[0].url,/model\.run$/);
 assert.deepEqual(calls[0].body,{model:'h3-image',input:{prompt:'Group portrait',aspect:'9:16',resolution:4,outputFormat:'png',referenceImages:refs}});
 assert.deepEqual(giz.shape('giz:h3-image',{prompt:'Portrait',ratio:'1:1'}),{prompt:'Portrait',aspect:'1:1'});
 assert.throws(()=>giz.shape('giz:h3-image',{prompt:'Too many',references:Array.from({length:17},(_,i)=>'https://x/'+i+'.png')}),/up to 16 references/);
});
test('basic image and video use exact generate tool contracts with selected IDs and references',async()=>{
 const {provider,calls}=fixture();
 assert.equal(await provider.submit(image,{prompt:'Keep her face',ratio:'4:3',references:['https://x/ref.png']}),'giz:task:original-job');
 assert.deepEqual(calls[0],{url:'https://www.giz.ai/api/tools/generateImage',body:{model:'krea-2',prompt:'Keep her face',aspectRatio:'4:3',references:['https://x/ref.png']}});
 await provider.submit(video,{prompt:'Walk',ratio:'9:16',duration:8,image:'https://x/chain.png'});
    assert.deepEqual(calls[1],{url:'https://www.giz.ai/api/tools/model.run',body:{model:'minimax-h3-turbo',input:{prompt:'Walk',h3Mode:'fl2va',steps:6,upscale:true,frames:192,resolution:'576x1024',image:'https://x/chain.png',generateImage:false}}});
   await provider.submit('giz:ltx2-5-distilled',{prompt:'Walk',ratio:'9:16',duration:20,image:'https://x/chain.png'});
   assert.deepEqual(calls[2],{url:'https://www.giz.ai/api/tools/model.run',body:{model:'ltx2-5-distilled',input:{prompt:'Walk',workflow:'standard',autoDuration:false,renderMode:'quality',decoder:'fidelity',frames:481,resolution:'448x832',image:'https://x/chain.png',generateImage:false}}});
});
test('model.run keeps exact native fields, variant count, masks, keyframes and ending references',async()=>{
 const {provider,calls}=fixture();const settings={workflow:'inpaint',maskImage:'https://x/mask',referenceImages:['https://x/ref'],size:'2048x2048',seed:0,negativeGuidance:true,negativePrompt:'blur',upscale:false};
 await provider.submit(image,{prompt:'Portrait'},settings);
 assert.deepEqual(calls[0].body,{model:'krea-2',input:{...settings,prompt:'Portrait'}});
 await provider.submit('giz:gpt-image-2-lite',{prompt:'Edit',references:['https://x/person']},{n:5,quality:'low',output_format:'webp'});
 assert.deepEqual(calls[1].body,{model:'gpt-image-2-lite',input:{n:5,quality:'low',output_format:'webp',prompt:'Edit',size:'1536x1024',image:['https://x/person']}});
 const native={workflow:'inpainting',resolution:'1920x1088',frames:241,autoDuration:false,generateImage:true,imageEnd:'https://x/end',injectedFrames:['https://x/key'],injectedFramePositions:'49',video:'https://x/video',controlVideo:'https://x/control',videoMask:'https://x/mask',controlPreset:'DVG',audio:'https://x/audio',audioMode:'soundtrack',renderMode:'quality',decoder:'fidelity',steps:8,seed:-1,negative:'blur',inputVideoStrength:0.8};
  await provider.submit('giz:ltx2-5-distilled',{prompt:'Action',chainAnchor:'https://x/chain'},native);
 assert.deepEqual(calls[2].body,{model:'ltx2-5-distilled',input:{...native,generateImage:false,prompt:'Action',image:'https://x/chain'}});
 assert.ok(calls.every(c=>c.url.endsWith('/model.run')));
});
test('H3 maps 960x1664 output to base portrait, preserves opening media, and migrates retired controls',()=>{
 const media={referenceImages:['https://x/ref'],imageEnd:'https://x/end',injectedFrames:['https://x/key'],generateImage:true,frames:481,steps:6,resolution:'480x832'};
 const input=giz.shape(video,{prompt:'Walk',ratio:'9:16',duration:8,image:'https://x/scene'},media);
 assert.equal(giz.videoDuration(video,8,media),20);
 assert.equal(giz.sceneLengthFor(15,10.1,video),10.1);
 assert.equal(giz.sceneLengthFor(5,20,video),20);
 assert.equal(giz.sceneLengthFor(15,7),8);
 assert.equal(input.resolution,'480x832');assert.equal(input.upscale,true);assert.equal(input.frames,481);assert.equal(input.steps,6);
 assert.equal(input.image,undefined);assert.equal(input.generateImage,true);assert.deepEqual(input.referenceImages,media.referenceImages);
 assert.equal(input.imageEnd,media.imageEnd);assert.deepEqual(input.injectedFrames,media.injectedFrames);
 const explicit=giz.shape(video,{prompt:'Walk',image:'https://x/scene'},{image:'https://x/explicit'});
 assert.equal(explicit.image,'https://x/explicit');
 assert.equal(giz.shape(video,{prompt:'Walk',chainAnchor:'https://x/chain'},media).referenceImages,undefined);
 assert.deepEqual(giz.options({[video]:{frames:737,steps:8,imageCheckpoint:'old'}})[video],{frames:481,steps:6});
});
test('H3 automatically attaches character identity references while retaining scene and chained opening images',()=>{
 const references=['https://x/character.png'];
 const settings={subjectReferenceImages:['https://x/manual.png']};
 const input=giz.shape(video,{prompt:'Walk',image:'https://x/scene.png',references},settings);
 assert.equal(input.image,'https://x/scene.png');
 assert.equal(input.resolution,'1280x736');assert.equal(input.steps,6);assert.equal(input.upscale,true);
 assert.equal(giz.shape(video,{prompt:'Walk',ratio:'1:1'}).resolution,'704x704');
 assert.deepEqual(input.subjectReferenceImages,['https://x/manual.png',...references]);
 const chained=giz.shape(video,{prompt:'Walk',image:'https://x/scene.png',chainAnchor:'https://x/chain.png',references});
 assert.equal(chained.image,'https://x/chain.png');assert.deepEqual(chained.subjectReferenceImages,references);
});
test('LTX provider prompts fit 2000 characters without changing saved scenes or other models',async()=>{
 const id='giz:ltx2-5-distilled',limit=giz.meta(id).input.properties.prompt.maxLength;
 assert.equal(limit,2000);
 assert.equal(giz.shape(id,{prompt:'x'.repeat(2000)}).prompt,'x'.repeat(2000));
 const prompt=['0–5s: '+('The traveller walks forward. '.repeat(50)),'5–10s: '+('They cross the bridge. '.repeat(50)),'10–20s: '+('They arrive at the village. '.repeat(50))].join('\n');
 const params={prompt,duration:20,image:'https://x/first.png'};
 const {provider,calls}=fixture();await provider.submit(id,params);
 const sent=calls[0].body.input;
 assert.ok(sent.prompt.length<=2000);assert.equal(params.prompt,prompt);
 for(const beat of ['0–5s:','5–10s:','10–20s:'])assert.ok(sent.prompt.includes(beat),beat);
 assert.equal(sent.renderMode,'quality');assert.equal(sent.decoder,'fidelity');assert.equal(sent.frames,481);assert.equal(sent.image,params.image);
 assert.equal(giz.shape(video,{prompt}).prompt,prompt,'MiniMax is unchanged');
 assert.throws(()=>giz.validate(id,{prompt:'x'.repeat(2001)}),/Invalid Giz prompt/);
 assert.ok(giz.shape(id,{prompt:'😀'.repeat(1500)}).prompt.length<=2000);
 assert.equal(calls.length,1,'no prompt rewrite or resubmission');
});
test('speech and music jobs always run through model.run with verified model.get input',async()=>{
 const {provider,calls}=fixture();
 assert.equal(await provider.submit(speech,{text:'Hello there',voice:'female',language:'en'}),'giz:task:original-job');
 assert.deepEqual(calls[0],{url:'https://www.giz.ai/api/tools/model.run',body:{model:'omnivoice',input:{text:'Hello there',language:'en',voiceGender:'female'}}});
 await provider.run(()=>{provider.setOptions({[music]:{tags:'synthwave',bpm:120}});return provider.submit(music,{});});
 assert.deepEqual(calls[1].body,{model:'acestep',input:{tags:'synthwave',bpm:120,lyrics:'[inst]'}});
 await provider.submit('giz:gateway/heygen:voice@1.0',{text:'Plain words'});
 assert.deepEqual(calls[2].body,{model:'gateway/heygen:voice@1.0',input:{text:'Plain words',voice:'3195f3da04c94984a0a77a4b757c8119'}});
 assert.ok(calls.every(c=>c.url.endsWith('/model.run')),'audio never routes through generateAudio/generateMusic');
});
test('per-request options remain isolated across simultaneous submissions',async()=>{
 const {provider,calls}=fixture();
 await Promise.all([1,2].map(seed=>provider.run(async()=>{provider.setOptions({[image]:{seed}});await new Promise(r=>setImmediate(r));await provider.submit(image,{prompt:'Account '+seed});})));
 assert.deepEqual(calls.map(c=>[c.body.input.prompt,c.body.input.seed]).sort(),[['Account 1',1],['Account 2',2]]);
 await provider.run(()=>provider.submit(image,{prompt:'Default'}));assert.ok(calls[2].url.endsWith('/generateImage'));
});
test('polls keep the original ID and read only completed result.output variants',async()=>{
 const {provider,calls}=fixture((c,n)=>Response.json(n===1?{status:'running',result:{output:'https://x/placeholder'}}:{status:'completed',result:{output:[{url:'https://x/one'},{url:'https://x/two'}]}}));
 assert.deepEqual(await provider.poll('giz:task:original-job'),{pending:true,task:'giz:task:original-job'});
 const result=await provider.poll('giz:task:original-job');assert.deepEqual(result.urls,['https://x/one','https://x/two']);
 assert.ok(calls.every(c=>c.url.endsWith('/job.get')));assert.ok(calls.every(c=>c.body.job==='original-job'&&c.body.wait===false));
});
test('ambiguous submissions, malformed responses, poll errors and explicit failures never resubmit',async()=>{
 for(const response of [()=>{throw Error('network');},()=>new Response('not JSON'),()=>Response.json({},{status:201}),()=>Response.json({error:'secret mock-secret'},{status:503})]){
  const {provider,calls}=fixture(response);await assert.rejects(provider.submit(image,{prompt:'Scene'}),e=>e.terminal===true&&e.ambiguous===true&&!e.message.includes('mock-secret'));assert.equal(calls.length,1);
 }
 const {provider,calls}=fixture(()=>{throw Error('network');});await assert.rejects(provider.poll('giz:task:existing'));assert.equal(calls.length,1);assert.ok(calls[0].url.endsWith('/job.get'));
 const failed=fixture(()=>Response.json({status:'failed'}));assert.equal((await failed.provider.poll('giz:task:existing')).failed,true);assert.equal(failed.calls.length,1);
 // A failed JOB carries its own `error` field — that is an outcome, never a broken request.
 const jobError=fixture(()=>Response.json({status:'failed',error:'No provider within the price ceiling is available for tts-1.'}));
 const outcome=await jobError.provider.poll('giz:task:existing');
 assert.equal(outcome.failed,true);assert.match(outcome.error,/price ceiling/);assert.equal(jobError.calls.length,1);
});
