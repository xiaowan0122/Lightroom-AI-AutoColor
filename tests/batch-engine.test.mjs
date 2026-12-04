
import test from 'node:test';
import Ajv from '../.runtime/npm-cache/_npx/e0b4fda643fc6422/node_modules/ajv/dist/ajv.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {resolveScope,indexRows,cacheKey,BatchAnalysisCache} from '../src/batch-source.mjs';
import {groupPhotos,planBatch,planDigest,assessBatchPreview} from '../src/batch-plan.mjs';
import {runBatch,batchSettings} from '../src/batch-executor.mjs';
import {authorizeBatch,openBatchJournal,signalPause} from '../src/batch-task.mjs';

const h=s=>s.repeat(64);
const buckets=()=>Object.fromEntries(['Red','Orange','Yellow','Green','Aqua','Blue','Purple','Magenta'].map(k=>[k,{share:.08,hue_offset:0,chroma:.17,lightness:.4}]));
const tone=m=>({p05:.07,p25:m-.11,p50:m,p75:m+.13,p95:.85,black_clip:0,white_clip:0,toe:.12,shoulder:.2});
function preview(m=.40,hash='a'){
 return {width:256,height:192,requested_size:256,render_spec:'lr-test',sha256:h(hash),pixel_sha256:h(hash),features:{
  tone:tone(m),color:{chroma:.19,neutral_share:.18,warmth:.02,magenta:0,buckets:buckets(),
   bands:Array.from({length:3},()=>({share:.2,warmth:0,magenta:0}))},texture:{edge_energy:.03,sample_share:.3}}};
}
const identity=(id)=>({copy_id:id,master_id:id+10,catalog_path:'catalog',source_path:'/photo'+id,
 copy_uuid:'uuid-'+id,master_uuid:'master-'+id,copy_process_version:'11',master_process_version:'11',backup_sha256:h('c')});
function photo(id,m=.4){
 return {id,filename:id+'.ARW',is_virtual:true,format:'RAW',identity:identity(id),uuid:'uuid-'+id,process_version:'11',
 baseline:{exposure:0,vibrance:0,temperature:5600,shadows:0,highlights:0,contrast:0,whites:0,blacks:0,texture:0},
 masks:[],stats:{histogram:[.2,.4,.4]},preview:preview(m),exif:{dateTimeOriginal:'2026/11/29 15:12:00',cameraModel:'camera',lens:'lens',isoSpeedRating:'ISO 100',aperture:'ƒ / 4',shutterSpeed:'1/50'}};
}
const vision=(p,scene='landscape',light='front')=>({viewed:true,scene,light,subject:scene,preview_sha256:p.preview.sha256,notes:'真实观察记录'});
const capture=photos=>({photos,photo_ids:photos.map(p=>p.id),catalog_identity:'catalog'});
const result=photos=>({content:[{type:'text',text:JSON.stringify({photos})}]});
function data(options={}){
 const src=[photo(101),photo(102,.56)];
 const plan=planBatch({capture:capture(src),visual:Object.fromEntries(src.map(x=>[x.id,vision(x)])),...options});
 const grant={purpose:'stage8-batch-acceptance',confirmed:true,batch_id:plan.batch_id,plan_sha256:planDigest(plan),
  expires_at:Date.now()+3600000,actions:['apply','recover','cancel-keep','cancel-restore'],targets:src.map(p=>p.identity)};
 return {src,plan,grant};
}
const kv={Exposure2012:'exposure',Temperature:'temperature',Vibrance:'vibrance',Shadows2012:'shadows',Highlights2012:'highlights',
 Contrast2012:'contrast',Whites2012:'whites',Blacks2012:'blacks',Texture:'texture'};
