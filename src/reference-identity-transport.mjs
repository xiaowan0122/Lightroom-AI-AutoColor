import fs from 'node:fs/promises';
import path from 'node:path';
import {randomBytes} from 'node:crypto';

const latency=ms=>new Promise(r=>setTimeout(r,ms));
const nonempty=s=>typeof s==='string'&&s.trim().length>0;
const failure=(code,message)=>Object.assign(new Error(message),{code});
export function validateIdentityResponse(e,q,nowMs=Date.now()){
 const now=Math.floor(nowMs/1000);
 if(e?.protocol!==2||e.request_id!==q.id||e.issued_at!==q.issued)throw failure('REQUEST_MISMATCH','SDK 响应与本次请求不匹配');
 if(!Number.isSafeInteger(e.responded_at)||e.responded_at<q.issued-2||e.responded_at>now+2||
    now-e.responded_at>5||now-q.issued>12)throw failure('STALE','SDK 响应超出时限');
 if(e.ok!==true)throw failure('SDK_REJECTED','SDK 拒绝身份查询：'+(['PHOTO_RELATION','PHOTO_UUID','PROCESS_VERSION'].includes(e.code)?e.code:'SDK_ERROR'));
 if(e.copy_id!==q.copy||e.master_id!==q.master)throw failure('PHOTO_ID','SDK 返回照片 ID 不匹配');
 if(e.copy_is_virtual!==true||e.master_is_virtual!==false)throw failure('RELATION','SDK 返回主副本关系不匹配');
 if(!nonempty(e.copy_uuid)||!nonempty(e.master_uuid)||e.copy_uuid===e.master_uuid)throw failure('UUID','SDK 照片 UUID 无效');
 if(!nonempty(e.copy_process_version)||!nonempty(e.master_process_version))throw failure('PV','SDK Process Version 无效');
 if(!nonempty(e.catalog_path)||!nonempty(e.source_path)||!nonempty(e.master_source_path)||!nonempty(e.lightroom_version))
  throw failure('SDK_FIELDS','SDK 身份字段缺失');
 return e;
}
export async function queryIdentity(directory,copy,master,{io=fs,clock=Date.now,wait=latency,
 nonce=()=>randomBytes(16).toString('hex'),attempts=3,timeoutMs=2200}={}){
 if(!Number.isSafeInteger(copy)||!Number.isSafeInteger(master)||copy<1||master<1||copy===master)throw failure('PHOTO_ID','无效的身份查询照片 ID');
 await io.mkdir(directory,{recursive:true});
 for(let n=0;n<attempts;n++){
  const id=nonce(), issued=Math.floor(clock()/1000), q={id,issued,copy,master};
  if(!/^[a-f0-9]{32}$/.test(id))throw failure('NONCE','无效的 SDK 请求编号');
  const tmp=path.join(directory,id+'.send.tmp'), req=path.join(directory,id+'.req'), answer=path.join(directory,id+'.json');
  let ownTemp=false;
  try{
   await io.writeFile(tmp,'2 '+issued+' '+copy+' '+master+'\n',{flag:'wx'});ownTemp=true;
   // A hard link publishes a complete request without replacing an existing request.
   await io.link(tmp,req);
   let ownRequest=true;
   try {
    const deadline=clock()+timeoutMs;
    while(clock()<deadline){
     let raw;
     try{raw=await io.readFile(answer,'utf8');}
     catch(error){if(error.code!=='ENOENT')throw error;}
     if(raw!==undefined){
      if(raw.length>16384)throw failure('SDK_FORMAT','SDK 身份响应过大');
      let result;try{result=JSON.parse(raw);}catch{throw failure('SDK_FORMAT','SDK 身份响应不是有效 JSON');}
      const checked=validateIdentityResponse(result,q,clock());
      await io.unlink(req);ownRequest=false;
      await io.unlink(answer);
      return checked;
     }
     await wait(125);
    }
   }finally{if(ownRequest)await io.unlink(req);}
  }finally{if(ownTemp)await io.unlink(tmp).catch(err=>{if(err.code!=='ENOENT')throw err;});}
 }
 throw failure('TIMEOUT','实时 SDK 身份无响应：已使用全新请求进行有限重试；检查 Lightroom 和只读插件加载状态');
}
