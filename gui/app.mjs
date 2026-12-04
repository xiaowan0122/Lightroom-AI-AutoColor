
const $=id=>document.getElementById(id);
const append=(parent,tag,text)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;parent.append(n);return n;};
const pages={home:'首页',single:'单张智能调色',batch:'批量智能调色',reference:'参考图匹配',library:'个人风格库',history:'任务及历史',models:'模型设置',settings:'软件设置'};
const names={Exposure2012:'曝光',Highlights2012:'高光',Shadows2012:'阴影',Contrast2012:'对比度',Whites2012:'白色色阶',Blacks2012:'黑色色阶',
 Temperature:'色温',Tint:'色调',Vibrance:'自然饱和度',Saturation:'饱和度',Texture:'纹理',Clarity2012:'清晰度',Dehaze:'去朦胧'};
const colors={Red:'红',Orange:'橙',Yellow:'黄',Green:'绿',Aqua:'浅蓝',Blue:'蓝',Purple:'紫',Magenta:'洋红'};
const themes={mint:['薄荷绿色','#ecfbf4','#eaf3f0','#126e58','#f7faf8'],ice:['冰川蓝','#edf8ff','#e4effc','#145b91','#f1f7ff'],
 sakura:['樱花粉','#fff4f8','#fae6ef','#922f64','#fff7fa'],cream:['奶油暖白','#fffbef','#f8efdc','#7c4a23','#fcf7ec'],
 gray:['浅灰专业','#f1f4f5','#e0e5e8','#3c5264','#f1f5f7'],dark:['专业摄影深色','#24272d','#16191d','#83d4bb','#2b3038']};
