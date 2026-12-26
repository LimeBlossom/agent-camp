'use strict';
// Loaded into a hive-send child through NODE_OPTIONS. Its Date.now stands still, so its own --timeout-ms cannot pass
// while the test routes the request, until the parent sends { release: true } or is gone. Each receipt read is
// reported first.
const fs = require('node:fs');

const realNow = Date.now;
const held = realNow();
Date.now = () => held;
const release = () => { Date.now = realNow; };
process.on('message', (m) => { if (m && m.release) release(); });
process.on('disconnect', release);

const read = fs.readFileSync;
let polls = 0;
fs.readFileSync = function (file, ...rest) {
  if (String(file).includes('.receipts') && process.connected) process.send({ poll: ++polls });
  return read.call(this, file, ...rest);
};
