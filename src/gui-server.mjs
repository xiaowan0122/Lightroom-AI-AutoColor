
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {GuiEngine,uuid,readJson} from './gui-engine.mjs';
import {openAIStatus,saveOpenAIKey} from './gui-openai.mjs';
import {resolveCodex,releaseLog,checkReleasePlugin} from './release-runtime.mjs';
import {runtimeStatus} from './gui-codex.mjs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {parameters} from './parameters.mjs';
import {matchGroup} from './reference-match.mjs';

const exec=promisify(execFile);
const themes=['mint','ice','sakura','cream','gray','dark'];
export function settings(value={}){
  const color=x=>/^#[0-9a-f]{6}$/i.test(x??'')?x:null;
  const choice=(x,min,max,fallback)=>Number.isInteger(x)&&x>=min&&x<=max?x:fallback;
  return {theme:themes.includes(value.theme)?value.theme:'mint',start:color(value.start),end:color(value.end),
    accent:color(value.accent),background:color(value.background),angle:choice(value.angle,0,360,138),
    radius:choice(value.radius,0,30,16),font:choice(value.font,12,21,15),
    ...(value.provider==='openai'?{provider:'openai'}:{}),
    model:typeof value.model==='string'&&/^[A-Za-z0-9_.:-]{0,100}$/.test(value.model)?value.model:''};
}
export function makeJobs(){
  const items=new Map();
  let active=null;
  return {
    start(kind,run){
      if(active)throw Error('已有任务运行，请等待它完成或在安全点暂停');
      const id=randomUUID(),controller=new AbortController();
      const job={id,kind,status:'running',events:[],result:null,error:null};
      items.set(id,job);active={id,controller};
      if(items.size>100)items.delete(items.keys().next().value);
      const progress=event=>{job.events.push(event);if(job.events.length>160)job.events.shift();};
      Promise.resolve().then(()=>run({progress,signal:controller.signal})).then(result=>{
        job.result=result;job.status='done';
      },error=>{
        job.status=controller.signal.aborted?'cancelled':'failed';
        job.error=controller.signal.aborted?'分析已取消':error.message;
      }).finally(()=>{active=null;});
      return job;
    },
    busy(){return active!==null;}, get(id){return items.get(id);},
    cancel(id){
      if(active?.id!==id||items.get(id)?.kind!=='prepare')throw Error('只有模型分析能直接取消。写入任务应暂停并检查实际状态');
      active.controller.abort();return {cancelled:true};
    }
  };
}

async function body(req){
  const pieces=[];let count=0;
  for await(const chunk of req){count+=chunk.length;if(count>36*1024*1024)throw Error('提交内容超过上限');pieces.push(chunk);}
  return JSON.parse(Buffer.concat(pieces).toString('utf8')||'{}');
}

