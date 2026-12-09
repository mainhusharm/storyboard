'use strict';

const {createHmac,randomUUID,timingSafeEqual}=require('node:crypto');
const {Readable}=require('node:stream');
const {pipeline}=require('node:stream/promises');
const PREFIX='trey6-opening/';
const ROUTE='/api/trey6/opening/';
const TTL=24*60*60*1000;
const FILE=/^(\d{13})-[a-f0-9-]{36}\.jpg$/;

function createTrey6Frames({secret,origin,blob,now=Date.now,fetchImpl=(...args)=>fetch(...args)}={}){
 const api=()=>blob||require('@vercel/blob');
 const options=()=>{const storeId=(process.env.BLOB_STORE_ID||process.env.BLOB_READ_WRITE_TOKEN_STORE_ID||'').trim();return storeId?{storeId}:{};};
 const sign=name=>createHmac('sha256',secret).update(PREFIX+name).digest('base64url');
 async function save(bytes){
   const base=new URL(origin||'');
   if(!secret||base.protocol!=='https:'||base.username||base.password)throw Error('The Trey6 opening-frame HTTPS origin is not configured.');
   const name=`${now()+TTL}-${randomUUID()}.jpg`;
   await api().put(PREFIX+name,bytes,{...options(),access:'private',contentType:'image/jpeg',addRandomSuffix:false,allowOverwrite:false,abortSignal:AbortSignal.timeout(20000)});
   const url=new URL(ROUTE+name,base.origin);url.searchParams.set('sig',sign(name));return url.href;
 }
 return {
  save,
  async publish(bytes,{timeout=10000}={}){
   const link=await save(bytes);
   const check=await fetchImpl(link,{method:'HEAD',redirect:'error',signal:AbortSignal.timeout(timeout)});
   if(!check.ok||!check.headers.get('content-type')?.startsWith('image/jpeg'))throw Error('The signed opening-frame route is not accessible.');
   return link;
  },
  async handle(req,res,url){
   if(!url.pathname.startsWith(ROUTE))return false;
   const name=url.pathname.slice(ROUTE.length),parts=FILE.exec(name),sig=url.searchParams.get('sig')||'';
   res.setHeader('Cache-Control','private, no-store');
   if(!secret||!parts||Number(parts[1])<=now()||!(/^[a-zA-Z0-9_-]{43}$/.test(sig))||!timingSafeEqual(Buffer.from(sig),Buffer.from(sign(name)))){
    res.statusCode=404;res.end();return true;
   }
   if(!['GET','HEAD'].includes(req.method)){res.statusCode=405;res.setHeader('Allow','GET, HEAD');res.end();return true;}
   const result=await api().get(PREFIX+name,{...options(),access:'private',useCache:false,abortSignal:AbortSignal.timeout(20000)});
   if(!result?.stream){res.statusCode=404;res.end();return true;}
   res.setHeader('Content-Type','image/jpeg');res.setHeader('X-Content-Type-Options','nosniff');
   if(req.method==='HEAD'){await result.stream.cancel().catch(()=>{});res.end();return true;}
   await pipeline(Readable.fromWeb(result.stream),res);return true;
  },
  async cleanup(deadline){
   let cursor;
   do{
    if(now()>=deadline)return;
    const page=await api().list({...options(),prefix:PREFIX,limit:100,cursor});
    const expired=page.blobs.filter(b=>{const m=FILE.exec(b.pathname.slice(PREFIX.length));return b.pathname.startsWith(PREFIX)&&m&&Number(m[1])<=now();}).map(b=>b.url);
    if(expired.length)await api().del(expired,options());
    cursor=page.hasMore?page.cursor:undefined;
   }while(cursor);
  }
 };
}
module.exports={createTrey6Frames};
