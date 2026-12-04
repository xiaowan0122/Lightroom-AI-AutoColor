// Load the pinned bridge with project deadlines in memory. The installed files
// and the official broker election, transport and authentication stay intact.
import {registerHooks} from 'node:module';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {bridgeDeadlines} from './mcp-deadlines.mjs';

const target = pathToFileURL(process.argv[2]).href;
const expectedHash = 'be66fd0d72a3af9ab6a2e7e3aacc8e1990871dcd7cd405cbcc6e7290cda5143c';
const anchor = 'const ACTION_TIMEOUTS_MS = {';
const hook = registerHooks({
  load(url, context, nextLoad) {
    const entry = nextLoad(url, context);
    if (url !== target) return entry;
    const hash = createHash('sha256').update(entry.source).digest('hex');
    const source = String(entry.source);
    if (hash !== expectedHash || source.split(anchor).length !== 2) {
      throw Error('MCP 0.27.0 启动文件校验失败，停止加载项目超时配置');
    }
    const end = source.indexOf('\n};', source.indexOf(anchor));
    if (end < 0) throw Error('MCP 工具超时表无效');
    return {...entry, source: source.slice(0, end) +
      '\n    ...' + JSON.stringify(bridgeDeadlines) + ',' + source.slice(end)};
  }
});
// Preserve the upstream argument handling (the entry path is argv[1]).
process.argv.splice(1, 1);
try {
  await import(target);
} finally {
  hook.deregister();
}