async function fixture(t,options){
 const {src,plan,grant}=data(options), dir=await fs.mkdtemp(path.join(os.tmpdir(),'lr-batch-stage8-'));
 const lockPath=path.join(dir,'lock');
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const snapshots=new Map(), calls=[], photos=new Map(src.map(p=>[p.id,{id:p.id,source:p.identity.source_path,
  virtual:true,master:p.identity.master_id,format:p.format,develop:structuredClone(p.baseline),masks:[]}]));
 const io={
  async identity(p){return p.identity;},
  async read(id){return structuredClone(photos.get(id)??{id,develop:{exposure:0},masks:[]});},
  async list(id){return (snapshots.get(id)??[]).map(x=>x.s);},
  async create(id,name){
   calls.push(['snapshot',id]);const s={id:randomUUID(),name};
   snapshots.set(id,[...(snapshots.get(id)??[]),{s,state:await io.read(id)}]);return s;
  },
  async set(id,settings){
   calls.push(['set',id]);
   for(const [k,v] of Object.entries(settings)){assert.ok(kv[k]);photos.get(id).develop[kv[k]]=v;}
  },
  async restore(id,snap){
   calls.push(['restore',id]);photos.set(id,structuredClone(snapshots.get(id).find(x=>x.s.id===snap).state));
  },
  async preview(id,unused,name){return {...preview(.4,name==='before'?'a':name.startsWith('after-1')?'d':'b'),path:name};}
 };
 let review=async({after})=>({viewed:true,preview_sha256:after.sha256,verdict:'PASS',notes:'观察肤色、光影和背景'});
 return {plan,grant,photos,calls,dir,io,lockPath,snapshots,
  setReview(fn){review=fn;}, run:(action='apply',scope={},opt={})=>runBatch({plan,grant,io,dir,lockPath,review,sleep:async()=>{},action,scope,...opt})};
}
test('批量采集范围从多选一次冻结',async()=>{
 let calls=0;const adapter={async call(name,params){calls++;assert.equal(name,'get_selected_photos');assert.equal(params.limit,21);return result([{id:2},{id:7}]);}};
 assert.deepEqual(await resolveScope(adapter),[2,7]);assert.equal(calls,1);
});
test('重复 ID 去重，超范围和响应中重复或意外 ID 拒绝',async()=>{
 assert.deepEqual(await resolveScope(null,{type:'ids',value:['7',7,8]}),[7,8]);
 await assert.rejects(resolveScope(null,{type:'ids',value:Array.from({length:21},(_,i)=>i+1)}),/20/);
 assert.throws(()=>indexRows([{id:7},{id:7}],[7],'id'),/重复/);
 assert.throws(()=>indexRows([{id:8}],[7],'id'),/身份/);
});
test('指定收藏夹和目录不扩展到子目录或整个 Catalog',async()=>{
 const adapter={async call(name,params){assert.equal(params.offset,0);
  if(name==='get_folder_photos')assert.equal(params.include_subfolders,false);
  else assert.equal(params.collection_name,'测试照片');return result([{id:1}]);}};
 assert.deepEqual(await resolveScope(adapter,{type:'folder',value:'E:\\photos'}),[1]);
 assert.deepEqual(await resolveScope(adapter,{type:'collection',value:'测试照片'}),[1]);
 await assert.rejects(resolveScope(adapter,{type:'folder',value:'a'}),/范围/);
});
test('组内相似场景共享代表，明显不同亮度独立',()=>{
 const a=photo(1),b=photo(2,.42),c=photo(3,.77);
 const groups=groupPhotos([a,b,c],{1:vision(a),2:vision(b),3:vision(c)});
 assert.deepEqual(groups.map(g=>g.photo_ids),[[1,2],[3]]);
 assert.ok(groups[0].photo_ids.includes(groups[0].representative_id));
});
test('连拍时间相同也不能把人物和建筑混成同组',()=>{
 const a=photo(1),b=photo(2);
 assert.equal(groupPhotos([a,b],{1:vision(a,'portrait'),2:vision(b,'architecture')}).length,2);
});
test('统一风格各算曝光，相同曝光基线也不复制',()=>{
 const {plan}=data({style:'autumn-gold'});
 assert.notEqual(plan.photo_plans[0].targets.Exposure2012,plan.photo_plans[1].targets.Exposure2012);
 assert.equal(plan.photo_plans[0].style,plan.photo_plans[1].style);
});
test('节省模式不得将未看缩略图的照片标作逐张视觉通过',()=>{
 const a=photo(1),b=photo(2,.41),c=photo(3,.73);
 const plan=planBatch({capture:capture([a,b,c]),mode:'economy',visual:{1:vision(a)}});
 assert.deepEqual(plan.photo_plans.map(x=>x.visual),['INDIVIDUAL','REPRESENTATIVE_ONLY','REVIEW']);
});
test('参考模式严格颜色维度，参考照片不能作为目标',()=>{
 const a=photo(101),r={...preview(.61,'b'),photo_id:101,kind:'lightroom-preview'};
 r.features.color.chroma=.42;
 const plan=planBatch({capture:capture([a]),reference:r,mode:'reference',intent:'只匹配颜色',
 visual:{101:{...vision(a),reference_sha256:r.sha256,target_sha256:a.preview.sha256,scene_relation:'similar',skin:'absent'}}});
 assert.equal(plan.photo_plans[0].eligible,false);
 assert.ok(Object.keys(plan.photo_plans[0].targets).length);
 assert.ok(!('Exposure2012' in plan.photo_plans[0].targets));
});
test('白名单拒绝越界、自动蒙版、裁剪、锐化和未验证写入',()=>{
 const a=photo(101);
 for(const [k,v] of [['Exposure2012',6],['CreateMask',2],['CropAngle',1],['Sharpness',2]])
  assert.throws(()=>batchSettings(a,{[k]:v}));
});
test('缓存绑定解码像素、尺寸、PV、身份、蒙版和显影状态',()=>{
 const a=photo(101), x={identity:{catalog_path:'a',uuid:a.uuid,process_version:a.process_version},baseline:a.baseline,preview:a.preview,masks:[]};
 const c=new BatchAnalysisCache();c.put(x,{result:'classification'});assert.deepEqual(c.get(structuredClone(x)),{result:'classification'});
 assert.equal(c.hits,1);
 for(const patch of [{baseline:{...a.baseline,exposure:.01}},{masks:[{id:'foo'}]},
  {preview:{...a.preview,pixel_sha256:h('b')}},{preview:{...a.preview,width:360}},{identity:{...x.identity,process_version:'15'}}])
  assert.notEqual(cacheKey(x),cacheKey({...x,...patch}));
});
test('视觉复查不能借旧哈希或重复渲染通过',()=>{
 const a=preview(),b=preview(.4,'b');assert.equal(assessBatchPreview(a,a).status,'REVIEW');
 assert.equal(assessBatchPreview(a,b,{viewed:true,preview_sha256:a.sha256,verdict:'PASS',notes:'not current'}).status,'REVIEW');
});
test('批次范围必须绑定计划摘要、目标身份、禁止已有四张与参考',()=>{
 const {plan,grant}=data();
 assert.throws(()=>authorizeBatch(plan,{...grant,targets:[...grant.targets].reverse()}));
 for(const id of [2571,2730,3719,4023]){
  const p=photo(id),locked=planBatch({capture:capture([p]),visual:{[id]:vision(p)}});
  assert.throws(()=>authorizeBatch(locked,{...grant,batch_id:locked.batch_id,plan_sha256:planDigest(locked),targets:[p.identity]}),/保护/);
 }
 assert.throws(()=>authorizeBatch(plan,{...grant,plan_sha256:'other'}),/计划/);
});
test('每张独立快照、全量回读、单张恢复、再恢复整批',async t=>{
 const f=await fixture(t),applied=await f.run();
 assert.equal(applied.task_status,'SUCCESS');
 assert.notEqual(applied.rows[0].snapshot.id,applied.rows[1].snapshot.id);
 assert.match(applied.rows[0].snapshot.name,/_101_/);
 assert.equal(applied.rows[0].readback.status,'PASS');
 assert.deepEqual((await f.run('recover',{id:101})).rows.map(r=>r.status),['ROLLED_BACK','SUCCESS']);
 assert.deepEqual((await f.run('recover')).rows.map(r=>r.status),['ROLLED_BACK','ROLLED_BACK']);
 assert.ok(f.calls.every(([,id])=>[101,102].includes(id)));
});
test('恢复组仅作用于该组',async t=>{
 const f=await fixture(t);await f.run();
 const rows=(await f.run('recover',{group:f.plan.photo_plans[0].group_id})).rows;
 assert.equal(rows[0].status,'ROLLED_BACK');
 if(f.plan.groups.length>1)assert.equal(rows[1].status,'SUCCESS');
});
test('单张调用失败标为 UNKNOWN，不重试且不触及下一张',async t=>{
 const f=await fixture(t);f.io.set=async id=>{f.calls.push(['fail',id]);throw Error('调用超时');};
 assert.equal((await f.run()).rows[0].status,'UNKNOWN');
 assert.equal((await f.run('resume')).rows[0].status,'UNKNOWN');
 assert.deepEqual(f.calls,[['snapshot',101],['fail',101]]);
});
test('发现用户手动修改，恢复 REVIEW 不覆盖',async t=>{
 const f=await fixture(t);await f.run();f.photos.get(101).develop.exposure=.83;
 const r=await f.run('recover');assert.equal(r.rows[0].recovery.status,'REVIEW');
 assert.equal(f.photos.get(101).develop.exposure,.83);assert.ok(!f.calls.some(([op])=>op==='restore'));
});
for(const [label,key,value] of [['Catalog 切换','catalog_path','other'],['UUID 不符','copy_uuid','other'],['PV 变化','copy_process_version','15']]){
 test(label+' 阻止本批快照和显影写入',async t=>{
  const f=await fixture(t);f.io.identity=async p=>({...p.identity,[key]:value});
  assert.equal((await f.run()).task_status,'PAUSED');assert.deepEqual(f.calls,[]);
 });
}
test('身份超时禁止写入',async t=>{
 const f=await fixture(t);f.io.identity=async()=>{throw new Error('SDK 无响应');};
 const res=await f.run();assert.equal(res.task_status,'PAUSED');assert.match(res.error,/无响应/);assert.deepEqual(f.calls,[]);
});
test('身份在安全读回时暂停，继续不会重写已经成功的照片',async t=>{
 const f=await fixture(t);
 f.setReview(async({row,after})=>{
  if(row.id===101)await signalPause(f.dir);
  return {viewed:true,preview_sha256:after.sha256,verdict:'PASS',notes:'观察画面'};
 });
 assert.equal((await f.run()).task_status,'PAUSED');
 assert.equal((await f.run('resume')).task_status,'SUCCESS');
 assert.equal(f.calls.filter(([op,id])=>op==='set'&&id===101).length,1);
});
test('取消保留与取消恢复的 Lightroom 行为独立',async t=>{
 const f=await fixture(t);await f.run();await f.run('cancel-keep');
 assert.ok(!f.calls.some(([op])=>op==='restore'));
 const g=await fixture(t);await g.run();await g.run('cancel-restore');
 assert.equal(g.calls.filter(([op])=>op==='restore').length,2);
});
test('视觉失败有安全回读则自动恢复；策略允许继续下一张',async t=>{
 const f=await fixture(t);
 f.setReview(async({row,after})=>({viewed:true,preview_sha256:after.sha256,verdict:row.id===101?'FAIL':'PASS',notes:'局部光影复查'}));
 const r=await f.run('apply',{}, {continueOnSafeFailure:true});
 assert.deepEqual(r.rows.map(x=>x.status),['ROLLED_BACK','SUCCESS']);
});
test('恢复故障停止后续恢复且标 UNKNOWN',async t=>{
 const f=await fixture(t);await f.run();f.io.restore=async id=>{f.calls.push(['broken',id]);throw Error('超时');};
 const s=await f.run('recover');assert.equal(s.rows[0].status,'UNKNOWN');assert.equal(s.rows[1].status,'SUCCESS');
});
test('0% 不发快照、显影、预览或恢复调用',async t=>{
 const f=await fixture(t,{strength:0});
 f.io.read=async()=>{throw Error('应该无 Lightroom 调用');};
 assert.equal((await f.run()).task_status,'SUCCESS');assert.deepEqual(f.calls,[]);
});
test('持久化中断写入重开后不执行；保护用户原先蒙版',async t=>{
 const f=await fixture(t);const j=await openBatchJournal(f.dir,f.plan);
 const s=j.get();s.rows[0].status='APPLYING';await j.save(s);
 f.photos.get(101).masks=[{id:'user-mask'}];
 assert.equal((await f.run('resume')).rows[0].status,'UNKNOWN');
 assert.deepEqual(f.photos.get(101).masks,[{id:'user-mask'}]);assert.deepEqual(f.calls,[]);
});

