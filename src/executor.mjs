import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {equal,parameters,setPath} from './parameters.mjs';
import {validatePlan,digest} from './decision.mjs';
import {pixels} from './image-evidence.mjs';
export function decode(r){if(r?.isError)throw Error(r.content?.filter(c=>c.type==='text').map(c=>c.text).join(';')||'MCP调用失败');if(r?.structuredContent)return r.structuredContent;for(const c of r?.content??[])if(c.type==='text'){try{return JSON.parse(c.text);}catch{}}throw Error('MCP未返回结构化数据');}
export function previewData(r){const metadata=decode(r),image=r.content?.find(c=>c.type==='image');if(!image?.data||Number(metadata.photo_id)!==2730)throw Error('没有目标照片的真实预览');const decoded=pixels(image.data);if(decoded.width!==metadata.width||decoded.height!==metadata.height)throw Error('预览尺寸与JPEG不一致');return {metadata,image,...decoded,sha256:createHash('sha256').update(Buffer.from(image.data,'base64')).digest('hex')};}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// adapter.call(name,args) 为真实MCP；context()必须在每个写入和恢复前重新核对Catalog。
export class ColorExecutor{
 constructor({adapter,context,logRoot,wait=sleep}){this.adapter=adapter;this.context=context;this.logRoot=logRoot;this.wait=wait;this.busy=false;}
 async call(name,args){return this.adapter.call(name,args);}
 async photos(){const d=decode(await this.call('get_photo_metadata',{photo_ids:[2571,2730],sections:['developSettings']}));if(d.missing?.length||d.photos?.length!==2)throw Error('目标照片缺失');const master=d.photos.find(p=>Number(p.id)===2571),copy=d.photos.find(p=>Number(p.id)===2730);if(!master||!copy||master.isVirtualCopy||!copy.isVirtualCopy||Number(copy.virtualCopy?.masterPhotoId)!==2571||!master.developSettings||!copy.developSettings)throw Error('主副本身份异常');return {master,copy};}
 async inspect(){const selection=decode(await this.call('get_selected_photos',{limit:10,include_path:false}));const photos=await this.photos();const masks=decode(await this.call('list_masks',{photo_id:2730}));if(masks.success!==true)throw Error('蒙版读取失败');const preview=previewData(await this.call('get_photo_preview',{photo_id:2730,size:2048}));const stats=decode(await this.call('get_photo_stats',{photo_ids:[2730]}));if(stats.results?.[0]?.error||!stats.results?.[0]?.histogram)throw Error('直方图读取失败');const context=await this.context();return {selection,photos,masks,preview,stats,context};}
 async save(dir,name,data){await fs.writeFile(path.join(dir,name+'.json'),JSON.stringify(data,null,2),{flag:'wx'});}
 async guard(context,expected,master,masks){if(!equal(await this.context(),context))throw Error('Catalog或插件上下文变化');const current=await this.photos();if(!equal(current.copy.developSettings,expected)||!equal(current.master.developSettings,master))throw Error('显影参数过期或主照片变化');if(!equal(decode(await this.call('list_masks',{photo_id:2730})),masks))throw Error('蒙版状态变化');return current;}
 async settled(expected,master,masks){let current;for(let i=0;i<4;i++){current=await this.photos();if(!equal(current.master.developSettings,master))throw Error('主照片显影参数发生变化');if(equal(current.copy.developSettings,expected)){if(!equal(decode(await this.call('list_masks',{photo_id:2730})),masks))throw Error('蒙版发生变化');return current;}await this.wait(400);}throw Error('参数读回与预期不一致');}
 async restore(record,dir,label){
  if(!equal(await this.context(),record.context))throw Error('上下文已变，拒绝向未知Catalog恢复');
  const current=await this.photos();if(current.copy.path!==record.identity.path)throw Error('恢复目标路径变化');
  const response=decode(await this.call('apply_develop_snapshot',{photo_id:2730,snapshot_id:record.snapshot.id}));if(response.success!==true||Number(response.photo_id)!==2730)throw Error('恢复接口未确认目标副本');
  const read=await this.settled(record.baseline,record.master,record.masks);await this.save(dir,label,{response,developSettings:read.copy.developSettings,master_unchanged:true,all_readable_restored:true});return read;
 }
 async execute(plan,{beforePreview,restoreAfter=false}={}){
  if(this.busy)throw Error('已有操作执行中');this.busy=true;let dir,record,wrote=false;
  try{
   const context=await this.context(),settings=validatePlan(plan,context);const photos=await this.photos();
   if(!equal(photos.copy.developSettings,plan.original_settings)||photos.copy.path!==plan.identity.path)throw Error('分析基线或照片身份过期');
   if(!Object.keys(settings).length)return {status:'NOOP',reason:'强度0或目标未变化',writes:0};
   if(plan.lighting_analysis.mode==='codex-vision'&&(!beforePreview||beforePreview.sha256!==plan.lighting_analysis.preview_sha256))throw Error('视觉基线预览不匹配');
   await fs.mkdir(this.logRoot,{recursive:true});dir=path.join(this.logRoot,plan.operation_id);await fs.mkdir(dir); // 已存在即拒绝，防止重复相对叠加。
   const masks=decode(await this.call('list_masks',{photo_id:2730}));if(masks.success!==true)throw Error('无法保存蒙版基线');
   record={context,identity:plan.identity,baseline:photos.copy.developSettings,master:photos.master.developSettings,masks,plan,resolved_settings:settings};await this.save(dir,'before',record);
   await this.guard(context,record.baseline,record.master,masks);
   const name='AI_MCP_TEST_BACKUP_'+plan.operation_id;const created=decode(await this.call('create_develop_snapshot',{photo_id:2730,name,replace:false}));
   if(created.success!==true||Number(created.photo_id)!==2730||!created.snapshot?.id)throw Error('快照创建未确认');
   const listed=decode(await this.call('list_develop_snapshots',{photo_id:2730}));const matches=listed.snapshots?.filter(s=>s.id===created.snapshot.id&&s.name===name);
   if(Number(listed.photo_id)!==2730||matches?.length!==1)throw Error('快照回读不一致');record.snapshot=created.snapshot;await this.save(dir,'snapshot',record);
   await this.guard(context,record.baseline,record.master,masks);
   const expected=structuredClone(record.baseline);for(const [k,v]of Object.entries(settings))setPath(expected,parameters[k].path,v);
   await this.save(dir,'write-intent',{photo_id:2730,settings,expected});wrote=true; // 发送前落盘；超时同样视作可能已写，绝不重试。
   const response=decode(await this.call('set_develop_settings',{photo_id:2730,settings}));if(response.success!==true||Number(response.photo_id)!==2730)throw Error('写入未确认');
   const after=await this.settled(expected,record.master,masks);await this.save(dir,'after',{response,developSettings:after.copy.developSettings,master_unchanged:true});
   let rendered={fresh:false,reason:'尚未获取预览'};
   for(let i=0;i<3;i++){
    await this.wait(800);try{const preview=previewData(await this.call('get_photo_preview',{photo_id:2730,size:2048}));if(!beforePreview?.pixel_sha256||preview.pixel_sha256===beforePreview.pixel_sha256){rendered={fresh:false,reason:'预览像素未改变或缺少像素基线，无法排除旧缓存'};continue;}
     const stats=decode(await this.call('get_photo_stats',{photo_ids:[2730]}));if(stats.results?.[0]?.error||!stats.results?.[0]?.histogram)throw Error('调整后直方图失败');
     rendered={fresh:true,sha256:preview.sha256,pixel_sha256:preview.pixel_sha256,metadata:preview.metadata,stats};await fs.writeFile(path.join(dir,'after-preview.jpg'),Buffer.from(preview.image.data,'base64'),{flag:'wx'});break;
    }catch(error){rendered={fresh:false,reason:error.message};}
   }
   await this.save(dir,'rendered',rendered);
   if(!rendered.fresh)throw Error('预览刷新未验证，停止自动微调：'+rendered.reason);
   if(restoreAfter)await this.restore(record,dir,'restored');
   await this.save(dir,'result',{status:restoreAfter?'RESTORED':'APPLIED',settings,rendered});return {status:restoreAfter?'RESTORED':'APPLIED',operation_id:plan.operation_id,dir,settings,rendered};
  }catch(error){
   let rollback='NOT_NEEDED',rollback_error;
   if(wrote&&record?.snapshot){try{await this.restore(record,dir,'emergency-restored');rollback='VERIFIED';}catch(e){rollback='FAILED_STOP_ALL';rollback_error=e.message;}}
   if(dir)await this.save(dir,'failure',{status:'FAIL',error:error.message,rollback,rollback_error});
   throw Object.assign(Error(error.message),{rollback,rollback_error,dir});
  }finally{this.busy=false;}
 }
 async undo(operationDir){if(this.busy)throw Error('已有操作执行中');this.busy=true;try{const r=JSON.parse(await fs.readFile(path.join(operationDir,'snapshot.json'),'utf8'));if(r.plan.photo_id!=='2730')throw Error('非法恢复对象');return await this.restore(r,operationDir,'user-restored-'+Date.now());}finally{this.busy=false;}}
 async refine(rootDir,plan,{beforePreview,visual_review}={}){
  const root=JSON.parse(await fs.readFile(path.join(rootDir,'snapshot.json'),'utf8'));
  const rootResult=JSON.parse(await fs.readFile(path.join(rootDir,'result.json'),'utf8'));if(rootResult.status!=='APPLIED')throw Error('首次调色未处于保留状态');
  let round=1;try{await fs.access(path.join(rootDir,'refinement-1.json'));round=2;}catch{}try{await fs.access(path.join(rootDir,'refinement-2.json'));throw Error('最多两轮自动微调');}catch(e){if(e.code!=='ENOENT')throw e;}
  let latest=rootResult,latestDir=rootDir;
  if(round===2){const previous=JSON.parse(await fs.readFile(path.join(rootDir,'refinement-1.json'),'utf8'));latestDir=path.join(this.logRoot,previous.operation_id);latest=JSON.parse(await fs.readFile(path.join(latestDir,'result.json'),'utf8'));}
  const latestAfter=JSON.parse(await fs.readFile(path.join(latestDir,'after.json'),'utf8'));
  if(!equal(plan.original_settings,latestAfter.developSettings))throw Error('微调基线不对应最新成功预览');
  if(latest.status!=='APPLIED'||beforePreview?.sha256!==latest.rendered?.sha256||beforePreview?.pixel_sha256!==latest.rendered?.pixel_sha256||!allowRefinement({round,rendered:latest.rendered,visual_review}))throw Error('没有可靠新预览的视觉复查，拒绝自动微调');
  if(root.context.catalog_path!==(await this.context()).catalog_path)throw Error('微调Catalog变化');
  await this.save(rootDir,'refinement-'+round,{operation_id:plan.operation_id,visual_review});
  return this.execute(plan,{beforePreview});
 }
}
// 模型复查结果必须由真实新预览得出，最多两轮微调；不自动把更亮判作更好。
export function allowRefinement({round,rendered,visual_review}){return Number.isInteger(round)&&round>=1&&round<=2&&rendered?.fresh===true&&visual_review?.preview_sha256===rendered.sha256&&visual_review?.viewed===true&&visual_review?.needs_adjustment===true;}
