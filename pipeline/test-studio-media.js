'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {Readable}=require('node:stream');
const {createStudioMedia}=require('../web/studio-media');
const job='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
test('private prepared clips survive fresh workers, isolate jobs/owners and expire',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'studio-media-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const source=path.join(root,'scene.mp4'),dest=path.join(root,'download.mp4');await fs.writeFile(source,'prepared movie');
 let clock=Date.now();const create=()=>createStudioMedia({root,now:()=>clock});
 const ref=await create().save(source,'alice',job);
 await assert.rejects(create().download(ref,dest,'bob',job),/another job/);
 await assert.rejects(create().download(ref,dest,'alice','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),/another job/);
 await create().download(ref,dest,'alice',job);assert.equal(await fs.readFile(dest,'utf8'),'prepared movie');
 clock+=8*86400000;await assert.rejects(create().download(ref,dest,'alice',job),/expired/);
 await create().save(source,'alice',job);assert.equal((await fs.readdir(path.dirname(path.join(root,ref.slice('studio-media:'.length))))).length,1);
});
test('cloud prepared clips use private Blob storage and delete only scoped checkpoints',async()=>{
 const bytes=new Map(),calls=[];
 const blob={list:async()=>({blobs:[]}),put:async(key,stream,options)=>{assert.equal(options.access,'private');const chunks=[];for await(const c of stream)chunks.push(c);bytes.set(key,Buffer.concat(chunks));return {url:'https://fixture.private.blob.vercel-storage.com/'+key};},get:async(key,options)=>{assert.equal(options.access,'private');return {stream:Readable.from([bytes.get(key)])};},del:async key=>{calls.push(key);bytes.delete(key);}};
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'studio-media-cloud-'));
 try{const file=path.join(root,'clip.mp4');await fs.writeFile(file,'movie');const store=createStudioMedia({root,isVercel:true,blob});const ref=await store.save(file,'alice',job);await store.download(ref,path.join(root,'out.mp4'),'alice',job);assert.equal(await fs.readFile(path.join(root,'out.mp4'),'utf8'),'movie');await store.remove(ref,'alice',job);assert.equal(calls.length,1);assert.equal(bytes.size,0);}finally{await fs.rm(root,{recursive:true,force:true});}
});
