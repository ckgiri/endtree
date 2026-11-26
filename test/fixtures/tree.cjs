// Spawns a process tree and prints every pid in it as one JSON line once the whole tree is up.
//   node tree.cjs <depth> <width> [--detached] [--stubborn]
// --detached  children start in their own session/process group (escape group kills)
// --stubborn  the leaves ignore SIGTERM
'use strict';
const { spawn } = require('node:child_process');

const depth = Number(process.argv[2]);
const width = Number(process.argv[3]);
const flags = process.argv.slice(4);
const detached = flags.includes('--detached');

if (depth === 0 && flags.includes('--stubborn')) process.on('SIGTERM', () => {});
setInterval(() => {}, 1 << 30);

const pids = [process.pid];
let pending = depth > 0 ? width : 0;
const done = () => process.stdout.write(JSON.stringify(pids) + '\n');
if (!pending) done();

for (let i = 0; i < pending; i++) {
  const child = spawn(process.execPath, [__filename, String(depth - 1), String(width), ...flags], {
    stdio: ['ignore', 'pipe', 'inherit'],
    detached,
  });
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    const nl = buf.indexOf('\n');
    if (nl < 0) return;
    pids.push(...JSON.parse(buf.slice(0, nl)));
    buf = buf.slice(nl + 1);
    if (--pending === 0) done();
  });
}
