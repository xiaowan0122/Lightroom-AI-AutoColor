import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {queryIdentity,validateIdentityResponse} from '../src/reference-identity-transport.mjs';
import {assertIdentityContext} from '../src/reference-identity.mjs';

const start=1770000000000, issued=Math.floor(start/1000);
const q={id:'1'.repeat(32),issued,copy:4023,master:3719};
const response=(req=q)=>({protocol:2,ok:true,request_id:req.id,issued_at:req.issued,responded_at:req.issued,
 copy_id:req.copy,master_id:req.master,copy_uuid:'target-uuid',master_uuid:'master-uuid',copy_is_virtual:true,master_is_virtual:false,
 copy_process_version:'11.0',master_process_version:'11.0',lightroom_version:'12.3',
 catalog_path:path.resolve('Catalog 活动.lrcat'),source_path:path.resolve('海边 图像.ARW'),master_source_path:path.resolve('海边 图像.ARW')});
test('正常身份查询与所有字段校验',()=>assert.deepEqual(validateIdentityResponse(response(),q,start),response()));
test('拒绝 Catalog 切换',()=>assert.throws(()=>assertIdentityContext(response(),{catalogPath:'other.lrcat'}),/Catalog/));
test('拒绝照片 ID 不符',()=>assert.throws(()=>validateIdentityResponse({...response(),copy_id:2730},q,start),{code:'PHOTO_ID'}));
test('拒绝 UUID 改变及相同 UUID',()=>{
 const a=response();assert.throws(()=>assertIdentityContext({...a,copy_uuid:'changed'},{catalogPath:a.catalog_path,expected:a}),/UUID|uuid/);
 assert.throws(()=>validateIdentityResponse({...a,copy_uuid:a.master_uuid},q,start),{code:'UUID'});
});
test('拒绝主副本关系或源文件不符',()=>{
 const a=response();assert.throws(()=>validateIdentityResponse({...a,master_is_virtual:true},q,start),{code:'RELATION'});
 assert.throws(()=>assertIdentityContext({...a,master_source_path:'other.ARW'},{catalogPath:a.catalog_path}),/路径/);
});
test('拒绝 Process Version 改变',()=>{
 const a=response();assert.throws(()=>assertIdentityContext({...a,copy_process_version:'12'},{catalogPath:a.catalog_path,expected:a}),/Process Version/);
 assert.throws(()=>assertIdentityContext({...a,master_process_version:'12'},{catalogPath:a.catalog_path,expected:a}),/master_process_version/);
});
test('拒绝过期、未来及旧响应',()=>{
 for(const r of [{...response(),responded_at:issued-3},{...response(),responded_at:issued+3}])
  assert.throws(()=>validateIdentityResponse(r,q,start),{code:'STALE'});
 assert.throws(()=>validateIdentityResponse(response(),q,start+6000),{code:'STALE'});
 assert.throws(()=>validateIdentityResponse({...response(),request_id:'2'.repeat(32)},q,start),{code:'REQUEST_MISMATCH'});
 assert.throws(()=>validateIdentityResponse({...response(),issued_at:issued-1},q,start),{code:'REQUEST_MISMATCH'});
});
async function mailbox(t){
 const d=await fs.mkdtemp(path.join(os.tmpdir(),'stage7 空格-'));
 t.after(()=>fs.rm(d,{recursive:true,force:true}));return d;
}
async function answer(d,log=[]){
 for(const f of (await fs.readdir(d)).filter(x=>x.endsWith('.req'))){
  const [proto,time,copy,master]=(await fs.readFile(path.join(d,f),'utf8')).trim().split(' ').map(Number);
  assert.equal(proto,2);
  const r={id:f.slice(0,-4),issued:time,copy,master};
  try{await fs.writeFile(path.join(d,r.id+'.json'),JSON.stringify(response(r)),{flag:'wx'});log.push(r.id);}catch(e){if(e.code!=='EEXIST')throw e;}
 }
}
test('插件未加载或 Lightroom 已关闭：有界重试然后禁止写入',async t=>{
 const d=await mailbox(t);let now=start,writes=0,seq=0;
 await assert.rejects(async()=>{await queryIdentity(d,4023,3719,{clock:()=>now,wait:async ms=>{now+=ms;},nonce:()=>String(++seq).padStart(32,'0'),timeoutMs:250});writes++;},{code:'TIMEOUT'});
 assert.equal(writes,0);assert.equal(seq,3);assert.deepEqual(await fs.readdir(d),[]);
});
test('权限不足立即失败，不解释为成功或重试写入',async t=>{
 const d=await mailbox(t);await assert.rejects(queryIdentity(d,4023,3719,{io:{...fs,link:async()=>{throw Object.assign(new Error('denied'),{code:'EACCES'});}}}),{code:'EACCES'});
 assert.deepEqual(await fs.readdir(d),[]);
});
test('重复请求不能覆盖正在排队的请求或外部临时文件',async t=>{
 const d=await mailbox(t), f=path.join(d,q.id+'.send.tmp');
 await fs.writeFile(f,'sentinel');
 await assert.rejects(queryIdentity(d,4023,3719,{nonce:()=>q.id}),{code:'EEXIST'});
 assert.equal(await fs.readFile(f,'utf8'),'sentinel');
});
test('Lightroom 启动或重启后通信恢复，重试使用新请求编号',async t=>{
 const d=await mailbox(t);let now=start,seq=0;
 const options={clock:()=>now,wait:async ms=>{now+=ms;if(seq>=2)await answer(d);},nonce:()=>String(++seq).padStart(32,'0'),timeoutMs:250};
 const a=await queryIdentity(d,4023,3719,options);assert.equal(a.request_id,'0'.repeat(31)+'2');
 const b=await queryIdentity(d,4023,3719,options);assert.notEqual(a.request_id,b.request_id);
});
test('并发查询隔离，保护参考只读和目标身份；目录包含空格和中文',async t=>{
 const d=await mailbox(t);
 // A single worker models Lightroom's polling loop, while both clients wait concurrently.
 const tick=setInterval(()=>{answer(d).catch(e=>{if(e.code!=='ENOENT')throw e;});},35);t.after(()=>clearInterval(tick));
 const [a,b]=await Promise.all([queryIdentity(d,4023,3719),queryIdentity(d,2730,2571)]);
 assert.notEqual(a.request_id,b.request_id);assert.equal(a.copy_id,4023);assert.equal(b.copy_id,2730);
});
