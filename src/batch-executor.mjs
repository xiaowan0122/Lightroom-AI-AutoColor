
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {acquireLock} from './workflow-lock.mjs';
import {equal,setPath,parameters,resolveTargets,get} from './parameters.mjs';
import {matchGroup} from './reference-match.mjs';
import {readLightroomState,readLightroomReference,inputFormat} from './reference-source.mjs';
import {readMasks,maskResponse} from './mask-recovery.mjs';
import {decode} from './executor.mjs';
import {digest} from './decision.mjs';
import {assessBatchPreview} from './batch-plan.mjs';
import {authorizeBatch,blockedIds,recoveredTaskStatus,openBatchJournal,pauseRequested,clearPause} from './batch-task.mjs';

const wait=ms=>new Promise(r=>setTimeout(r,ms));
function fail(message,code){return Object.assign(Error(message),{code});}
const still=(a,b,msg)=>{if(!equal(a,b))throw fail(msg,'CONCURRENT');};
const undecided=new Set(['APPLYING','VERIFYING']);
const finished=new Set(['SUCCESS','ROLLED_BACK','FAILED','CANCELLED']);
export const batchSnapshot=(plan,p)=>'AI_MCP_TEST_BACKUP_STAGE8_'+p.id+'_'+plan.batch_id+'_'+p.operation_id;
export function batchSettings(p,targets,baseline=p.baseline){
 if(!targets||Object.getPrototypeOf(targets)!==Object.prototype||Object.keys(targets).some(k=>!matchGroup(k)))throw Error('批次只能写已验证的全局参数');
 return resolveTargets({parameter_mode:'absolute',strength:100,original_settings:baseline,target_settings:targets},{file_format:p.format,verified_extensions:[]});
}
export function createBatchIO(adapter,identity){
 return {
  async identity(p){return identity(await readLightroomState(adapter,p.id));},
  async read(id){
   const p=await readLightroomState(adapter,id);
   return {id:Number(p.id),format:inputFormat(p),source:p.path,virtual:p.isVirtualCopy===true,
    master:Number(p.virtualCopy?.masterPhotoId)||null,develop:p.developSettings,masks:await readMasks(adapter,id)};
  },
  async readProtected(ids){
   const reply=decode(await adapter.call('get_photo_metadata',{photo_ids:ids,sections:['developSettings']}));
   if(reply.missing?.length||reply.photos?.length!==ids.length)throw Error('受保护照片批量显影数据不全');
   return reply.photos.map((p,i)=>{
    if(Number(p.id)!==ids[i]||!p.developSettings)throw Error('受保护照片返回身份或显影不符');
    return {id:Number(p.id),format:inputFormat(p),source:p.path,virtual:p.isVirtualCopy===true,
     master:Number(p.virtualCopy?.masterPhotoId)||null,develop:p.developSettings};
   });
  },
  async list(id){
   const ret=decode(await adapter.call('list_develop_snapshots',{photo_id:id}));
   if(Number(ret.photo_id)!==id||!Array.isArray(ret.snapshots)||new Set(ret.snapshots.map(s=>s.id)).size!==ret.snapshots.length)
    throw Error('快照列表没有返回唯一目标照片 ID 和快照');
   return ret.snapshots;
  },
  async create(id,name){return maskResponse(await adapter.call('create_develop_snapshot',{photo_id:id,name,replace:false}),id).snapshot;},
  async set(id,settings){return maskResponse(await adapter.call('set_develop_settings',{photo_id:id,settings}),id);},
  async restore(id,snapshot_id){
   const ret=maskResponse(await adapter.call('apply_develop_snapshot',{photo_id:id,snapshot_id}),id);
   if(ret.snapshot_id!==snapshot_id)throw Error('恢复返回快照 ID 不一致');
  },
  async preview(id,dir,name){
   const {bytes,evidence}=await readLightroomReference(adapter,id,1024);
   if(evidence.features.tone.white_clip>.995||evidence.features.tone.black_clip>.995)throw Error('Lightroom 预览疑似占位图');
   const file=path.join(dir,id+'-'+name+'.jpg');
   const handle=await fs.open(file,'wx');
   try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
   return {...evidence,path:file};
  }
 };
}
export async function runBatch({plan,grant,io,dir,lockPath,action='apply',scope={},review,now=Date.now,
 sleep=wait,continueOnSafeFailure=false}){
 const apply=['apply','resume'].includes(action), actionAllowed=apply?'apply':action;
 if(!['apply','resume','recover','cancel-keep','cancel-restore'].includes(action))throw Error('批次操作不支持');
 authorizeBatch(plan,grant,actionAllowed,now());
 const unlock=await acquireLock(lockPath);
 try{
  const journal=await openBatchJournal(dir,plan),state=journal.get();
  const save=()=>journal.save(state);
  const ids=[...blockedIds(plan)].filter(x=>Number.isSafeInteger(x)&&x>0).sort((a,b)=>a-b);
  const authorized=()=>authorizeBatch(plan,grant,actionAllowed,now());
  const protectedState=async()=>{
   const all=[];
   for(const id of ids){const p=await io.read(id);if(p?.id!==id)throw Error('受保护照片读回 ID 不符');all.push(p);}
   return all;
  };
  const compareProtected=async({full=false}={})=>{
   if(!full&&io.readProtected){
    const expected=state.protected.map(({masks,...rest})=>rest);
    still(await io.readProtected(ids),expected,'原照片、参考照或历史测试副本发生变化');
   }else still(await protectedState(),state.protected,'受保护照片的显影参数或完整蒙版发生变化');
  };
  const identity=async p=>{
   authorized();
   let current;try{current=await io.identity(p);}catch(e){throw fail(e.message,'IDENTITY');}
   still(current,p.identity,'实时 Catalog、UUID、主副本关系、Process Version、源文件或备份发生变化');
   authorized();
  };
  const read=async p=>{
   await identity(p);const r=await io.read(p.id);
   if(r?.id!==p.id||!r.virtual||r.master!==p.identity.master_id||r.source!==p.identity.source_path||r.format!==p.format||
    !r.develop||!Array.isArray(r.masks))throw fail('目标身份或显影/蒙版读回无效','CONCURRENT');
   if(state.protected)await compareProtected();
   return r;
  };
  const check=async(p,expected)=>{
   const actual=await read(p);still(actual,expected,'显影或蒙版在本轮外发生变化');return actual;
  };
  const snapshotMatches=async(p,r)=>{
   const all=await io.list(p.id);
   if(!r.snapshot?.id||r.snapshot.name!==batchSnapshot(plan,p)||
    all.filter(s=>s.id===r.snapshot.id&&s.name===r.snapshot.name).length!==1)throw Error('操作快照不属于本照片或无法唯一读回');
  };
  const verify=async(p,expected,prior)=>{
   for(let i=0;i<4;i++){
    const value=await read(p);
    if(equal(value,expected))return value;
    if(!equal(value,prior))throw fail('回读发现计划外参数或蒙版变化','CONCURRENT');
    if(i<3)await sleep(350);
   }
   throw fail('尚未观察到预期状态，不自动重发','UNKNOWN');
  };
  const stop=async(r,e,status)=>{
   r.status=status;r.error=e.message;state.error=r.id+'：'+e.message;state.task_status='PAUSED';await save();return state;
  };
  const restore=async(p,r,reason)=>{
   const current=await read(p);
   if(!equal(current,r.applied)){
    r.recovery={status:'REVIEW',reason:'照片在调色后已被手动编辑；保留目前编辑',
     difference:Object.keys(current).filter(k=>!equal(current[k],r.applied?.[k])),
     changed_develop_keys:[...new Set([...Object.keys(current.develop),...Object.keys(r.applied?.develop??{})])].filter(k=>!equal(current.develop[k],r.applied?.develop?.[k]))};
    throw fail(r.recovery.reason,'MANUAL_EDITS');
   }
   await snapshotMatches(p,r);
   await check(p,r.applied);
   r.status='APPLYING';r.pending='restore';await save();
   await identity(p);
   await io.restore(p.id,r.snapshot.id);
   r.status='VERIFYING';await save();
   await verify(p,r.baseline,r.applied);
   r.status='ROLLED_BACK';r.pending=null;r.recovery={status:'PASS',reason,snapshot_id:r.snapshot.id};r.applied=null;await save();
  };
  for(const r of state.rows)if(undecided.has(r.status)||r.status==='UNKNOWN')
   return stop(r,Error('存在中断或未知写入；人工核对日志和 Lightroom 实际状态，禁止自动重复'), 'UNKNOWN');
  if(action==='cancel-keep'){
   // No Lightroom calls: this action cannot erase completed or reviewable Lightroom results.
   for(const r of state.rows)if(!finished.has(r.status)&&!r.applied)r.status='CANCELLED';
   state.task_status='CANCELLED';await save();return state;
  }
  if(apply&&state.task_status==='CANCELLED')throw Error('已取消任务不能继续写入');
  if(apply&&action==='apply'&&await pauseRequested(dir)){state.task_status='PAUSED';await save();return state;}
  if(action==='resume')await clearPause(dir);
  const hasChanges=plan.photo_plans.some(p=>Object.keys(p.targets).length);
  if(!hasChanges&&apply){
   for(const r of state.rows){r.status='SUCCESS';r.quality={status:'SKIP',reason:'0% 或无有效修改'};}
   state.task_status='SUCCESS';await save();return state;
  }
  if(apply&&plan.reference_source?.photo_id){
   const ref=plan.reference_source;
   if(!io.referencePreview||!ref.pixel_sha256||
    (await io.referencePreview(Number(ref.photo_id))).pixel_sha256!==ref.pixel_sha256)throw Error('参考照片真实预览已变化或无法复核');
  }
  if(!state.protected){
   const baseline=await protectedState(), ref=plan.reference_source;
   if(ref?.photo_id&&(!ref.develop_sha256||
    digest(baseline.find(p=>p.id===Number(ref.photo_id))?.develop)!==ref.develop_sha256))throw Error('参考照片已偏离计划基线');
   state.protected=baseline;await save();
  }
  else await compareProtected();
  if(!apply){
   const keys=Object.keys(scope);
   if(keys.length>1||keys.some(k=>!['id','group'].includes(k))||scope.id!==undefined&&!plan.photo_ids.includes(scope.id)||
    scope.group!==undefined&&!plan.groups.some(g=>g.id===scope.group)||action==='cancel-restore'&&keys.length)throw Error('指定批次恢复范围不合法');
   for(const r of state.rows){
    const p=plan.photo_plans.find(p=>p.id===r.id);
    if(!r.applied||(scope.id!==undefined&&scope.id!==r.id)||(scope.group!==undefined&&scope.group!==p.group_id))continue;
    try{await restore(p,r,action);}
    catch(e){return stop(r,e,e.code==='MANUAL_EDITS'?'REVIEW':undecided.has(r.status)?'UNKNOWN':'REVIEW');}
   }
   await compareProtected({full:true});
   if(action==='cancel-restore'){
    for(const r of state.rows)if(!finished.has(r.status)&&!r.applied)r.status='CANCELLED';
    state.task_status='CANCELLED';
   }else state.task_status=state.rows.some(r=>r.applied)?'REVIEW':recoveredTaskStatus(state);
   await save();return state;
  }
  for(const [i,r] of state.rows.entries()){
   const p=plan.photo_plans[i];
   try{
    if(await pauseRequested(dir)){state.task_status='PAUSED';await save();return state;}
    if(r.status==='ROLLED_BACK'||r.status==='FAILED'||r.status==='CANCELLED')continue;
    if(r.status==='SUCCESS'){if(r.applied)await check(p,r.applied);continue;}
    if(r.applied){
     await check(p,r.applied);
     if(!r.after){
      try{
       const fresh=await io.preview(p.id,dir,'refresh-'+randomUUID());
       if(fresh.pixel_sha256!==r.last_preview?.pixel_sha256&&fresh.width===r.before.width&&fresh.height===r.before.height)r.after=fresh;
      }catch(e){r.preview_error=e.message;}
      await check(p,r.applied);await save();
     }
     const response=review?await review({plan:p,row:structuredClone(r),before:r.before,after:r.after}):null;
     const quality=assessBatchPreview(r.before,r.after,response);
     r.quality=quality;
     if(quality.status==='FAIL'){await restore(p,r,'视觉失败：'+quality.reason);if(continueOnSafeFailure)continue;return stop(r,Error(quality.reason),'ROLLED_BACK');}
     if(quality.status==='PASS'){r.status='SUCCESS';await save();continue;}
     if(!response||quality.status!=='REFINE'||r.round>=2||grant.allow_refinement!==true){
      r.status='REVIEW';state.task_status='PAUSED';await save();return state;
     }
     let s;
     try{
      s=batchSettings(p,response.targets,r.applied.develop);
      if(!Object.keys(s).length||Object.entries(s).some(([k,v])=>!Object.hasOwn(p.targets,k)||
        Math.abs(v-get(r.applied.develop,parameters[k].path))>(k==='Exposure2012'?.1:k==='Temperature'?150:4)))
       throw Error('微调仅限原计划参数及小幅变化');
     }catch(e){return stop(r,e,'REVIEW');}
     const prior=r.applied;r.round++;
     await mutate(p,r,prior,s);
     r.status='REVIEW';state.task_status='PAUSED';await save();return state;
    }
    const settings=batchSettings(p,p.targets);
    if(!equal(settings,p.targets))throw Error('生成的计划没有使用有效绝对参数');
    if(!Object.keys(settings).length){r.status='SUCCESS';r.quality={status:'SKIP',reason:'无有效修改'};await save();continue;}
    const current=await read(p);
    still(current.develop,p.baseline,'显影基线变化');still(current.masks,p.masks,'已有蒙版发生变化');
    if(!r.baseline)r.baseline=current;else still(current,r.baseline,'恢复执行前基线变化');
    if(!r.before)r.before=await io.preview(p.id,dir,'before');
    // Recheck the exact planning thumbnail. A visually approved plan cannot bind to a different render.
    if(io.planPreview){const actual=await io.planPreview(p.id,p.preview);still(actual.pixel_sha256,p.preview.pixel_sha256,'分析预览的实际像素已改变');}
    await check(p,current);
    if(r.status!=='BACKED_UP'){
     const name=batchSnapshot(plan,p);
     if((await io.list(p.id)).some(x=>x.name===name))throw fail('存在同名快照，禁止覆盖或重新创建','UNKNOWN');
     r.status='APPLYING';r.pending='snapshot';await save();
     await identity(p);
     const snap=await io.create(p.id,name);
     if(typeof snap?.id!=='string'||!snap.id||snap.name!==name||
      state.rows.some(x=>x!==r&&x.snapshot?.id===snap.id))throw Error('快照 ID、名称或独立归属不正确');
     r.snapshot={id:snap.id,name};await snapshotMatches(p,r);
     r.status='BACKED_UP';r.pending=null;await save();
    }
    await snapshotMatches(p,r);
    if(await pauseRequested(dir)){state.task_status='PAUSED';await save();return state;}
    await mutate(p,r,current,settings);
    const response=review?await review({plan:p,row:structuredClone(r),before:r.before,after:r.after}):null;
    r.quality=assessBatchPreview(r.before,r.after,response);
    if(r.quality.status==='FAIL'){
     const reason=r.quality.reason;await restore(p,r,'视觉失败：'+reason);
     if(continueOnSafeFailure)continue;return stop(r,Error(reason),'ROLLED_BACK');
    }
    if(r.quality.status==='PASS'){r.status='SUCCESS';await save();continue;}
    r.status='REVIEW';await save();
    // Economy followers may proceed only if the current render is fresh, no anomalies were found, and no individual review was claimed.
    if(p.visual==='REPRESENTATIVE_ONLY'&&r.quality.status==='REVIEW'&&r.quality.flags?.length===0&&grant.allow_representative_only===true)continue;
    state.task_status='PAUSED';await save();return state;
   }catch(e){
    return stop(r,e,undecided.has(r.status)||e.code==='UNKNOWN'?'UNKNOWN':['CONCURRENT','IDENTITY'].includes(e.code)||r.applied?'REVIEW':'FAILED');
   }
  }
  await compareProtected({full:true});
  state.task_status=state.rows.some(r=>r.status==='REVIEW')?'REVIEW':state.rows.some(r=>r.status==='ROLLED_BACK')?'ROLLED_BACK':'SUCCESS';
  await save();return state;
  async function mutate(p,r,prior,settings){
   await check(p,prior);
   const expected=structuredClone(prior);
   for(const [k,v] of Object.entries(settings))setPath(expected.develop,parameters[k].path,v);
   r.status='APPLYING';r.pending='settings';r.expected=expected;r.requested_settings=settings;await save();
   await identity(p);
   await io.set(p.id,settings);
   r.status='VERIFYING';r.writes++;await save();
   r.applied=await verify(p,expected,prior);
   r.readback={status:'PASS',settings,all_readable:true};
   const previous=r.after??r.before;r.last_preview=previous;r.status='REVIEW';r.pending=null;await save();
   let next;
   for(let i=0;i<3;i++){
    if(i)await sleep(700);
    try{next=await io.preview(p.id,dir,'after-'+r.round+'-'+i);}
    catch(e){if(i===2)r.preview_error=e.message;continue;}
    if(next.pixel_sha256!==previous.pixel_sha256)break;
   }
   r.after=next??null;
   if(!r.after||r.after.pixel_sha256===previous.pixel_sha256){
    r.quality={status:'REVIEW',reason:'写入读回已验证，未取得相对上次的刷新预览'};
    r.after=null;
   }
   await check(p,r.applied);await save();
  }
 }finally{await unlock();}
}