test('批次计划用正式 Schema 验证，拒绝添加写蒙版字段',async()=>{
 const ajv=new Ajv();ajv.addFormat('date-time',value=>Number.isFinite(Date.parse(value)));
 const check=ajv.compile(JSON.parse(await fs.readFile(new URL('../schemas/batch_plan.schema.json',import.meta.url),'utf8')));
 const {plan}=data();assert.equal(check(plan),true,JSON.stringify(check.errors));
 assert.equal(check({...plan,photo_plans:[{...plan.photo_plans[0],mask_writes:[]}]}),false);
});
test('逆光人物不因亮背景被压暗，统一模式可仅匹配颜色',()=>{
 const a=photo(101,.65), c=capture([a]),visual={101:vision(a,'portrait','back')};
 const x=planBatch({capture:c,visual,mode:'unified',style:'autumn-gold'});
 assert.ok((x.photo_plans[0].targets.Exposure2012??0)>=0);
 const y=planBatch({capture:c,visual,mode:'unified',style:'autumn-gold',intent:'仅匹配颜色 色彩强度30% 不过度饱和'});
 assert.ok(Object.keys(y.photo_plans[0].targets).every(k=>['Temperature','Vibrance'].includes(k)));
});
test('恢复通信后可续跑，临时身份失败不把这张永久标成已跳过',async t=>{
 const f=await fixture(t);const source=f.io.identity;
 f.io.identity=async()=>{throw Error('SDK 临时不可用');};
 assert.equal((await f.run()).rows[0].status,'REVIEW');
 f.io.identity=source;
 assert.equal((await f.run('resume')).task_status,'SUCCESS');
 assert.equal(f.calls.filter(([op])=>op==='set').length,2);
});
test('两轮微调上限且旧预览不能获准继续',async t=>{
 const f=await fixture(t);f.grant.allow_refinement=true;
 f.io.preview=async(id,unused,name)=>({...preview(.4,name==='before'?'a':name.startsWith('after-2')?'d':name.startsWith('after-1')?'c':'b'),path:name});
 f.setReview(async({row,after})=>({viewed:true,verdict:'REFINE',preview_sha256:after.sha256,notes:'小幅调整',targets:{Vibrance:row.applied.develop.vibrance+1}}));
 await f.run();
 await f.run('resume');
 await f.run('resume');
 const s=await f.run('resume');
 assert.equal(s.rows[0].round,2);
 assert.equal(s.rows[0].status,'REVIEW');
 assert.equal(f.calls.filter(([op,id])=>op==='set'&&id===101).length,3);
});
test('Lightroom 预览等比例但规格不同必须人工核对构图，拒绝不同构图',()=>{
 const a={...preview(),width:1500,height:844,photo_id:71,requested_size:1024};
 const b={...preview(.42,'b'),width:1280,height:720,photo_id:71,requested_size:1024};
 const v={viewed:true,same_framing:true,preview_sha256:b.sha256,verdict:'PASS',notes:'核对了画面边界'};
 assert.equal(assessBatchPreview(a,b,v).status,'PASS');
 assert.equal(assessBatchPreview(a,b,{...v,same_framing:false}).status,'REVIEW');
 assert.equal(assessBatchPreview(a,{...b,height:730},v).status,'REVIEW');
 assert.equal(assessBatchPreview(a,{...b,photo_id:72},v).status,'REVIEW');
});