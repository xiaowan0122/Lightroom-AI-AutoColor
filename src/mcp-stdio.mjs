// 复用已安装官方0.27.0；不调用npx、安装或修改配置；启动时先核验正式文件存在。
import {releasePaths,checkReleasePlugin} from './release-runtime.mjs';
import {createRequestQueue} from './mcp-deadlines.mjs';
import {spawn} from 'node:child_process';import {createInterface} from 'node:readline';
import {authorizeBatch} from './batch-task.mjs';
import {batchSnapshot,batchSettings} from './batch-executor.mjs';
import {authorizeScope} from './reference-session.mjs';
import {matchGroup} from './reference-match.mjs';
import fs from 'node:fs/promises';import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const readTools=new Set(['get_selected_photos','get_photo_metadata','get_photo_preview','get_photo_stats','list_masks','get_mask','list_develop_snapshots']);
const allowed=new Set([...readTools,'create_develop_snapshot','set_develop_settings','apply_develop_snapshot']);
export async function connect({readOnly=false,stage62=false,stage63=false,stage7=null,stage8=null,batchRead=false,onRequest=()=>{}}={}){
 if([stage63,stage62,stage7,stage8].filter(Boolean).length>1||readOnly&&(stage7||stage8))throw Error('验收模式互斥');
 if(stage8)authorizeBatch(stage8.plan,stage8.grant,stage8.action);
 if(stage7)authorizeScope(stage7);
 const packageDir=path.join(root,'.runtime/npm-cache/_npx/e0b4fda643fc6422/node_modules/@mskalski/lightroom-mcp');
 const pkg=JSON.parse(await fs.readFile(path.join(packageDir,'package.json'),'utf8'));if(pkg.version!=='0.27.0')throw Error('MCP包版本不符');
 const portable=releasePaths(root).portable;
 if(portable)await checkReleasePlugin(root);
 else {const pre=JSON.parse(await fs.readFile(path.join(root,'logs/stage4_3-preflight.json'),'utf8'));await fs.access(path.join(pre.plugin_path,'Info.lua'));} // 防止官方启动自动安装缺失插件。
 const entry=path.join(root,'src','mcp-bridge-entry.mjs');
 const child=spawn(process.execPath,[entry,path.join(packageDir,'dist/index.js')],{
  cwd:root,env:{...process.env,LIGHTROOM_MCP_TOOLSETS:'develop,masks',LIGHTROOM_MCP_READ_ONLY:'0'},
  windowsHide:true,stdio:['pipe','pipe','pipe']
 });
 let bridgeRole='pending';
 // Keep upstream diagnostics private. Publish only fixed role labels.
 createInterface({input:child.stderr}).on('line',line=>{
  if(line.includes('[bridge] owning the plugin connection'))bridgeRole='project-owner';
  if(line.includes('[bridge] another bridge owns the plugin connection'))bridgeRole='shared-owner';
 });
 const queue=createRequestQueue({
  send:message=>child.stdin.write(JSON.stringify(message)+'\n'),
  observe:event=>onRequest({...event,bridge_role:bridgeRole})
 });
 child.on('error',error=>queue.fail(error));
 child.stdin.on('error',error=>queue.fail(error));
 child.on('exit',code=>queue.fail(Error('本项目MCP子进程退出：'+code)));
 createInterface({input:child.stdout}).on('line',line=>{
  try{queue.receive(JSON.parse(line));}catch{}
 });
 try{
  await queue.call('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'lightroom-ai-color-project',version:'0.1.0'}});
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
 }catch(error){child.stdin.end();child.kill();throw error;}
 const serial=(method,params)=>queue.call(method,params);
 let trialCopy=stage62?.resumeCopy, copyAttempted=Boolean(trialCopy);
 return {
  get bridgeRole(){return bridgeRole;},
  async listTools(){const all=[];let cursor;const seen=new Set();do{const page=await serial('tools/list',cursor?{cursor}:{});all.push(...page.tools);cursor=page.nextCursor;if(cursor&&seen.has(cursor))throw Error('MCP工具清单游标重复');seen.add(cursor);}while(cursor);return all;},
  async call(name,args){
   if(readTools.has(name))return serial('tools/call',{name,arguments:args});
   if(batchRead&&name==='get_photo_previews'&&Array.isArray(args.photo_ids)&&args.photo_ids.length>=1&&args.photo_ids.length<=4)
    return serial('tools/call',{name,arguments:args});
   if(batchRead&&['get_collection_photos','get_folder_photos'].includes(name)&&args.limit===21&&args.offset===0&&args.include_subfolders!==true)
    return serial('tools/call',{name,arguments:args});
   if(readOnly)throw Error('只读 MCP 客户端禁止写入');
   if(stage8){
    authorizeBatch(stage8.plan,stage8.grant,stage8.action);
    const p=stage8.plan.photo_plans.find(row=>row.id===args.photo_id);
    if(!p||!['create_develop_snapshot','apply_develop_snapshot','set_develop_settings'].includes(name))
      throw Error('阶段 8 禁止计划外工具或目标');
    if(name==='create_develop_snapshot'&&(args.name!==batchSnapshot(stage8.plan,p)||args.replace!==false||stage8.action!=='apply'))
      throw Error('阶段 8 快照必须归属于当前任务及目标副本');
    if(name==='apply_develop_snapshot'&&(typeof args.snapshot_id!=='string'||!args.snapshot_id))
      throw Error('阶段 8 必须明确快照 ID');
    if(name==='set_develop_settings'){
      if(stage8.action!=='apply'||!Object.keys(args.settings??{}).length||Object.keys(args.settings).some(k=>!Object.hasOwn(p.targets,k)))
        throw Error('阶段 8 禁止计划外参数');
      batchSettings(p,args.settings);
    }
    return serial('tools/call',{name,arguments:args});
   }
   if(stage7){
    authorizeScope(stage7);
    if(Number(args.photo_id)!==stage7.copy_id||!['create_develop_snapshot','apply_develop_snapshot','set_develop_settings'].includes(name))throw Error('超出阶段7授权范围');
    if(name==='set_develop_settings'&&(!args.settings||Array.isArray(args.settings)||!Object.keys(args.settings).length||Object.keys(args.settings).some(k=>!matchGroup(k))))throw Error('只允许阶段7全局白名单参数');
    if(name==='create_develop_snapshot'&&(!/^AI_MCP_TEST_BACKUP_STAGE7_[a-f0-9-]{36}$/.test(args.name??'')||args.replace!==false))throw Error('只允许不覆盖的阶段7快照');
   }else if(stage63){
    if(String(args.photo_id)!=='4023'||!['create_develop_snapshot','apply_develop_snapshot','create_mask','set_mask_adjustments','set_develop_settings'].includes(name))throw Error('阶段 6.3 只允许在虚拟副本 4023 使用验收工具');
    if(name==='create_mask'&&(!['sky','subject','background'].includes(args.type)||Object.keys(args).some(k=>!['photo_id','type'].includes(k))))throw Error('只允许无初始调整的基础蒙版');
   }else if(stage62){
    if(name==='create_virtual_copies'){
     if(copyAttempted || args.photo_ids?.length!==1 || String(args.photo_ids[0])!=='3719' ||
       !/^AI_STAGE62_[A-Fa-f0-9-]{36}$/.test(args.copy_name??''))throw Error('只允许创建一个 3719 专用测试副本');
     copyAttempted=true;
     const result=await serial('tools/call',{name,arguments:args});
     const data=result.structuredContent??JSON.parse(result.content?.find(c=>c.type==='text')?.text??'null');
     const row=data?.copies?.[0];
     if(result.isError||data?.created!==1||data.copies.length!==1||data.missing?.length||
        String(row?.photo_id)!=='3719'||String(row?.master_id)!=='3719'||
        !/^\d+$/.test(String(row?.copy_id))||['3719','2730','2571'].includes(String(row.copy_id)))throw Error('副本创建回读不明确，禁止重试');
     trialCopy=String(row.copy_id);
     return result;
    }
    if(!trialCopy || String(args.photo_id)!==trialCopy || !['create_develop_snapshot','apply_develop_snapshot','create_mask','set_mask_adjustments'].includes(name))throw Error('不在本次 6.2 测试副本或工具范围内');
    if(name==='create_mask' && (!['sky','subject','background'].includes(args.type)||Object.keys(args).some(k=>!['photo_id','type'].includes(k))))throw Error('只允许无初始调整的基础蒙版');
   }else if(!allowed.has(name)||String(args.photo_id)!=='2730'){throw Error('只能使用已授权工具写入副本2730');}
   return serial('tools/call',{name,arguments:args});
  },
  async close(){if(child.exitCode!==null||child.signalCode!==null)return;child.stdin.end();await new Promise(r=>{const timer=setTimeout(()=>{child.kill();r();},1500);child.once('exit',()=>{clearTimeout(timer);r();});});}
 };
}
