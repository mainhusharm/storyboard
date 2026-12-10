(() => {
  'use strict';
  const get=id=>document.getElementById(id);
  const H3='giz:minimax-h3-turbo',LTX='giz:ltx2-5-distilled';
  const videoFields=new Set(['resolution','upscale','frames','steps','enhancePrompt','audioMode','seed','renderMode','decoder','negative']);
  let models=[],saved={},selection={};
  try{saved=JSON.parse(localStorage.getItem('sb_giz_options')||'{}');selection=JSON.parse(localStorage.getItem('sb_giz_selections')||'{}');}catch{}
  const boxes=new Map();
  function persist(){try{localStorage.setItem('sb_giz_options',JSON.stringify(saved));localStorage.setItem('sb_giz_selections',JSON.stringify(selection));}catch{}}
  const entries=[['imageModel','image'],['i2iModel','image'],['videoModel','video'],['mvModel','video']];
  const seconds=(id,frames)=>Number(((frames-(id===LTX?1:0))/24).toFixed(1));
  function videoSettings(duration){
    const m=models.find(m=>m.id===(get('mvModel')||get('videoModel'))?.value&&m.kind==='video');if(!m)return;
    const p=m.input.properties,s=saved[m.id]||{},ratio=get('ratio')?.value||'16:9';
    const target=duration*24+(m.id===LTX?1:0);
    const frames=s.frames??p.frames.enum.reduce((a,b)=>Math.abs(b-target)<Math.abs(a-target)?b:a);
    const size=s.resolution||m.sizeByRatio[ratio]||m.sizeByRatio['16:9'];
    const factor=m.id===H3&&(s.upscale??p.upscale.default)?2:1;
    return {duration:seconds(m.id,frames),size:size.split('x').map(n=>Number(n)*factor).join('\u00d7')};
  }
  function migrate(){
    for(const m of models.filter(m=>m.kind==='video')){
      const s=saved[m.id];if(!s)continue;
      if(m.id===H3){if(s.steps===8)s.steps=6;if(s.steps===5)s.steps=4;if(s.frames===737)s.frames=481;}
      for(const key of ['imageCheckpoint','imageModel']){const p=m.input.properties[key];if(!p||s[key]!==undefined&&!p.enum?.includes(s[key]))delete s[key];}
    }
  }
  function values(){
    const out={};for(const [id]of entries){const model=get(id)?.value;if(model?.startsWith('giz:')){
      out[model]=settingsFor(model,id==='videoModel'||id==='mvModel');
    }}
    return out;
  }
  function settingsFor(model,video){
    const settings={...(saved[model]||{})};
    if(video){
      for(const key of Object.keys(settings))if(!videoFields.has(key))delete settings[key];
      if(settings.audioMode&&!['text','silent'].includes(settings.audioMode))settings.audioMode='text';
    }
    return settings;
  }
  // Storyboard/Flashloop job options store these fields under different keys.
  const optionKey={i2iModel:'imageModel',mvModel:'model',gizSpeechEngine:'narrationEngine'};
  function payload(){
    const out={giz:values()};
    const music=get('musicModel')?.value||'';
    if(music.startsWith('giz:')){out.musicModel=music;const volume=Number(get('musicVolume')?.value);out.musicVolume=Number.isFinite(volume)?Math.max(0,Math.min(1,volume)):0.15;}
    const engine=get('narrationEngine')?.value||get('gizSpeechEngine')?.value||'';
    if(engine.startsWith('giz:'))out.narrationEngine=engine;
    return out;
  }
  function restore(options){
    saved={...(options.giz||{})};
    migrate();
    for(const id of [...new Set([...entries.map(([id])=>id),'musicModel','gizSpeechEngine'])]){
      const model=options[optionKey[id]||id];
      if(model)selection[id]=model;
      const el=get(id);if(!el)continue;
      if(model&&Array.from(el.options||[]).some(o=>o.value===String(model)))el.value=model;
      render(el);
    }
    if(options.musicVolume!==undefined){selection.musicVolume=options.musicVolume;const gain=get('musicVolume');if(gain)gain.value=options.musicVolume;}
    persist();
  }
  function renderDurationNotice({notice,modelSelect,durationSelect,onSwitch}){
    if(!notice||!modelSelect||!durationSelect)return;
    const v=modelSelect.value;
    const d=Number(durationSelect.value)||8;
    const tm=window.SBTrey6?.video?.();
    let maxSecs=30,label='';
    if(tm){maxSecs=Math.max(...tm.durations);label=tm.label;}
    else if(v==='grok-video'){maxSecs=10;label='Grok Video';}
    else if(v==='omni-flash'||v==='veo-3.1'){maxSecs=8;label=v==='omni-flash'?'Omni Flash':'Veo 3.1';}
    else if(v.startsWith('wan3.0')||v.startsWith('giz:'))maxSecs=30;
    else{maxSecs=15;label=modelSelect.selectedOptions?.[0]?.textContent?.split('\u2014')[0]?.trim()||v;}
    if(d>maxSecs){
      notice.style.display='';
      notice.style.borderColor='rgba(240,163,46,.45)';
      notice.style.color='var(--amber2)';
      notice.replaceChildren();
      const msg=document.createElement('div');
      msg.textContent=`${label} caps at ${maxSecs}s per clip. Switch model to render ${d}s shots:`;
      const row=document.createElement('div');
      row.style.cssText='display:flex;flex-wrap:wrap;gap:6px;margin-top:6px';
      for(const [id,name]of [['trey6:seedance-2.5','Seedance 2.5 (30s)'],['trey6:magi-2','Magi 2 (30s)'],['wan3.0-video','Wan 3.0 (30s)']]){
        if(!Array.from(modelSelect.options).some(o=>o.value===id))continue;
        const btn=document.createElement('button');
        btn.type='button';
        btn.textContent=name;
        btn.style.cssText='padding:4px 8px;font-size:10.5px;border-radius:6px';
        btn.onclick=()=>onSwitch(id,d);
        row.append(btn);
      }
      notice.append(msg,row);
    }else if(tm&&maxSecs<30){
      notice.style.display='';
      notice.style.borderColor='var(--line)';
      notice.style.color='var(--dim)';
      notice.textContent=`Active model: ${tm.label} (max ${maxSecs}s). Selecting 20s\u201330s above lets you switch to Seedance 2.5, Magi 2, or Wan 3.0.`;
    }else{
      notice.style.display='none';
      notice.replaceChildren();
    }
  }
  window.SBGiz={values,payload,restore,videoSettings,renderDurationNotice,active:()=>Object.keys(values()).length>0||!!get('musicModel')?.value||!!get('gizSpeechEngine')?.value};
  function render(el){
    let box=boxes.get(el.id);if(!box){box=document.createElement('details');box.style.cssText='border:1px solid var(--line2,var(--line,#444));border-radius:10px;padding:12px;margin:12px 0;font-size:12px;max-width:100%;overflow-wrap:anywhere';const anchor=el.id==='mvModel'?get('mvResolution')?.closest('.field'):(el.closest('.field')||el.closest('label'));(anchor||el).after(box);boxes.set(el.id,box);}
    const m=models.find(m=>m.id===el.value);box.hidden=!m;box.replaceChildren();if(!m)return;
    const summary=document.createElement('summary');summary.textContent=m.label+(m.kind==='video'?' video settings':' advanced parameters');box.append(summary);
    const hint=document.createElement('p');
    hint.textContent=m.kind==='music'?'Fill the required style, prompt and lyric fields; blank values use the provider default. Media fields accept public HTTPS URLs. The film uses the first result and keeps every returned variant.'
      :m.kind==='speech'?'Blank means the provider default. Enter the exact words to speak in the text field when the story does not supply narration text; media fields accept public HTTPS URLs.'
      :m.kind==='video'?'No file selection needed. The pipeline supplies each scene image and saved character references automatically, and uses the previous scene\'s ending frame when seamless chaining is enabled. Resolution and length can follow the film controls.'
      :'Blank means automatic or provider default. Media fields accept public HTTPS URLs; arrays use one URL per line. Film jobs use the first result and retain all returned variants.';
    box.append(hint);
    const info=document.createElement('p');if(m.kind==='video')box.append(info);
    function refreshVideo(){
      if(m.kind!=='video'||el.value!==m.id)return;
      const durationControl=get('mvDuration')||get('clipDuration');
      const wanted=Number(durationControl?.value)||8;
      const effective=videoSettings(wanted);if(!effective)return;
      const resolution=box.querySelector('[data-giz-field="resolution"]'),s=saved[m.id]||{};
      if(m.id===H3&&resolution){const upscale=s.upscale??m.input.properties.upscale.default,factor=upscale?2:1;
      const auto=m.sizeByRatio[get('ratio')?.value]||m.sizeByRatio['16:9'];
      resolution.options[0].textContent='Automatic high resolution ('+auto.split('x').map(n=>n*factor).join('\u00d7')+')';
      for(const o of [...resolution.options].slice(1)){
        const [w,h]=o.value.split('x').map(Number);
        const label=({'1024x576':'Wide','576x1024':'Portrait','1280x736':'High','704x704':'Square'})[o.value]||Math.min(w,h)*factor+'p '+(w<h?'portrait':'landscape');
        o.textContent=label+' ('+w*factor+'\u00d7'+h*factor+')';
      }}
      info.textContent='Render output: '+effective.size+' at '+effective.duration+'s per clip.';
    }
    const settings=settingsFor(m.id,m.kind==='video');
    for(const [key,s]of Object.entries(m.input.properties)){
      if(m.kind==='video'&&!videoFields.has(key))continue;
      if(key==='prompt'&&m.kind!=='music')continue;
      const label=document.createElement('label');label.style.cssText='display:block;margin:10px 0';label.textContent=(s.title||key)+(m.input.required.includes(key)?' (required)':'');
      let input;
      const optionLabels={renderMode:{fast:'Fast (fast)',quality:'Two-stage quality (quality)'},decoder:{fast:'Fast (fast)',fidelity:'Higher fidelity (fidelity)'}};
       if(s.enum){input=document.createElement('select');input.append(new Option(key==='resolution'&&m.kind==='video'?'Automatic (from aspect ratio)':key==='frames'?'Automatic (from clip duration)':'Automatic / provider default','__auto__'));for(const value of s.enum){if(m.kind==='video'&&key==='audioMode'&&!['text','silent'].includes(value))continue;input.append(new Option(s.labels?.[value]||optionLabels[key]?.[value]||(key==='frames'&&m.kind==='video'?seconds(m.id,value).toFixed(1)+' sec \u00b7 '+value+' frames':String(value)),String(value)));}}
      else if(s.type==='boolean'){input=document.createElement('select');for(const [v,l]of [['__auto__','Automatic / provider default'],['true','Enabled'],['false','Disabled']])input.append(new Option(l,v));}
      else if(s.type==='array'||['prompt','text','lyrics','tags','negative','negativePrompt','negative_prompt'].includes(key)){input=document.createElement('textarea');input.rows=3;}
      else {input=document.createElement('input');input.type=['integer','number'].includes(s.type)?'number':'text';if(input.type==='number'){input.step=s.multipleOf|| (s.type==='integer'?1:'any');if(input.type==='integer')input.inputMode='numeric';if(s.minimum!==undefined)input.min=s.minimum;if(s.maximum!==undefined)input.max=s.maximum;}}
      input.style.cssText='display:block;width:100%;min-width:0;box-sizing:border-box;margin-top:4px';input.dataset.gizField=key;
      input.title=s.description||key;input.placeholder=s.default===undefined?'Optional':String(s.default);
      if(s.maxLength)input.maxLength=s.maxLength;
       const v=settings[key];if(v!==undefined)input.value=Array.isArray(v)?v.join('\n'):String(v);else if(input.tagName==='SELECT')input.value=(((m.id===LTX&&(key==='renderMode'||key==='decoder'))||(m.id===H3&&['steps','upscale','audioMode','enhancePrompt'].includes(key)))&&s.default!==undefined)?String(s.default):'__auto__';
      // HeyGen accepts a cloned ID as well as named public voices.
      if(s.anyOf?.some(v=>v.const)){const list=document.createElement('datalist');list.id='giz_'+el.id+'_'+key;for(const v of s.anyOf.filter(v=>v.const))list.append(new Option(v.description||v.const,v.const));input.setAttribute('list',list.id);label.append(list);}
       input.addEventListener('input',()=>{const data=saved[m.id]||={};if(input.value===''||input.value==='__auto__')delete data[key];else data[key]=s.type==='array'?input.value.split(/\r?\n/).map(v=>v.trim()).filter(Boolean):s.type==='boolean'?input.value==='true':['integer','number'].includes(s.type)?Number(input.value):input.value.trim();persist();refreshVideo();if(m.kind==='video')document.dispatchEvent(new Event('giz-video-settings'));});
       label.append(input);const help=document.createElement('small');help.textContent=s.description||'';label.append(help);
       box.append(label);
    }
    box.refreshVideo=refreshVideo;refreshVideo();
  }
  function addAudioSelectors(){
    if(get('musicModel'))return;
    const host=get('narrationEngine')||get('mvModel')||get('videoModel');if(!host)return;
    // Insert after the whole grid/flex cell group so a 3-column picker never gains a stray fourth item.
    let anchor=host.closest('.field')||host;
    const parent=anchor.parentElement;
    if(parent&&['grid','flex','inline-flex'].some(d=>getComputedStyle(parent).display.includes(d)))anchor=parent;
    const wrap=document.createElement('div');wrap.className='field';wrap.style.cssText='margin-top:12px;max-width:100%';
    if(!get('narrationEngine')){
      const speechLabel=document.createElement('label');speechLabel.textContent='Spoken narration (Giz; enter the exact words in its advanced parameters)';
      const speech=document.createElement('select');speech.id='gizSpeechEngine';speech.append(new Option('No separate spoken narration',''));
      for(const m of models.filter(m=>m.kind==='speech'))speech.append(new Option(m.label,m.id));
      speechLabel.append(speech);wrap.append(speechLabel);entries.push(['gizSpeechEngine','speech']);
    }
    const musicLabel=document.createElement('label');musicLabel.textContent='Optional soundtrack (separate from speech)';
    const music=document.createElement('select');music.id='musicModel';music.append(new Option('No generated soundtrack',''));
    for(const m of models.filter(m=>m.kind==='music'))music.append(new Option(m.label,m.id));
    musicLabel.append(music);
    const gain=document.createElement('input');gain.id='musicVolume';gain.type='number';gain.min='0';gain.max='1';gain.step='0.05';gain.value=selection.musicVolume??'0.15';
    gain.setAttribute('aria-label','Soundtrack volume from 0 to 1');gain.addEventListener('input',()=>{selection.musicVolume=gain.value;persist();});
    musicLabel.append(document.createTextNode(' Mix volume (0-1) '),gain);wrap.append(musicLabel);
    anchor.after(wrap);entries.push(['musicModel','music']);
  }
  fetch('/api/models').then(r=>r.json()).then(data=>{
    models=data.gizModels||[];
    const treyModels=data.trey6Models||[];
    const video=get('mvModel')||get('videoModel'),resolution=get('mvResolution')||get('videoResolution'),length=get('mvDuration')||get('clipDuration');
    const treyVideo=()=>treyModels.find(m=>m.kind==='video'&&m.id===video?.value);
    window.SBTrey6={video:treyVideo,duration:want=>{const m=treyVideo();return m?.durations.reduce((a,b)=>Math.abs(b-want)<Math.abs(a-want)?b:a);}};
    for(const [id,kind] of entries){
      const el=get(id);if(!el)continue;
      const append=()=>{for(const m of treyModels.filter(m=>m.kind===kind)){
        const option=[...el.options].find(o=>o.value===m.id);
        if(!option)el.add(new Option(m.label,m.id));else if(option.text!==m.label)option.text=m.label;
      }};
      new MutationObserver(append).observe(el,{childList:true});append();
    }
    let previous,treySelection;
    const syncTrey=()=>{
      const m=treyVideo();
      if(m?.id===treySelection)return;
      treySelection=m?.id;
      const currentLength=length?.value;
      const currentSceneLength=get('sceneLength')?.value;
      if(previous){for(const [el,nodes,value]of previous){el.replaceChildren(...nodes);el.value=value;}previous=null;}
      if(!m)return;
      const controls=[resolution,length,get('ratio'),get('sceneLength')].filter(el=>el?.tagName==='SELECT');
      previous=controls.map(el=>[el,[...el.options].map(o=>o.cloneNode(true)),el.value]);
      if(resolution){resolution.replaceChildren(...m.resolutions.map(r=>new Option(r,r)));resolution.disabled=false;resolution.value=m.resolutions.find(r=>r.toLowerCase()==='1080p')||m.resolutions[0];}
      if(length?.tagName==='SELECT'){
        const maxSupported=Math.max(...m.durations);
        const durations=maxSupported<30?[...new Set([...m.durations,20,25,30])].sort((a,b)=>a-b):m.durations;
        length.replaceChildren(...durations.map(d=>new Option(m.durations.includes(d)?d+'s':d+'s (needs Seedance 2.5 / Magi 2 / Wan 3.0)',d)));
        length.value=durations.includes(Number(currentLength))?String(currentLength):m.defaultDuration;
      }
      const sceneLength=get('sceneLength');if(sceneLength){const maxSupported=Math.max(...m.durations);const durations=maxSupported<30?[...new Set([...m.durations,20,25,30])].sort((a,b)=>a-b):m.durations;sceneLength.replaceChildren(...durations.map(d=>new Option(m.durations.includes(d)?d+'s':d+'s (needs Seedance 2.5 / Magi 2 / Wan 3.0)',d)));sceneLength.value=durations.includes(Number(currentSceneLength))?String(currentSceneLength):m.defaultDuration;}
      if(length&&length.tagName!=='SELECT')length.value=m.defaultDuration;
      const ratio=get('ratio');if(ratio){const current=ratio.value;ratio.replaceChildren(...m.ratios.map(r=>new Option(r,r)));ratio.value=m.ratios.includes(current)?current:'16:9';}
    };
    video?.addEventListener('change',syncTrey,true);
    document.addEventListener('trey6-video-restore',syncTrey);
    if(treyVideo())syncTrey();
    migrate();persist();
    addAudioSelectors();
    // The Storyboard narration dropdown hosts Giz speech models too — give them the same advanced controls.
    if(get('narrationEngine'))entries.push(['narrationEngine','speech']);
    for(const [id,kind]of entries){const el=get(id);if(!el)continue;let changedByUser=false;const update=()=>{for(const m of models.filter(m=>m.kind===kind))if(!Array.from(el.options).some(o=>o.value===m.id))el.append(new Option(m.label,m.id));if(!changedByUser&&selection[id]!==undefined&&Array.from(el.options).some(o=>o.value===selection[id]))el.value=selection[id];render(el);if(kind==='video'){syncTrey();document.dispatchEvent(new Event('giz-video-settings'));}};
      el.addEventListener('change',()=>{changedByUser=true;selection[id]=el.value;persist();render(el);if(kind==='video'){const box=boxes.get(id);if(!box.hidden)box.open=true;document.dispatchEvent(new Event('giz-video-settings'));}});new MutationObserver(update).observe(el,{childList:true});update();}
    for(const id of ['ratio','clipDuration','mvDuration','sceneLength','duration'])get(id)?.addEventListener('change',()=>{for(const box of boxes.values())if(!box.hidden)box.refreshVideo?.();});
  }).catch(()=>{});
})();
