'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {createTrey6Frames}=require('../web/trey6-frames');

test('Vercel can serve a private JPEG to Trey6 through an expiring signed link',async t=>{
 let now=Date.now(),reads=0;const stored=new Map();
 const blob={
  async put(key,bytes,options){assert.equal(options.access,'private');assert.equal(options.contentType,'image/jpeg');stored.set(key,bytes);},
  async get(key,options){reads++;assert.equal(options.access,'private');return stored.has(key)?{stream:new Response(stored.get(key)).body}:null;},
  async list(options){assert.equal(options.prefix,'trey6-opening/');return {blobs:[...stored.keys()].map(pathname=>({pathname,url:'https://private.test/'+pathname}))};},
  async del(urls){for(const url of urls)stored.delete(new URL(url).pathname.slice(1));}
 };
 const fresh=(fetchImpl)=>createTrey6Frames({secret:'fixture-secret',origin:'https://studio.example.test',blob,now:()=>now,fetchImpl});
 const server=http.createServer((req,res)=>{fresh().handle(req,res,new URL(req.url,'http://localhost')).catch(()=>{res.statusCode=500;res.end();});});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 const jpg=Buffer.from([0xff,0xd8,0xff,0xd9]);
 const local='http://127.0.0.1:'+server.address().port;
 const publisher=fresh(async (link,options)=>{
   assert.equal(options.method,'HEAD');
   const url=new URL(link);assert.equal(url.origin,'https://studio.example.test');
   return fetch(local+url.pathname+url.search,options);
 });
 const signed=new URL(await publisher.publish(jpg));assert.equal(signed.origin,'https://studio.example.test');
 const url='http://127.0.0.1:'+server.address().port+signed.pathname+signed.search;
 const unsigned=url.split('?')[0];assert.equal((await fetch(unsigned)).status,404);assert.equal((await fetch(url+'&unused=1',{method:'POST'})).status,405);assert.equal(reads,1);
 const head=await fetch(url,{method:'HEAD'});assert.equal(head.status,200);assert.equal(head.headers.get('content-type'),'image/jpeg');
 const result=await fetch(url);assert.equal(result.status,200);assert.match(result.headers.get('cache-control'),/no-store/);assert.deepEqual(Buffer.from(await result.arrayBuffer()),jpg);
 now+=86400001;assert.equal((await fetch(url)).status,404);
 await fresh().save(jpg);await fresh().cleanup(now+1000);assert.equal(stored.size,1);
 await assert.rejects(fresh(async()=>new Response(null,{status:401})).publish(jpg),/not accessible/);
});
