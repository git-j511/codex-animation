'use strict';

// 输出流只写 RGB24 帧。进度和错误发往 stderr，确保 Python 读到完整的二进制数据。
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { once } = require('node:events');

if (!isMainThread) {
  const render = require('./' + workerData.scene + '.cjs');
  parentPort.on('message', index => {
    const pixels = render(index / workerData.fps).slice();
    parentPort.postMessage({ index, pixels }, [pixels.buffer]);
  });
} else {
  const [scene, fpsArg, countArg, jobsArg] = process.argv.slice(2);
  const [fps, count, jobs] = [fpsArg, countArg, jobsArg].map(Number);
  if (!['boot', 'warp'].includes(scene) ||
      ![fps, count, jobs].every(x => Number.isInteger(x) && x > 0)) {
    throw Error('Usage: node frames.cjs boot|warp fps frameCount jobs');
  }

  const pending = new Map();
  let assign = 0, output = 0, writing = false;
  const fail = error => { console.error(error.message); process.exit(1); };
  process.stdout.on('error', fail);

  function schedule(worker) {
    if (assign < count) worker.postMessage(assign++);
    else worker.terminate();
  }

  // 一次最多缓存 jobs 帧，按时间顺序写出。管道忙时暂缓调度下一帧。
  async function flush() {
    if (writing) return;
    writing = true;
    while (pending.has(output)) {
      const { worker, pixels } = pending.get(output);
      pending.delete(output++);
      if (!process.stdout.write(pixels)) await once(process.stdout, 'drain');
      schedule(worker);
    }
    writing = false;
  }

  for (let i = 0; i < Math.min(count, jobs); i++) {
    const worker = new Worker(__filename, { workerData: { scene, fps } });
    worker.on('error', fail);
    worker.on('message', ({ index, pixels }) => {
      pending.set(index, { worker, pixels });
      flush().catch(fail);
    });
    schedule(worker);
  }
}
