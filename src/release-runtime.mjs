import path from 'node:path';
import fs from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
const exec=promisify(execFile);

export function releasePaths(root,env=process.env) {
  const data=env.LIGHTROOM_AI_DATA_ROOT;
  const workspace=env.LIGHTROOM_AI_VERIFIED_PROJECT;
  for(const item of [data,workspace])if(item&&!path.isAbsolute(item))throw Error('数据目录和连接工作区必须为绝对路径');
  return {data:data||root,integration:workspace||root,portable:Boolean(data)};
}

export async function resolveCodex(env=process.env) {
  const configured=env.LIGHTROOM_AI_CODEX_EXE;
  if(configured){
    if(!path.isAbsolute(configured)||path.extname(configured).toLowerCase()!=='.exe')throw Error('请选择 Codex 的 EXE 文件');
    if(!(await fs.stat(configured)).isFile())throw Error('Codex 可执行文件不可用');
    return configured;
  }
  if(process.platform==='win32'){
    try {
      const {stdout}=await exec('where.exe',['codex.exe'],{windowsHide:true,timeout:4000});
      return stdout.split(/\r?\n/).find(line=>path.isAbsolute(line))||'codex.exe';
    }catch{}
  }
  return 'codex.exe';
}

export async function releaseLog(data,event,level='INFO') {
  const allowed=new Set(['启动','退出','连接检测失败','模型运行检测失败','调色任务失败','身份或照片读取失败']);
  if(!allowed.has(event)||!['INFO','WARNING','ERROR','DEBUG'].includes(level))return;
  const dir=path.join(data,'app-logs');
  await fs.mkdir(dir,{recursive:true});
  const file=path.join(dir,'runtime.jsonl');
  const size=(await fs.stat(file).catch(()=>null))?.size??0;
  if(size>1024*1024)await fs.rename(file,path.join(dir,'runtime.previous.jsonl'));
  await fs.appendFile(file,JSON.stringify({time:new Date().toISOString(),level,event})+'\n');
}

export async function checkReleasePlugin(root){
  const manifest=JSON.parse(await fs.readFile(path.join(root,'config','release-plugin-integrity.json'),'utf8'));
  if(manifest.version!=='0.27.0')throw Error('MCP 版本清单不匹配');
  const plugin=path.join(process.env.APPDATA??'','Adobe','Lightroom','Modules','LightroomMCP.lrplugin');
  if(!path.isAbsolute(plugin))throw Error('无法定位 Lightroom MCP 插件');
  for(const [file,expected] of Object.entries(manifest.files)){
    const data=await fs.readFile(path.join(plugin,file));
    if(createHash('sha256').update(data).digest('hex')!==expected)throw Error('Lightroom MCP 插件校验失败，请核对本地修复版');
  }
  return plugin;
}