export async function createGuiServer(root,{engine=new GuiEngine(root),port=0}={}){
  const jobs=makeJobs();
  const webDir=path.join(root,'gui');
  let origin;
  const token=randomUUID()+randomUUID();
  const pref=path.join(engine.local,'settings.json');
  const send=(res,status,data,type='application/json; charset=utf-8')=>{
    res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
      'Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',
      'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});
    res.end(type.startsWith('application/json')?JSON.stringify(data):data);
  };
  const server=http.createServer(async(req,res)=>{
    try{
      if(req.headers.host!==new URL(origin).host||req.headers['sec-fetch-site']&& !['none','same-origin'].includes(req.headers['sec-fetch-site']))return send(res,403,{error:'仅接受本机应用请求'});
      const resource=new URL(req.url,origin).pathname;
      if(req.method==='GET'&&['/','/app.mjs','/theme.css'].includes(resource)){
        const file=resource==='/'?'index.html':resource.slice(1);
        return send(res,200,await fs.readFile(path.join(webDir,file)),file.endsWith('.html')?'text/html; charset=utf-8':
          file.endsWith('.css')?'text/css; charset=utf-8':'text/javascript; charset=utf-8');
      }
      if(req.method==='GET'&&resource==='/session'){ res.setHeader('Set-Cookie','lrstage9='+token+'; Path=/; HttpOnly; SameSite=Strict'); return send(res,200,{token}); }
      const image=/^\/image\/([0-9a-f-]{36})\/([\w-]+\.jpg)$/.exec(resource);
      if(req.method==='GET'&&image){ if(!String(req.headers.cookie??'').split(';').map(x=>x.trim()).includes('lrstage9='+token))return send(res,403,{error:'应用预览会话无效，请刷新页面'});
        const directory=engine.directory(image[1]);
        const real=await fs.realpath(path.join(directory,image[2]));
        if(path.relative(directory,real)!==image[2])return send(res,403,{error:'图像路径无效'});
        return send(res,200,await fs.readFile(real),'image/jpeg');
      }
      if(req.headers['x-lightroom-session']!==token)return send(res,403,{error:'应用会话无效，请刷新页面'});
      if(req.method==='POST'&&(req.headers.origin!==origin||req.headers['content-type']!=='application/json'))
        return send(res,403,{error:'提交来源无效'});
      const id=new URL(req.url,origin).searchParams.get('id');
      const get=req.method==='GET',post=req.method==='POST';
      let result;
      if(get&&resource==='/api/settings')result=settings(await readJson(pref).catch(error=>error.code==='ENOENT'?{}:Promise.reject(error)));
      else if(post&&resource==='/api/settings'){
        result=settings(await body(req));await fs.mkdir(engine.local,{recursive:true});
        const temp=path.join(engine.local,'settings-'+randomUUID()+'.json');
        await fs.writeFile(temp,JSON.stringify(result,null,2),{flag:'wx'});
        try{await fs.rename(temp,pref);}catch(error){await fs.unlink(temp);throw error;}
      }else if(get&&resource==='/api/runtime'){
        const executable=await resolveCodex();result={...await runtimeStatus(executable),executable,image_input:'按实际分析结果验证',structured_output:true};
      }else if(get&&resource==='/api/openai-credential'){
        result=await openAIStatus(engine.local,new URL(req.url,origin).searchParams.get('model'));
      }else if(post&&resource==='/api/openai-credential'){
        const {key}=await body(req);await saveOpenAIKey(engine.local,key);result={configured:true};
      }else if(get&&resource==='/api/lightroom'){
        const ps="Get-Process -Name Lightroom -ErrorAction SilentlyContinue | Select-Object -First 1 | ForEach-Object {$_.FileVersion}";
        try{
          const {stdout}=await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{windowsHide:true,timeout:7000});
          result={running:!!stdout.trim(),version:stdout.trim()||null};
        }catch{result={running:null,version:null};}
      }else if(get&&resource==='/api/environment'){
        const diagnostics={platform:process.platform,node:process.version,portable:engine.release.portable,
          data_ready:true,integration_configured:engine.release.integration!==root,mcp_version:'0.27.0'};
        const defaultLightroom=path.join(process.env.ProgramFiles??'C:/Program Files','Adobe','Adobe Lightroom Classic','Lightroom.exe');
        const lightroom=process.env.LIGHTROOM_AI_LIGHTROOM_EXE??defaultLightroom;
        diagnostics.lightroom_executable=path.isAbsolute(lightroom)&&(await fs.stat(lightroom).catch(()=>null))?.isFile()?lightroom:null;
        try {await checkReleasePlugin(root);diagnostics.plugin_integrity='PASS';}
        catch {diagnostics.plugin_integrity=engine.release.portable?'FAIL':'SKIP';}
        result=diagnostics;
      }else if(get&&resource==='/api/parameters'){
        result=Object.fromEntries(Object.entries(parameters).filter(([,v])=>['wb','basic'].includes(v.kind)).map(([k,v])=>[k,{...v,enabled:Boolean(matchGroup(k))}]));
      }else if(post&&resource==='/api/capture'){
        result=jobs.start('capture',({progress})=>engine.capture(progress));
      }else if(post&&resource==='/api/prepare'){
        const input=await body(req);
        result=jobs.start('prepare',options=>engine.prepare(input,options));
      }else if(post&&resource==='/api/refine'){
        const input=await body(req);
        result=jobs.start('prepare',options=>engine.suggestRefinement(input,options));
      }else if(post&&resource==='/api/action'){
        const {id,action,scope,review}=await body(req);
        result=jobs.start('action',({progress})=>{
          progress('现有安全执行器正在处理任务，请等待真实回执');
          return engine.command(id,action,scope,review);
        });
      }else if(post&&resource==='/api/cancel'){
        result=jobs.cancel((await body(req)).id);
      }else if(post&&resource==='/api/pause'){
        await engine.pause((await body(req)).id);result={paused:'已请求在安全边界暂停'};
      }else if(get&&resource==='/api/job')result=jobs.get(id)??null;
      else if(get&&resource==='/api/history')result=await engine.history();
      else if(get&&resource==='/api/record')result=engine.publicCapture(await readJson(path.join(engine.directory(id),'capture.json')));
      else if(get&&resource==='/api/proposal')result=await engine.proposalFor(id);
      else if(get&&resource==='/api/approval')result=await engine.approvalStatus(id);
      else if(get&&resource==='/api/status')result=await engine.status(id);
      else if(get&&resource==='/api/styles'){
        const entries=await fs.readdir(engine.styleDir,{withFileTypes:true}).catch(e=>e.code==='ENOENT'?[]:Promise.reject(e));
        result=[];
        for(const entry of entries.filter(e=>e.isDirectory())){
          try{
            const versions=await engine.styles.versions(entry.name);
            if(versions.length){const {payload}=await engine.styles.load(entry.name,versions.at(-1));result.push({id:entry.name,name:payload.name,versions});}
          }catch{}
        }
      }else if(get&&resource==='/api/style'){
        result=await engine.styles.load(id,Number(new URL(req.url,origin).searchParams.get('version')));
      }else if(post&&resource==='/api/style'){
        const v=await body(req);
        const reference=v.imported?{features:v.imported.features,sha256:v.imported.reference_sha256}:(await engine.proposalFor(v.task)).reference;
        if(!reference)throw Error('请先分析参考，不保存与实际参考无关的固定滑块');
        result=await engine.styles.save({id:v.id,name:v.name,expectedParent:v.expectedParent,reference,
          strengths:v.imported?.strengths??v.strengths,intent:v.imported?.intent??v.intent});
      }else return send(res,404,{error:'找不到指定功能'});
      return send(res,200,result);
    }catch(error){
      if(engine.release?.portable)void releaseLog(engine.release.data,'连接检测失败','WARNING').catch(()=>{});
      if(!res.headersSent)send(res,400,{error:error.code==='ENOENT'?'所请求的本地记录不存在':error.message});
      else res.end();
    }
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
  origin='http://127.0.0.1:'+server.address().port;
  return {server,origin,hasActiveJob:()=>jobs.busy()};
}
