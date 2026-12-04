import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {acquireLock} from './workflow-lock.mjs';
import {computeMatch,requireVisual} from './reference-match.mjs';
import {readLightroomReference,readLightroomState,inputFormat,photoId} from './reference-source.mjs';
import {decode} from './executor.mjs';
import {readMasks,maskResponse} from './mask-recovery.mjs';
import {equal,parameters,resolveTargets,setPath} from './parameters.mjs';
import {assertPresetCandidate,verifyPresetReadback} from './style-library.mjs';
const protectedIds=[2571,2730,3719];
const identityKeys=['catalog_path','copy_uuid','master_uuid','source_path','copy_process_version'];
const pause=ms=>new Promise(r=>setTimeout(r,ms));

export function authorizeScope(grant, now=Date.now()){
 if(grant?.purpose!=='stage7-reference-acceptance'||grant?.confirmed!==true||!Number.isFinite(grant.expires_at)||grant.expires_at<=now||
 !Number.isSafeInteger(grant.copy_id)||grant.copy_id<1||protectedIds.includes(grant.copy_id)||grant.master_id===grant.copy_id||
 !Number.isSafeInteger(grant.master_id)||grant.master_id<1||!identityKeys.every(k=>typeof grant[k]==='string'&&grant[k].trim())||
 grant.copy_uuid===grant.master_uuid||!['11','11.0'].includes(grant.copy_process_version)||!/^[a-f0-9]{64}$/.test(grant.backup_sha256??''))throw Error('缺少明确、未过期的阶段7副本授权、Catalog/UUID、PV 或备份证据');
 return grant;
}
// Adapter runs real calls or local test stand-ins. The CLI does not mint permissions or expose this write route before live approval.
export async function runReferenceSession({adapter,readIdentity,grant,reference,vision,review,intent='',strengths={},logRoot,lockPath,
 wait=pause,now=Date.now,operationId=randomUUID(),restoreAfter=true,presetAcceptance=null}){
 if(!/^[a-f0-9-]{36}$/.test(operationId)||!presetAcceptance&&typeof review!=='function')throw Error('操作或视觉复查入口无效');
 if(!reference||reference.photo_id!==undefined&&photoId(reference.photo_id)===grant?.copy_id)throw Error('参考照不能作为写入对象');
 authorizeScope(grant,now());
 if(presetAcceptance){
  if(grant.xmp_import_confirmed!==true||grant.xmp_sha256!==presetAcceptance.candidate?.sha256||
   typeof presetAcceptance.applyPreset!=='function'||!restoreAfter)throw Error('必须明确授权 XMP 导入、应用和自动恢复');
  assertPresetCandidate(presetAcceptance.candidate);
 }
 const release=await acquireLock(lockPath);
 const unresolved=lockPath+'.stage7-unresolved', dir=path.join(logRoot,operationId);
 const save=(name,data)=>fs.writeFile(path.join(dir,name+'.json'),JSON.stringify(data,null,2),{flag:'wx'});
 const photo_id=grant.copy_id;
 const write=async(name,args)=>{ await identity(); return maskResponse(await adapter.call(name,{photo_id,...args}),photo_id); };
 const locked=()=>fs.access(unresolved).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;});
 let initial, latest, allowedState, snapshot, changed=false, restored=false;
 const protectedState=async()=>{
  const ids=[...new Set([...protectedIds,grant.master_id,...(reference.photo_id?[photoId(reference.photo_id)]:[])])];
  const all=[];
  for(const id of ids){
   const p=await readLightroomState(adapter,id);
   all.push({id,path:p.path,develop:p.developSettings,masks:await readMasks(adapter,id)});
  }
  return all;
 };
 const identity=async()=>{
  authorizeScope(grant,now());
  const ctx=await readIdentity(photo_id,grant.master_id);
  if(ctx?.backup_verified!==true||ctx.backup_sha256!==grant.backup_sha256||!identityKeys.every(k=>ctx[k]===grant[k])||ctx.copy_id!==photo_id||ctx.master_id!==grant.master_id)throw Error('实时 Catalog、 UUID、PV 或备份不匹配');
 };
 const state=async()=>{
  await identity();
  const p=await readLightroomState(adapter,photo_id);
  if(p.isVirtualCopy!==true||Number(p.virtualCopy?.masterPhotoId)!==grant.master_id||p.path!==grant.source_path)throw Error('目标不是授权虚拟副本');
  return {develop:p.developSettings,format:inputFormat(p),masks:await readMasks(adapter,photo_id),protected:await protectedState()};
 };
 const stateExpected=async(expected)=>{
  const current=await state(); if(!equal(expected,current))throw Error('显影参数、已有蒙版或受保护照片在写入前发生变化');
 };
 const waitState=async(expected)=>{
  for(let i=0;i<4;i++){
   const r=await state();
   if(!equal(r.protected,expected.protected)||!equal(r.masks,expected.masks))throw Error('已有蒙版或受保护照片发生变化');
   if(equal(expected,r))return r;
   await wait(400);
  }
  throw Error('全参数读回未匹配');
 };
 const restore=async()=>{
  const actual=await state();
  if(equal(initial,actual)){restored=true;return;}
  if(!equal(latest,actual)&&!equal(allowedState,actual))throw Error('恢复前状态未知或存在外部编辑，保留现场');
  const r=await write('apply_develop_snapshot',{snapshot_id:snapshot.id});
  if(r.snapshot_id!==snapshot.id)throw Error('快照恢复目标未确认');
  await waitState(initial);restored=true;
 };
 const capture=async(label,prev)=>{
  let a;
  for(let i=0;i<(prev?3:1);i++){
   if(prev)await wait(800);
   a=await readLightroomReference(adapter,photo_id);
   if(!prev||a.evidence.pixel_sha256!==prev.pixel_sha256)break;
  }
  if(prev&&(a.evidence.pixel_sha256===prev.pixel_sha256||a.evidence.width!==prev.width||a.evidence.height!==prev.height))throw Error('未验证预览刷新，或预览几何发生变化');
  const stats=decode(await adapter.call('get_photo_stats',{photo_ids:[photo_id]})).results?.[0];
  if(Number(stats?.photo_id)!==photo_id||!stats.histogram?.length)throw Error('目标真实亮度统计不可用');
  await fs.writeFile(path.join(dir,label+'.jpg'),a.bytes,{flag:'wx'});
  await save(label,{preview:a.evidence,stats});
  return a.evidence;
 };
 try{
  if(await locked())throw Error('上一次参考匹配存在未解决状态，停止写入');
  await fs.mkdir(logRoot,{recursive:true});await fs.mkdir(dir);
  // Lightroom may return a white placeholder for the reference after Develop-driven mask reads.
  // Confirm its current image first and bind its metadata to the subsequent protected-state read.
  const referenceBefore=reference.photo_id?await readLightroomState(adapter,reference.photo_id):null;
  if(referenceBefore&&(await readLightroomReference(adapter,reference.photo_id)).evidence.sha256!==reference.sha256)throw Error('Lightroom 参考预览在分析后已变化');
  initial=latest=await state();
  const protectedReference=referenceBefore?initial.protected.find(row=>row.id===photoId(reference.photo_id)):null;
  if(referenceBefore&&(!protectedReference||protectedReference.path!==referenceBefore.path||
     !equal(protectedReference.develop,referenceBefore.developSettings)))throw Error('参考照片在预览与写入前核对之间发生变化');
  const before=await capture('before');
  let plan=presetAcceptance?{targets:presetAcceptance.candidate.settings,mode:'xmp-round-trip'}:
   computeMatch({reference,target:before,baseline:latest.develop,format:latest.format,vision,intent,strengths});
  await save('baseline',{photo_id,initial,plan,reference_sha256:reference.sha256});
  if(!Object.keys(plan.targets).length){await save('result',{status:'NOOP',writes:0});return {status:'NOOP',writes:0,dir};}
  await stateExpected(initial);
  const name='AI_MCP_TEST_BACKUP_STAGE7_'+operationId;
  const ret=await write('create_develop_snapshot',{name,replace:false});snapshot=ret.snapshot;
  const list=decode(await adapter.call('list_develop_snapshots',{photo_id}));
  if(!snapshot?.id||Number(list.photo_id)!==photo_id||list.snapshots?.filter(x=>x.id===snapshot.id&&x.name===name).length!==1)throw Error('操作前快照未唯一读回');
  await save('snapshot',{snapshot,initial,photo_id});
  let prev=before, writes=0, complete=false, outcome='REVIEW';
  for(let step=0;step<=2;step++){
   const settings=resolveTargets({original_settings:latest.develop,parameter_mode:'absolute',strength:100,target_settings:plan.targets},{file_format:latest.format,verified_extensions:[]});
   if(!Object.keys(settings).length)break;
   await stateExpected(latest);
   allowedState=structuredClone(latest);
   for(const [k,v] of Object.entries(settings))setPath(allowedState.develop,parameters[k].path,v);
   await save('intent-'+step,{photo_id,settings,expected:allowedState});
   changed=true;
   if(presetAcceptance){
    if(!equal(settings,presetAcceptance.candidate.settings))throw Error('XMP 包含未改变或不可验证的参数，请重新生成测试候选');
    await identity();
    await presetAcceptance.applyPreset({photo_id,candidate:presetAcceptance.candidate,dir});
   }else await write('set_develop_settings',{settings});
   writes++;
   latest=await waitState(allowedState);
   const next=await capture('preview-'+step,prev);
   await stateExpected(latest);
   if(presetAcceptance){
    const after=latest;
    await restore();
    const afterRestore=await state();
    const evidence={source:'lightroom-import-and-apply',xmp_sha256:presetAcceptance.candidate.sha256,copy_id:photo_id,virtual_copy:true,
     before_pixel_sha256:before.pixel_sha256,after_pixel_sha256:next.pixel_sha256,before:initial.develop,after:after.develop,restored:afterRestore.develop,
     snapshot_id:snapshot.id,protected_unchanged:equal(after.protected,initial.protected)&&equal(afterRestore.protected,initial.protected),
     before_masks:initial.masks,after_masks:after.masks,restored_masks:afterRestore.masks};
    const verified=verifyPresetReadback(presetAcceptance.candidate,evidence);
    await save('xmp-readback',evidence);await save('xmp-verified',verified);
    await save('result',{...verified,writes:1,restored:true,retained:false});
    return {...verified,writes:1,restored:true,retained:false,dir};
   }
   const feedback=await review({preview:path.join(dir,'preview-'+step+'.jpg'),evidence:next,reference,step});
   const missingReview=feedback?.verdict==='restore'&&feedback.viewed===false&&feedback.visual_unavailable===true&&feedback.reference_sha256===reference.sha256&&feedback.target_sha256===next.sha256;
   if(!missingReview)requireVisual(feedback,reference.sha256,next.sha256,reference.kind);
   if(!['accept','refine','restore'].includes(feedback.verdict))throw Error('无法确认视觉复查结论');
   await save('review-'+step,feedback);
   if(feedback.verdict==='accept'){outcome='PASS';complete=true;break;}
   if(feedback.verdict==='restore'||step===2)break;
   prev=next;
   plan=computeMatch({reference,target:next,baseline:latest.develop,format:latest.format,vision:feedback,intent,strengths,roundIndex:step+1});
  }
  if(restoreAfter||!complete){
   try{await restore();}catch(e){
    await fs.writeFile(unresolved,JSON.stringify({operationId,reason:e.message}),{flag:'wx'});throw e;
   }
   await save('restored',{all_readable_restored:true,photo_id,snapshot_id:snapshot.id});
  }
  const result={status:outcome,writes,restored,retained:complete&&!restoreAfter,dir};
  await save('result',result);return result;
 }catch(error){
  if(changed&&snapshot&&!restored&&!await locked()){
   try{await restore();await save('emergency-restored',{photo_id,snapshot_id:snapshot.id,all_readable_restored:true});}
   catch(e){await fs.writeFile(unresolved,JSON.stringify({operationId,reason:e.message}),{flag:'wx'});}
  }
  await save('failure',{status:'FAIL',reason:error.message,restored,unresolved:await locked()}).catch(()=>{});
  throw error;
 }finally{await release();}
}
export async function runXmpAcceptance({candidate,applyPreset,grant,...args}){
 if(!candidate||candidate.status!=='REVIEW'||candidate.sha256!==grant?.xmp_sha256||
    typeof applyPreset!=='function'||grant?.xmp_import_confirmed!==true||
    !/^[a-f0-9]{64}$/.test(candidate.sha256??'')||!candidate.settings||!Object.keys(candidate.settings).length)
   throw Error('缺少单次 XMP 导入和应用的授权、候选或界面执行步骤');
 // Verify settings are permitted and the raw XML file matches before asking the operator to apply it.
 assertPresetCandidate(candidate);
 return runReferenceSession({...args,grant,restoreAfter:true,reference:{sha256:candidate.sha256},
  presetAcceptance:{candidate,applyPreset}});
}