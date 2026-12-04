
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {parameters, validateValue} from './parameters.mjs';
import {matchGroup} from './reference-match.mjs';

export const scenes=['portrait','architecture','landscape','night','reflection','other'];
export const lights=['front','back','shade','side','mixed','unknown'];
const fields={scene:{type:'string',enum:scenes},light:{type:'string',enum:lights},
  subject:{type:'string'},notes:{type:'string'},skin:{type:'string',enum:['protected','absent','uncertain']},
  scene_relation:{type:'string',enum:['similar','different']},
  changes:{type:'array',items:{type:'object',additionalProperties:false,
    properties:{key:{type:'string',enum:Object.keys(parameters).filter(matchGroup)},value:{type:'number'},reason:{type:'string'}},
    required:['key','value','reason']}}};
export const modelSchema={type:'object',additionalProperties:false,properties:fields,required:Object.keys(fields)};
const validText=(value,max)=>typeof value==='string'&&!!value.trim()&&value.length<=max;

export function validateAnalysis(value,format){
  if(!value||Object.keys(value).length!==Object.keys(fields).length||!scenes.includes(value.scene)||
    !lights.includes(value.light)||!validText(value.subject,160)||!validText(value.notes,2500)||
    !fields.skin.enum.includes(value.skin)||!fields.scene_relation.enum.includes(value.scene_relation)||
    !Array.isArray(value.changes)||value.changes.length>18)throw Error('视觉模型结果不符合结构要求');
  const seen=new Set();
  for(const row of value.changes){
    if(!row||Object.keys(row).length!==3||!matchGroup(row.key)||seen.has(row.key)||!validText(row.reason,300))
      throw Error('模型参数存在重复、缺少原因或超出白名单');
    validateValue(row.key,row.value,{file_format:format,verified_extensions:[]});seen.add(row.key);
  }
  return value;
}

export function parseModelEvents(lines){
  let final,completed=false;
  for(const event of lines){
    if(event.type==='turn.failed'||event.type==='error')throw Error('Codex 未完成分析，请检查登录、额度或所选模型');
    if(event.item&&/command_execution|mcp_tool_call|file_change|web_search/.test(event.item.type))
      throw Error('分析模型尝试调用工具，已拒绝使用该结果');
    if(event.type==='item.completed'&&event.item?.type==='agent_message')final=event.item.text;
    if(event.type==='turn.completed')completed=true;
  }
  if(!completed||!final)throw Error('Codex 未返回完整结构化结果');
  try{return JSON.parse(final);}catch{throw Error('Codex 返回了无效 JSON');}
}

export function codexArgs({workspace,schema,images=[],model,prompt}){
  if(model&&!/^[A-Za-z0-9_.:-]{1,100}$/.test(model))throw Error('模型名称格式不正确');
  const args=['-a','never','exec','--ignore-user-config','--ephemeral','--skip-git-repo-check',
    '--sandbox','read-only','--json','--color','never','-C',workspace,'--output-schema',schema];
  if(model)args.push('--model',model);
  for(const image of images)args.push('--image',image);
  return [...args,'--','-'];
}

export async function analyzeCodex({exe='codex.exe',signal,format,onEvent=()=>{},...input}){
  const child=spawn(exe,codexArgs(input),{shell:false,windowsHide:true,stdio:['pipe','pipe','ignore'],signal});
  child.stdin.on('error',()=>{});
  child.stdin.end(input.prompt,'utf8');
  const lines=[];
  const stream=createInterface({input:child.stdout});
  let overflow=false;
  stream.on('line',line=>{
    if(line.length>150000||lines.length>2000){overflow=true;child.kill();return;}
    try{
      const event=JSON.parse(line);lines.push(event);
      if(['thread.started','turn.started','turn.completed','turn.failed'].includes(event.type))onEvent(event.type);
    }catch{}
  });
  const timeout=setTimeout(()=>child.kill(),180000);
  try{
    const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
    if(overflow||code!==0)throw Error('Codex 分析未完成，请检查登录、权限、额度或取消状态');
    return validateAnalysis(parseModelEvents(lines),format);
  }finally{clearTimeout(timeout);stream.close();}
}

export async function runtimeStatus(exe='codex.exe'){
  function check(args){
    return new Promise(resolve=>{
      const child=spawn(exe,args,{shell:false,windowsHide:true,stdio:['ignore','pipe','pipe']});
      let output='';const timeout=setTimeout(()=>child.kill(),7000);
      child.stdout.on('data',d=>{if(output.length<2048)output+=d;});
      child.stderr.on('data',d=>{if(output.length<2048)output+=d;});
      child.once('error',()=>{clearTimeout(timeout);resolve('');});
      child.once('close',()=>{clearTimeout(timeout);resolve(output);});
    });
  }
  const [version,auth]=await Promise.all([check(['--version']),check(['login','status'])]);
  return {version:version.match(/codex-cli [\w.-]+/)?.[0]??null,authenticated:/Logged in using/.test(auth),
    authentication:/Logged in using ChatGPT/.test(auth)?'ChatGPT':/Logged in using/.test(auth)?'已登录':'未验证'};
}
