
import {fileURLToPath} from 'node:url';
import {createGuiServer} from '../src/gui-server.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
const portArg=process.argv.find(x=>x.startsWith('--port='));
const port=portArg?Number(portArg.slice(7)):0;
const {origin}=await createGuiServer(root,{port});
console.log(origin);
