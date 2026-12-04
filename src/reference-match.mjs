import {createHash} from 'node:crypto';
import {get,parameters,validateValue} from './parameters.mjs';
import jpeg from '../.runtime/npm-cache/_npx/e0b4fda643fc6422/node_modules/jpeg-js/index.js';

const hash=b=>createHash('sha256').update(b).digest('hex');
const clip=(x,a,b)=>Math.min(b,Math.max(a,x));
const round=(x,n=4)=>Number(x.toFixed(n));
const mean=a=>a.length?a.reduce((a,b)=>a+b,0)/a.length:0;
const keys=['Red','Orange','Yellow','Green','Aqua','Blue','Purple','Magenta'];
const centers=[0,30,60,120,180,225,275,320];
const sha=/^[a-f0-9]{64}$/;
export function renderedFeatures(bytes) {
 if(!Buffer.isBuffer(bytes)||bytes.length>25*1024*1024||bytes[0]!==255||bytes[1]!==216)throw Error('目前仅支持不超过 25 MiB 的 JPEG；可用 Lightroom 真实预览替代其他格式');
 const {data,width,height}=jpeg.decode(bytes,{useTArray:true,formatAsRGBA:false,maxResolutionInMP:40,maxMemoryUsageInMB:320});
 if(width<24||height<24)throw Error('参考预览尺寸太小');
 const step=Math.max(1,Math.ceil(Math.max(width,height)/750)), hist=Array(256).fill(0), band=[[],[],[]], colors=keys.map(()=>[]),edges=[],chroma=[],neutrals=[];
 const lum=(x,y)=>{const i=(x+y*width)*3;return (.2126*data[i]+.7152*data[i+1]+.0722*data[i+2])/255;};
 let n=0;
 for(let y=0;y<height;y+=step)for(let x=0;x<width;x+=step){
  const i=(x+y*width)*3, [r,g,b]=[data[i]/255,data[i+1]/255,data[i+2]/255];
  const l=lum(x,y),max=Math.max(r,g,b),min=Math.min(r,g,b),c=max-min;
  hist[Math.round(l*255)]++;n++;chroma.push(c);
  if(l>.04&&l<.96)band[l<.28?0:l<.72?1:2].push([r-b,(r+b)/2-g]);
  if(c<.12&&l>.22&&l<.82)neutrals.push([r-b,(r+b)/2-g]);
  if(c>.075&&l>.06&&l<.95){
   const h=((max===r?(g-b)/c:max===g?(b-r)/c+2:(r-g)/c+4)*60+360)%360;
   const d=centers.map(v=>((h-v+540)%360)-180);
   const j=d.reduce((best,v,k)=>Math.abs(v)<Math.abs(d[best])?k:best,0);
   colors[j].push([d[j],c,l]);
  }
  const dx=Math.max(1,Math.round(width/256)),dy=Math.max(1,Math.round(height/256));
  if(l>.12&&l<.88&&x+dx<width&&y+dy<height)edges.push((Math.abs(l-lum(x+dx,y))+Math.abs(l-lum(x,y+dy)))/2);
 }
 const q=p=>{let sum=0;return hist.findIndex(v=>(sum+=v)>=n*p)/255;};
 const bands=band.map(a=>({share:round(a.length/n),warmth:round(mean(a.map(x=>x[0]))),magenta:round(mean(a.map(x=>x[1])))}));
 const [p05,p25,p50,p75,p95]=[.05,.25,.50,.75,.95].map(q);
 return {schema:1,sha256:hash(bytes),pixel_sha256:hash(data),width,height,features:{
  tone:{p05,p25,p50,p75,p95,black_clip:round((hist[0]+hist[1])/n),white_clip:round((hist[254]+hist[255])/n),toe:round(p25-p05),shoulder:round(p95-p75)},
  color:{chroma:round(mean(chroma)),neutral_share:round(neutrals.length/n),warmth:round(mean(neutrals.map(x=>x[0]))),magenta:round(mean(neutrals.map(x=>x[1]))),bands,
   buckets:Object.fromEntries(colors.map((a,j)=>[keys[j],{share:round(a.length/n),hue_offset:round(mean(a.map(x=>x[0]))),chroma:round(mean(a.map(x=>x[1]))),lightness:round(mean(a.map(x=>x[2])))}]))},
  texture:{edge_energy:round(mean(edges)),sample_share:round(edges.length/n)}
 }};
}
export function checkFeatures(f) {
 const finite=(obj,names,lo=0,hi=1)=>obj&&names.every(n=>Number.isFinite(obj[n])&&obj[n]>=lo&&obj[n]<=hi);
 if(!finite(f?.tone,['p05','p25','p50','p75','p95','black_clip','white_clip','toe','shoulder'])||
 !['p05','p25','p50','p75','p95'].every((k,i,a)=>!i||f.tone[a[i-1]]<=f.tone[k])||
 !finite(f?.color,['chroma','neutral_share'])||!finite(f.color,['warmth','magenta'],-1,1)||
 f.color.bands?.length!==3||f.color.bands.some(b=>!finite(b,['share'])||!finite(b,['warmth','magenta'],-1,1))||
 !keys.every(k=>finite(f.color.buckets?.[k],['share','chroma','lightness'])&&finite(f.color.buckets[k],['hue_offset'],-40,40))||
 !finite(f?.texture,['edge_energy','sample_share']))throw Error('参考特征不完整或越界');
 return f;
}
export function matchIntent(text='', strengths={}) {
 if(typeof text!=='string'||!strengths||typeof strengths!=='object'||Array.isArray(strengths)||Object.keys(strengths).some(k=>!['light','color','texture'].includes(k)))throw Error('无效的匹配意图');
 const explicit=Object.fromEntries(Object.entries(strengths).map(([k,v])=>{if(!Number.isFinite(v)||v<0||v>100)throw Error('分项强度必须为 0–100');return [k,v];}));
 const interpreted={};
 const groups={'光影':'light','明暗':'light','色彩':'color','颜色':'color','质感':'texture'};
 for(const m of text.matchAll(/(光影|明暗|色彩|颜色|质感)(?:匹配)?(?:强度)?[\s:：]*([0-9]{1,3})(?:\s*)(?:%|％)/g)){
  const value=Number(m[2]);if(value>100)throw Error('分项强度必须为 0–100');
  interpreted[groups[m[1]]]=value;
 }
 const structure={light:55,color:50,texture:25,...interpreted,...explicit};
 const freeze=new Set();
 if(/(?:只|仅)(?:匹配|参考|调整|模仿)?(?:颜色|色彩|色调)|colou?r only/i.test(text)){freeze.add('light');freeze.add('texture');}
 if(/(?:只|仅)(?:匹配|参考|调整|模仿)?(?:光影|明暗)|tone only/i.test(text)){freeze.add('color');freeze.add('texture');}
 if(/(?:只|仅)(?:匹配|参考|调整|模仿)?质感|texture only/i.test(text)){freeze.add('light');freeze.add('color');}
 if(/保留(?:原(?:有|始|来)?)?(?:的)?(?:光影|明暗|曝光)|不(?:改|改变)(?:光影|明暗|曝光)/.test(text))freeze.add('light');
 if(/保留(?:原(?:有|始|来)?)?(?:的)?(?:颜色|色彩)|不(?:改|改变)(?:颜色|色彩)/.test(text))freeze.add('color');
 if(/保留(?:原(?:有|始|来)?)?(?:的)?质感|不(?:改|改变)质感/.test(text))freeze.add('texture');
 for(const k of freeze)structure[k]=0;
 return structure;
}
export function requireVisual(v,refSha,targetSha,kind) {
 if((kind==='style-library')!==(v?.review_kind==='saved-style'))throw Error('参考类型与复查来源不一致');
 if(!sha.test(refSha??'')||!sha.test(targetSha??'')||v?.viewed!==true||v?.reference_sha256!==refSha||v.target_sha256!==targetSha||
 !['similar','different'].includes(v.scene_relation)||!['protected','absent','uncertain'].includes(v.skin)||
 typeof v.notes!=='string'||!v.notes.trim()||v.notes.length>3000)throw Error('缺少分别查看参考和当前目标预览的匹配哈希与实际观察');
 return v;
}
const lightKeys=['Exposure2012','Contrast2012','Highlights2012','Shadows2012','Whites2012','Blacks2012'];
export function matchGroup(k) {
 return lightKeys.includes(k)?'light':k==='Texture'?'texture':
 (/^(Hue|Saturation)Adjustment(Red|Orange|Yellow|Green|Aqua|Blue|Purple|Magenta)$/.test(k)||['Vibrance','Temperature','Tint'].includes(k))?'color':null;
}
export function computeMatch({reference,target,baseline,format,vision,intent='',strengths={},roundIndex=0}) {
 const r=checkFeatures(reference.features), t=checkFeatures(target.features);
 requireVisual(vision,reference.sha256,target.sha256,reference.kind);
 if(!Number.isInteger(roundIndex)||roundIndex<0||roundIndex>2)throw Error('最多两轮微调');
 const limits=matchIntent(intent,strengths), groups=vision.adjust_groups;
 if(roundIndex && (!Array.isArray(groups)||!groups.length||groups.some(g=>!Object.hasOwn(limits,g))))throw Error('复查须指出需要继续调整的分项');
 const values={},reasons={}, damp=(vision.scene_relation==='different'?.47:1)*(roundIndex?.45:1);
 const dt=(k)=>r.tone[k]-t.tone[k];
 function add(k,delta,max,reason) {
  const g=matchGroup(k), rule=parameters[k], base=get(baseline,rule.path);
  if(!limits[g]||(roundIndex&&!groups.includes(g))||!Number.isFinite(base))return;
  const next=round(clip(base+clip(delta*damp,-max,max)*limits[g]/100,rule.min,rule.max),k==='Exposure2012'?2:0);
  if(next===base)return;
  validateValue(k,next,{file_format:format});
  values[k]=next;reasons[k]=reason;
 }
 add('Exposure2012',dt('p50')*2.2,.35,'以目标中间调为基线匹配亮度；降低跨场景影响');
 add('Contrast2012',((r.tone.p75-r.tone.p25)-(t.tone.p75-t.tone.p25))*90,18,'用中间 50% 亮度跨度估计反差');
 add('Highlights2012',t.tone.white_clip>.005?Math.min(0,(dt('p95')-.05)*105):dt('p95')*105,22,'匹配高端亮度并保护目标裁切');
 add('Shadows2012',dt('p25')*110,20,'对齐暗部中段，保留主体阴影层次');
 add('Whites2012',t.tone.white_clip>.005?Math.min(0,dt('shoulder')*65):dt('shoulder')*65,12,'亮端滚降只用基础滑块近似');
 add('Blacks2012',t.tone.black_clip>.005?Math.max(0,dt('p05')*90):dt('p05')*90,12,'以目标底部亮度保护黑阶细节');
 const skin=vision.skin!=='absent';
 add('Vibrance',(r.color.chroma-t.color.chroma)*(skin?72:125),skin?9:17,'对比渲染色度；有人脸或不确定时限制饱和强度');
 if(format==='RAW'&&vision.scene_relation==='similar'&&r.color.neutral_share>.08&&t.color.neutral_share>.08){
  add('Temperature',(r.color.warmth-t.color.warmth)*4200,skin?220:420,'以双方低色度中间调估计冷暖；仅 RAW 写入');
  add('Tint',(r.color.magenta-t.color.magenta)*90,skin?4:8,'利用双方低色度样本估计绿品红偏向；仅 RAW 写入');
 }
 for(const k of keys){
  const a=r.color.buckets[k], b=t.color.buckets[k];
  if(a.share<.023||b.share<.023||(skin&&['Red','Orange','Yellow','Magenta'].includes(k)))continue;
  add('HueAdjustment'+k,(a.hue_offset-b.hue_offset)*.6,12,'基于双方均有足够样本的颜色家族，近似调整色相');
  add('SaturationAdjustment'+k,(a.chroma-b.chroma)*115,14,'比较同色族色度，避免把参考图独有物体颜色带到目标');
 }
 if(vision.scene_relation==='similar'&&r.texture.sample_share>.15&&t.texture.sample_share>.15)
  add('Texture',(r.texture.edge_energy-t.texture.edge_energy)*420,8,'用尺度归一的局部亮度梯度估计质感，小幅且限相近场景');
 return {parameter_mode:'absolute',strength:100,strengths:limits,targets:values,reasons,
  notes:['参考使用渲染特征；亮度分位不是原始曝光或 Adobe 点曲线','质感也受内容、压缩和景深影响','未复制参考显影参数，无蒙版或裁剪']};
}