import fs from 'node:fs/promises';
// 跨进程互斥。遗留锁必须先查明原进程状态，禁止自动抢占未知操作。
export async function acquireLock(file){
 const handle=await fs.open(file,'wx');
 try{await handle.writeFile(JSON.stringify({pid:process.pid,started_at:new Date().toISOString()}));}
 catch(error){await handle.close();await fs.unlink(file);throw error;}
 let released=false;
 return async()=>{if(released)return;released=true;await handle.close();await fs.unlink(file);};
}
