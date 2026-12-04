
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {releasePaths} from '../src/release-runtime.mjs';
import {connect} from '../src/mcp-stdio.mjs';
import {collectBatch,makeLiveIdentity,readThumbs,protectedIds,cacheKey,renderSpec} from '../src/batch-source.mjs';
import {planBatch,planDigest,imageVisual} from '../src/batch-plan.mjs';
import {runBatch,createBatchIO} from '../src/batch-executor.mjs';
import {batchSummary,signalPause,authorizeBatch} from '../src/batch-task.mjs';
import {readLocalReference,readLightroomReference,readLightroomState,photoId} from '../src/reference-source.mjs';
import {StyleLibrary} from '../src/style-library.mjs';
import {digest} from '../src/decision.mjs';
import {equal} from '../src/parameters.mjs';

const root=fileURLToPath(new URL('../',import.meta.url)), release=releasePaths(root),logRoot=path.join(release.data,'logs','stage8');
const json=async p=>JSON.parse((await fs.readFile(p,'utf8')).replace(/^\uFEFF/,''));
const save=(p,o)=>fs.writeFile(p,JSON.stringify(o,null,2),{flag:'wx'});
const [cmd,a,b,c]=process.argv.slice(2);
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function runDir(id){if(!uuid.test(id??''))throw Error('请提供批次 UUID');return path.join(logRoot,id);}
const print=o=>console.log(JSON.stringify(o,null,2));
let adapter;
const started=Date.now(), metrics={mcp_calls:0,preview_requests:0,cache_hits:0,visual_reviews_verified:0,model_tokens:null};
const timed=x=>({
 async call(name,args){metrics.mcp_calls++;if(/preview/.test(name))metrics.preview_requests++;return x.call(name,args);}
});
try{
 if(cmd==='capture'||cmd==='audit'){
  adapter=await connect({readOnly:true,batchRead:true});
  if(cmd==='audit'){
   const names=new Set(['get_selected_photos','get_photo_metadata','get_photo_preview','get_photo_previews','get_photo_stats','search_photos','get_collection_photos','get_folder_photos','create_virtual_copies','create_develop_snapshot','list_develop_snapshots','apply_develop_snapshot','set_develop_settings','list_masks','get_mask']);
   const tools=(await adapter.listTools()).filter(t=>names.has(t.name));
   print(tools.map(t=>({name:t.name,inputSchema:t.inputSchema})));
  }else{
   const scope=a==='ids'?{type:a,value:b?.split(',')}:{type:a??'selection',value:b};
   const id=randomUUID(),dir=runDir(id),mcp=timed(adapter);
   await fs.mkdir(logRoot,{recursive:true});await fs.mkdir(dir);
   const identity=await makeLiveIdentity(mcp);
   const capture=await collectBatch({adapter:mcp,scope,identity,savePreview:async(id,bytes)=>{
    const file=path.join(dir,id+'-thumb.jpg');await fs.writeFile(file,bytes,{flag:'wx'});return file;
   }});
   const result={...capture,batch_id:id,metrics:{...metrics,photos_read:capture.photos.length,elapsed_ms:Date.now()-started}};
   await save(path.join(dir,'capture.json'),result);
   print({batch_id:id,photo_ids:capture.photo_ids,verified_catalog:Boolean(capture.catalog_identity),photos:capture.photos.map(p=>({
    id:p.id,filename:p.filename,virtual:p.is_virtual,live_uuid_pv:Boolean(p.uuid&&p.process_version),params:Object.keys(p.baseline).length,
    masks:p.masks?.length??null,histogram_bins:p.stats?.histogram?.length??null,preview:p.preview_path,sha256:p.preview?.sha256,warnings:p.warnings
   })),metrics:result.metrics,dir});
  }
 }else if(cmd==='inspect'){
  const dir=runDir(a),capture=await json(path.join(dir,'capture.json')), id=photoId(b);
  const p=capture.photos.find(x=>x.id===id);
  if(!p)throw Error('只能高分辨率查看已固定清单内的照片');
  adapter=await connect({readOnly:true,batchRead:true});const mcp=timed(adapter);
  const before=await readLightroomState(mcp,id);
  if(!equal(p.baseline,before.developSettings))throw Error('该照片显影状态已变化，请重新采集');
  const image=await readLightroomReference(mcp,id,1024);
  if(image.evidence.features.tone.white_clip>.995||image.evidence.features.tone.black_clip>.995)throw Error('无法验证高分辨率真实预览');
  if(!equal(before.developSettings,(await readLightroomState(mcp,id)).developSettings))throw Error('读取期间显影改变');
  const file=path.join(dir,id+'-inspect-'+randomUUID()+'.jpg');await fs.writeFile(file,image.bytes,{flag:'wx'});
  const evidence={...image.evidence,render_spec:renderSpec+'/single'};
  await save(path.join(dir,id+'-inspection-'+evidence.sha256+'.json'),{evidence,file,baseline_sha256:digest(p.baseline)});
  print({id,file,evidence});
 }else if(cmd==='plan'){
  const dir=runDir(a),capture=await json(path.join(dir,'capture.json')), input=await json(b);
  let reference=null,referenceState,referencePhoto;
  const mcpRef=input.reference?.kind==='catalog';
  const referenceCfg=input.reference;
  if(referenceCfg?.kind==='local'){
   reference=await readLocalReference(path.resolve(referenceCfg.path));
  }else if(mcpRef){
   adapter=await connect({readOnly:true,batchRead:true});const mcp=timed(adapter);
   referencePhoto=photoId(referenceCfg.photo_id);
   const refBefore=await readLightroomState(mcp,referencePhoto);
   const {evidence,bytes}=await readLightroomReference(mcp,referencePhoto);
   if(evidence.features.tone.white_clip>.995||evidence.features.tone.black_clip>.995)throw Error('参考图疑似占位，重新读取');
   if(!equal(refBefore,await readLightroomState(mcp,referencePhoto)))throw Error('参考照在预览时发生变化');
   reference=evidence;referenceState=digest(refBefore.developSettings);
   const file=path.join(dir,'reference-'+evidence.sha256+'.jpg');
   await fs.writeFile(file,bytes,{flag:'wx'}).catch(e=>{if(e.code!=='EEXIST')throw e;});
  }else if(referenceCfg?.kind==='style'){
   const {payload}=await new StyleLibrary(path.join(root,'styles','personal')).load(referenceCfg.id,referenceCfg.version);
   reference={kind:'style-library',sha256:payload.reference_sha256,features:payload.features,style_id:payload.id,style_version:payload.version};
   input.strengths={...payload.strengths,...input.strengths};
  }else if(referenceCfg)throw Error('不支持的参考来源');
  const analysisDir=path.join(logRoot,'analysis-cache');
  await fs.mkdir(analysisDir,{recursive:true});
  const visual={...input.visual};
  for(const p of capture.photos){
   const wanted=visual[p.id]?.preview_sha256;
   if(/^[a-f0-9]{64}$/.test(wanted??'')&&wanted!==p.preview?.sha256){
    const inspected=await json(path.join(dir,p.id+'-inspection-'+wanted+'.json'));
    if(inspected.evidence.photo_id!==p.id||inspected.evidence.sha256!==wanted||digest(p.baseline)!==inspected.baseline_sha256)
     throw Error('高分辨率视觉证据与采集基线不符');
    p.preview=inspected.evidence;p.preview_path=inspected.file;
   }
   if(!p.identity||!p.preview||!Array.isArray(p.masks))continue;
   const key=cacheKey({identity:{catalog_path:p.identity.catalog_path,uuid:p.uuid,process_version:p.process_version},
    baseline:p.baseline,masks:p.masks,preview:p.preview});
   const record=path.join(analysisDir,digest({key,reference:reference?.sha256??null,source:reference?.kind??null})+'.json');
   if(!visual[p.id]){
    try{
     const cached=await json(record);
     if(imageVisual(cached,p)){visual[p.id]=cached;metrics.cache_hits++;}
    }catch(e){if(e.code!=='ENOENT')throw e;}
   }else if(imageVisual(visual[p.id],p)){
    try{await save(record,visual[p.id]);}catch(e){if(e.code!=='EEXIST')throw e;}
   }
  }
  const plan=planBatch({capture,batchId:a,mode:input.mode,style:input.style,strength:input.strength,
   reference,visual,intent:input.intent,strengths:input.strengths});
  if(referenceState)Object.assign(plan.reference_source,{develop_sha256:referenceState,pixel_sha256:reference.pixel_sha256});
  if(reference?.style_id)Object.assign(plan.reference_source,{id:reference.style_id,version:reference.style_version});
  metrics.visual_inputs_used=plan.photo_plans.filter(p=>p.visual==='INDIVIDUAL').length;
  const sha=planDigest(plan);
  const file=path.join(dir,'proposal-'+sha+'.json');await save(file,plan);
  print({batch_id:a,plan:file,plan_sha256:sha,groups:plan.groups,rows:plan.photo_plans.map(p=>({
   id:p.id,filename:p.filename,eligible:p.eligible&&!protectedIds.includes(p.id),style:p.style,targets:p.targets,visual:p.visual,warnings:p.warnings
  })),automatic_masks:false,metrics:{...metrics,elapsed_ms:Date.now()-started}});
 }else if(cmd==='pause'){
  await signalPause(runDir(a));print({batch_id:a,requested:'PAUSE_AT_SAFE_BOUNDARY'});
 }else if(cmd==='status'){
  const dir=runDir(a), plan=await json(path.join(dir,'plan.json'));
  const names=(await fs.readdir(dir)).filter(n=>/^\d{8}\.json$/.test(n)).sort();
  print(batchSummary(plan,await json(path.join(dir,names.at(-1)))));
 }else if(['apply','resume','recover','cancel-keep','cancel-restore'].includes(cmd)){
  const plan=await json(a),grant=await json(b),dir=runDir(plan.batch_id);
  const action=['apply','resume'].includes(cmd)?'apply':cmd;
  authorizeBatch(plan,grant,action);
  const reviews=process.env.LIGHTROOM_BATCH_REVIEW_FILE;
  const scope=c?c.startsWith('g')?{group:c}:{id:photoId(c)}:{};
  adapter=await connect({stage8:{plan,grant,action},batchRead:true}); const mcp=timed(adapter);
  const io=createBatchIO(mcp,await makeLiveIdentity(mcp));
  io.referencePreview=async id=>(await readLightroomReference(mcp,id)).evidence;
  io.planPreview=async(id,preview)=>{
   const size=preview.requested_size;
   if(preview.render_spec?.endsWith('/single'))return (await readLightroomReference(mcp,id,size)).evidence;
   const image=(await readThumbs(mcp,[id],size)).get(id);
   if(!image)throw Error('未能核对分析预览的实际像素');
   return image.evidence;
  };
  const result=await runBatch({plan,grant,io,dir,lockPath:path.join(release.integration,'.runtime','color-workflow.lock'),action:cmd,scope,
   continueOnSafeFailure:grant.continue_on_safe_failure===true,
   review:reviews?async({after})=>{
    if(!after)return null;
    const evidence=(await json(reviews))[after.sha256]??null;
    if(evidence?.viewed===true&&evidence.preview_sha256===after.sha256&&evidence.notes?.trim())metrics.visual_reviews_verified++;
    return evidence;
   }:undefined});
  const counted={...metrics,photos_written:result.rows.filter(r=>r.writes).length,elapsed_ms:Date.now()-started};
  await save(path.join(dir,'metrics-'+randomUUID()+'.json'),counted);
  print({...batchSummary(plan,result),metrics:counted});
 }else throw Error('命令：audit | capture [selection|ids|collection|folder] [范围] | inspect 批次 ID | plan 批次 视觉配置.json | status/ pause 批次 | apply/resume/recover/cancel-keep/cancel-restore 计划.json 授权.json [照片或组]');
}catch(err){console.error(err.message);process.exitCode=1;}
finally{if(adapter)await adapter.close();}
