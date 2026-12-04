import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import jpeg from '../.runtime/npm-cache/_npx/e0b4fda643fc6422/node_modules/jpeg-js/index.js';
import {computeMatch,matchGroup,matchIntent,renderedFeatures} from '../src/reference-match.mjs';
import {readLocalReference,readLightroomReference} from '../src/reference-source.mjs';
import {StyleLibrary,makeXmpCandidate,verifyPresetReadback} from '../src/style-library.mjs';
import {authorizeScope,runReferenceSession,runXmpAcceptance} from '../src/reference-session.mjs';
import {parameters,setPath} from '../src/parameters.mjs';

function pic(level,{blue=0,grain=0}={}){
 const width=48,height=48,data=Buffer.alloc(width*height*4);
 for(let i=0;i<width*height;i++){
  const p=level+Math.floor(i/width*.8)+(i%3===0?grain:0);
  data.set([p,p,p+blue,255],i*4);
 }
 return jpeg.encode({data,width,height},91).data;
}
const a=renderedFeatures(pic(130,{blue:45,grain:12}));
const b=renderedFeatures(pic(58,{blue:24}));
const settings={exposure:0,contrast:0,highlights:0,shadows:0,whites:0,blacks:0,vibrance:0,texture:0,temperature:5200,tint:0,hsl:{HueAdjustmentBlue:0,SaturationAdjustmentBlue:0,SaturationAdjustmentOrange:0}};
const vision=(reference=a,target=b)=>({viewed:true,reference_sha256:reference.sha256,target_sha256:target.sha256,scene_relation:'similar',skin:'protected',notes:'测试图像对照'});
const input={reference:a,target:b,baseline:settings,format:'RAW',vision:vision()};
async function temp(t){
 const root=path.resolve('.runtime'), p=await fs.mkdtemp(path.join(root,'stage7-test-'));
 t.after(async()=>{if(path.dirname(path.resolve(p))===root&&/^stage7-test-[a-zA-Z0-9]+$/.test(path.basename(p)))await fs.rm(p,{recursive:true,force:true});});
 return p;
}

