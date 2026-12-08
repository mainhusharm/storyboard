'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStudioFrames } = require('../web/studio-frames');
const { createHash } = require('node:crypto');

test('a second worker can read the exact cut frame; an invalid or expired link cannot',async()=>{
  const rows=new Map();
  const db={async query(sql,args){
    if(sql.startsWith('INSERT')){rows.set(args[0],{mime:args[2],size:args[1].length,image:args[1]});assert.equal(args[3],'24 hours');}
    if(sql.startsWith('SELECT')){assert.match(sql,/expires_at>now\(\)/);return {rows:rows.has(args[0])?[rows.get(args[0])]:[]};}
  }};
  const worker=()=>createStudioFrames({getDb:async()=>db,origin:'https://studio.example'});
  const bytes=Buffer.from('ffd8ff123456','hex');
  const path=new URL(await worker().save(bytes)).pathname;
  const key=path.split('/').pop().split('.')[0];
  assert.ok(rows.has(createHash('sha256').update(key).digest('hex')));
  const get=async(method,url=path)=>{const res={writeHead(code,headers){Object.assign(this,{code,headers});},end(body){this.body=body;}};await worker().handle({method},res,url);return res;};
  assert.deepEqual((await get('GET')).body,bytes);assert.equal((await get('HEAD')).headers['Content-Type'],'image/jpeg');assert.equal((await get('HEAD')).body,undefined);
  assert.equal((await get('POST')).code,405);assert.equal((await get('GET','/api/studio-frame/no.jpg')).code,404);
  rows.clear();assert.equal((await get('GET')).code,404);
});