let page='single',capture,chosen,proposal,state,definitions={},prefs={},referenceLocal,external,activeJob;
let currentPan=[0,0],drag=null,token,approval={actions:[]};
const notice=text=>{$('task').textContent=text;};
const showError=e=>notice(e.message);
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function api(route,data){
 const init={headers:{'x-lightroom-session':token}};
 if(data!==undefined){init.method='POST';init.headers['Content-Type']='application/json';init.body=JSON.stringify(data);}
 const response=await fetch(route,init), result=await response.json();
 if(!response.ok)throw Error(result.error??'本地请求失败');
 return result;
}
function bind(id,fn,event='click'){$(id).addEventListener(event,e=>Promise.resolve().then(()=>fn(e)).catch(showError));}
function image(id,src){const img=$(id);if(src)img.src=src;else img.removeAttribute('src');img.hidden=!src;}
function paramName(key){
 const match=/^(Hue|Saturation|Luminance)Adjustment(.+)$/.exec(key);
 return names[key]??(match?colors[match[2]]+' '+({Hue:'色相',Saturation:'饱和度',Luminance:'明亮度'}[match[1]]):key);
}
const at=(o,key)=>key.split('.').reduce((x,k)=>x?.[k],o);
const selected=()=>capture?.photos.find(x=>x.id===chosen);
const activeRow=()=>state?.rows?.find(x=>x.id===chosen);
function displayParameters(photo,planned,journal){
 const table=$('params');table.replaceChildren();
 for(const [key,rule] of Object.entries(definitions)){
  const before=at(journal?.baseline??photo?.baseline,rule.path);
  const proposed=planned?.targets?.[key], actual=at(journal?.applied??(journal?.recovery?.status==='PASS'?journal.baseline:photo?.baseline),rule.path);
  const tr=append(table,'tr'), disabled=!rule.enabled||before==null||rule.kind==='wb'&&photo?.format!=='RAW';
  if(disabled){tr.className='disabledParam';tr.title='当前格式或阶段 8 已核验白名单不允许写入';}
  append(tr,'td',paramName(key)+(disabled?' · 只读':''));
  for(const value of [before,proposed,actual])append(tr,'td',value??'—');
  if(planned?.reasons?.[key])tr.title=planned.reasons[key];
 }
}
function fit(){
 currentPan=[0,0];$('zoom').value=100;setView();
}
function setView(){
 const layers=$('layers'), after=$('after'), before=$('before'), mode=$('compare').value, hasAfter=after.hasAttribute('src');
 layers.classList.toggle('side',mode==='side'&&hasAfter);
 before.hidden=!before.hasAttribute('src')||(mode==='after'&&hasAfter);
 after.hidden=!hasAfter||mode==='before';
 after.style.clipPath=mode==='split'?'inset(0 0 0 '+$('divider').value+'%)':'none';
 const scale=Number($('zoom').value)/100;
 if(scale<=1)currentPan=[0,0];
 $('canvas').classList.toggle('is-zoomed',scale>1);
 layers.style.transform='translate('+currentPan[0]+'px,'+currentPan[1]+'px) scale('+scale+')';
 $('empty').hidden=before.hasAttribute('src')||hasAfter;
}
function histogram(values){
 const canvas=$('histogram'), ctx=canvas.getContext('2d');
 ctx.clearRect(0,0,canvas.width,canvas.height);
 if(!Array.isArray(values)||!values.length)return;
 const peak=Math.max(...values);
 if(!(peak>0))return;
 ctx.fillStyle='#b5c6c4';
 const w=canvas.width/values.length;
 values.forEach((value,i)=>{const h=canvas.height*value/peak;ctx.fillRect(i*w,canvas.height-h,Math.max(1,w),h);});
}
function renderedHistogram(){
 const img=$('after');
 if(!img.naturalWidth||!img.hasAttribute('src'))return;
 const buffer=document.createElement('canvas');
 buffer.width=256;buffer.height=Math.max(1,Math.round(256*img.naturalHeight/img.naturalWidth));
 const context=buffer.getContext('2d',{willReadFrequently:true});
 context.drawImage(img,0,0,buffer.width,buffer.height);
 const rgba=context.getImageData(0,0,buffer.width,buffer.height).data,bins=Array(64).fill(0);
 for(let i=0;i<rgba.length;i+=4)bins[Math.min(63,Math.floor((.2126*rgba[i]+.7152*rgba[i+1]+.0722*rgba[i+2])/4))]++;
 histogram(bins);
 $('histogram').dataset.source=img.getAttribute('src');
}
function render(){
 const photo=selected(), planned=proposal?.rows?.find(x=>x.id===chosen), journal=activeRow();
 $('photoInfo').textContent=photo?[photo.filename,'ID '+photo.id,photo.format,photo.is_virtual?'虚拟副本':'主照片',
  photo.preview?photo.preview.width+' × '+photo.preview.height:null,
  Array.isArray(photo.masks)?'现有蒙版 '+photo.masks.length:null].filter(Boolean).join(' · '):'等待 Lightroom 返回选图';
 $('exif').textContent=Object.entries(photo?.exif??{}).map(([key,value])=>key+' '+value).join(' · ');
 delete $('histogram').dataset.source;histogram(photo?.stats?.histogram);image('before',journal?.before?.image??photo?.image);image('after',journal?.after?.image);
 if(journal?.after?.image)renderedHistogram();
 image('refImage',proposal?.reference_image);$('refPreview').hidden=!proposal?.reference_image||page!=='reference';
 setView();
 const film=$('film');film.replaceChildren();
 for(const p of capture?.photos??[]){
  const button=append(film,'button');button.setAttribute('aria-current',String(p.id===chosen));
  if(p.image){const img=append(button,'img');img.src=p.image;img.alt='';}
  append(button,'span',p.id+' '+(state?.rows.find(r=>r.id===p.id)?.status??''));
  button.addEventListener('click',()=>{chosen=p.id;fit();render();});
 }
 $('analysisPanel').hidden=!photo;
 $('analysis').textContent=proposal?.visual?.[chosen]?.notes??photo?.warnings?.join('；')??'';
 displayParameters(photo,planned,journal);
 $('groups').textContent=proposal?.groups.map(g=>g.id+' '+g.photo_ids.join('、')+'（代表 '+g.representative_id+'）').join(' · ')??'';
 $('actionPanel').hidden=!proposal;
 $('approval').textContent=proposal?'计划 '+proposal.id+' · 目标 '+proposal.ids.join('、')+' · '+(state?.task_status??(approval.actions.length?'可以应用':'待实机授权')):'';
 document.querySelectorAll('[data-action]').forEach(el=>{el.disabled=!proposal||!!activeJob||!approval.actions.includes(el.dataset.action==='resume'?'apply':el.dataset.action)||
   (el.dataset.action==='apply'&&(!capture?.catalog_identity||!proposal.rows.every(x=>x.eligible)||!!state))||
   (el.dataset.action!=='apply'&&!state);});
 $('pause').disabled=!proposal||activeJob?.kind!=='action';
 $('reviewPanel').hidden=!journal?.after||journal.status!=='REVIEW';
 $('analyze').disabled=!capture||!!activeJob;$('stopAnalysis').disabled=activeJob?.kind!=='prepare';
 $('refresh').disabled=!!activeJob;
}
async function job(route,input){
 activeJob=await api(route,input);render();
 try{
  for(;;){
   const current=await api('/api/job?id='+activeJob.id);
   if(!current)throw Error('任务进程已变化，请查看历史及 Lightroom 实际状态');
   if(current.status==='done')return current.result;
   if(current.status!=='running')throw Error(current.error??'任务失败');
   const last=current.events.at(-1);
   if(typeof last==='string')notice(last);
   else if(last)notice('照片 '+last.photo_id+' · '+({'turn.started':'Codex 已开始分析','turn.completed':'Codex 已完成分析','thread.started':'已建立 Codex 会话'}[last.type]??last.type));
   if(current.kind==='action'&&proposal){state=await api('/api/status?id='+proposal.id);render();}
   await pause(450);
  }
 }finally{activeJob=null;render();}
}
async function refresh(){
 notice('正在连接 Lightroom 并读取当前所选照片');
 $('connection').textContent='MCP · 正在连接';$('identity').textContent='身份 · 待核验';
 try{
  capture=await job('/api/capture',{});proposal=null;state=null;chosen=capture.photo_ids[0];fit();
  $('connection').textContent='MCP '+capture.capabilities.mcp_version+' · '+capture.capabilities.tools+' 工具';
  $('identity').textContent=capture.catalog_identity?'身份 · '+capture.photos.filter(p=>p.identity).length+'/'+capture.photos.length:'身份 · 未核验';
  $('identity').title=capture.catalog_identity??'';
  notice('已读取 '+capture.photos.length+' 张 · '+capture.metrics.mcp_calls+' 次 MCP 请求 · '+(capture.metrics.elapsed_ms/1000).toFixed(1)+' 秒');
 }catch(e){capture=null;proposal=null;state=null;$('connection').textContent='MCP · 未取得选图';throw e;}
 finally{render();}
}
function refInput(){
 if(page!=='reference')return;
 if(referenceLocal)return {kind:'local',jpeg:referenceLocal};
 if($('catalogRef').value)return {kind:'catalog',photo_id:Number($('catalogRef').value)};
 if(chosenStyle)return {kind:'style',...chosenStyle};
 throw Error('请选择本地 JPEG、Lightroom 参考照片 ID 或已保存风格');
}
async function prepare(){
 if(!capture)throw Error('请先刷新 Lightroom 选图');
 const intent=$('intent').value;
 if(/^\s*(撤销|恢复)(本次)?(AI)?调色[。！!]*\s*$/i.test(intent)){
  if(!proposal||!state)throw Error('请在任务历史中打开需要恢复的操作');
  return action('recover');
 }
 const consent=$('consent').checked;
 $('consent').checked=false;
 proposal=await job('/api/prepare',{id:capture.batch_id,photo_id:page==='batch'?null:chosen,mode:page==='batch'?'unified':'independent',
  style:$('look').value,strength:Number($('strength').value),intent,reference:refInput(),
  strengths:{light:Number($('sLight').value),color:Number($('sColor').value),texture:Number($('sTexture').value)},
  model:prefs.model,provider:prefs.provider,cloudConsent:consent,external});
 state=null;approval=await api('/api/approval?id='+proposal.id);external=null;$('external').value='';render();notice('建议已生效于参数预览。需使用本轮实机授权才能应用。');
}
async function action(which,review){
 if(!proposal)throw Error('请先打开一个调色任务');
 const scope=which==='recover'?$('scope').value.trim():undefined;
 if(!review&&which!=='resume'&&!confirm('确认 '+({apply:'应用调色',recover:'恢复', 'cancel-keep':'取消并保留', 'cancel-restore':'取消并恢复整批'}[which]??which)+'。目标 '+(scope||proposal.ids.join('、'))+'。'))return;
 try{
  const output=await job('/api/action',{id:proposal.id,action:which,scope,review});
  state=output.state;
  if(activeRow()?.after)$('compare').value='split';
  notice(output.state?.error??'执行器回执 '+(output.state?.task_status??'未知'));
 }finally{state=await api('/api/status?id='+proposal.id);render();}
}
async function loadReferenceFile(file){
 if(!file||file.size>25*1024*1024||!/\.(jpg|jpeg)$/i.test(file.name))throw Error('请选择不超过 25 MiB 的 JPEG 文件');
 const url=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result);r.onerror=reject;r.readAsDataURL(file);});
 referenceLocal=url.split(',')[1];$('catalogRef').value='';chosenStyle=null;notice('已选择本地参考 '+file.name);
}
function button(parent,label,fn){const b=append(parent,'button',label);b.type='button';b.addEventListener('click',()=>Promise.resolve().then(fn).catch(showError));return b;}
function field(parent,label,type='text',value=''){
 const wrapper=append(parent,'label',label), el=append(wrapper,'input');el.type=type;el.value=value;return el;
}
function card(parent,title,text){const c=append(parent,'section');c.className='card';append(c,'h2',title);if(text)append(c,'p',text);return c;}
function applyTheme(value){
 const [,start,end,accent,bg]=themes[value.theme??'mint'], dark=value.theme==='dark', custom=value.accent||accent;
 const rgb=custom.match(/\w\w/g).map(v=>parseInt(v,16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
 const ink=rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722>.179?'#101615':'#fff';
 const vars={start:value.start||start,end:value.end||end,accent:custom,background:value.background||bg,accentInk:ink,
  angle:value.angle+'deg',radius:value.radius+'px',font:value.font+'px',panel:dark?'#252930':'#fff',
  ink:dark?'#f3f6f7':'#192c27',sub:dark?'#b8c7cc':'#47635a',border:dark?'#49515a':'#d4e4dd'};
 for(const [key,val] of Object.entries(vars))document.documentElement.style.setProperty('--'+key,val);
 document.documentElement.style.colorScheme=dark?'dark':'light';
}
let chosenStyle;
function download(label,data){
 const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
 const link=document.createElement('a');link.href=url;link.download=label;link.click();setTimeout(()=>URL.revokeObjectURL(url),3000);
}
async function navigate(next){
 page=next;
 document.querySelectorAll('[data-page]').forEach(el=>el.setAttribute('aria-current',el.dataset.page===next?'page':'false'));
 const preview=['single','batch','reference'].includes(next), panel=$('secondary');panel.replaceChildren();
 $('viewer').hidden=!preview;$('work').hidden=!preview;$('refFields').hidden=next!=='reference';panel.hidden=preview;
 $('pageTitle').textContent=pages[next];
 if(preview){render();return;}
 append(panel,'h1',pages[next]);
 if(next==='home'){
  card(panel,'从 Lightroom 读取选图','单张、批量和参考匹配共享同一套显影校验、快照及恢复。');
  button(panel,'打开单张工作区',()=>navigate('single'));
 }else if(next==='settings'){
  const c=card(panel,'主题','设置会保存在本项目。照片画布使用中性色。');
  const select=append(c,'select');select.setAttribute('aria-label','主题');
  for(const [id,[label]] of Object.entries(themes)){const item=append(select,'option',label);item.value=id;}
  select.value=prefs.theme;
  const palette=append(c,'div');palette.className='grid';
  const keys=['start','end','accent','background'], custom={};
  for(const [i,key] of keys.entries())custom[key]=field(palette,['渐变起点','渐变终点','强调色','卡片控件背景'][i],'color',prefs[key]??themes[prefs.theme][i+1]);
  const angle=field(palette,'方向','number',prefs.angle), radius=field(palette,'圆角','number',prefs.radius), font=field(palette,'字体大小','number',prefs.font);
  let overrides=Object.fromEntries(keys.filter(key=>prefs[key]).map(key=>[key,prefs[key]]));
  const read=()=>({...prefs,...Object.fromEntries(keys.map(key=>[key,overrides[key]??null])),theme:select.value,
   angle:Math.max(0,Math.min(360,Number(angle.value))),radius:Math.max(0,Math.min(30,Number(radius.value))),font:Math.max(12,Math.min(21,Number(font.value)))});
  select.onchange=()=>{overrides={};keys.forEach((k,i)=>custom[k].value=themes[select.value][i+1]);applyTheme(read());};
  for(const key of keys)custom[key].oninput=()=>{overrides[key]=custom[key].value;applyTheme(read());};
  [angle,radius,font].forEach(el=>el.oninput=()=>applyTheme(read()));
  button(c,'保存主题',async()=>{prefs=await api('/api/settings',read());applyTheme(prefs);feedback.textContent='主题已保存';});
  const feedback=append(c,'p');feedback.setAttribute('role','status');
 }else if(next==='models'){
  const c=card(panel,'模型配置','云端分析需同意发送调色预览。OpenAI API 使用独立账户额度。');
  const provider=append(c,'select');provider.setAttribute('aria-label','模型供应商');
  for(const [value,label] of [['codex','现有 Codex CLI 登录'],['openai','OpenAI 视觉 API']]){
   const option=append(provider,'option',label);option.value=value;
  }
  provider.value=prefs.provider??'codex';
  const name=field(c,'模型名称（留空使用会话默认）','text',prefs.model);
  const key=field(c,'OpenAI API Key（由 Windows 加密）','password');key.autocomplete='new-password';
  const result=append(c,'p');
  button(c,'保存 API Key',async()=>{const secret=key.value;key.value='';await api('/api/openai-credential',{key:secret});result.textContent='凭据已保存';});
  button(c,'检测 API 模型访问',async()=>{if(!name.value.trim())throw Error('请先填写 API 模型名称');const status=await api('/api/openai-credential?model='+encodeURIComponent(name.value));result.textContent=status.model_access?'API 模型可访问，视觉能力以实际分析为准':'API 请求未通过 · '+status.http_status;});
  button(c,'检测登录状态',async()=>{const x=await api('/api/runtime');result.textContent=(x.version??'未找到 Codex')+' · '+x.authentication;});
  button(c,'检查本机环境',async()=>{const d=await api('/api/environment');result.textContent=['Node '+d.node,d.lightroom_executable?'已定位 Lightroom':'找不到 Lightroom 程序，可在 Data 设置路径','MCP '+d.mcp_version+' · 插件校验 '+d.plugin_integrity,d.integration_configured?'已设置连接工作区':'尚未配置连接工作区'].join(' · ');});
  button(c,'保存模型设置',async()=>{prefs=await api('/api/settings',{...prefs,model:name.value,provider:provider.value});result.textContent='设置已保存';});
 }else if(next==='history'){
  const rows=await api('/api/history');
  if(!rows.length)append(panel,'p','暂无 GUI 任务记录');
  for(const row of rows){
   const c=card(panel,row.ids.join('、')+' · '+row.status,row.intent);
   append(c,'p',row.created_at+' · '+row.model+' · '+row.id);
   button(c,'查看参数与恢复',async()=>{
    proposal=await api('/api/proposal?id='+row.id);
    capture=await api('/api/record?id='+proposal.capture_id);
    state=await api('/api/status?id='+row.id);approval=await api('/api/approval?id='+row.id);chosen=proposal.ids[0];
    await navigate(proposal.reference?'reference':proposal.ids.length>1?'batch':'single');
    if(activeRow()?.after)$('compare').value='split';render();
   });
  }
 }else if(next==='library'){
  const entries=await api('/api/styles');
  const edit=card(panel,'保存个人风格','保存最近一次参考分析的图像特征，或导入个人风格 JSON。');
  const id=field(edit,'风格 ID（小写字母、数字、连字符）'), name=field(edit,'风格名称');
  const version=field(edit,'父版本（新风格填 0）','number','0');
  const file=field(edit,'导入风格 JSON','file');file.accept='.json,application/json';
  button(edit,'保存新版本',async()=>{
   const imported=file.files[0]?JSON.parse(await file.files[0].text()):null;
   await api('/api/style',{id:id.value,name:name.value,expectedParent:Number(version.value),task:proposal?.id,
    imported:imported?.payload??imported,intent:$('intent').value});
   return navigate('library');
  });
  for(const entry of entries){
   const c=card(panel,entry.name,entry.id);
   const versions=append(c,'select');versions.setAttribute('aria-label','风格版本');
   for(const v of entry.versions){const option=append(versions,'option','版本 '+v);option.value=v;}
   versions.value=entry.versions.at(-1);
   button(c,'作为参考',()=>{chosenStyle={id:entry.id,version:Number(versions.value)};referenceLocal=null;$('catalogRef').value='';
    $('localRef').value='';return navigate('reference').then(()=>notice('已选择风格 '+entry.name+' · 版本 '+versions.value));});
   button(c,'导出选中版本 JSON',async()=>download(entry.id+'-v'+versions.value+'.json',
    await api('/api/style?id='+entry.id+'&version='+versions.value)));
  }
 }
}

$('nav').addEventListener('click',e=>{if(e.target.dataset.page)navigate(e.target.dataset.page).catch(showError);});
bind('after',renderedHistogram,'load');bind('refresh',refresh);bind('analyze',prepare);bind('stopAnalysis',()=>api('/api/cancel',{id:activeJob?.id}));
bind('fit',fit);for(const id of ['zoom','divider','compare'])bind(id,setView,'input');
const previewResize=$('previewResize');
const previewCanvas=$('canvas');
const previewHeight=()=>Math.round(previewCanvas.getBoundingClientRect().height);
function resizePreview(height){
 const min=Number(previewResize.getAttribute('aria-valuemin'));
 const max=Number(previewResize.getAttribute('aria-valuemax'));
 previewCanvas.style.setProperty('--preview-height',Math.min(max,Math.max(min,Math.round(height)))+'px');
}
new ResizeObserver(()=>{
 if(!previewHeight())return;
 previewResize.setAttribute('aria-valuenow',previewHeight());
 previewResize.setAttribute('aria-valuetext',previewHeight()+' 像素');
}).observe(previewCanvas);
let previewDrag;
previewResize.addEventListener('pointerdown',event=>{
 if(event.button!==0||previewDrag)return;
 previewResize.focus({preventScroll:true});
 previewResize.setPointerCapture(event.pointerId);
 previewDrag={id:event.pointerId,y:event.clientY,height:previewHeight()};
 document.body.classList.add('resizing-preview');
 event.preventDefault();
});
previewResize.addEventListener('pointermove',event=>{
 if(previewDrag?.id===event.pointerId)resizePreview(previewDrag.height+event.clientY-previewDrag.y);
});
previewResize.addEventListener('lostpointercapture',event=>{
 if(previewDrag?.id!==event.pointerId)return;
 previewDrag=null;
 document.body.classList.remove('resizing-preview');
});
previewResize.addEventListener('keydown',event=>{
 if(event.key!=='ArrowUp'&&event.key!=='ArrowDown')return;
 resizePreview(previewHeight()+(event.key==='ArrowUp'?-24:24));
 event.preventDefault();
});
bind('strength',()=>{$('strengthValue').value=$('strength').value+'%';},'input');
bind('localRef',e=>loadReferenceFile(e.target.files[0]),'change');
bind('catalogRef',()=>{referenceLocal=null;chosenStyle=null;$('localRef').value='';},'input');
bind('external',async e=>{external=e.target.files[0]?JSON.parse(await e.target.files[0].text()):null;notice('已载入外部分析，开始分析将核对哈希及参数');},'change');
bind('suggestRefine',async()=>{
 const consent=$('consent').checked;$('consent').checked=false;
 const result=await job('/api/refine',{id:proposal.id,photo_id:chosen,intent:$('intent').value,
   cloudConsent:consent,provider:prefs.provider,model:prefs.model});
 if(activeRow()?.after?.sha256!==result.preview_sha256)throw Error('请重新核对已更新的预览');
 $('reviewNote').value=result.notes;
 $('refine').value=JSON.stringify(result.targets,null,2);
 notice(Object.keys(result.targets).length?'微调建议已生成，可确认应用。':'模型没有提出符合本轮范围的必要微调。');
});
bind('pause',async()=>{const r=await api('/api/pause',{id:proposal.id});notice(r.paused);});
for(const el of document.querySelectorAll('[data-action]'))el.onclick=()=>action(el.dataset.action).catch(showError);
for(const el of document.querySelectorAll('[data-review]'))el.onclick=()=>Promise.resolve().then(()=>action('resume',{
 id:chosen,preview_sha256:activeRow()?.after?.sha256,status:el.dataset.review,notes:$('reviewNote').value,same_framing:$('framing').checked,
 targets:el.dataset.review==='REFINE'?JSON.parse($('refine').value):undefined})).catch(showError);
$('drop').addEventListener('dragover',e=>e.preventDefault());
$('drop').addEventListener('drop',e=>{e.preventDefault();loadReferenceFile(e.dataTransfer.files[0]).catch(showError);});
$('canvas').addEventListener('pointerdown',e=>{
 if(Number($('zoom').value)<=100)return;
 drag=[e.clientX-currentPan[0],e.clientY-currentPan[1]];$('canvas').setPointerCapture(e.pointerId);
});
$('canvas').addEventListener('pointermove',e=>{if(drag){currentPan=[e.clientX-drag[0],e.clientY-drag[1]];setView();}});
for(const event of ['pointerup','pointercancel'])$('canvas').addEventListener(event,()=>{drag=null;});

try{
 token=(await (await fetch('/session')).json()).token;
 [prefs,definitions]=await Promise.all([api('/api/settings'),api('/api/parameters')]);
 applyTheme(prefs);await navigate('single');
 api('/api/runtime').then(x=>{$('runtime').textContent=(x.version??'Codex 未安装')+' · '+(prefs.model||x.authentication);}).catch(showError);
 api('/api/lightroom').then(x=>{$('lightroom').textContent='Lightroom · '+(x.version??'进程状态未验证');}).catch(showError);
 if(new URL(location.href).searchParams.get('history')==='1')await navigate('history');
 else await refresh();
}catch(e){showError(e);}
