import { isMainThread, parentPort, workerData }
  from 'node:worker_threads';
import { cp0Main, cp0Worker } from './cp0_engine.ts';

if (isMainThread) await cp0Main(process.argv.slice(2));
else cp0Worker(workerData, (m) => parentPort.postMessage(m));
