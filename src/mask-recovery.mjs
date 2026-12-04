import {decode} from './executor.mjs';
import {equal} from './parameters.mjs';

export function maskResponse(result,id){
 const value=decode(result);
 if(value.success!==true||String(value.photo_id)!==String(id))throw Error('蒙版响应目标不符');
 return value;
}
export async function readMasks(adapter,photoId){
 const hasIssues=value=>Array.isArray(value)?value.length>0:value&&typeof value==='object'?Object.keys(value).length>0:Boolean(value);
 const invoke=async(name,args)=>maskResponse(await adapter.call(name,{photo_id:photoId,...args}),photoId);
 const list=await invoke('list_masks',{});
 if(!Array.isArray(list.masks)||list.count!==list.masks.length)throw Error('蒙版清单数量不符');
 const ids=new Set(), masks=[];
 for(const mask of list.masks){
  if(!mask.id||ids.has(mask.id)||!Array.isArray(mask.tools))throw Error('蒙版或组件身份不完整');
  ids.add(mask.id);
  const read=await invoke('get_mask',{mask_id:mask.id,kinds:['adjustments','curves']});
  if(read.mask_id!==mask.id||!read.adjustments||!read.curves||hasIssues(read.errors)||hasIssues(read.unavailable?.curves)||hasIssues(read.unavailable?.adjustments))throw Error('蒙版详情不完整：'+mask.id);
  masks.push({mask,read});
 }
 return masks;
}
export function compareMaskState(expected,actual){
 const differences=['copy_global','master_global','copy_masks','master_masks'].filter(key=>!equal(expected[key],actual[key]));
 return {status:differences.length?'FAIL':'PASS',differences};
}
export async function verifySnapshotRestoration({adapter,baseline,readState,snapshotId,guard}){
 await guard();
 const response=maskResponse(await adapter.call('apply_develop_snapshot',{photo_id:2730,snapshot_id:snapshotId}),2730);
 if(response.snapshot_id!==snapshotId)throw Error('恢复快照ID不符');
 const actual=await readState();
 return {response,actual,...compareMaskState(baseline,actual)};
}
