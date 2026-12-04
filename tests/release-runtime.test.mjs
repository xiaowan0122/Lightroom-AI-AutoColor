import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import {releasePaths,resolveCodex,releaseLog} from '../src/release-runtime.mjs';
import {recoveredTaskStatus} from '../src/batch-task.mjs';
import {GuiEngine} from '../src/gui-engine.mjs';
import {randomUUID} from 'node:crypto';

const restored={id:10957,status:'ROLLED_BACK',recovery:{status:'PASS'},applied:null,pending:null,writes:2};
test('已验证且全部恢复的旧 PAUSED 状态归一为 ROLLED_BACK',()=>{
 assert.equal(recoveredTaskStatus({task_status:'PAUSED',rows:[restored]}),'ROLLED_BACK');
});
test('部分恢复、恢复失败和未知状态不改写为全部恢复',()=>{
 for(const state of [
  {task_status:'REVIEW',rows:[restored,{status:'SUCCESS',applied:{develop:{}}}]},
  {task_status:'PAUSED',rows:[restored,{status:'UNKNOWN'}]},
  {task_status:'PAUSED',rows:[restored],error:'保护校验未完成'},
  {task_status:'CANCELLED',rows:[restored]}
 ])assert.equal(recoveredTaskStatus(state),state.task_status);
});
test('历史及状态端点从同一持久化记录读取已恢复状态',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'stage10-history-'));
 const engine=new GuiEngine(root), id=randomUUID(), dir=engine.directory(id);
 await fs.mkdir(dir,{recursive:true});
 await fs.writeFile(path.join(dir,'00000017.json'),JSON.stringify({task_status:'PAUSED',rows:[restored]}));
 assert.equal((await engine.status(id)).task_status,'ROLLED_BACK');
});
test('数据路径兼容中文和空格，拒绝相对路径',()=>{
 const root=path.resolve('测试 文件夹');
 assert.equal(releasePaths(root,{LIGHTROOM_AI_DATA_ROOT:root}).data,root);
 assert.throws(()=>releasePaths(root,{LIGHTROOM_AI_DATA_ROOT:'../other'}),/绝对路径/);
});
test('支持显式 Codex 文件，拒绝相对或非 EXE 和不存在的文件',async()=>{
 const d=await fs.mkdtemp(path.join(os.tmpdir(),'stage10-codex-'));
 const exe=path.join(d,'工具 Codex.exe');
 await fs.writeFile(exe,'test');
 assert.equal(await resolveCodex({LIGHTROOM_AI_CODEX_EXE:exe}),exe);
 await assert.rejects(resolveCodex({LIGHTROOM_AI_CODEX_EXE:'relative.exe'}),/EXE/);
 await assert.rejects(resolveCodex({LIGHTROOM_AI_CODEX_EXE:path.join(d,'absent.exe')}));
});
test('运行日志只写固定事件和等级，不记录未经筛选的错误及敏感路径',async()=>{
 const d=await fs.mkdtemp(path.join(os.tmpdir(),'stage10-log-'));
 await releaseLog(d,'路径 token-secret','ERROR');
 await releaseLog(d,'启动');
 const log=await fs.readFile(path.join(d,'app-logs/runtime.jsonl'),'utf8');
 assert.equal(JSON.parse(log).event,'启动');
 assert.ok(!log.includes('secret'));
});
