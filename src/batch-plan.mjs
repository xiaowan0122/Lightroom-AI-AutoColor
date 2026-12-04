
import {randomUUID} from 'node:crypto';
import {digest,styles} from './decision.mjs';
import {computeMatch,matchGroup,matchIntent} from './reference-match.mjs';
import {protectedIds} from './batch-source.mjs';
import {get,parameters,resolveTargets} from './parameters.mjs';

export const modes=['independent','unified','reference','economy'];
const clip=(v,a,b)=>Math.max(a,Math.min(b,v)), diff=(a,b)=>Math.abs(a-b);
const histDistance=(a,b)=>a?.length&&a.length===b?.length&&a.every(Number.isFinite)&&b.every(Number.isFinite)
 ? a.reduce((d,v,i)=>d+diff(v,b[i]),0)/2:1;
const iso=p=>Number(String(p.exif?.isoSpeedRating??'').match(/\d+/)?.[0]);
const seconds=s=>Date.parse(s??'')/1000;
const num=s=>Number(String(s??'').match(/[\d.]+/)?.[0]);
const cameraEv=p=>{
 const a=num(p.exif?.aperture), speed=String(p.exif?.shutterSpeed??'').match(/([\d.]+)(?:\/([\d.]+))?/);
 const time=speed?Number(speed[1])/Number(speed[2]??1):NaN;
 return Math.log2(a*a/time*100/iso(p));
};
export function imageVisual(v,p){
 return v?.viewed===true&&v.preview_sha256===p.preview?.sha256&&typeof v.notes==='string'&&v.notes.trim()&&
 ['portrait','architecture','landscape','night','reflection','other'].includes(v.scene)&&
 ['front','back','shade','side','mixed','unknown'].includes(v.light)&&typeof v.subject==='string'&&v.subject.trim();
}
export function sceneDistance(a,b,visual={}){
 const x=a.preview?.features,y=b.preview?.features;
 if(!x||!y)return 1;
 const va=visual[a.id],vb=visual[b.id], av=imageVisual(va,a), bv=imageVisual(vb,b);
 if(av&&bv&&(va.scene!==vb.scene||va.subject!==vb.subject||(va.light!=='unknown'&&vb.light!=='unknown'&&va.light!==vb.light)))return 1;
 const hist=histDistance(a.stats?.histogram,b.stats?.histogram);
 const colors=Object.keys(x.color.buckets).reduce((d,k)=>d+diff(x.color.buckets[k].share,y.color.buckets[k].share),0)/2;
 const tone=diff(x.tone.p50,y.tone.p50), warm=diff(x.color.warmth,y.color.warmth);
 const ev=diff(cameraEv(a),cameraEv(b)), i=diff(Math.log2(iso(a)),Math.log2(iso(b)));
 const sameCamera=Boolean(a.exif?.cameraModel&&a.exif.cameraModel===b.exif?.cameraModel);
 const sameLens=Boolean(a.exif?.lens&&a.exif.lens===b.exif?.lens);
 const time=diff(seconds(a.exif?.dateTimeOriginal),seconds(b.exif?.dateTimeOriginal));
 const shape=a.preview.width/a.preview.height,bShape=b.preview.width/b.preview.height;
 if(tone>.19||colors>.32||warm>.2||hist>.65||ev>2||diff(Math.log(shape/bShape),0)>.45)return 1;
 // Time is corroboration only. Without independent visual labels, demand tighter capture and render similarity.
 if(!(av&&bv)&&(!sameCamera||!sameLens||!Number.isFinite(time)||time>180||hist>.32||colors>.16||tone>.09))return 1;
 return .43*hist+.28*colors+.13*tone+.08*warm+.03*(sameCamera?0:1)+.03*(sameLens?0:1)+
 .015*(Number.isFinite(i)?Math.min(1,i/4):.5)+.005*(Number.isFinite(ev)?Math.min(1,ev/2):.5);
}
export function groupPhotos(photos,visual={}){
 const groups=[];
 for(const p of photos){
  const match=groups.find(g=>g.members.every(q=>sceneDistance(p,q,visual)<.21));
  if(match)match.members.push(p);else groups.push({members:[p]});
 }
 return groups.map(({members},i)=>{
  const representative=[...members].sort((a,b)=>
   Number(Boolean(imageVisual(visual[b.id],b)))-Number(Boolean(imageVisual(visual[a.id],a)))||
   (members.reduce((s,p)=>s+sceneDistance(a,p,visual),0)-members.reduce((s,p)=>s+sceneDistance(b,p,visual),0))||a.id-b.id)[0];
  return {id:'g'+(i+1),photo_ids:members.map(x=>x.id),representative_id:representative.id,
   classification:imageVisual(visual[representative.id],representative)?visual[representative.id].scene:'未确认',
   reason:members.length===1?'单独分析：没有足够相似的照片':'组内逐对比较亮度、颜色、相机、镜头、曝光条件和可用视觉标签；优先选已查看且最接近组中心的照片'};
 });
}
const looks={natural:[0,4,2],'autumn-gold':[260,5,0],'warm-cinema':[180,-3,-4],'bright-fresh':[0,7,2],'vintage-film':[160,-7,-5],custom:[0,0,0]};
export function adaptiveTargets(p,style,appearance){
 const f=p.preview.features,t=f.tone,c=f.color,b=p.baseline,out={},reasons={};
 function add(k,delta,why){
  const r=parameters[k],v=get(b,r.path);
  if(!Number.isFinite(v))return;
  out[k]=clip(v+delta,r.min,r.max);reasons[k]=why;
 }
 const back=appearance?.light==='back'||appearance?.light==='shade', dark=appearance?.scene==='night', skin=appearance?.scene==='portrait';
 const [warm,chroma,texture]=looks[style];
  const exposure=clip((dark?.29:back?.39:.46)-t.p50,-.12,.12)*2*(t.white_clip>.023?.45:1);
 add('Exposure2012',back&&skin&&t.white_clip<.015?Math.max(0,exposure):exposure,'按本张中位亮度和场景修正；逆光人物的亮背景不能作为压暗人物的依据');
 add('Highlights2012',clip((.91-t.p95)*65,-16,5)-(t.white_clip>.015?4:0),'按本张高光分位和裁切调整');
 add('Shadows2012',clip((.24-t.p25)*(dark?15:back?32:52),-4,9),'按本张暗部层次控制阴影提亮');
 add('Whites2012',clip((.94-t.p95)*30,-6,3),'按本张亮端分位控制白阶');
 add('Blacks2012',clip((.04-t.p05)*45,-4,6),'按本张低端分位保留黑位');
 add('Contrast2012',clip((.52-(t.p75-t.p25))*24,-7,7),'结合本张中间调反差');
 if(p.format==='RAW'&&c.neutral_share>.12)add('Temperature',clip(warm-c.warmth*1250,skin?-160:-450,skin?160:450),'以本张中性区域补偿冷暖；人像限制幅度');
 add('Vibrance',clip(chroma+(.23-c.chroma)*22,skin?-5:-12,skin?6:12),'按本张色度适配共同风格');
 if(style==='autumn-gold'&&!skin&&(c.buckets.Yellow.share>.06||c.buckets.Green.share>.08)){
  add('HueAdjustmentYellow',-5,'少量偏暖的黄色，仅应用于存在足够黄色或绿色的非人像');
  add('SaturationAdjustmentYellow',clip((.28-c.buckets.Yellow.chroma)*18,-4,5),'按本张黄色色度控制饱和度');
 }
 add('Texture',clip(texture-(f.texture.edge_energy>.10?3:0),-5,4),'依据本张纹理保守适配风格');
 return {targets:out,reasons};
}
function evidenceOk(preview){return /^[a-f0-9]{64}$/.test(preview?.sha256??'')&&preview?.features;}
export const planDigest=p=>digest(p);
export function planBatch({capture,mode='unified',style='natural',strength=60,visual={},reference=null,intent='',strengths={},batchId=randomUUID(),now=Date.now()}){
 if(!modes.includes(mode)||!styles.includes(style)||!Number.isFinite(strength)||strength<0||strength>100||
 !/^[a-f0-9-]{36}$/.test(batchId)||!Array.isArray(capture.photos)||!capture.photos.length||capture.photos.length>20)throw Error('批次模式、风格、强度或编号不合法');
 if(mode==='reference'&&!reference?.features)throw Error('参考模式需要真实预览或版本化个人风格特征');
 if(mode==='reference'&&reference.photo_id!==undefined&&(Number(reference.photo_id)<1||!Number.isSafeInteger(Number(reference.photo_id))))throw Error('参考照片 ID 非法');
 if(capture.photos.some((p,i)=>p.id!==capture.photo_ids[i])||new Set(capture.photo_ids).size!==capture.photos.length||capture.photo_ids.length!==capture.photos.length)throw Error('固定照片清单不一致');
 const groups=groupPhotos(capture.photos,visual);
 const plans=capture.photos.map(p=>{
  const group=groups.find(g=>g.photo_ids.includes(p.id)), appearance=visual[p.id], representative=capture.photos.find(x=>x.id===group.representative_id);
  const seen=Boolean(imageVisual(appearance,p)), warnings=[...(p.warnings??[])];
  const shared=mode==='economy'&&!seen&&representative!==p&&imageVisual(visual[representative.id],representative)&&
    sceneDistance(p,representative,visual)<.13&&p.preview.features.tone.white_clip<.02&&p.preview.features.tone.p05>.015;
  if(!seen&&!shared)warnings.push('需要查看本张实际预览；未逐张视觉分析');
  if(shared)warnings.push('按组代表及本张独立统计；未做本张视觉分析');
  let proposal={targets:{},reasons:{}};
  if(evidenceOk(p.preview)&&(seen||shared)){
   if(mode==='reference'){
    if(seen)proposal=computeMatch({reference,target:p.preview,baseline:p.baseline,format:p.format,vision:appearance,intent,strengths});
   }else proposal=adaptiveTargets(p,mode==='independent'&&styles.includes(appearance?.style)?appearance.style:style,shared?visual[representative.id]:appearance);
  }
  if(mode!=='reference'){
   const grouping=matchIntent('光影强度100% 色彩强度100% 质感强度100% '+intent,strengths);
   const gentle=/不过度饱和|不要过度饱和|低饱和|避免过饱和/.test(intent);
   proposal.targets=Object.fromEntries(Object.entries(proposal.targets).filter(([k])=>grouping[matchGroup(k)]).map(([k,v])=>{
    const base=get(p.baseline,parameters[k].path),factor=grouping[matchGroup(k)]/100;
    return [k,base+(gentle&&/^(Vibrance|Saturation)/.test(k)?Math.min(v-base,5):v-base)*factor];
   }));
  }
  const targets=resolveTargets({original_settings:p.baseline,target_settings:proposal.targets,parameter_mode:'absolute',strength},
   {file_format:p.format,verified_extensions:[]});
  for(const k of Object.keys(targets))if(!matchGroup(k))throw Error('批次参数不在已验证范围：'+k);
  const eligible=p.is_virtual&&p.identity?.copy_id===p.id&&p.identity.catalog_path===capture.catalog_identity&&
   !protectedIds.includes(p.id)&&p.identity.copy_process_version===p.process_version&&Array.isArray(p.masks)&&(seen||shared)&&p.id!==Number(reference?.photo_id);
  return {id:p.id,filename:p.filename,format:p.format,identity:p.identity,baseline:p.baseline,masks:p.masks,group_id:group.id,
   targets,reasons:Object.fromEntries(Object.keys(targets).map(k=>[k,proposal.reasons[k]])),
   preview:p.preview,preview_path:p.preview_path??null,stats:p.stats??null,warnings,eligible:Boolean(eligible),
   style:mode==='independent'&&styles.includes(appearance?.style)?appearance.style:style,
   visual:seen?'INDIVIDUAL':shared?'REPRESENTATIVE_ONLY':'REVIEW',status:eligible?'PLANNED':'REVIEW',
   snapshot_id:null,readback:null,recovery:null,operation_id:randomUUID()};
 });
 return {schema_version:1,batch_id:batchId,catalog_identity:capture.catalog_identity,photo_ids:[...capture.photo_ids],selected_style:style,
  reference_source:reference?{kind:reference.kind,sha256:reference.sha256,photo_id:reference.photo_id??null}:null,
  processing_mode:mode,strength,groups,photo_plans:plans,operation_ids:Object.fromEntries(plans.map(p=>[p.id,p.operation_id])),
  snapshot_ids:{},task_status:'PLANNED',warnings:plans.flatMap(p=>p.warnings.map(w=>p.id+'：'+w)),created_at:new Date(now).toISOString()};
}
export function assessBatchPreview(before,after,observation){
 const samePhoto=Number.isSafeInteger(before?.photo_id)&&before.photo_id===after?.photo_id&&
  Number.isSafeInteger(before?.requested_size)&&before.requested_size===after?.requested_size;
 const sameFraming=observation?.viewed===true&&observation.same_framing===true&&observation.preview_sha256===after?.sha256;
 // Lightroom returns a minimum size; cached renditions can differ in dimensions by an equal scale.
 // On that path never infer a visual pass just because different dimensions yield different pixel hashes.
 const proportional=samePhoto&&sameFraming&&Math.min(before.width,before.height,after.width,after.height)>=500&&
  Math.abs(before.width*after.height-after.width*before.height)<=Math.max(before.width,before.height,after.width,after.height);
 if(!before?.features||!after?.features||(before.width!==after.width||before.height!==after.height)&&!proportional||
    before.pixel_sha256===after.pixel_sha256)return {status:'REVIEW',reason:'真实预览未刷新或渲染几何不同'};
 const x=before.features,y=after.features,flags=[];
 if(y.tone.white_clip>x.tone.white_clip+.025)flags.push('高光裁切增加');
 if(y.tone.black_clip>x.tone.black_clip+.03)flags.push('暗部裁切增加');
 if(y.color.chroma>x.color.chroma+.11)flags.push('色度跃升');
 if(diff(y.tone.p50,x.tone.p50)>.17)flags.push('中位亮度突变');
 if(diff(y.color.warmth,x.color.warmth)>.10)flags.push('冷暖偏移');
 if(observation?.viewed===true&&observation.preview_sha256===after.sha256&&observation.verdict==='FAIL'&&observation.notes?.trim())
  return {status:'FAIL',reason:observation.notes,flags};
 if(flags.length||observation?.viewed!==true||observation.preview_sha256!==after.sha256||
  !['PASS','REFINE'].includes(observation.verdict)||!observation.notes?.trim())
  return {status:'REVIEW',reason:flags.join('、')||'未完成对本张真实结果的视觉复查',flags};
 return {status:observation.verdict,reason:observation.notes,flags};
}
