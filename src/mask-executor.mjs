import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ColorExecutor,decode,previewData} from './executor.mjs';
import {digest} from './decision.mjs';
import {equal} from './parameters.mjs';
import {basicTypes,resolveLocal} from './mask-plan.mjs';
import {readMasks,maskResponse,compareMaskState,verifySnapshotRestoration} from './mask-recovery.mjs';
import {acquireLock} from './workflow-lock.mjs';

// 只实现一次创建、一次局部写入、验证并恢复的验收事务。
// 实机 CLI 不接此写路径；候选插件和实机恢复须先通过验收。
const defaultLock=fileURLToPath(new URL('../.runtime/color-workflow.lock',import.meta.url));
export class MaskExecutor{
 constructor({adapter,context,logRoot,lockPath=defaultLock,trialGate=()=>false,wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))}){
  Object.assign(this,{adapter,context,logRoot,lockPath,trialGate,wait});this.busy=false;
 }
 async state(){
  const photos=await new ColorExecutor(this).photos();
  return {copy_global:photos.copy.developSettings,master_global:photos.master.developSettings,
   copy_masks:await readMasks(this.adapter,2730),master_masks:await readMasks(this.adapter,2571)};
 }
 async trial(plan,{retainedGlobal,review}={}){
  if(this.busy)throw Error('局部验收已在运行');
  this.busy=true;
  let release;
  try{
   release=await acquireLock(this.lockPath);
   const unresolved=await fs.stat(this.lockPath+'.mask-unresolved').then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;});
   if(unresolved)throw Error('上一次蒙版写入或恢复仍待人工核验，停止写入');
   return await this.#runTrial(plan,{retainedGlobal,review});
  }
  finally{try{if(release)await release();}finally{this.busy=false;}}
 }
 async #runTrial(plan,{retainedGlobal,review}){
  if(plan?.photo_id!=='2730'||!Array.isArray(plan.mask_plan))throw Error('仅允许测试副本2730');
  if(!plan.mask_plan.length)return {status:'NOOP',writes:0};
  const [entry]=plan.mask_plan;
  if(plan.mask_plan.length!==1||plan.mode!=='local-only'||plan.write_status!=='controlled-trial'||!basicTypes.includes(entry?.type)||!/^AI_.+/.test(entry?.name)||!entry?.reason||typeof review!=='function'||!/^[a-f0-9-]{36}$/i.test(plan.operation_id)||!plan.regions?.some(r=>r.id===entry.region_id&&r.present===true))throw Error('首次验收仅允许一个具备真实区域依据的受控局部蒙版');
  if(entry.type==='sky'&&!plan.regions?.some(r=>r.id===entry.region_id&&r.kind==='sky'&&r.present===true))throw Error('当前区域没有真实天空');
  const ctx=await this.context();
  if(plan.context_fingerprint!==digest(ctx)||!await this.trialGate({context:ctx,type:entry.type}))throw Error('实机能力或授权门未通过');
  const guard=async()=>{if(!equal(await this.context(),ctx))throw Error('Catalog或照片身份变化');};
  const baseline=await this.state();
  if(!retainedGlobal||!equal(baseline.copy_global,retainedGlobal))throw Error('阶段5成果与当前基线不一致');
  const preview=async()=>previewData(await this.adapter.call('get_photo_preview',{photo_id:2730,size:2048}));
  const before=await preview();
  if(before.sha256!==plan.preview_sha256||before.pixel_sha256!==plan.pixel_sha256)throw Error('最新预览与规划不一致');
  const changes=resolveLocal(entry,Object.fromEntries(Object.keys(entry.adjustments).map(k=>[k,0])));
  if(Object.keys(changes).length!==1||Object.keys(entry.adjustments).length!==1||Object.entries(changes).some(([k,v])=>Math.abs(v)>(k==='local_Exposure'?0.15:10)))throw Error('首次验收仅支持一个小幅局部参数');
  await fs.mkdir(this.logRoot,{recursive:true});const dir=path.join(this.logRoot,plan.operation_id);await fs.mkdir(dir);
  const save=(name,data)=>fs.writeFile(path.join(dir,name+'.json'),JSON.stringify(data,null,2),{flag:'wx'});
  const call=(name,args)=>this.adapter.call(name,{photo_id:2730,...args});
  await save('baseline',{ctx,baseline,plan});
  await guard();if(compareMaskState(baseline,await this.state()).status!=='PASS')throw Error('写前基线变化');
  const name='AI_MCP_TEST_BACKUP_STAGE6_'+plan.operation_id;
  const snap=maskResponse(await call('create_develop_snapshot',{name,replace:false}),2730);
  const id=snap.snapshot?.id;
  const list=decode(await call('list_develop_snapshots',{}));
  if(!id||String(list.photo_id)!=='2730'||list.snapshots?.filter(s=>s.id===id&&s.name===name).length!==1)throw Error('快照回读失败');
  await save('snapshot',{id,name});
  await guard();if(compareMaskState(baseline,await this.state()).status!=='PASS')throw Error('快照后基线变化');
  let fault,restoration,result,started=false,pending=false,protectConflict=false;
  try{
   await save('create-intent',{type:entry.type,photo_id:2730});
   started=true;pending=true;
   const rawCreated=await call('create_mask',{type:entry.type});
   const created=maskResponse(rawCreated,2730);
   if(!created.mask_id||created.type!==entry.type||baseline.copy_masks.some(x=>x.mask.id===created.mask_id))throw Error('新蒙版ID不可信');
   await save('created',{name:entry.name,mask_id:created.mask_id,result:created});
   const inspectNew=async()=>{
    const state=await this.state();
    const current=state.copy_masks.find(x=>x.mask.id===created.mask_id);
    if(compareMaskState(baseline,{...state,copy_masks:state.copy_masks.filter(x=>x.mask.id!==created.mask_id)}).status!=='PASS'){protectConflict=true;throw Error('已有蒙版或主副全局状态变化');}
    if(!current?.mask.tools.some(t=>t.type==='aiSelection'&&(t.subtype===entry.type||(entry.type==='background'&&t.subtype==='object'))))throw Error('计算结果缺少指定蒙版组件');
    return current;
   };
   const fresh=await inspectNew();
   pending=false;
   const wanted=resolveLocal(entry,fresh.read.adjustments);
   if(!equal(wanted,changes))throw Error('新蒙版不处于预期中性基线');
   await save('slider-intent',{mask_id:created.mask_id,adjustments:wanted});
   await guard();
   if(!equal(await inspectNew(),fresh)){protectConflict=true;throw Error('新蒙版局部基线变化');}
   pending=true;const rawWritten=await call('set_mask_adjustments',{mask_id:created.mask_id,adjustments:wanted});
   const written=maskResponse(rawWritten,2730);if(written.mask_id!==created.mask_id)throw Error('局部写入目标不符');
   pending=false;
   const after=await inspectNew();const expected={...fresh,read:{...fresh.read,adjustments:{...fresh.read.adjustments,...wanted}}};
   for(const key of Object.keys(wanted)){const v=after.read.adjustments[key];if(Number.isFinite(v)&&Number(v.toFixed(key==='local_Exposure'?2:0))===wanted[key])expected.read.adjustments[key]=v;}
   if(!equal(expected,after))throw Error('局部参数或结构读回不符');
   await save('after',after);
   let image;for(let i=0;i<3;i++){await this.wait(800);image=await preview();if(image.pixel_sha256!==before.pixel_sha256)break;}
   if(image.pixel_sha256===before.pixel_sha256)throw Error('未验证到新预览像素');
   await fs.writeFile(path.join(dir,'after-preview.jpg'),Buffer.from(image.image.data,'base64'),{flag:'wx'});
   const assessment=await review({file:path.join(dir,'after-preview.jpg'),sha256:image.sha256,mask:after.mask});
   if(assessment?.viewed!==true||assessment.sha256!==image.sha256||typeof assessment.coverage_verified!=='boolean'||typeof assessment.natural!=='boolean')throw Error('缺少匹配的真实视觉复查');
   await save('visual-review',assessment);
   result={mask_id:created.mask_id,adjustments:wanted,visual:assessment.natural?'PASS':'FAIL',coverage:assessment.coverage_verified?'PASS':'SKIP'};
  }catch(error){fault=error.message;}
  if(started&&!pending&&!protectConflict){
   try{restoration=await verifySnapshotRestoration({adapter:this.adapter,baseline,readState:()=>this.state(),snapshotId:id,guard});}
   catch(error){restoration={status:'FAIL',error:error.message};}
  }else if(started){
   restoration={status:'FAIL',error:pending?'操作状态未知；等待人工核验，禁止重试或继续写入':'发现外部状态变化；停止并保留证据'};
   await this.#markUnresolved(plan,restoration);
   if(pending){
    // 查询结果仅供核对，差集不能作为自动删除或恢复的授权。
    let evidence;
    try{
     await guard();
     const current=maskResponse(await call('list_masks',{}),2730);
     if(!Array.isArray(current.masks)||current.count!==current.masks.length||current.masks.some(m=>!m.id)||new Set(current.masks.map(m=>m.id)).size!==current.count)throw Error('蒙版清单不完整');
     const before=baseline.copy_masks.map(m=>m.mask.id), after=current.masks.map(m=>m.id);
     evidence={before,after,added:after.filter(x=>!before.includes(x)),missing:before.filter(x=>!after.includes(x))};
    }catch(error){evidence={unavailable:error.message};}
    await save('unknown-mask-state',evidence);
   }
  }
  if(started&&!pending&&!protectConflict&&restoration?.status==='FAIL')await this.#markUnresolved(plan,restoration);
  const summary={status:!fault&&result?.visual==='PASS'&&restoration?.status==='PASS'?'PASS':'FAIL',fault,result,restoration};
  await save('result',summary);return summary;
 }
 async #markUnresolved(plan,restoration){
  await fs.writeFile(this.lockPath+'.mask-unresolved',JSON.stringify({photo_id:plan.photo_id,operation_id:plan.operation_id,restoration},null,2),{flag:'wx'});
 }
}
