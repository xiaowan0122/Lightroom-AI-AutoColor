import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {photoId,readLightroomState} from './reference-source.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
const json=async filename=>JSON.parse(await fs.readFile(filename,'utf8'));
const sha=async filename=>{const h=createHash('sha256');for await(const b of createReadStream(filename))h.update(b);return h.digest('hex');};
const samePath=(a,b)=>typeof a==='string'&&typeof b==='string'&&path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase();
import {releasePaths} from './release-runtime.mjs';
import {queryIdentity} from './reference-identity-transport.mjs';
export function assertIdentityContext(e,{catalogPath,sourcePath,expected}){
 if(!samePath(e.catalog_path,catalogPath))throw Error('实时 SDK Catalog 与已验证备份不一致');
 if(!samePath(e.source_path,e.master_source_path)||sourcePath&&!samePath(e.source_path,sourcePath))throw Error('SDK 主副本源文件路径不匹配');
 if(!/^12\.3(?:\D|$)/.test(e.lightroom_version)||!['11','11.0'].includes(e.copy_process_version))throw Error('Lightroom 或目标 Process Version 与本次验收不兼容');
 if(expected){
  for(const key of ['copy_id','master_id','copy_uuid','master_uuid','copy_process_version','master_process_version'])
   if(e[key]!==expected[key])throw Error('实时 SDK 身份与授权不符：'+key);
  if(!samePath(e.catalog_path,expected.catalog_path)||!samePath(e.source_path,expected.source_path))throw Error('实时 Catalog 或源路径不符');
 }
}
export async function createStage7Identity({sourcePath,adapter,readOnly=false}={}){
 const {integration,portable}=releasePaths(root);
 if(portable&&integration===root)throw Error('尚未设置已核验的 Lightroom 连接工作区');
 const d=path.join(integration,'.runtime','stage7-identity-v2');
 await fs.mkdir(d,{recursive:true});
 const logs=path.join(integration,'logs');
 const catalog=await json(path.join(logs,'stage6_2-catalog-backup.json'));
 const deployment=await json(path.join(logs,'stage6_2-deployment.json'));
 const pre=await json(path.join(logs,'stage6_2-plugin-preflight.json'));
 if(catalog.status!=='PASS'||catalog.integrity!=='ok'||deployment.status!=='PASS'||await sha(catalog.path)!==catalog.catalog_sha256)throw Error('Catalog 备份或正式插件部署记录无效');
 const aux=path.join(path.dirname(catalog.path),path.basename(catalog.path,'.lrcat')+'.lrcat-data');
 for(const [rel,expected] of Object.entries(catalog.auxiliary_file_sha256))if(await sha(path.join(aux,rel))!==expected)throw Error('Catalog 备份附属文件不一致');
 const lock=catalog.catalog_source+'.lock', first=await fs.stat(lock), lockSha=await sha(lock);
 const installed={...deployment.after,'HandlerSnapshots.lua':pre.baseline_manifest['HandlerSnapshots.lua']};
 const protectedLog=await json(path.join(logs,'stage6_2-readonly-preflight.json'));
 const sources=new Map();
 if(!adapter&&sourcePath)throw Error('试验须能够只读校验受保护源文件');
 if(adapter)for(const p of protectedLog.photos){
  const old=await readLightroomState(adapter,p.id);
  if(!path.isAbsolute(old.path??'')||await sha(old.path)!==p.source_sha256)throw Error('原有受保护源照片校验失败');
  sources.set(old.path,p.source_sha256);
 }
 if(sourcePath){if(!path.isAbsolute(sourcePath))throw Error('目标源文件须为绝对路径');sources.set(sourcePath,await sha(sourcePath));}
 return async(copyArg,masterArg)=>{
  const copy=photoId(copyArg),master=photoId(masterArg);
  if(!readOnly&&[3719,2730,2571].includes(copy))throw Error('禁止将受保护照片用作目标');
  const e=await queryIdentity(d,copy,master);
  assertIdentityContext(e,{catalogPath:catalog.catalog_source,sourcePath});
  const current=await fs.stat(lock);
  if(current.birthtimeMs!==first.birthtimeMs||await sha(lock)!==lockSha)throw Error('活动 Catalog 已发生变化');
  for(const [f,h] of Object.entries(installed))if(await sha(path.join(deployment.path,f))!==h)throw Error('正式MCP处理器哈希变化');
  for(const [f,h] of sources)if(await sha(f)!==h)throw Error('受保护源文件 SHA256 已发生变化');
  return {...e,backup_verified:true,backup_sha256:catalog.catalog_sha256};
 };
}