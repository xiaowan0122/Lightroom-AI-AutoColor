import jpeg from '../.runtime/npm-cache/_npx/e0b4fda643fc6422/node_modules/jpeg-js/index.js';
import {createHash} from 'node:crypto';

export function qualityImage(bytes){
 const img=jpeg.decode(bytes,{useTArray:true,formatAsRGBA:false,maxResolutionInMP:16,maxMemoryUsageInMB:128});
 return {...img,pixel_sha256:createHash('sha256').update(img.data).digest('hex')};
}
function measure(a,b,box){
 if(!Array.isArray(box)||box.length!==4||box.some(x=>!Number.isFinite(x)||x<0||x>1)||box[0]>=box[2]||box[1]>=box[3])throw Error('质量取样框无效');
 const lum=(p,i)=>.2126*p[i]+.7152*p[i+1]+.0722*p[i+2];
 let sum=0,abs=0,strong=0,n=0,sat=0;
 for(let y=Math.floor(box[1]*a.height);y<Math.ceil(box[3]*a.height);y++)for(let x=Math.floor(box[0]*a.width);x<Math.ceil(box[2]*a.width);x++){
  const i=(y*a.width+x)*3,d=lum(b.data,i)-lum(a.data,i);
  const chroma=p=>Math.max(p[i],p[i+1],p[i+2])-Math.min(p[i],p[i+1],p[i+2]);
  sum+=d;abs+=Math.abs(d);sat+=chroma(b.data)-chroma(a.data);if(Math.abs(d)>3)strong++;n++;
 }
 const round=x=>Number(x.toFixed(3));
 return {mean_delta:round(sum/n),mean_abs_delta:round(abs/n),chroma_delta:round(sat/n),fraction_over_3:round(strong/n),pixels:n};
}
export function assessRenderedRegions({baseline,repeat,after,regions,computed,geometryStable,direction,visual}){
 if(!computed)return {status:'REVIEW',reason:'蒙版未确认计算完成'};
 if(!geometryStable||[repeat,after].some(x=>x.width!==baseline.width||x.height!==baseline.height))return {status:'REVIEW',reason:'分辨率或显影几何不一致'};
 if(!['lighten','darken'].includes(direction)||!regions.some(r=>r.role==='target')||!regions.some(r=>r.role==='protected'))throw Error('质量检查缺少目标与保护区');
 if(baseline.pixel_sha256===after.pixel_sha256)return {status:'REVIEW',reason:'未确认预览刷新'};
 const measured=regions.map(r=>({...r,noise:measure(baseline,repeat,r.box),change:measure(baseline,after,r.box)}));
 const shown=measured.filter(r=>r.role==='target').some(r=>(direction==='lighten'?1:-1)*r.change.mean_delta>Math.max(.7,3*r.noise.mean_abs_delta));
 const protectedHit=measured.some(r=>r.role==='protected'&&r.change.mean_abs_delta>Math.max(1.25,4*r.noise.mean_abs_delta)&&r.change.fraction_over_3>=.12);
 const edgeHit=measured.some(r=>r.role==='edge'&&r.change.mean_abs_delta>Math.max(.65,3*r.noise.mean_abs_delta));
 const status=visual==='fail'?'FAIL':visual!=='pass'||!shown||protectedHit||edgeHit?'REVIEW':'PASS';
 return {status,measured,signal_confirmed:shown,protected_region_signal:protectedHit,edge_signal:edgeHit,
  limitation:'真实渲染取样，不是蒙版覆盖率；判定还依赖场景与目视检查'};
}

/** A scene verdict must come from this preview. A capability pass never certifies a new image. */
export function gateMaskQuality({type,capabilities,photoId,scene,previewSha256,verifiedReview}){
 if(!['sky','subject','background'].includes(type))return {status:'SKIP',action:'advice'};
 if(!Number.isSafeInteger(capabilities?.allowed_photo_id)||String(photoId)!==String(capabilities.allowed_photo_id))return {status:'SKIP',action:'advice'};
 const cap=capabilities.types?.[type];
 if(!cap||cap.enabled!==true||[cap.compatibility,cap.creation,cap.slider,cap.restoration,cap.visual,cap.protection].some(x=>x!=='PASS'))
  return {status:'SKIP',action:'advice'};
 if(scene?.suitable!==true||typeof scene.reason!=='string'||!scene.reason.trim())return {status:'SKIP',action:'advice'};
 if(!/^[a-f0-9]{64}$/.test(previewSha256??'')||verifiedReview?.preview_sha256!==previewSha256||verifiedReview?.viewed!==true)
  return {status:'REVIEW',action:'confirm'};
 if(verifiedReview.status==='FAIL')return {status:'FAIL',action:'restore'};
 if(verifiedReview.status!=='PASS')return {status:'REVIEW',action:'confirm'};
 return {status:'PASS',action:'accept'};
}