test('JPEG 真实解码，统计可重复且拒绝将其他文件当图片',()=>{
 assert.deepEqual(a,renderedFeatures(pic(130,{blue:45,grain:12})));
 assert.ok(a.features.tone.p50>b.features.tone.p50);
 assert.notEqual(a.pixel_sha256,b.pixel_sha256);
 assert.throws(()=>renderedFeatures(Buffer.from('mock')),/JPEG/);
});
test('本地引用实读；Lightroom 预览拒绝照片 ID 或尺寸不符',async t=>{
 const d=await temp(t), p=path.join(d,'local.jpg');
 await fs.writeFile(p,pic(58,{blue:24}));
 assert.equal((await readLocalReference(p)).sha256,b.sha256);
 const reply=(id,w)=>({structuredContent:{photo_id:id,width:w,height:48},content:[{type:'image',mimeType:'image/jpeg',data:pic(58).toString('base64')}]});
 assert.equal((await readLightroomReference({call:async()=>reply(20,48)},20)).evidence.photo_id,20);
 await assert.rejects(readLightroomReference({call:async()=>reply(21,48)},20),/指定/);
 await assert.rejects(readLightroomReference({call:async()=>reply(20,49)},20),/尺寸/);
});
test('自然语言优先冻结相应分项；强度无效时拒绝',()=>{
 assert.deepEqual(matchIntent('只匹配颜色，保留原始光影',{light:90,color:72,texture:55}),{light:0,color:72,texture:0});
 assert.equal(matchIntent('保留原来的光影').light,0);
 assert.equal(matchIntent('保留原有光影').light,0);
 assert.deepEqual(matchIntent('光影30%，色彩强度 65%，质感: 20%'),{light:30,color:65,texture:20});
 assert.throws(()=>matchIntent('',{color:101}),/强度/);
});
test('目标重新计算：参考参数不会进入，跨场景和肤色保护不会放开',()=>{
 const first=computeMatch({...input,reference:{...a,developSettings:{exposure:5}},strengths:{light:100,color:100,texture:100}});
 const second=computeMatch({...input,baseline:{...settings,exposure:1},strengths:{light:100,color:100,texture:100}});
 assert.equal(first.targets.Exposure2012,.35);
 assert.equal(second.targets.Exposure2012,1.35);
 const across=computeMatch({...input,vision:{...input.vision,scene_relation:'different'},strengths:{light:100,color:100,texture:100}});
 assert.ok(across.targets.Exposure2012<first.targets.Exposure2012);
 for(const k of ['Texture','Temperature','Tint','HueAdjustmentOrange','SaturationAdjustmentOrange','ToneCurvePV2012'])assert.equal(across.targets[k],undefined);
});
test('颜色模式不动明暗、质感或 JPEG 白平衡；零强度无计划',()=>{
 const c=computeMatch({...input,intent:'只匹配颜色',format:'JPEG',strengths:{light:100,color:100,texture:100}});
 assert.ok(Object.keys(c.targets).length);
 assert.ok(Object.keys(c.targets).every(k=>matchGroup(k)==='color'&&!['Temperature','Tint'].includes(k)));
 assert.deepEqual(computeMatch({...input,strengths:{light:0,color:0,texture:0}}).targets,{});
 assert.throws(()=>computeMatch({...input,vision:{...input.vision,target_sha256:a.sha256}}),/哈希/);
 assert.throws(()=>computeMatch({...input,roundIndex:3}),/两轮/);
 assert.throws(()=>computeMatch({...input,roundIndex:1}),/分项/);
});
test('风格版本不可覆盖、并发冲突拒绝且不记录源路径',async t=>{
 const d=await temp(t), lib=new StyleLibrary(path.join(d,'personal'));
 const req={id:'seaside',name:'海岸 & 冷色',expectedParent:0,reference:{...a,path:'private.jpg'},strengths:{light:30}};
 const results=await Promise.allSettled([lib.save(req),lib.save(req)]);
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
 const old=await lib.load('seaside',1);
 const next=await lib.save({...req,expectedParent:1,name:'海岸浅色'});
 assert.equal(next.payload.parent_digest,old.digest);
 assert.deepEqual(await lib.versions('seaside'),[1,2]);
 assert.equal(JSON.stringify(old).includes('private.jpg'),false);
 await assert.rejects(lib.save({...req,id:'../escape'}),/ID/);
 await fs.writeFile(path.join(d,'personal','seaside','v000002.json'),JSON.stringify({...next,digest:'0'.repeat(64)}));
 await assert.rejects(lib.load('seaside',2),/完整性/);
});
test('XMP 候选安全字段、转义，验证要求完整读回和恢复',async t=>{
 const d=await temp(t),lib=new StyleLibrary(path.join(d,'personal'));
 const s=await lib.save({id:'sample',name:'甲 <乙> & 丙',expectedParent:0,reference:a});
 const c=makeXmpCandidate({style:s,settings:{Shadows2012:8,Vibrance:-4}});
 assert.equal(c.status,'REVIEW');
 assert.match(c.xmp,/甲 &lt;乙&gt; &amp; 丙/);
 assert.throws(()=>makeXmpCandidate({style:s,settings:{CropTop:.5}}),/不携带/);
 assert.throws(()=>makeXmpCandidate({style:s,settings:{Temperature:5000}}),/不携带/);
 assert.throws(()=>verifyPresetReadback(c,{xmp_sha256:c.sha256}),/证据/);
 const ev={source:'lightroom-import-and-apply',xmp_sha256:c.sha256,copy_id:9152,virtual_copy:true,before_pixel_sha256:b.pixel_sha256,after_pixel_sha256:a.pixel_sha256,before:settings,after:{...settings,shadows:8,vibrance:-4},restored:settings,
  snapshot_id:'from-test-fixture',protected_unchanged:true,before_masks:[],after_masks:[],restored_masks:[]};
 assert.equal(verifyPresetReadback(c,ev).status,'PASS');
 assert.throws(()=>verifyPresetReadback(c,{...ev,after:{...ev.after,highlights:9}}),/不符/);
 assert.throws(()=>verifyPresetReadback(c,{...ev,restored_masks:[{id:'unexpected'}]}),/证据/);
});

