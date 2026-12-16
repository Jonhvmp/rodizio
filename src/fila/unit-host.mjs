// Private child of systemd-run. stdin is a pipe from the scheduler, never from the sandbox.
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { checkout, inspect, verifyTree } from './workspace.mjs';
import { execute } from './workers.mjs';
import { limits, heavyRequested, validationCpu } from './resources.mjs';

const reply = data => process.stdout.write(JSON.stringify(data)+'\n');
const [unit,load,lock,reservation]=process.argv.slice(2);
// A writer may have joined the wait queue since the scheduler's last sample.
if (load === 'light' && reservation !== 'exclusive' && heavyRequested(lock)) process.exit(75);
const dir='/sys/fs/cgroup'+fs.readFileSync('/proc/self/cgroup','utf8').trim().split('::')[1];
const cap=limits[load];
const value=name=>fs.readFileSync(dir+'/'+name,'utf8').trim();
const [quota,period]=value('cpu.max').split(' ').map(Number);
if (!dir.endsWith('/app.slice/app-rodizio.slice/'+unit) ||
    Number(value('memory.max'))!==cap.gib*1024**3 || Number(value('memory.swap.max'))!==cap.swapMiB*1024**2 ||
    quota/period!==(reservation==='exclusive' ? validationCpu : cap.cpu)/100 ||
    Number(value('pids.max'))!==cap.tasks || value('memory.oom.group')!=='1')
  throw new Error('O sistema não aplicou os limites da tentativa.');
reply({ result:dir });

for await (const line of createInterface({input:process.stdin,terminal:false})) {
  try {
    const {op, data}=JSON.parse(line);
    if (op==='launch') {
      const {box,command,input}=data;
      reply({result:await execute(box,command,input)});
    } else if (op==='checkout') {
      reply({result:checkout(data.home,data.batch)});
    } else if (op==='inspect') {
      const snapshot=inspect(data.dir);
      if (data.commit) {
        try { verifyTree(data,data.commit); }
        catch { snapshot.invalid=true; }
      }
      reply({result:snapshot});
    } else throw new Error('Operação inválida.');
  } catch (err) {
    reply({error:err.message.slice(0,400)});
  }
}
