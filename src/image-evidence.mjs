// 复用官方MCP已经安装的JPEG解码依赖，不安装新包。
import jpeg from '../.runtime/npm-cache/_npx/e0b4fda643fc6422/node_modules/jpeg-js/index.js';
import {createHash} from 'node:crypto';
export function pixels(encoded){
 const decoded=jpeg.decode(Buffer.from(encoded,'base64'),{useTArray:true,formatAsRGBA:false,maxResolutionInMP:16,maxMemoryUsageInMB:128});
 return {width:decoded.width,height:decoded.height,pixel_sha256:createHash('sha256').update(decoded.data).digest('hex')};
}
