// 白名单小于上游白名单：不包含裁剪、透视、蒙版或版本变更。
export const parameters = {};
const add=(key,path,min,max,kind='basic')=>parameters[key]={path,min,max,kind};
for (const [k,p] of Object.entries({Exposure2012:'exposure',Contrast2012:'contrast',Highlights2012:'highlights',Shadows2012:'shadows',Whites2012:'whites',Blacks2012:'blacks',Vibrance:'vibrance',Saturation:'saturation',Texture:'texture',Clarity2012:'clarity',Dehaze:'dehaze'})) add(k,p,k==='Exposure2012'?-5:-100,k==='Exposure2012'?5:100);
add('Temperature','temperature',2000,50000,'wb');add('Tint','tint',-150,150,'wb');
for(const color of ['Red','Orange','Yellow','Green','Aqua','Blue','Purple','Magenta'])for(const kind of ['Hue','Saturation','Luminance']){const k=kind+'Adjustment'+color;add(k,'hsl.'+k,-100,100);}
for(const k of ['ToneCurvePV2012','ToneCurvePV2012Red','ToneCurvePV2012Green','ToneCurvePV2012Blue'])add(k,{ToneCurvePV2012:'toneCurve',ToneCurvePV2012Red:'toneCurveRed',ToneCurvePV2012Green:'toneCurveGreen',ToneCurvePV2012Blue:'toneCurveBlue'}[k],0,255,'curve');
for(const [k,min,max] of [['Sharpness',0,150],['SharpenRadius',0.5,3],['SharpenDetail',0,100],['SharpenEdgeMasking',0,100],['LuminanceSmoothing',0,100],['LuminanceNoiseReductionDetail',0,100],['LuminanceNoiseReductionContrast',0,100],['ColorNoiseReduction',0,100],['ColorNoiseReductionDetail',0,100],['ColorNoiseReductionSmoothness',0,100]])add(k,'detail.'+k,min,max,'detail');
export const get=(o,p)=>p.split('.').reduce((v,k)=>v?.[k],o);
export const canonical=x=>JSON.stringify(x,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v);
export const equal=(a,b)=>canonical(a)===canonical(b);
export function setPath(o,path,value){const parts=path.split('.'),key=parts.pop();let at=o;for(const p of parts)at=at[p]??={};at[key]=value;}
export function validateValue(key,value,context){
 const rule=parameters[key];if(!rule)throw Error('不支持或禁止的参数：'+key);
 if(rule.kind==='curve'){
  if(!context.verified_extensions?.includes(key))throw Error('扩展参数尚未实机验证：'+key);
  if(!Array.isArray(value)||value.length<4||value.length>64||value.length%2||value[0]!==0||value.at(-2)!==255||value.some(x=>!Number.isInteger(x)||x<0||x>255)||value.some((x,i)=>i%2===0&&i>0&&x<=value[i-2]))throw Error('点曲线不合法');
 }else{
  if(typeof value!=='number'||!Number.isFinite(value)||value<rule.min||value>rule.max)throw Error('参数超界：'+key);
  if(rule.kind==='wb'&&context.file_format!=='RAW')throw Error('JPEG/TIFF 白平衡单位未实机验证，禁止写入');
  if(rule.kind==='detail'&&!context.verified_extensions?.includes(key))throw Error('扩展参数尚未实机验证：'+key);
 }
}
export function resolveTargets(plan,context){
 if(!['absolute','relative'].includes(plan.parameter_mode))throw Error('必须区分 absolute/relative');
 if(!Number.isFinite(plan.strength)||plan.strength<0||plan.strength>100)throw Error('强度必须为0～100');
 const result={},factor=plan.strength/100;
 for(const [key,v]of Object.entries(plan.target_settings)){
  const r=parameters[key];if(!r)throw Error('不支持或禁止的参数：'+key);
  const old=get(plan.original_settings,r.path);if(old===undefined)throw Error('缺少参数基线：'+key);
  let desired;
  if(r.kind==='curve'){
   if(plan.parameter_mode!=='absolute'||!Array.isArray(v)||!Array.isArray(old)||old.length!==v.length||v.some((x,i)=>i%2===0&&x!==old[i]))throw Error('曲线仅支持相同节点的绝对目标');
   validateValue(key,v,context);desired=v.map((x,i)=>i%2?Math.round(old[i]+(x-old[i])*factor):x);
  }else{
   if(typeof v!=='number'||!Number.isFinite(v))throw Error('参数必须为有限数');
   const target=plan.parameter_mode==='relative'?old+v:v;validateValue(key,target,context);
   desired=Number((old+(target-old)*factor).toFixed(key==='Exposure2012'?2:key==='SharpenRadius'?2:0));
  }
  validateValue(key,desired,context);if(factor!==0&&!equal(old,desired))result[key]=desired;
 }
 return result;
}
