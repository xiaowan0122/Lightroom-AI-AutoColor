
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {planDigest} from './batch-plan.mjs';
import {protectedIds} from './batch-source.mjs';
import {equal} from './parameters.mjs';

export const statuses=['PENDING','ANALYZING','PLANNED','BACKED_UP','APPLYING','VERIFYING','SUCCESS','REVIEW','FAILED','ROLLED_BACK','PAUSED','CANCELLED','UNKNOWN'];
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function blockedIds(plan){return new Set([...protectedIds,Number(plan.reference_source?.photo_id),...plan.photo_plans.map(p=>p.identity?.master_id)]);}
export function authorizeBatch(plan,grant,action='apply',now=Date.now()){
 if(grant?.purpose!=='stage8-batch-acceptance'||grant.confirmed!==true||grant.batch_id!==plan.batch_id||
 grant.plan_sha256!==planDigest(plan)||!Number.isSafeInteger(grant.expires_at)||grant.expires_at<=now||
 !Array.isArray(grant.actions)||!grant.actions.includes(action)||!Array.isArray(grant.targets)||!grant.targets.length||grant.targets.length>5||
 !plan.catalog_identity||!uuid.test(plan.batch_id)||!plan.photo_plans.every(p=>uuid.test(p.operation_id))||
 new Set(plan.photo_plans.map(p=>p.operation_id)).size!==plan.photo_plans.length)throw Error('必须提供明确、未过期且绑定完整计划的批次授权');
 if(!equal(grant.targets.map(t=>t.copy_id),plan.photo_ids)||new Set(plan.photo_ids).size!==grant.targets.length)
  throw Error('仅能执行逐张列出的实际目标副本；计划须排除其他照片');
 const forbidden=blockedIds(plan);
 for(const [i,t] of grant.targets.entries()){
  const p=plan.photo_plans[i];
  if(!p||!t||!Number.isSafeInteger(t.copy_id)||t.copy_id<1||t.copy_id!==p.id||!p.eligible||!Array.isArray(p.masks)||
     forbidden.has(t.copy_id)||!equal(t,p.identity)||t.catalog_path!==plan.catalog_identity||
     !['11','11.0'].includes(t.copy_process_version)||!t.copy_uuid||!t.master_uuid||t.copy_uuid===t.master_uuid||
     !/^[a-f0-9]{64}$/.test(t.backup_sha256??''))throw Error('授权包含受保护、无效或未核验身份的照片');
 }
 return grant;
}
export function recoveredTaskStatus(state){
 const rows=state.rows;
 return !state.error&&state.task_status!=='CANCELLED'&&rows.some(r=>r.status==='ROLLED_BACK'&&r.recovery?.status==='PASS')&&
  rows.every(r=>!r.pending&&!r.applied&&(r.status==='ROLLED_BACK'&&r.recovery?.status==='PASS'||r.status==='SUCCESS'&&!r.writes))
  ?'ROLLED_BACK':state.task_status;
}
export function newJournal(plan){
 return {schema:1,batch_id:plan.batch_id,plan_sha256:planDigest(plan),task_status:'PLANNED',revision:0,error:null,
  rows:plan.photo_plans.map(p=>({id:p.id,status:p.status,operation_id:p.operation_id,snapshot:null,applied:null,before:null,after:null,
   quality:null,recovery:null,round:0,error:null,writes:0}))};
}
const numbered=n=>String(n).padStart(8,'0')+'.json';
async function publish(filename,value){
 const tmp=filename+'.'+randomUUID()+'.tmp';
 const file=await fs.open(tmp,'wx');
 try{await file.writeFile(JSON.stringify(value,null,2));await file.sync();}
 finally{await file.close();}
 try{await fs.link(tmp,filename);}finally{await fs.unlink(tmp);}
}
export async function openBatchJournal(dir,plan){
 await fs.mkdir(dir,{recursive:true});
 const planFile=path.join(dir,'plan.json');
 try{await publish(planFile,plan);}catch(e){if(e.code!=='EEXIST')throw e;}
 const saved=JSON.parse(await fs.readFile(planFile,'utf8'));
 if(!equal(plan,saved))throw Error('此批次目录已经绑定不同计划');
 const entries=(await fs.readdir(dir)).filter(x=>/^\d{8}\.json$/.test(x)).sort();
 if(entries.some((x,i)=>x!==numbered(i)))throw Error('批次历史缺失或不连续，暂停');
 let state=entries.length?JSON.parse(await fs.readFile(path.join(dir,entries.at(-1)),'utf8')):newJournal(plan);
 if(state.plan_sha256!==planDigest(plan)||state.revision!==Math.max(0,entries.length-1)||
 !statuses.includes(state.task_status)||!equal(state.rows.map(x=>[x.id,x.operation_id]),plan.photo_plans.map(x=>[x.id,x.operation_id]))||
 state.rows.some(x=>!statuses.includes(x.status)))throw Error('批次日志完整性检查失败');
 if(!entries.length)await publish(path.join(dir,numbered(0)),state);
 return {get:()=>structuredClone(state),async save(next){
   if(state.plan_sha256!==next.plan_sha256||state.revision!==next.revision)throw Error('批次状态版本已改变');
   const candidate={...structuredClone(next),revision:state.revision+1,updated_at:new Date().toISOString()};
   await publish(path.join(dir,numbered(candidate.revision)),candidate);
   next.revision=candidate.revision; state=candidate;
  }};
}
export async function signalPause(dir){
 await fs.access(path.join(dir,'plan.json'));
 try{await publish(path.join(dir,'pause.json'),{at:new Date().toISOString()});}catch(e){if(e.code!=='EEXIST')throw e;}
}
export async function pauseRequested(dir){
 try{await fs.access(path.join(dir,'pause.json'));return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}
}
export async function clearPause(dir){try{await fs.unlink(path.join(dir,'pause.json'));}catch(e){if(e.code!=='ENOENT')throw e;}}
export function batchSummary(plan,state){
 const groups=plan.groups.map(g=>{
  const rows=state.rows.filter(r=>g.photo_ids.includes(r.id)&&r.applied&&r.after?.features&&r.before?.features);
  const shifts=rows.map(r=>({id:r.id,light:r.after.features.tone.p50-r.before.features.tone.p50,warmth:r.after.features.color.warmth-r.before.features.color.warmth,chroma:r.after.features.color.chroma-r.before.features.color.chroma}));
  const warnings=[];
  for(const [k,label,limit] of [['light','组内亮度变化幅度差异',.12],['warmth','组内冷暖变化幅度差异',.09],['chroma','组内色度变化幅度差异',.09]]){
   const v=shifts.map(r=>r[k]);
   if(v.length>1&&Math.max(...v)-Math.min(...v)>limit)warnings.push(label);
  }
  return {id:g.id,status:shifts.length<2?'SKIP':warnings.length?'REVIEW':'PASS',shifts,warnings};
 });
 return {batch_id:plan.batch_id,task_status:state.task_status,error:state.error,groups,photos:state.rows.map((r,i)=>{
  const p=plan.photo_plans[i];return {id:r.id,filename:p.filename,group:p.group_id,style:p.style,status:r.status,exposure_target:p.targets.Exposure2012??null,exposure_delta:Number.isFinite(p.targets.Exposure2012)?Number((p.targets.Exposure2012-p.baseline.exposure).toFixed(2)):null,
   colors:Object.fromEntries(Object.entries(p.targets).filter(([k])=>/^(Hue|Saturation|Vibrance|Temperature|Tint)/.test(k))),
   visual:r.quality??p.visual,recovery:r.recovery,can_restore:Boolean(r.snapshot&&r.applied),before:r.before?.path??p.preview_path,after:r.after?.path??null,failure:r.error};
 })};
}
