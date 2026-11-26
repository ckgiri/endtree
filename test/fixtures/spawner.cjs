// Keeps spawning `sleep` children as fast as it can and appends each child's pid to a file.
// Used to check that endtree does not miss children forked while it is working.
//   node spawner.cjs <pidfile>
'use strict';
const { spawn } = require('node:child_process');
const { appendFileSync } = require('node:fs');

const file = process.argv[2];
let count = 0;
setInterval(() => {
  const child = spawn('sleep', ['300'], { stdio: 'ignore' });
  child.on('error', () => {});
  if (child.pid) appendFileSync(file, child.pid + '\n');
  if (++count === 20) process.stdout.write('ready\n');
}, 1);
