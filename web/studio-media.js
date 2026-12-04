'use strict';
// Private intermediate clips are worker checkpoints, never vault assets.
const fs=require('node:fs');
const fsp=fs.promises;
const path=require('node:path');
const crypto=require('node:crypto');
const {pipeline}=require('node:stream/promises');
const {Readable}=require('node:stream');
const PREFIX='studio-media:';
const TTL=7*86400000;
function createStudioMedia({root,isVercel=false,blob,now=Date.now}={}){
 const api=()=>blob||require('@vercel/blob');
 const options=()=>{const storeId=(process.env.BLOB_STORE_ID||process.env.BLOB_READ_WRITE_TOKEN_STORE_ID||'').trim();return storeId?{storeId}:{};};
 function directory(owner,job){
  if(!owner||!/^[a-f0-9-]{36}$/i.test(job||''))throw Error('Invalid intermediate clip owner or job.');
  return 'studio-media/'+crypto.createHash('sha256').update(owner).digest('hex')+'/'+job+'/';
 }
 function decode(ref,owner,job){
  if(!String(ref).startsWith(PREFIX))throw Error('Invalid intermediate clip checkpoint.');
  const key=ref.slice(PREFIX.length),dir=directory(owner,job);
  if(!key.startsWith(dir)||!/^\d+-[a-f0-9-]{36}\.mp4$/.test(key.slice(dir.length)))throw Error('Intermediate clip belongs to another job.');
  if(now()-Number(key.slice(dir.length).split('-')[0])>TTL)throw Error('Prepared clip expired. Original scene clips were retained.');
  return key;
 }
 async function cleanup(owner,job){
  const dir=directory(owner,job);
  if(!isVercel){const folder=path.join(root,dir);for(const name of await fsp.readdir(folder).catch(()=>[]))if(now()-Number(name.split('-')[0])>TTL)await fsp.unlink(path.join(folder,name)).catch(()=>{});return;}
  const listed=await api().list({...options(),prefix:dir,limit:100});
  const expired=listed.blobs.filter(b=>now()-new Date(b.uploadedAt).getTime()>TTL).map(b=>b.url);
  if(expired.length)await api().del(expired,options());
 }
 return {
  isReference:ref=>String(ref).startsWith(PREFIX),
  async save(file,owner,job){
   await cleanup(owner,job);
   const key=directory(owner,job)+now()+'-'+crypto.randomUUID()+'.mp4';
   if(isVercel){
    const stream=fs.createReadStream(file);
    try{
     const uploaded=await api().put(key,stream,{...options(),access:'private',addRandomSuffix:false,allowOverwrite:false,contentType:'video/mp4',abortSignal:AbortSignal.timeout(45000)});
     if(!/^https:\/\/[a-z0-9-]+\.private\.blob\.vercel-storage\.com\//i.test(uploaded?.url||''))throw Error('Prepared clips require a private Vercel Blob store.');
    }finally{stream.destroy();}
   }else{const dest=path.join(root,key);await fsp.mkdir(path.dirname(dest),{recursive:true});await fsp.copyFile(file,dest,fs.constants.COPYFILE_EXCL);}
   return PREFIX+key;
  },
  async download(ref,file,owner,job){
   const key=decode(ref,owner,job);
   if(!isVercel){await fsp.copyFile(path.join(root,key),file);return;}
   const result=await api().get(key,{...options(),access:'private',useCache:false,abortSignal:AbortSignal.timeout(45000)});
   if(!result?.stream)throw Error('Private prepared clip could not be downloaded.');
   await pipeline(typeof result.stream.getReader==='function'?Readable.fromWeb(result.stream):result.stream,fs.createWriteStream(file));
  },
  async remove(ref,owner,job){const key=decode(ref,owner,job);if(isVercel)await api().del(key,options());else await fsp.unlink(path.join(root,key)).catch(e=>{if(e.code!=='ENOENT')throw e;});}
 };
}
module.exports={createStudioMedia};
