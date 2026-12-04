import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {checkFeatures,matchIntent,matchGroup} from './reference-match.mjs';
import {canonical,equal,get,parameters,setPath,validateValue} from './parameters.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex');
const idOK=id=>typeof id==='string'&&/^[a-z0-9][a-z0-9-]{0,59}$/.test(id)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id);
const hashOK=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const verOK=n=>Number.isSafeInteger(n)&&n>0&&n<=999999;
const verFile=n=>'v'+String(n).padStart(6,'0')+'.json';
const copy=(obj,keys)=>Object.fromEntries(keys.map(k=>[k,obj[k]]));
const label=x=>typeof x==='string'&&x.trim()&&x.length<=120&&!/[\u0000-\u001f\u007f]/.test(x);
export function persistFeatures(f){
 checkFeatures(f);
 return {tone:copy(f.tone,['p05','p25','p50','p75','p95','black_clip','white_clip','toe','shoulder']),
  color:{...copy(f.color,['chroma','neutral_share','warmth','magenta']),bands:f.color.bands.map(b=>copy(b,['share','warmth','magenta'])),
   buckets:Object.fromEntries(['Red','Orange','Yellow','Green','Aqua','Blue','Purple','Magenta'].map(k=>[k,copy(f.color.buckets[k],['share','hue_offset','chroma','lightness'])]))},
  texture:copy(f.texture,['edge_energy','sample_share'])};
}
export class StyleLibrary {
 constructor(root){this.root=root;}
 async guardDir(dir,{missing=false}={}){
  try{const s=await fs.lstat(dir);if(!s.isDirectory()||s.isSymbolicLink())throw Error('风格目录不可为链接');}
  catch(e){if(!missing||e.code!=='ENOENT')throw e;}
 }
 async folder(id,create=false){
  if(!idOK(id))throw Error('风格 ID 必须为字母数字与连字符');
  if(create)await fs.mkdir(this.root,{recursive:true});await this.guardDir(this.root);
  const dir=path.join(this.root,id);if(create)await fs.mkdir(dir,{recursive:true});await this.guardDir(dir);
  return dir;
 }
 async versions(id){
  const dir=await this.folder(id);
  const names=await fs.readdir(dir,{withFileTypes:true});
  return names.filter(i=>i.isFile()&&/^v\d{6}\.json$/.test(i.name)).map(i=>Number(i.name.slice(1,7))).sort((a,b)=>a-b);
 }
 async load(id,version){
  if(!verOK(version))throw Error('请指定明确的风格版本');
  const fn=path.join(await this.folder(id),verFile(version));
  if(!(await fs.lstat(fn)).isFile())throw Error('风格记录不是普通文件');
  const {payload,digest}=JSON.parse(await fs.readFile(fn,'utf8'));
  if(payload?.id!==id||payload.version!==version||sha(canonical(payload))!==digest)throw Error('风格记录完整性验证失败');
  checkFeatures(payload.features);return {payload,digest};
 }
 async registerPreset(id,version,candidate,evidence){
  const style=await this.load(id,version);
  if(candidate?.style_digest!==style.digest)throw Error('XMP 不属于此风格版本');
  const verification=verifyPresetReadback(candidate,evidence);
  const dir=path.join(await this.folder(id),'presets');
  await fs.mkdir(dir,{recursive:true});await this.guardDir(dir);
  // One immutable artifact embeds the exact verified XMP and its provenance; the candidate file stays in its own log directory.
  await fs.writeFile(path.join(dir,candidate.sha256+'.json'),JSON.stringify({version,verification,xmp:candidate.xmp},null,2),{flag:'wx'});
  return verification;
 }
 async save({id,name,expectedParent,reference,strengths={},intent=''}) {
  if(!label(name)||!hashOK(reference?.sha256)||!Number.isInteger(expectedParent)||expectedParent<0||expectedParent>=999999)throw Error('风格名称、参考哈希或父版本无效');
  if(typeof intent!=='string'||intent.length>500)throw Error('风格说明超限');
  const dir=await this.folder(id,true), prior=(await this.versions(id)).at(-1)??0;
  if(prior!==expectedParent)throw Error('父版本已变化，重新读取后再发布');
  const previous=prior?await this.load(id,prior):null;
  const payload={schema:1,id,name:name.trim(),version:prior+1,parent:prior||null,parent_digest:previous?.digest??null,
   features:persistFeatures(reference.features),reference_sha256:reference.sha256,strengths:matchIntent(intent,strengths),intent,created_at:new Date().toISOString()};
  const digest=sha(canonical(payload));
  await fs.writeFile(path.join(dir,verFile(payload.version)),JSON.stringify({payload,digest},null,2),{flag:'wx'});
  return {payload,digest};
 }
}
// Candidate uses Adobe absolute values from the applied target, never the reference or the adaptive style itself.
const portable=new Set(['Contrast2012','Highlights2012','Shadows2012','Whites2012','Blacks2012','Vibrance','Texture',
 ...Object.keys(parameters).filter(k=>matchGroup(k)==='color'&&/^(Hue|Saturation)Adjustment/.test(k))]);
