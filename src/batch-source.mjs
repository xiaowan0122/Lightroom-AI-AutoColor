
import {decode} from './executor.mjs';
import {photoId,inputFormat} from './reference-source.mjs';
import {createStage7Identity} from './reference-identity.mjs';
import {readMasks} from './mask-recovery.mjs';
import {renderedFeatures} from './reference-match.mjs';
import {digest} from './decision.mjs';
import {equal} from './parameters.mjs';

export const protectedIds=Object.freeze([2571,2730,3719,4023]);
export const maxBatch=20, renderSpec='lightroom/jpeg/srgb-sdk-v1';
const read=(adapter,name,args)=>adapter.call(name,args).then(decode);
const list=v=>Array.isArray(v)?v:[];

export async function resolveScope(adapter,scope={type:'selection'}){
 const {type,value}=scope;
 let ids;
 if(type==='ids'){
  if(!Array.isArray(value)||value.length>100)throw Error('明确 ID 列表不能为空或超过 100 个输入');
  ids=value;
 }else{
  const params={limit:maxBatch+1,offset:0};
  let name;
  if(type==='selection')name='get_selected_photos';
  else if(type==='collection'&&typeof value==='string'&&value.trim()){
   name='get_collection_photos'; params.collection_name=value;
  }else if(type==='folder'&&typeof value==='string'&&/^(?:[A-Z]:[\\/]|\\\\)/i.test(value)){
   name='get_folder_photos'; params.folder_path=value;params.include_subfolders=false;
  }else throw Error('范围只能是当前多选、明确 ID、指定收藏夹或完整目录路径');
  const result=await read(adapter,name,params);
  if(result.has_more===true||!Array.isArray(result.photos)||result.photos.length>maxBatch)throw Error('范围超过 20 张或无法确认完整范围，请缩小范围');
  ids=result.photos.map(p=>p.id);
 }
 const unique=[...new Set(ids.map(photoId))];
 if(!unique.length||unique.length>maxBatch)throw Error('请明确选择 1–20 张照片');
 return unique;
}
export function indexRows(rows,ids,key){
 if(!Array.isArray(rows))throw Error('批量响应缺少清单');
 const map=new Map();
 for(const row of rows){const id=photoId(row[key]);if(!ids.includes(id)||map.has(id))throw Error('批量响应照片身份不符或重复');map.set(id,row);}
 return map;
}
export async function readThumbs(adapter,ids,size=256){
 const found=new Map();
 // Official response stops at a byte budget; every call uses a small bounded chunk.
 for(let offset=0;offset<ids.length;offset+=4){
  const chunk=ids.slice(offset,offset+4);
  const reply=await adapter.call('get_photo_previews',{photo_ids:chunk,size});
  const data=decode(reply), images=reply.content?.filter(x=>x.type==='image')??[], used=new Set();
  for(const [id,p] of indexRows(data.previews,chunk,'requested_id')){
   if(p.error)continue;
   if(Number(p.photo_id)!==id||!Number.isInteger(p.image_index)||used.has(p.image_index))throw Error('批量预览图像索引或照片身份不符');
   used.add(p.image_index);
   const image=images[p.image_index-1];
   if(!image?.data||image.data.length>12*1024*1024||(image.mimeType&&image.mimeType!=='image/jpeg'))throw Error('预览不是受支持的 Lightroom JPEG');
   const bytes=Buffer.from(image.data,'base64'), e=renderedFeatures(bytes);
   if(e.width!==p.width||e.height!==p.height||Math.max(e.width,e.height)>2048)throw Error('预览尺寸异常');
   if(e.features.tone.white_clip>.995||e.features.tone.black_clip>.995)continue;
   found.set(id,{evidence:{...e,photo_id:id,kind:'lightroom-preview',requested_size:size,render_spec:renderSpec},bytes});
  }
 }
 return found;
}
export function stableIdentity(e){
 if(!e?.catalog_path||!e.copy_uuid||!e.master_uuid||!e.copy_process_version||!e.master_process_version||!e.source_path||e.backup_verified!==true||!/^[a-f0-9]{64}$/.test(e.backup_sha256??'')||
 e.copy_id===e.master_id||e.copy_uuid===e.master_uuid||e.copy_is_virtual!==true||e.master_is_virtual!==false)throw Error('需要实时 SDK Catalog、UUID、Process Version、主副本关系及备份证据');
 return Object.fromEntries(['catalog_path','copy_id','master_id','copy_uuid','master_uuid','source_path','copy_process_version','master_process_version','backup_sha256'].map(k=>[k,e[k]]));
}
export function identityMatchesPhoto(identity,p){
 return p.isVirtualCopy
  ?identity.copy_id===Number(p.id)&&identity.master_id===Number(p.virtualCopy?.masterPhotoId)&&identity.source_path===p.path
  :p.isVirtualCopy===false&&identity.master_id===Number(p.id)&&identity.source_path===p.path;
}
export async function makeLiveIdentity(adapter){
 const readers=new Map();
 return async p=>{
  const candidates=p.isVirtualCopy===true?[p.id]:list(p.virtualCopy?.copyIds);
  if(!candidates.length)throw Error('现有 SDK 服务只接受主副本配对；此主照片没有可核验的虚拟副本');
  const copy=photoId(candidates[0]),master=photoId(p.isVirtualCopy?p.virtualCopy?.masterPhotoId:p.id);
  if(!readers.has(p.path))readers.set(p.path,await createStage7Identity({adapter,sourcePath:p.path,readOnly:true}));
  const e=stableIdentity(await readers.get(p.path)(copy,master));
  if(!identityMatchesPhoto(e,p))throw Error('MCP 照片状态与 SDK 身份不一致');
  return e;
 };
}
export async function collectBatch({adapter,scope,identity,savePreview=async()=>null}){
 const ids=await resolveScope(adapter,scope);
 const meta=decode(await adapter.call('get_photo_metadata',{photo_ids:ids,sections:['developSettings']}));
 const mm=indexRows(meta.photos,ids,'id');
 const thumbs=await readThumbs(adapter,ids);
 const stats=indexRows((await read(adapter,'get_photo_stats',{photo_ids:ids})).results,ids,'photo_id');
 const photos=[];
 for(const id of ids){
  const p=mm.get(id), thumb=thumbs.get(id), s=stats.get(id), warnings=[];
  if(!p?.developSettings||!Object.keys(p.developSettings).length)throw Error('照片缺少显影基线：'+id);
  let context=null,masks=null;
  try{if(!identity)throw Error('SDK 身份入口不可用');context=await identity(p);if(!identityMatchesPhoto(context,p))throw Error('身份不符');}
  catch(e){warnings.push('SDK 身份未核验：'+e.message);context=null;}
  try {
   masks=await readMasks(adapter,id);
  } catch (error) {
   const detail=String(error.message ?? error);
   // A client deadline or busy reply does not end the running Develop task.
   if (/\btimeout\b|\balready running\b|result is unknown|超时|仍在运行/i.test(detail)) {
    throw new Error('蒙版读取状态未确认，已停止本次采集（照片 '+id+'）：'+detail,{cause:error});
   }
   warnings.push('无法读取完整蒙版：'+detail);
  }
  if(!thumb||!s?.histogram?.length)warnings.push('没有完整的真实预览或直方图');
  const exif=Object.fromEntries(['dateTimeOriginal','cameraModel','lens','isoSpeedRating','shutterSpeed','aperture','exposureBias','focalLength'].filter(k=>p[k]!==undefined).map(k=>[k,p[k]]));
  photos.push({id,filename:p.filename,format:inputFormat(p),is_virtual:p.isVirtualCopy===true,identity:context,
   uuid:context?(p.isVirtualCopy?context.copy_uuid:context.master_uuid):null,
   process_version:context?(p.isVirtualCopy?context.copy_process_version:context.master_process_version):null,exif,
   baseline:p.developSettings,masks,stats:s??null,preview:thumb?.evidence??null,
   preview_path:thumb?await savePreview(id,thumb.bytes):null,warnings});
 }
 const paths=[...new Set(photos.map(p=>p.identity?.catalog_path).filter(Boolean))];
 if(paths.length>1)throw Error('读取期间 Catalog 发生变化');
 const final=await read(adapter,'get_photo_metadata',{photo_ids:ids,sections:['developSettings']});
 const rows=indexRows(final.photos,ids,'id');
 for(const p of photos)if(!equal(rows.get(p.id)?.developSettings,p.baseline)||rows.get(p.id)?.path!==mm.get(p.id)?.path)
  throw Error('照片在预览采集期间发生变化，重新采集：'+p.id);
 return {photo_ids:ids,catalog_identity:paths[0]??null,photos};
}
export function cacheKey({identity,baseline,masks,preview}){
 const sha=s=>/^[a-f0-9]{64}$/.test(s??'');
 if(!identity?.catalog_path||!identity.uuid||!identity.process_version||!baseline||!Array.isArray(masks)||!preview?.render_spec||
 !sha(preview.sha256)||!sha(preview.pixel_sha256)||!preview.width||!preview.height)throw Error('缓存缺少实时身份、显影或可验证渲染证据');
 return digest({identity,baseline,masks,render:preview.render_spec,size:preview.requested_size,width:preview.width,height:preview.height,bytes:preview.sha256,pixels:preview.pixel_sha256});
}
export class BatchAnalysisCache{
 constructor(){this.values=new Map();this.hits=0;}
 get(input){const k=cacheKey(input);if(!this.values.has(k))return undefined;this.hits++;return structuredClone(this.values.get(k));}
 put(input,value){this.values.set(cacheKey(input),structuredClone(value));}
}
