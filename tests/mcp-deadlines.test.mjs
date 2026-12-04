import assert from 'node:assert/strict';
import test from 'node:test';
import {bridgeDeadlines, clientDeadline, createRequestQueue} from '../src/mcp-deadlines.mjs';
import {makeJobs} from '../src/gui-server.mjs';

const callTool = (queue, name) => queue.call('tools/call', {name, arguments:{photo_id:2571}});
const fake = () => {
  const sent = [], events = [], timers = new Map();
  let now = 0;
  const queue = createRequestQueue({
    send: packet => sent.push(packet), observe: event => events.push(event), clock: () => now,
    schedule: (fn, ms) => {const key = Symbol(); timers.set(key, {fn, at: now+ms}); return key;},
    cancel: key => timers.delete(key), retryDelay: async () => {}
  });
  function advance(ms) {
    now += ms;
    for (const [key, timer] of timers) if (timer.at <= now) {timers.delete(key); timer.fn();}
  }
  function reply(index = 0, result = {masks:[], count:0}) {
    queue.receive({id:sent[index].id, result});
  }
  return {sent, events, queue, advance, reply, timers};
};
const rpcError = text => ({isError:true, content:[{type:'text',text}]});

test('模拟时钟已过 31 秒仍接收匹配的蒙版回执', async () => {
  const f = fake(), pending = callTool(f.queue, 'list_masks');
  f.advance(31_000);
  f.reply();
  assert.deepEqual(await pending,{masks:[],count:0});
  assert.equal(f.events.at(-1).elapsed_ms,31_000);
});

test('按工具配置桥接和外层期限，初始化另有上限', () => {
  assert.equal(clientDeadline('initialize'),10_000);
  assert.equal(bridgeDeadlines.get_photo_metadata,30_000);
  assert.equal(bridgeDeadlines.list_masks,90_000);
  assert.equal(bridgeDeadlines.get_photo_preview,120_000);
  assert.equal(bridgeDeadlines.create_develop_snapshot,60_000);
  assert.equal(bridgeDeadlines.set_develop_settings,60_000);
  assert.equal(bridgeDeadlines.apply_develop_snapshot,90_000);
  for (const [tool, deadline] of Object.entries(bridgeDeadlines)) assert.ok(clientDeadline('tools/call', tool)>deadline);
});

test('客户端超时将后续显影请求隔离，仍允许读元数据核对现场',async () => {
  const f=fake(), pending=callTool(f.queue,'list_masks');
  f.advance(105_000);
  await assert.rejects(pending,/完成状态未知/);
  await assert.rejects(callTool(f.queue,'list_masks'),/阻止后续/);
  const verify=callTool(f.queue,'get_photo_metadata');
  f.reply(1,{photos:[]});
  assert.deepEqual(await verify,{photos:[]});
  assert.equal(f.sent.length,2);
});

test('不同 ID 不会结束请求，超时后同 ID 回执仅记录迟到',async()=>{
  const f=fake(), pending=callTool(f.queue,'list_masks');
  f.queue.receive({id:'wrong-id',result:{masks:[]}});
  assert.equal(f.events.length,1);
  f.advance(105_000);
  await assert.rejects(pending,/超时/);
  f.reply();
  assert.equal(f.events.at(-1).status,'late_response');
  assert.equal(f.events.at(-1).id,f.sent[0].id);
});

test('共享桥提前超时也阻止重复蒙版请求',async()=>{
  const f=fake(), pending=callTool(f.queue,'list_masks');
  f.advance(30_031);
  f.reply(0,rpcError('Plugin response timeout (30s)'));
  assert.equal((await pending).isError,true);
  await assert.rejects(callTool(f.queue,'list_masks'),/阻止后续/);
  assert.equal(f.sent.length,1);
});

test('写入状态未知后禁止自动重试或再次写入',async()=>{
  const f=fake(), pending=callTool(f.queue,'set_develop_settings');
  f.reply(0,rpcError('The connection to the Lightroom plug-in was lost during this call, so its result is unknown.'));
  assert.equal((await pending).isError,true);
  await assert.rejects(callTool(f.queue,'apply_develop_snapshot'),/阻止后续/);
  assert.equal(f.sent.length,1);
});

test('GUI 任务待响应期间仍可查询进度与处理其他事件',async()=>{
  const f=fake(), jobs=makeJobs();
  const job=jobs.start('capture',async({progress})=>{
    progress('正在等待蒙版回执');
    return callTool(f.queue,'list_masks');
  });
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(jobs.get(job.id).status,'running');
  assert.deepEqual(jobs.get(job.id).events,['正在等待蒙版回执']);
  assert.throws(()=>jobs.start('capture',async()=>{}),/已有任务/);
  f.advance(31_000);
  f.reply();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(jobs.get(job.id).status,'done');
});

test('桥明确尚未取得连接时只读请求以新 ID 有限重试',async()=>{
  const f=fake(), pending=callTool(f.queue,'list_masks');
  f.reply(0,rpcError('No Lightroom MCP bridge owns the plugin connection yet. Retry in a few seconds.'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.sent.length,2);
  assert.notEqual(f.sent[0].id,f.sent[1].id);
  f.reply(1,rpcError('No Lightroom MCP bridge owns the plugin connection yet. Retry in a few seconds.'));
  assert.equal((await pending).isError,true);
  assert.equal(f.sent.length,2);
});

test('队列拒绝并发调用并在正常完成时释放请求和计时器',async()=>{
  const f=fake(), pending=callTool(f.queue,'list_masks');
  await assert.rejects(callTool(f.queue,'list_masks'),/仍在运行/);
  f.reply();
  await pending;
  assert.equal(f.timers.size,0);
  const next=callTool(f.queue,'list_masks');
  f.reply(1);
  await next;
  assert.equal(f.timers.size,0);
});