const xml=v=>v.replace(/[<>&"']/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&apos;'})[c]);
export function makeXmpCandidate({style,settings,uuid=randomUUID()}){
 const p=style?.payload;
 if(!idOK(p?.id)||!verOK(p?.version)||!label(p.name)||!hashOK(style.digest)||style.digest!==sha(canonical(p))||
 !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(uuid)||
 !settings||typeof settings!=='object'||Array.isArray(settings)||!Object.keys(settings).length)throw Error('XMP 候选资料不完整');
 const attrs=Object.entries(settings).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>{
  if(!portable.has(k)||!Number.isInteger(v))throw Error('XMP 不携带此参数：'+k);
  validateValue(k,v,{});
  return 'crs:'+k+'="'+v+'"';
 }).join(' ');
 const name=xml(p.name+' v'+p.version);
 const xmp='<?xml version="1.0" encoding="UTF-8"?>\n<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" crs:PresetType="Normal" crs:UUID="'+uuid.replace(/-/g,'').toUpperCase()+'" crs:HasSettings="True" '+attrs+'><crs:Name><rdf:Alt><rdf:li xml:lang="x-default">'+name+'</rdf:li></rdf:Alt></crs:Name></rdf:Description></rdf:RDF></x:xmpmeta>\n';
 return {xmp,sha256:sha(xmp),style_digest:style.digest,settings:{...settings},status:'REVIEW',validation:'CANDIDATE_ONLY'};
}
// Needs an actual Lightroom import/apply readback and rollback record from the authorized test transaction.
export function verifyPresetReadback(candidate, evidence){
 if(!candidate||typeof candidate.xmp!=='string'||sha(candidate.xmp)!==candidate.sha256||evidence?.xmp_sha256!==candidate.sha256||
 evidence.source!=='lightroom-import-and-apply'||!Number.isSafeInteger(evidence.copy_id)||evidence.copy_id<1||
 [2571,2730,3719].includes(evidence.copy_id)||evidence.virtual_copy!==true||
 !hashOK(evidence.before_pixel_sha256)||!hashOK(evidence.after_pixel_sha256)||evidence.before_pixel_sha256===evidence.after_pixel_sha256||
 !evidence.before||!evidence.after||!evidence.restored||!evidence.snapshot_id||evidence.protected_unchanged!==true||
 !Array.isArray(evidence.before_masks)||!equal(evidence.before_masks,evidence.after_masks)||!equal(evidence.before_masks,evidence.restored_masks))throw Error('缺少真实导入、应用、预览或恢复证据');
 assertPresetCandidate(candidate);
 const expected=structuredClone(evidence.before);
 let changed=false;
 for(const [k,v] of Object.entries(candidate.settings)){
  if(!portable.has(k)||get(expected,parameters[k].path)===undefined)throw Error('XMP 对照参数不可读');
  validateValue(k,v,{});if(get(expected,parameters[k].path)!==v)changed=true;
  setPath(expected,parameters[k].path,v);
 }
 if(!changed||!equal(expected,evidence.after)||!equal(evidence.before,evidence.restored))throw Error('XMP 读回或恢复与白名单不符');
 return {status:'PASS',sha256:candidate.sha256,style_digest:candidate.style_digest,copy_id:evidence.copy_id,snapshot_id:evidence.snapshot_id};
}
export function assertPresetCandidate(c){
 if(typeof c?.xmp!=='string'||!hashOK(c.sha256)||!hashOK(c.style_digest)||sha(c.xmp)!==c.sha256||!c.settings||!Object.keys(c.settings).length)
  throw Error('XMP 可验证参数或文件哈希缺失');
 const attrs=Object.entries(c.settings);
 if(attrs.some(([k,v])=>!portable.has(k)||!Number.isInteger(v)))throw Error('XMP 存在未经验证的参数');
 for(const [k,v] of attrs)validateValue(k,v,{});
 const uuid=/\bcrs:UUID="([0-9A-F]{32})"/.exec(c.xmp)?.[1];
 const escaped=/<rdf:li xml:lang="x-default">([^<]+)<\/rdf:li>/.exec(c.xmp)?.[1];
 if(!uuid||!escaped)throw Error('XMP 标识或名称不合法');
 const safeName=escaped.replace(/&(?:lt|gt|amp|quot|apos);/g,c=>({'&lt;':'<','&gt;':'>','&amp;':'&','&quot;':'"','&apos;':"'"}[c]));
 const sortAttrs=attrs.sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>'crs:'+k+'="'+v+'"').join(' ');
 const expected='<?xml version="1.0" encoding="UTF-8"?>\n<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" crs:PresetType="Normal" crs:UUID="'+uuid+'" crs:HasSettings="True" '+sortAttrs+'><crs:Name><rdf:Alt><rdf:li xml:lang="x-default">'+xml(safeName)+'</rdf:li></rdf:Alt></crs:Name></rdf:Description></rdf:RDF></x:xmpmeta>\n';
 if(c.xmp!==expected)throw Error('XMP 文件与参数清单或安全模板不一致');
 return true;
}