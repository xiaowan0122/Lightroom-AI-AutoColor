import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {releasePaths,releaseLog} from '../src/release-runtime.mjs';
import {createGuiServer} from '../src/gui-server.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const {data}=releasePaths(root);
const {server,origin,hasActiveJob}=await createGuiServer(root);
await releaseLog(data,'启动');
console.log(origin);
let stopping=false;
process.stdin.setEncoding('utf8');
process.stdin.once('end',stop);
process.stdin.resume();

function stop() {
  if(stopping)return;
  stopping=true;
  const waiting=setInterval(()=>{
    if(hasActiveJob())return;
    clearInterval(waiting);
    server.close(async()=>{
      await releaseLog(data,'退出').catch(()=>{});
      process.exit(0);
    });
    server.closeIdleConnections();
  },250);
}
