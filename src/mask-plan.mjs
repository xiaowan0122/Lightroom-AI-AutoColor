import {randomUUID} from 'node:crypto';
import {digest} from './decision.mjs';

export const sliders=Object.freeze(Object.fromEntries(
 ['Exposure','Contrast','Highlights','Shadows','Whites','Blacks','Texture','Clarity','Dehaze','Temperature','Tint','Saturation','Sharpness','LuminanceNoise','Moire','Defringe']
 .map(key=>['local_'+key,key==='Exposure'?4:100])));
export const basicTypes=['subject','sky','background'];
const rule={
 list_masks:['READ','11 / SDK API','无显式PV限制'],
 get_mask:['READ','11 调整 / 12.3 曲线 / 13.2 点颜色','无显式PV限制'],
 create_mask:['WRITE','基础 11 / People、Landscape 15.6','基础无显式PV限制 / 高级 15.4'],
 set_mask_adjustments:['WRITE','11 / SDK API','无显式PV限制'],
 invert_mask:['WRITE','11.4 / SDK API','无显式PV限制'],
 combine_mask:['WRITE','11 / SDK API（具体操作取决于控制器）','无显式PV限制'],
 delete_masks:['WRITE','单图 11 / photo_ids 批量 14','无显式PV限制'],
 set_mask_curves:['WRITE','12.3 / SDK API','无显式PV限制'],
 create_gradient_mask:['WRITE','15.6','15.4'],
 create_brush_mask:['WRITE','15.6','15.4'],
 create_range_mask:['WRITE','15.6','15.4']
};
export function capabilities(tools){
 return Object.entries(rule).map(([name,[access,version,pv]])=>{
  const tool=tools.find(t=>t.name===name);
  return {name,listed:tools.length?Boolean(tool):null,access,version,pv,
   status:name==='list_masks'&&tool?'SUPPORTED':name.startsWith('create_')&&name!=='create_mask'?'UNSUPPORTED':'UNVERIFIED',
   production_write:false};
 });
}
export function resolveLocal(entry,base){
 if(!['absolute','relative'].includes(entry.parameter_mode))throw Error('局部目标模式无效');
 const values=entry.adjustments;
 if(!values||typeof values!=='object'||Array.isArray(values)||!Object.keys(values).length)throw Error('局部参数不能为空');
 const out={};
 for(const [key,v] of Object.entries(values)){
  if(!Object.hasOwn(sliders,key)||!Number.isFinite(v)||!Number.isFinite(base[key]))throw Error('局部参数或基线不可用：'+key);
  const target=entry.parameter_mode==='relative'?base[key]+v:v;
  if(Math.abs(target)>sliders[key])throw Error('局部参数越界：'+key);
  const value=Number(target.toFixed(key==='local_Exposure'?2:0));
  if(value!==base[key])out[key]=value;
 }
 return out;
}
// 运行结果与模型建议分离；实机能力未验收时只输出建议。
export function planMasks(input){
 const {mode,photo_id,preview_sha256,pixel_sha256,regions,candidates=[],context}=input;
 if(String(photo_id)!=='2730'||!['global','global-plus-mask','local-only'].includes(mode))throw Error('模式或照片超出授权');
 if(!Array.isArray(regions)||regions.some(r=>!r||typeof r.id!=='string'||typeof r.kind!=='string'||typeof r.present!=='boolean')||new Set(regions.map(r=>r.id)).size!==regions.length||!Array.isArray(candidates)||candidates.length>3)throw Error('区域结构错误或超过三个蒙版');
 if(![preview_sha256,pixel_sha256].every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)))throw Error('缺少真实视觉基线哈希');
 const names=new Set();
 const suggestions=candidates.map(entry=>{
  const {name,type,reason,confidence,parameter_mode,adjustments,region_id}=entry;
  const region=regions.find(r=>r.id===region_id);
  if(!region||!basicTypes.includes(type)||typeof name!=='string'||!name.startsWith('AI_')||names.has(name)||typeof reason!=='string'||!reason.trim()||!Number.isFinite(confidence)||confidence<0||confidence>1)throw Error('蒙版建议缺少有效依据');
  if(type==='sky'&&(region.kind!=='sky'||region.present!==true))throw Error('没有真实天空：禁止建议天空蒙版');
  names.add(name);
  resolveLocal({parameter_mode,adjustments},Object.fromEntries(Object.keys(sliders).map(k=>[k,0])));
  return {name,type,reason,confidence,parameter_mode,adjustments,region_id};
 });
 return {operation_id:randomUUID(),photo_id:'2730',mode,preview_sha256,pixel_sha256,
  ...(context?{context_fingerprint:digest(context)}:{}),regions,mask_plan:[],
  suggestions:mode==='global'?[]:suggestions,write_status:'advice-only'};
}
