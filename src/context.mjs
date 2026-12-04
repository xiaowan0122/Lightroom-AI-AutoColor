import fs from 'node:fs/promises';
import path from 'node:path';
import {randomBytes,createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const sha=async p=>createHash('sha256').update(await fs.readFile(p)).digest('hex');
export async function readContext(){
 const dir=path.join(root,'.runtime/context');await fs.mkdir(dir,{recursive:true});
 const nonce=randomBytes(16).toString('hex');await fs.writeFile(path.join(dir,'request.txt'),nonce);
 let result;
 for(let i=0;i<50;i++){try{result=JSON.parse(await fs.readFile(path.join(dir,nonce+'.json'),'utf8'));break;}catch(e){if(e.code!=='ENOENT'&&!(e instanceof SyntaxError))throw e;}await new Promise(r=>setTimeout(r,200));}
 if(!result||result.nonce!==nonce||!result.ok)throw Error('实时 SDK 上下文不可用：'+(result?.error??'请启动项目只读诊断上下文检查'));
 const c=result.context;
 const pre=JSON.parse(await fs.readFile(path.join(root,'logs/stage4_3-preflight.json'),'utf8'));
 if(path.resolve(c.catalog_path)!==path.resolve(pre.catalog_source)||path.resolve(c.source_path)!==path.resolve(root,'photos/DSC02207.ARW')||!c.lightroom_version.startsWith('12.3')||!c.copy_uuid||!c.master_uuid||c.copy_uuid===c.master_uuid||!['11.0','11'].includes(c.copy_process_version))throw Error('当前Catalog/照片/Lightroom/PV不在已验证范围');
 if(await sha(pre.catalog_backup)!==pre.catalog_sha256)throw Error('Catalog备份校验失败');
 const handler=path.join(pre.plugin_path,'HandlerSnapshots.lua');if(await sha(handler)!==pre.candidate_sha256)throw Error('已修复快照文件变化');
 for(const p of pre.photos)if((await sha(p.source)).toLowerCase()!==p.sha256.toLowerCase())throw Error('原图校验失败');
 return {...c,plugin_sha256:pre.candidate_sha256,backup_sha256:pre.catalog_sha256,verified_extensions:[]};
}
