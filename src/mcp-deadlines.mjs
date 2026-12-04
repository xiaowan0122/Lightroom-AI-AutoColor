import {randomUUID} from 'node:crypto';

export const bridgeDeadlines = Object.freeze({
  get_selected_photos: 30_000,
  get_photo_metadata: 30_000,
  get_photo_stats: 30_000,
  list_masks: 90_000,
  get_mask: 90_000,
  get_photo_preview: 120_000,
  get_photo_previews: 120_000,
  list_develop_snapshots: 30_000,
  create_develop_snapshot: 60_000,
  set_develop_settings: 60_000,
  apply_develop_snapshot: 90_000
});

export function clientDeadline(method, tool) {
  // Leave time for the broker to obtain a connection and deliver its result.
  return method === 'tools/call' ? (bridgeDeadlines[tool] ?? 30_000) + 15_000 : 10_000;
}

const developReads = new Set(['list_masks', 'get_mask']);
const mutating = new Set(['create_develop_snapshot', 'set_develop_settings', 'apply_develop_snapshot',
  'create_virtual_copies', 'create_mask', 'set_mask_adjustments']);
const uncertain = message => /timeout|timed out|already running|result is unknown|connection.*lost|超时|子进程退出/i.test(message);
const beforeDispatch = message => /^No Lightroom MCP bridge owns the plugin connection yet\./.test(message);
const resultError = result => result?.isError ? (result.content ?? []).filter(item => item.type === 'text').map(item => item.text).join(' ') : '';

export function createRequestQueue({
  send, observe = () => {}, clock = Date.now, schedule = setTimeout, cancel = clearTimeout,
  retryDelay = () => new Promise(resolve => setTimeout(resolve, 500))
}) {
  const pending = new Map();
  const expired = new Map();
  let active = false;
  let unresolved = null;
  let closed = null;

  function observeEvent(request, status) {
    observe({id: request.id, tool: request.tool, status, elapsed_ms: clock() - request.started, deadline_ms: request.deadline});
  }

  function once(method, params) {
    if (closed) throw closed;
    const tool = params?.name ?? method;
    const request = {id: randomUUID(), tool, started: clock(), deadline: clientDeadline(method, tool)};
    return new Promise((resolve, reject) => {
      const timer = schedule(() => {
        pending.delete(request.id);
        expired.set(request.id, request);
        if (expired.size > 32) expired.delete(expired.keys().next().value);
        observeEvent(request, 'client_timeout');
        reject(Error(tool + ' 客户端超时，Lightroom 完成状态未知'));
      }, request.deadline);
      pending.set(request.id, {request, timer, resolve, reject});
      observeEvent(request, 'sent');
      try {
        send({jsonrpc: '2.0', id: request.id, method, params});
      } catch (error) {
        pending.delete(request.id);
        cancel(timer);
        reject(error);
      }
    });
  }

  return {
    async call(method, params) {
      const tool = params?.name ?? method;
      const affectsDevelop = developReads.has(tool) || mutating.has(tool);
      if (active) throw Error('MCP 请求仍在运行，拒绝重复或并发请求');
      if (unresolved && affectsDevelop) throw Error('Lightroom 请求完成状态未知，已阻止后续显影请求');
      active = true;
      try {
        let result = await once(method, params);
        if (method === 'tools/call' && !mutating.has(tool) && beforeDispatch(resultError(result))) {
          await retryDelay();
          result = await once(method, params);
        }
        if (affectsDevelop && uncertain(resultError(result))) unresolved = tool;
        return result;
      } catch (error) {
        if (affectsDevelop && uncertain(String(error.message))) unresolved = tool;
        throw error;
      } finally {
        active = false;
      }
    },
    receive(message) {
      const request = pending.get(message?.id);
      if (!request) {
        const late = expired.get(message?.id);
        if (late) {
          expired.delete(late.id);
          observeEvent(late, 'late_response');
        }
        return;
      }
      pending.delete(message.id);
      cancel(request.timer);
      observeEvent(request.request, message.error || message.result?.isError ? 'remote_error' : 'complete');
      if (message.error) request.reject(Error(message.error.message));
      else request.resolve(message.result);
    },
    fail(error) {
      closed = error;
      for (const item of pending.values()) {
        cancel(item.timer);
        observeEvent(item.request, 'disconnected');
        item.reject(error);
      }
      pending.clear();
    }
  };
}
