import test from 'node:test';
import assert from 'node:assert/strict';
import {assessRenderedRegions as assess} from '../src/mask-quality.mjs';

const regions=[
 {name:'target',role:'target',box:[0,0,.3,1]},
 {name:'edge',role:'edge',box:[.4,0,.6,1]},
 {name:'protected',role:'protected',box:[.7,0,1,1]},
];
function img(id,vals=[100,100,100]){
 return {width:10,height:2,pixel_sha256:id,data:Uint8Array.from({length:60},(_,i)=>vals[Math.floor(i/3)%10<4?0:Math.floor(i/3)%10<7?1:2])};
}
const fixture={baseline:img('a'),repeat:img('a'),after:img('b',[92,100,100]),regions,computed:true,geometryStable:true,direction:'darken',visual:'pass'};
test('目标变化且保护区域稳定，并通过目视才 PASS',()=>{
 assert.equal(assess(fixture).status,'PASS');
 assert.equal(assess({...fixture,visual:'review'}).status,'REVIEW');
});
test('海平面边缘变化单独进入 REVIEW，不等同明确漏选 FAIL',()=>{
 const r=assess({...fixture,after:img('b',[92,98,100])});
 assert.equal(r.status,'REVIEW');assert.equal(r.edge_signal,true);assert.equal(r.protected_region_signal,false);
});
test('保护区域明显变化触发复查，真实目视错误判 FAIL',()=>{
 const f={...fixture,after:img('b',[92,100,94])};
 assert.equal(assess(f).status,'REVIEW');
 assert.equal(assess({...f,visual:'fail'}).status,'FAIL');
});
test('同条件重复预览的噪声不会被当作明显漏选',()=>{
 const f={...fixture,repeat:img('c',[100,100,98]),after:img('b',[92,100,97])};
 assert.equal(assess(f).status,'PASS');
});
test('无刷新、不同尺寸、显影几何变化和计算未完成均不开启',()=>{
 for(const f of [{after:fixture.baseline},{after:{...fixture.after,width:7}},{geometryStable:false},{computed:false}])assert.equal(assess({...fixture,...f}).status,'REVIEW');
});

test('能力分项独立，且每张照片都需要匹配最新预览的视觉结果',async()=>{
 const {gateMaskQuality}=await import('../src/mask-quality.mjs');
 const capability={enabled:true,compatibility:'PASS',creation:'PASS',slider:'PASS',restoration:'PASS',visual:'PASS',protection:'PASS'};
 const sha='a'.repeat(64);
 const f={type:'subject',photoId:4023,capabilities:{allowed_photo_id:4023,types:{subject:capability,sky:{...capability,visual:'REVIEW'},background:{...capability,enabled:false}}},
  scene:{suitable:true,reason:'主体明确'},previewSha256:sha,verifiedReview:{viewed:true,preview_sha256:sha,status:'PASS'}};
 assert.equal(gateMaskQuality(f).action,'accept');
 assert.equal(gateMaskQuality({...f,type:'sky'}).action,'advice');
 assert.equal(gateMaskQuality({...f,photoId:2730}).action,'advice');
 assert.equal(gateMaskQuality({...f,type:'background'}).action,'advice');
 assert.equal(gateMaskQuality({...f,previewSha256:'b'.repeat(64)}).action,'confirm');
 assert.equal(gateMaskQuality({...f,scene:{suitable:false}}).action,'advice');
 assert.equal(gateMaskQuality({...f,verifiedReview:{...f.verifiedReview,status:'FAIL'}}).action,'restore');
 assert.equal(gateMaskQuality({...f,verifiedReview:{...f.verifiedReview,status:'REVIEW'}}).action,'confirm');
});