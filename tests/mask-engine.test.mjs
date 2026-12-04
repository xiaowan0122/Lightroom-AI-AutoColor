import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import jpeg from '../.runtime/npm-cache/_npx/e0b4fda643fc6422/node_modules/jpeg-js/index.js';
import Ajv from '../.runtime/npm-cache/_npx/e0b4fda643fc6422/node_modules/ajv/dist/2020.js';
import {capabilities,resolveLocal,planMasks} from '../src/mask-plan.mjs';
import {MaskExecutor} from '../src/mask-executor.mjs';
import {digest} from '../src/decision.mjs';
import {previewData} from '../src/executor.mjs';
import {compareMaskState,readMasks} from '../src/mask-recovery.mjs';

const wrapped=v=>({structuredContent:v});
const context={catalog:'offline-fixture',version:'12.3'};
const region={id:'leaf',kind:'vegetation',present:true};
const entry={name:'AI_浮叶',type:'subject',region_id:'leaf',reason:'合成场景验证',confidence:.8,parameter_mode:'relative',adjustments:{local_Exposure:.1}};
const input={photo_id:2730,mode:'local-only',preview_sha256:'a'.repeat(64),pixel_sha256:'b'.repeat(64),regions:[region]};
const temp=fileURLToPath(new URL('../.runtime/tmp/',import.meta.url));await fs.mkdir(temp,{recursive:true});
function jpegResponse(level){
 return {structuredContent:{photo_id:2730,width:4,height:4},content:[{type:'image',data:jpeg.encode({width:4,height:4,data:Buffer.alloc(64,level)},90).data.toString('base64')}]};
}
async function fixture({enabled=true,restoreLeaves=false,unknown=false,serverUnknown=false,duplicate=false,stale=false,conflict=false,badRead=false}={}){
 const calls=[];let requested,created=false,exposure=0,snapName;
 const existing={id:'existing',name:'用户蒙版',tools:[{id:'old-tool',type:'aiSelection',subtype:'background'}]};
 const createdMask={id:'new',name:'新蒙版',tools:[{id:'new-tool',type:'aiSelection',subtype:'subject'}]};
 const adapter={async call(name,args){
  calls.push({name,args});const res={success:true,photo_id:args.photo_id};
  switch(name){
  case 'get_photo_metadata':return wrapped({photos:[{id:2571,developSettings:{exposure:0}},{id:2730,isVirtualCopy:true,virtualCopy:{masterPhotoId:2571},developSettings:{exposure:.12}}]});
  case 'list_masks':{
   const masks=args.photo_id===2571?[]:[existing,...(created?[createdMask]:[])];return wrapped({...res,masks,count:masks.length});
  }
  case 'get_mask':return wrapped({...res,mask_id:args.mask_id,adjustments:{local_Exposure:args.mask_id==='new'?exposure:conflict&&created?.2:0},curves:{}});
  case 'get_photo_preview':return jpegResponse(exposure&&!stale?155:80);
  case 'create_develop_snapshot':snapName=args.name;return wrapped({...res,snapshot:{id:'snap'}});
  case 'list_develop_snapshots':return wrapped({...res,snapshots:[{id:'snap',name:snapName},...(duplicate?[{id:'snap',name:snapName}]:[])]});
  case 'create_mask':created=true;if(unknown)throw Error('创建后连接超时');if(serverUnknown)return {isError:true,content:[{type:'text',text:'MASK_CREATE_STATE_UNKNOWN'}]};return wrapped({...res,type:'subject',mask_id:'new'});
  case 'set_mask_adjustments':requested=args.adjustments;exposure=badRead?.05:requested.local_Exposure;return wrapped({...res,mask_id:'new'});
  case 'apply_develop_snapshot':if(!restoreLeaves){created=false;exposure=0;}return wrapped({...res,snapshot_id:'snap'});
  default:throw Error(name);
  }
 }};
 const baseline=previewData(jpegResponse(80));
 const plan={...planMasks(input),mask_plan:[entry],write_status:'controlled-trial',context_fingerprint:digest(context),operation_id:randomUUID(),preview_sha256:baseline.sha256,pixel_sha256:baseline.pixel_sha256};
 const logRoot=await fs.mkdtemp(path.join(temp,'mask-test-')),lockPath=path.join(logRoot,'workflow.lock');
 const executor=new MaskExecutor({adapter,context:async()=>context,logRoot,lockPath,trialGate:()=>enabled,wait:async()=>{}});
 return {calls,adapter,plan,logRoot,lockPath,run:()=>executor.trial(plan,{retainedGlobal:{exposure:.12},review:async({sha256})=>({sha256,viewed:true,coverage_verified:false,natural:true})})};
}
test('工具出现不开放写入，几何能力不支持',()=>{const rules=capabilities(['list_masks','create_mask','create_gradient_mask'].map(name=>({name})));assert.equal(rules.find(x=>x.name==='list_masks').status,'SUPPORTED');assert.equal(rules.find(x=>x.name==='create_mask').status,'UNVERIFIED');assert.equal(rules.find(x=>x.name==='create_gradient_mask').status,'UNSUPPORTED');assert.ok(rules.every(x=>!x.production_write));});
test('倒影禁止当真实天空；全局模式不生成局部操作',()=>{assert.throws(()=>planMasks({...input,candidates:[{...entry,type:'sky'}]}),/真实天空/);assert.deepEqual(planMasks({...input,mode:'global',candidates:[entry]}).suggestions,[]);});
test('局部模式可建议，但不给未验收类型生成执行项',()=>{const r=planMasks({...input,candidates:[entry]});assert.equal(r.suggestions.length,1);assert.deepEqual(r.mask_plan,[]);assert.throws(()=>planMasks({...input,candidates:Array(4).fill(entry)}));});
test('绝对和相对只计算一次并拒绝未知键、缺失基线和越界',()=>{assert.equal(resolveLocal(entry,{local_Exposure:1}).local_Exposure,1.1);assert.equal(resolveLocal({...entry,parameter_mode:'absolute'},{local_Exposure:1}).local_Exposure,.1);assert.throws(()=>resolveLocal(entry,{}));assert.throws(()=>resolveLocal(entry,{local_Exposure:4}));assert.throws(()=>resolveLocal({...entry,adjustments:{local_Noise:10}},{local_Noise:0}));});
test('Schema核验建议专用方案不能注入可执行项',async()=>{const validation=new Ajv().compile(JSON.parse(await fs.readFile(new URL('../schemas/mask_plan.schema.json',import.meta.url),'utf8')));const p=planMasks(input);assert.ok(validation(p),JSON.stringify(validation.errors));assert.equal(validation({...p,mask_plan:[entry]}),false);});
test('恢复比较独立识别主照片、局部滑块和组件残留',()=>{const a={copy_global:{},master_global:{},copy_masks:[],master_masks:[]};assert.deepEqual(compareMaskState(a,{...a,master_global:{exposure:1},copy_masks:[{mask:{tools:[1]}}]}).differences,['master_global','copy_masks']);});
test('错误photo_id的只读响应拒绝',async()=>{await assert.rejects(readMasks({call:async()=>wrapped({success:true,photo_id:2571,count:0,masks:[]})},2730),/目标不符/);});
test('真实 12.3 空 unavailable 数组表示完整，不隐藏非空读回错误',async()=>{
 const reading={success:true,photo_id:2730,mask_id:'m',adjustments:{local_Exposure:0},curves:{main:[0,0,255,255]},unavailable:{adjustments:[],curves:[]}};
 const adapter={call:async name=>wrapped(name==='list_masks'?{success:true,photo_id:2730,count:1,masks:[{id:'m',tools:[]}]}:reading)};
 assert.equal((await readMasks(adapter,2730))[0].read.adjustments.local_Exposure,0);
 reading.unavailable.curves=['red'];await assert.rejects(readMasks(adapter,2730),/详情不完整/);
});
test('离线：关闭实机能力门时不写快照和蒙版',async()=>{const f=await fixture({enabled:false});await assert.rejects(f.run(),/能力或授权/);assert.equal(f.calls.length,0);});
test('离线：快照回读重复时不创建蒙版',async()=>{const f=await fixture({duplicate:true});await assert.rejects(f.run(),/快照回读/);assert.ok(!f.calls.some(x=>x.name==='create_mask'));});
test('离线：真实流程合约限制副本、单次写入、保留既有蒙版并恢复',async()=>{const f=await fixture();const r=await f.run();assert.equal(r.status,'PASS');assert.equal(r.result.coverage,'SKIP');const writes=f.calls.filter(c=>['create_mask','set_mask_adjustments','apply_develop_snapshot'].includes(c.name));assert.deepEqual(writes.map(x=>x.name),['create_mask','set_mask_adjustments','apply_develop_snapshot']);assert.ok(writes.every(x=>x.args.photo_id===2730));assert.ok(!f.calls.some(x=>/delete/.test(x.name)));await assert.rejects(f.run(),/EEXIST/);});
test('离线：MCP成功但新蒙版残留标FAIL',async()=>{const f=await fixture({restoreLeaves:true});const r=await f.run();assert.equal(r.status,'FAIL');assert.deepEqual(r.restoration.differences,['copy_masks']);f.plan.operation_id=randomUUID();await assert.rejects(f.run(),/待人工核验/);});
test('离线：创建未知状态不重试、不盲目恢复',async()=>{const f=await fixture({unknown:true});const r=await f.run();assert.equal(r.status,'FAIL');assert.match(r.restoration.error,/未知/);assert.equal(f.calls.filter(x=>x.name==='create_mask').length,1);assert.ok(!f.calls.some(x=>x.name==='apply_develop_snapshot'));});
test('离线：MCP错误响应保留现场、只读查差异，新操作编号也不能重试',async()=>{const f=await fixture({serverUnknown:true});const r=await f.run();assert.equal(r.status,'FAIL');assert.match(r.fault,/MASK_CREATE_STATE_UNKNOWN/);const evidence=JSON.parse(await fs.readFile(path.join(f.logRoot,f.plan.operation_id,'unknown-mask-state.json'),'utf8'));assert.deepEqual(evidence.added,['new']);assert.ok(!f.calls.some(x=>['apply_develop_snapshot','set_mask_adjustments','delete_masks'].includes(x.name)));f.plan.operation_id=randomUUID();await assert.rejects(f.run(),/待人工核验/);assert.equal(f.calls.filter(x=>x.name==='create_mask').length,1);});
test('离线：已有项目锁时不访问MCP，也不清除其他任务的锁',async()=>{const f=await fixture();await fs.writeFile(f.lockPath,'held');await assert.rejects(f.run(),/EEXIST/);assert.equal(f.calls.length,0);assert.equal(await fs.readFile(f.lockPath,'utf8'),'held');});
test('离线：旧预览和滑块读回错误均触发已知状态恢复',async()=>{for(const options of [{stale:true},{badRead:true}]){const f=await fixture(options);const r=await f.run();assert.equal(r.status,'FAIL');assert.equal(r.restoration.status,'PASS');}});
test('离线：已存在蒙版变化停止后续写入',async()=>{const f=await fixture({conflict:true});const r=await f.run();assert.equal(r.status,'FAIL');assert.match(r.fault,/已有蒙版/);assert.ok(!f.calls.some(x=>x.name==='set_mask_adjustments'));});
