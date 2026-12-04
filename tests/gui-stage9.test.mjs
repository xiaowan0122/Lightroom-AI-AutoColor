
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {codexArgs,validateAnalysis,parseModelEvents} from '../src/gui-codex.mjs';
import {createGuiServer,settings,makeJobs} from '../src/gui-server.mjs';
import {GuiEngine,explicitGrant,buildGuiPlan,attachObservation} from '../src/gui-engine.mjs';
import {planDigest} from '../src/batch-plan.mjs';

const analysis={scene:'portrait',light:'back',subject:'人物',notes:'保留逆光',skin:'protected',scene_relation:'different',
  changes:[{key:'Exposure2012',value:.5,reason:'保留逆光，只少量提亮'},{key:'Vibrance',value:10,reason:'适度增色'}]};
const photo={id:11200,filename:'synthetic.ARW',format:'RAW',baseline:{exposure:0,vibrance:0},masks:[],
  preview:{sha256:'a'.repeat(64),width:320,height:180,features:{tone:{p05:.06,p25:.24,p50:.45,p75:.53,p95:.9,white_clip:.001},
    color:{neutral_share:.1,chroma:.23},texture:{edge_energy:.04}}}};
const capture={batch_id:randomUUID(),photo_ids:[photo.id],photos:[photo]};
const valid={type:'item.completed',item:{type:'agent_message',text:JSON.stringify(analysis)}};
test('Codex 图像与 Schema 参数使用只读模式和既有身份，不加载用户 MCP 配置',()=>{
 const args=codexArgs({workspace:'E:/path with spaces',schema:'schema.json',images:['actual.jpg'],prompt:'测试'});
 for(const key of ['--ignore-user-config','--ephemeral','--output-schema','--image','read-only','never'])assert.ok(args.includes(key));
 assert.ok(!args.some(a=>a.includes('bypass')));
});
test('仅完整的模型事件和 JSON 可以参与计划',()=>{
 assert.deepEqual(parseModelEvents([valid,{type:'turn.completed'}]),analysis);
 assert.throws(()=>parseModelEvents([valid]),/未返回完整/);
 assert.throws(()=>parseModelEvents([{type:'item.started',item:{type:'mcp_tool_call'}},valid,{type:'turn.completed'}]),/工具/);
 assert.throws(()=>parseModelEvents([{...valid,item:{...valid.item,text:'{' }},{type:'turn.completed'}]),/无效 JSON/);
});
test('模型参数重复、越界、JPEG 色温、蒙版均被拒绝',()=>{
 assert.throws(()=>validateAnalysis({...analysis,changes:[analysis.changes[0],analysis.changes[0]]},'RAW'),/重复/);
 assert.throws(()=>validateAnalysis({...analysis,changes:[{key:'Exposure2012',value:9,reason:'原因'}]},'RAW'),/超界/);
 assert.throws(()=>validateAnalysis({...analysis,changes:[{key:'Temperature',value:5000,reason:'原因'}]},'JPEG'),/白平衡/);
 assert.throws(()=>validateAnalysis({...analysis,changes:[{key:'Mask',value:1,reason:'原因'}]},'RAW'),/白名单/);
});
test('自然语言只匹配颜色、整体强度及无身份只读门禁',()=>{
 const visual={[photo.id]:attachObservation(photo,analysis)};
 const plan=buildGuiPlan({capture,visual,intent:'只匹配颜色，保留原始光影',strength:60});
 assert.deepEqual(plan.photo_plans[0].targets,{Vibrance:6});
 assert.equal(plan.photo_plans[0].eligible,false);
 assert.deepEqual(buildGuiPlan({capture,visual,strength:0}).photo_plans[0].targets,{});
 assert.deepEqual(buildGuiPlan({capture,visual,intent:'只调整天空，不要影响人物'}).photo_plans[0].targets,{});
});
test('同一预览的未经绑定模型结果不会通过',()=>{
 const visual={[photo.id]:{...attachObservation(photo,analysis),preview_sha256:'b'.repeat(64)}};
 const plan=buildGuiPlan({capture,visual});
 assert.equal(plan.photo_plans[0].visual,'REVIEW');
 assert.deepEqual(plan.photo_plans[0].targets,{});
});
test('阶段 9 授权同时绑定任务、摘要、精确照片及期限',()=>{
 const plan=buildGuiPlan({capture,visual:{[photo.id]:attachObservation(photo,analysis)}});
 const grant={purpose:'stage9-gui-live-test',batch_id:plan.batch_id,plan_sha256:planDigest(plan),confirmed_ids:String(photo.id),
  actions:['apply','recover'],expires_at:2000};
 assert.deepEqual(explicitGrant(plan,grant,1000).actions,['apply','recover']);
 for(const changed of [{expires_at:999},{confirmed_ids:'2571'},{plan_sha256:'stale'},{actions:['export']}])
  assert.throws(()=>explicitGrant(plan,{...grant,...changed},1000),/授权/);
});
test('项目主题设置限制合法输入，禁止出现密钥字段',()=>{
 assert.deepEqual(settings({theme:'dark',accent:'#AABBCC',radius:99,angle:45,font:20,apiKey:'no'}),{
  theme:'dark',accent:'#AABBCC',start:null,end:null,background:null,radius:16,angle:45,font:20,model:''});
});
test('异步任务取消只作用于分析，不强行杀掉写入',async()=>{
 const jobs=makeJobs();
 const j=jobs.start('prepare',({signal})=>delay(1000,undefined,{signal}));
 assert.throws(()=>jobs.start('action',()=>null),/已有任务/);
 assert.equal(jobs.cancel(j.id).cancelled,true);
 for(let i=0;i<40&&j.status==='running';i++)await delay(5);
 assert.equal(j.status,'cancelled');
 const action=jobs.start('action',()=>delay(10));
 assert.throws(()=>jobs.cancel(action.id),/安全点|暂停/);
});
test('Windows 启动入口、导航及预览组件静态合同',async()=>{
 const document=await fs.readFile(new URL('../gui/index.html',import.meta.url),'utf8');
 for(const page of ['home','single','batch','reference','library','history','models','settings'])
  assert.match(document,new RegExp('data-page="'+page+'"'));
 for(const id of ['before','after','histogram','divider','zoom','params','reviewPanel'])
  assert.match(document,new RegExp('id="'+id+'"'));
 assert.match(await fs.readFile(new URL('../启动 Lightroom AI.cmd',import.meta.url),'utf8'),/start_gui\.ps1/);
});
test('环回服务真实启动，阻止未认证请求和跨站请求，并持久化主题',async t=>{
 const root=path.resolve('.'),engine=new GuiEngine(root);
 engine.local=path.join(root,'.runtime','stage9-test-'+randomUUID());
 const first=await createGuiServer(root,{engine});
 t.after(async()=>{first.server.close();await fs.rm(engine.local,{recursive:true,force:true});});
 assert.equal(first.server.address().address,'127.0.0.1');
 assert.equal((await fetch(first.origin+'/')).status,200);
 assert.equal((await fetch(first.origin+'/api/settings')).status,403);
 const {token}=await (await fetch(first.origin+'/session')).json();
 const headers={'x-lightroom-session':token,'content-type':'application/json',origin:first.origin};
 assert.equal((await fetch(first.origin+'/api/settings',{headers:{...headers,'sec-fetch-site':'same-site'}})).status,403);
 const response=await fetch(first.origin+'/api/settings',{method:'POST',headers,body:JSON.stringify({theme:'dark',font:19})});
 assert.equal(response.status,200);
 const second=await createGuiServer(root,{engine});
 t.after(()=>second.server.close());
 const next=await (await fetch(second.origin+'/session')).json();
 assert.notEqual(next.token,token);
 const saved=await (await fetch(second.origin+'/api/settings',{headers:{'x-lightroom-session':next.token}})).json();
 assert.equal(saved.theme,'dark');assert.equal(saved.font,19);
});
test('无实机授权时动作入口失败，且不会建立任何 MCP 写入连接',async()=>{
 const engine=new GuiEngine(path.resolve('.'),{mcp:()=>assert.fail('未经授权不能连接写入端')});
 const id=randomUUID(),plan=buildGuiPlan({capture:{...capture,batch_id:id},visual:{[photo.id]:attachObservation(photo,analysis)}});
 const dir=engine.directory(id);
 await fs.mkdir(dir,{recursive:true});await fs.writeFile(path.join(dir,'plan.json'),JSON.stringify(plan));
 engine.local=path.join(dir,'approval-not-present');
 try{await assert.rejects(engine.command(id,'apply'),/尚无阶段 9 实机写入授权/);}
 finally{await fs.rm(dir,{recursive:true,force:true});}
});
