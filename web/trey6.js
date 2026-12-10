'use strict';

const BASE='https://api.trey6.dev';
const PREFIX='trey6:task:';
const ratios=['16:9','9:16','1:1','4:3','3:4'];
const resolutionOrder=['720p','768P','1080p','2K','4k','4K'];
const range=(min,max)=>Array.from({length:max-min+1},(_,i)=>min+i);
// Per-clip durations from the public /models catalog.
// Deliberately omit chat and all sub-720p resolutions.
const models=[
 ['nano-banana-2','Nano Banana 2',8,'1K',524288],
 ['nano-banana-pro','Nano Banana Pro',8,'1K',262144],
 ['gpt-image-2.6-sunburst','GPT Image 2.6 Sunburst',8,'2K',32000],
 ['gpt-image-2.6-flare','GPT Image 2.6 Flare',8,'2K',32000],
 ['gptimg2','GPT Image 2',0,'1K',32000],
 ['hidream-edit-1.5','HiDream Edit 1.5',6,'2K',8192],
 ['hidream-image-2.0','HiDream Image 2.0',0,'2K',2048],
 ['hidream-image-1.5','HiDream Image 1.5',0,'1K',2048],
].map(([model,label,maxRefs,defaultResolution,promptLimit])=>({model,label,kind:'image',maxRefs,defaultResolution,promptLimit,ratios})).concat([
 ['seedance-2.5','Seedance 2.5',[4,8,12,16,20,25,30],8,['720p','1080p'],true],
 ['seedance-2.0','Seedance 2.0',range(4,15),8,['720p','1080p','4k'],true],
 ['seedance-2.0-mini','Seedance 2.0 Mini',range(4,15),8,['720p'],true],
 ['minimax-h3','MiniMax H3',range(4,15),6,['768P','2K'],true],
 ['hidream-video-1.1','HiDream Video 1.1',range(5,16),5,['720p','1080p','2K','4K'],true],
 ['happyhorse','Happy Horse',[5],5,['720p'],false],
 ['magi-2','Magi 2',[4,5,6,8,10,12,15,20,25,30],5,['1080p'],false,10,['16:9','9:16']],
 ['happywan','HappyWan',[2,6,11,16,21,26,31,36,41],11,['720p','1080p'],false,10,ratios,9999],
 ['kling-3-omni','Kling 3 Omni',range(3,10),5,['720p','1080p'],false,1,['16:9','9:16','1:1']],
 ['omni-flash-video','Omni Flash Video',[4,6,8,10],6,['720p','1080p','4k'],false,7,['16:9','9:16']],
].map(([model,label,durations,defaultDuration,resolutions,frames,maxRefs=0,aspectRatios=ratios,promptLimit=7000])=>({model,label,kind:'video',durations,defaultDuration,resolutions,frames,maxRefs,ratios:aspectRatios,promptLimit})))
 .map(m=>({...m,id:'trey6:'+m.model,label:m.label+' (Trey6)'}));
const meta=id=>models.find(m=>m.id===id);
const is=(id,kind)=>meta(id)?.kind===kind;
const error=(message,extra={})=>Object.assign(Error(message),{terminal:true,...extra});
function videoSettings(id,{ratio,resolution,duration}={}){
 const m=meta(id);
 const wanted=Number(duration)||m.defaultDuration;
 const res=m.resolutions.find(r=>r.toLowerCase()===String(resolution).toLowerCase());
 const rank=resolutionOrder.findIndex(r=>r.toLowerCase()===String(resolution).toLowerCase());
 return {ratio:m.ratios.includes(ratio)?ratio:(['3:4','9:16'].includes(ratio)?'9:16':'16:9'),
  resolution:res||m.resolutions.find(r=>resolutionOrder.indexOf(r)>=rank)||m.resolutions.at(-1),
  duration:m.durations.reduce((a,b)=>Math.abs(b-wanted)<Math.abs(a-wanted)?b:a)};
}
const https=value=>typeof value==='string'&&/^https:\/\/[^\s]+$/i.test(value);
function shape(id,{prompt,ratio,resolution,duration,image,chainAnchor,references=[]}={}){
 const m=meta(id);if(!m)throw error('Unsupported Trey6 media model.');
 if(typeof prompt!=='string'||!prompt.trim())throw error('Trey6 needs a prompt.');
 const input={model:m.model,prompt:Array.from(prompt).slice(0,m.promptLimit).join('')};
 const anchor=chainAnchor||image;
 const refs=[...new Set((m.kind==='video'?[anchor,...references]:references).filter(https))];
 if(m.kind==='image'){
  if(refs.length>m.maxRefs)throw error(m.maxRefs ? `This image model accepts up to ${m.maxRefs} reference photos. Select fewer photos.` : 'This model cannot use a reference photo. Choose an image model with reference support.');
  input.aspect_ratio=m.ratios.includes(ratio)?ratio:'1:1';input.resolution=m.defaultResolution;
 }else{
  const v=videoSettings(id,{ratio,resolution,duration});input.aspect_ratio=v.ratio;input.resolution=v.resolution;input.duration=v.duration;
  if(m.frames&&https(anchor))input.start_frame=anchor;
 }
 if(m.maxRefs&&refs.length)input.image_urls=refs.slice(0,m.maxRefs);
 return input;
}
function createTrey6({getKey=()=>process.env.TREY6_API_KEY,fetchImpl=(...args)=>fetch(...args)}={}){
 async function request(path,body){
  const key=String(getKey()||'').trim();if(!key)throw error('Set TREY6_API_KEY on the server to use Trey6.',{permanent:true});
  let response,data;try{response=await fetchImpl(BASE+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+key,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),redirect:'error',signal:AbortSignal.timeout(30000)});data=await response.json();}
  catch{throw error(body?'Trey6 submission outcome is unknown. It was not sent again.':'Trey6 status is temporarily unavailable.');}
  if(!response.ok)throw error(`Trey6 ${body?'submission':'status'} failed (HTTP ${response.status}).`,{permanent:[400,401,402,403,404,422].includes(response.status)});
  return data;
 }
 return {
  async submit(id,params){const result=await request('/v1/submit',shape(id,params));if(!validTaskId(result?.taskId))throw error('Trey6 returned no usable task ID. The request was not sent again.');return PREFIX+result.taskId;},
  async poll(task){
   const id=String(task).slice(PREFIX.length);
   if(!String(task).startsWith(PREFIX)||!validTaskId(id))throw error('Invalid Trey6 task.',{permanent:true});
   let result;try{result=await request('/v1/status/'+id);}catch(e){if(e.permanent)throw e;return {pending:true};}
   if(['failed','cancelled','canceled'].includes(result?.status))return {failed:true,refunded:result.refunded===true,providerError:String(result.error||'').slice(0,500),error:'Trey6 generation failed: '+String(result.error||'The provider did not give a reason.').slice(0,500)+(result.refunded===true?' Trey6 reports this task was refunded.':'')};
   if(['pending','queued','processing','running','submitted'].includes(result?.status))return {pending:true};
   if(result?.status!=='succeeded'||!https(result.url))throw error('Trey6 did not return a usable media URL. The task was not submitted again.',{permanent:true});
   return {url:result.url};
  }
 };
}
const validTaskId=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,200}$/.test(id);
module.exports={models,meta,is,shape,videoSettings,PREFIX,createTrey6};
