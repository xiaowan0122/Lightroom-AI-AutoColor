
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {modelSchema,validateAnalysis} from './gui-codex.mjs';

const responses='https://api.openai.com/v1/responses';
const cmd={
  protect:"$ErrorActionPreference='Stop'; [void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a'); $b=[Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd()); try { [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)) } finally { [Array]::Clear($b,0,$b.Length) }",
  unprotect:"$ErrorActionPreference='Stop'; [void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a'); $b=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String([Console]::In.ReadToEnd()),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); try { [Console]::Out.Write([Text.Encoding]::UTF8.GetString($b)); [Console]::Out.Flush() } finally { [Array]::Clear($b,0,$b.Length) }"
};
async function dpapi(action,secret){
  return new Promise((resolve,reject)=>{
    const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(cmd[action],'utf16le').toString('base64')],
      {shell:false,windowsHide:true,stdio:['pipe','pipe','ignore']});
    const timeout=setTimeout(()=>child.kill(),7000);
    let output='';
    child.stdout.on('data',chunk=>{if(output.length<20000)output+=chunk;});
    child.stdin.on('error',()=>{});
    child.stdin.end(secret,'utf8');
    child.once('error',()=>{clearTimeout(timeout);reject(Error('Windows 凭据服务不可用'));});
    child.once('close',code=>{
      clearTimeout(timeout);
      if(code!==0||!output.trim())return reject(Error('Windows 无法访问此用户保护的凭据'));
      resolve(output.trim());
    });
  });
}
async function credential(directory){
  const file=path.join(directory,'openai.dpapi');
  const encrypted=await fs.readFile(file,'utf8').catch(error=>{
    if(error.code==='ENOENT')throw Error('请先在模型设置中保存 OpenAI API Key');
    throw Error('无法读取受保护的模型凭据');
  });
  return dpapi('unprotect',encrypted);
}
export async function saveOpenAIKey(directory,key){
  if(typeof key!=='string'||!/^sk-[\w-]{8,255}$/.test(key))throw Error('OpenAI API Key 格式不正确');
  const encrypted=await dpapi('protect',key);
  await fs.mkdir(directory,{recursive:true});
  const temp=path.join(directory,'credential-'+randomUUID()+'.tmp');
  try{
    await fs.writeFile(temp,encrypted,{flag:'wx'});
    await fs.rename(temp,path.join(directory,'openai.dpapi'));
  }finally{await fs.unlink(temp).catch(()=>{});}
}
export async function openAIStatus(directory,model=null,{fetcher=fetch}={}){
  if(!model){
    return {configured:await fs.access(path.join(directory,'openai.dpapi')).then(()=>true,()=>false)};
  }
  if(!/^[A-Za-z0-9_.:-]{1,100}$/.test(model))throw Error('请填写 OpenAI API 模型名称');
  const key=await credential(directory);
  const response=await fetcher('https://api.openai.com/v1/models/'+encodeURIComponent(model),{
    headers:{authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.timeout(10000)});
  await response.body?.cancel();
  return {configured:true,authenticated:response.ok,model_access:response.ok,http_status:response.status};
}
export async function analyzeOpenAI({directory,model,images,prompt,format,signal,fetcher=fetch,onEvent=()=>{}}){
  if(!/^[A-Za-z0-9_.:-]{1,100}$/.test(model??''))throw Error('OpenAI API 模式需要填写可接收图片的模型名称');
  const key=await credential(directory);
  const content=[{type:'input_text',text:prompt}];
  for(const image of images){
    const buffer=await fs.readFile(image);
    if(buffer.length>25*1024*1024||buffer[0]!==255||buffer[1]!==216)throw Error('模型只接收已验证的 JPEG 预览');
    content.push({type:'input_image',image_url:['data','image/jpeg;base64,'].join(':')+buffer.toString('base64'),detail:'auto'});
  }
  const timeout=AbortSignal.timeout(120000);
  const response=await fetcher(responses,{method:'POST',redirect:'error',signal:signal?AbortSignal.any([signal,timeout]):timeout,
    headers:{authorization:'Bearer '+key,'content-type':'application/json'},
    body:JSON.stringify({model,store:false,input:[{role:'user',content}],max_output_tokens:2500,
      text:{format:{type:'json_schema',name:'lightroom_photo_analysis',schema:modelSchema,strict:true}}})});
  if(!response.ok){
    await response.body?.cancel();
    const summary={400:'模型或 Schema 不支持视觉分析',401:'API 凭据未通过认证',403:'账户无法访问此模型',429:'API 请求频率或额度达到限制'};
    throw Error('OpenAI API '+response.status+' · '+(summary[response.status]??'分析请求失败'));
  }
  const result=await response.json();
  if(result.status!=='completed')throw Error('OpenAI API 未完成本次视觉分析');
  const parts=result.output?.filter(item=>item.type==='message').flatMap(item=>item.content)??[];
  if(parts.some(item=>item.type==='refusal'))throw Error('模型没有提供可用分析');
  let data;
  try{data=JSON.parse(parts.filter(item=>item.type==='output_text').map(item=>item.text).join(''));}
  catch{throw Error('OpenAI API 返回无效 JSON');}
  onEvent('turn.completed');
  return validateAnalysis(data,format);
}
