
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import jpeg from '../.runtime/npm-cache/_npx/e0b4fda643fc6422/node_modules/jpeg-js/index.js';
import {saveOpenAIKey,openAIStatus,analyzeOpenAI} from '../src/gui-openai.mjs';

test('Windows DPAPI 保存密文，官方 API 适配器仅发送指定 JPEG 并校验 Schema', {skip:process.platform!=='win32'},async()=>{
 const directory=await fs.mkdtemp(path.resolve('.runtime','stage9-credential-test-'));
 const key='sk-fake-private-test-only';
 try{
  await assert.rejects(saveOpenAIKey(directory,'wrong'),/格式/);
  await saveOpenAIKey(directory,key);
  const encrypted=await fs.readFile(path.join(directory,'openai.dpapi'),'utf8');
  assert.ok(encrypted.length>key.length);
  assert.ok(!encrypted.includes(key));
  assert.deepEqual(await openAIStatus(directory),{configured:true});
  const image=path.join(directory,'small.jpg');
  await fs.writeFile(image,jpeg.encode({width:2,height:2,data:Buffer.alloc(16,200)},90).data);
  const fixture={scene:'other',light:'unknown',subject:'色卡',notes:'只读测试',skin:'absent',scene_relation:'different',changes:[]};
  const result=await analyzeOpenAI({directory,model:'test-model',images:[image],prompt:'测试',format:'JPEG',fetcher:async(url,init)=>{
   assert.equal(url,'https://api.openai.com/v1/responses');
   assert.equal(init.headers.authorization,'Bearer '+key);
   const payload=JSON.parse(init.body);
   assert.equal(payload.store,false);
   assert.equal(payload.text.format.strict,true);
   const dataUri=payload.input[0].content[1].image_url;
   assert.ok(dataUri.startsWith(['data','image/jpeg;base64,'].join(':')));
   assert.deepEqual(Buffer.from(dataUri.split(',')[1],'base64'),await fs.readFile(image));
   return new Response(JSON.stringify({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(fixture)}]}]}));
  }});
  assert.deepEqual(result,fixture);
 }finally{
  await fs.rm(directory,{recursive:true,force:true});
 }
});
