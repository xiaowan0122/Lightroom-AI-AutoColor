import fs from 'node:fs/promises';
import {decode} from './executor.mjs';
import {renderedFeatures} from './reference-match.mjs';

export async function readLocalReference(filename){
 const f=await fs.open(filename,'r');
 try{
  const s=await f.stat();
  if(!s.isFile()||s.size>25*1024*1024)throw Error('本地参考须为不超过 25 MiB 的 JPEG 普通文件');
  const bytes=Buffer.alloc(s.size+1);
  let offset=0;
  while(offset<bytes.length){
   const {bytesRead}=await f.read(bytes,offset,bytes.length-offset,offset);
   if(!bytesRead)break;
   offset+=bytesRead;
  }
  if(offset!==s.size)throw Error('本地参考在读取时发生变化，请重新读取');
  return {...renderedFeatures(bytes.subarray(0,offset)),kind:'local-jpeg'};
 }finally{await f.close();}
}
export function photoId(v){
 if(!/^[1-9]\d{0,12}$/.test(String(v)))throw Error('Lightroom 照片 ID 不合法');
 return Number(v);
}
export async function readLightroomReference(adapter,id,size=2048){
 id=photoId(id);
 const r=await adapter.call('get_photo_preview',{photo_id:id,size});
 const m=decode(r),img=r.content?.find(i=>i.type==='image');
 if(Number(m.photo_id)!==id||!img?.data||img.mimeType&&img.mimeType!=='image/jpeg'||img.data.length>36*1024*1024)throw Error('没有指定 Lightroom 照片的真实 JPEG 预览');
 const bytes=Buffer.from(img.data,'base64'), a=renderedFeatures(bytes);
 if(a.width!==m.width||a.height!==m.height)throw Error('MCP 返回尺寸与解码结果不一致');
 return {bytes,evidence:{...a,kind:'lightroom-preview',photo_id:id,requested_size:size}};
}
export async function readLightroomState(adapter,id){
 id=photoId(id);
 const m=decode(await adapter.call('get_photo_metadata',{photo_ids:[id],sections:['developSettings']}));
 if(m.photos?.length!==1||m.missing?.length||Number(m.photos[0].id)!==id||!m.photos[0].developSettings)throw Error('无法读到授权照片的显影状态');
 return m.photos[0];
}
export function inputFormat(p){
 return /\.(ARW|CR2|CR3|NEF|RAF|ORF|RW2|DNG|PEF|SRW|RAW)$/i.test(p.filename??'')?'RAW':/\.jpe?g$/i.test(p.filename??'')?'JPEG':'OTHER';
}