import {randomUUID,createHash} from 'node:crypto';
import {canonical,resolveTargets} from './parameters.mjs';
export const digest=o=>createHash('sha256').update(canonical(o)).digest('hex');
export const styles=['natural','autumn-gold','warm-cinema','bright-fresh','vintage-film','custom'];
// 视觉模型通过此接口提交结论；执行器不调用任何收费视觉API。
export function makePlan({photo,context,analysis,user_intent,style='natural',strength=60,parameter_mode='absolute',targets,reasons}){
 if(!styles.includes(style))throw Error('未知风格');
 if(!['codex-vision','histogram-only'].includes(analysis.mode))throw Error('必须记录真实分析能力');
 if(analysis.mode==='codex-vision'&&(!analysis.preview_sha256||!analysis.visual_observations))throw Error('缺少已查看预览的证据');
 if(analysis.mode==='histogram-only'&&Object.keys(targets).some(k=>!['Exposure2012','Highlights2012','Shadows2012','Whites2012','Blacks2012'].includes(k)))throw Error('直方图模式不能生成色彩或局部判断');
 const plan={operation_id:randomUUID(),photo_id:String(photo.id),scene:analysis.scene,lighting_analysis:analysis,user_intent,style,strength,parameter_mode,original_settings:photo.developSettings,target_settings:targets,adjustment_reasons:reasons,mask_suggestions:analysis.mask_suggestions??[],warnings:analysis.warnings??[],confidence:analysis.confidence,context_fingerprint:digest(context),identity:{path:photo.path,isVirtualCopy:photo.isVirtualCopy,masterPhotoId:photo.virtualCopy?.masterPhotoId},created_at:new Date().toISOString()};
 validatePlan(plan,context);return plan;
}
export function validatePlan(p,c){
 const allowed=new Set(['operation_id','photo_id','scene','lighting_analysis','user_intent','style','strength','parameter_mode','original_settings','target_settings','adjustment_reasons','mask_suggestions','warnings','confidence','context_fingerprint','identity','created_at']);
 if(!p||typeof p!=='object'||Object.keys(p).some(k=>!allowed.has(k)))throw Error('方案包含未知字段');
 for(const key of ['operation_id','photo_id','scene','lighting_analysis','user_intent','style','strength','parameter_mode','original_settings','target_settings','adjustment_reasons','mask_suggestions','warnings','confidence','context_fingerprint','identity','created_at'])if(p[key]===undefined)throw Error('方案缺少字段：'+key);
 if(!/^[a-zA-Z0-9_-]{8,80}$/.test(p.operation_id)||String(p.photo_id)!=='2730'||p.identity.isVirtualCopy!==true||Number(p.identity.masterPhotoId)!==2571)throw Error('当前授权仅允许虚拟副本2730');
 if(!styles.includes(p.style)||!Number.isFinite(p.confidence)||p.confidence<0||p.confidence>1||!p.scene||!p.user_intent||!Array.isArray(p.warnings)||!Array.isArray(p.mask_suggestions)||!p.target_settings||Array.isArray(p.target_settings))throw Error('方案结构无效');
 if(p.context_fingerprint!==digest(c))throw Error('Catalog/能力上下文已变更');
 if(!['codex-vision','histogram-only'].includes(p.lighting_analysis?.mode))throw Error('缺少真实分析模式');
 if(p.lighting_analysis.mode==='codex-vision'&&(!/^[a-f0-9]{64}$/.test(p.lighting_analysis.preview_sha256)||!p.lighting_analysis.visual_observations))throw Error('视觉证据不完整');
 if(p.lighting_analysis.mode==='histogram-only'&&Object.keys(p.target_settings).some(k=>!['Exposure2012','Highlights2012','Shadows2012','Whites2012','Blacks2012'].includes(k)))throw Error('直方图模式拒绝色彩参数');
 if(typeof p.identity.path!=='string'||!p.identity.path||Number.isNaN(Date.parse(p.created_at)))throw Error('方案身份或时间无效');
 for(const key of Object.keys(p.target_settings))if(!p.adjustment_reasons[key])throw Error('每项调整必须有原因：'+key);
 return resolveTargets(p,c);
}