async function setup(t,{protectedEdit=false, stale=false, referenceMoved=false}={}){
 const d=await temp(t), grant={purpose:'stage7-reference-acceptance',confirmed:true,copy_id:4999,master_id:4800,catalog_path:'test-catalog',source_path:'source.ARW',copy_uuid:'copy-uuid',master_uuid:'master-uuid',copy_process_version:'11',expires_at:1000,backup_sha256:'a'.repeat(64)};
 let develop=structuredClone(settings), snapshot, snapName, edited=false, renderCount=0, applied=0;
 const writes=[];
 const wrap=d=>({structuredContent:d});
 const adapter={call:async(n,q)=>{
  const id=q.photo_id, s=q.photo_ids?.[0];
  if(n==='get_photo_metadata'){
   const protect=edited&&s===3719?{...settings,exposure:1}:settings;
   return wrap({photos:[{id:s,filename:'source.ARW',path:grant.source_path,isVirtualCopy:s===4999,virtualCopy:{masterPhotoId:4800},developSettings:structuredClone(s===4999?develop:protect)}]});
  }
  if(n==='list_masks')return wrap({success:true,photo_id:id,count:0,masks:[]});
  if(n==='get_photo_preview'){renderCount++;
   let data=pic(stale||id!==4999?58:58+Math.max(0,Math.round(develop.exposure*20+develop.shadows/2)),{blue:24});
   return {...wrap({photo_id:id,width:48,height:48}),content:[{type:'image',mimeType:'image/jpeg',data:data.toString('base64')}]};
  }
  if(n==='get_photo_stats')return wrap({results:[{photo_id:s,histogram:[1]}]});
  if(n==='list_develop_snapshots')return wrap({photo_id:id,snapshots:[{id:'snap1',name:snapName}]});
  writes.push({n,q});assert.equal(id,4999);
  if(n==='create_develop_snapshot'){snapshot=structuredClone(develop);snapName=q.name;return wrap({success:true,photo_id:id,snapshot:{id:'snap1'}});}
  if(n==='apply_develop_snapshot'){develop=structuredClone(snapshot);return wrap({success:true,photo_id:id,snapshot_id:q.snapshot_id});}
  if(n==='set_develop_settings'){applied++;for(const [k,v]of Object.entries(q.settings))setPath(develop,parameters[k].path,v);if(protectedEdit)edited=true;return wrap({success:true,photo_id:id});}
  throw Error(n);
 }};
 const args={adapter,readIdentity:async()=>({...grant,backup_verified:true}),grant,reference:referenceMoved?{...a,photo_id:2730}:a,
  vision:vision(),review:async({evidence,step})=>({...vision(a,evidence),verdict:step<2?'refine':'accept',adjust_groups:['light']}),strengths:{light:100,color:0,texture:0},
  logRoot:path.join(d,'logs'),lockPath:path.join(d,'lock.json'),wait:async()=>{},now:()=>200,operationId:randomUUID()};
 return {args,writes,state:()=>({develop,edited,applied,renderCount})};
}
test('闭环最多两轮，所有写调用只指向授权虚拟副本，自动恢复全基线',async t=>{
 const f=await setup(t);const r=await runReferenceSession(f.args);
 assert.equal(r.status,'PASS');assert.equal(r.writes,3);assert.equal(r.restored,true);
 assert.equal(f.writes.filter(x=>x.n==='create_develop_snapshot').length,1);
 assert.equal(f.writes.at(-1).n,'apply_develop_snapshot');
 assert.deepEqual(f.state().develop,settings);
 await assert.rejects(runReferenceSession(f.args),/EEXIST/);
});
test('零强度与无授权不会创建快照或写入',async t=>{
 const f=await setup(t);
 assert.throws(()=>authorizeScope({...f.args.grant,copy_id:2730},200),/授权/);
 await assert.rejects(runReferenceSession({...f.args,grant:{...f.args.grant,confirmed:false}}),/授权/);
 const r=await runReferenceSession({...f.args,strengths:{light:0,color:0,texture:0}});
 assert.equal(r.status,'NOOP');assert.equal(f.writes.length,0);
});
test('过期预览回读触发自动恢复；外部编辑停止且留下未解决标记',async t=>{
 const outdated=await setup(t,{stale:true});
 await assert.rejects(runReferenceSession(outdated.args),/刷新/);
 assert.equal(outdated.writes.at(-1).n,'apply_develop_snapshot');
 assert.deepEqual(outdated.state().develop,settings);
 const outside=await setup(t,{protectedEdit:true});
 await assert.rejects(runReferenceSession(outside.args),/受保护/);
 assert.equal(outside.writes.at(-1).n,'set_develop_settings');assert.equal(outside.state().edited,true);
 await fs.access(outside.args.lockPath+'.stage7-unresolved');
 await assert.rejects(runReferenceSession({...outside.args,operationId:randomUUID()}),/未解决/);
});
test('参考状态改变和 UUID 不匹配均在写前停止',async t=>{
 const f=await setup(t);
 await assert.rejects(runReferenceSession({...f.args,readIdentity:async()=>({...f.args.grant,backup_verified:true,copy_uuid:'other'})}),/UUID/);
 assert.equal(f.writes.length,0);
});
test('Catalog 参考预览改变后的陈旧匹配必须在快照前拒绝',async t=>{
 const stale=await setup(t,{referenceMoved:true});
 await assert.rejects(runReferenceSession(stale.args),/参考预览在分析后已变化/);
 assert.equal(stale.writes.length,0);
});
test('视觉缺席记 REVIEW 并恢复；风格版本复用需要明确区分参考语境',async t=>{
 const f=await setup(t);
 const r=await runReferenceSession({...f.args,review:async({evidence})=>({viewed:false,visual_unavailable:true,verdict:'restore',reference_sha256:a.sha256,target_sha256:evidence.sha256})});
 assert.equal(r.status,'REVIEW');assert.equal(r.restored,true);
 assert.throws(()=>computeMatch({...input,reference:{...a,kind:'style-library'}}),/复查来源/);
 assert.ok(Object.keys(computeMatch({...input,reference:{...a,kind:'style-library'},vision:{...input.vision,review_kind:'saved-style'}}).targets).length);
});
test('XMP 往返离线合约：批准后以外部应用入口读回和恢复，才可登记',async t=>{
 const f=await setup(t), lib=new StyleLibrary(path.join(f.args.logRoot,'style'));
 const style=await lib.save({id:'sample',name:'柔和风格',expectedParent:0,reference:a});
 const candidate=makeXmpCandidate({style,settings:{Shadows2012:8}});
 const grant={...f.args.grant,xmp_sha256:candidate.sha256,xmp_import_confirmed:true};
 const applyPreset=async({photo_id})=>{await f.args.adapter.call('set_develop_settings',{photo_id,settings:candidate.settings});};
 await assert.rejects(runXmpAcceptance({...f.args,candidate,applyPreset}),/授权/);
 const r=await runXmpAcceptance({...f.args,candidate,applyPreset,grant});
 assert.equal(r.status,'PASS');assert.equal(r.restored,true);
 assert.deepEqual(f.state().develop,settings);
 const evidence=JSON.parse(await fs.readFile(path.join(r.dir,'xmp-readback.json'),'utf8'));
 assert.equal((await lib.registerPreset('sample',1,candidate,evidence)).status,'PASS');
 await assert.rejects(lib.registerPreset('sample',1,candidate,evidence),/EEXIST/);
});