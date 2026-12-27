import fs from 'node:fs';
import { isMainThread, parentPort, workerData, Worker }
  from 'node:worker_threads';
import { loadWasm, wj } from './wasm_engine.ts';

if (!isMainThread) {
  const { wasmPath, memory } = workerData;
  const mod = new WebAssembly.Module(fs.readFileSync(wasmPath));
  const ex = new WebAssembly.Instance(mod, {
    env: { memory, __atomic_unaligned_rmw: () => 0n },
  }).exports;
  if (typeof ex.__init_memory_once === 'function') {
    ex.__init_memory_once();
  }
  ex.run(0xfff0);
  const dv = new DataView(memory.buffer);
  parentPort.postMessage({
    eax: ex.eax.value >>> 0,
    target: dv.getUint32(0x3000, true),
    hasMemoryExport: typeof ex.memory !== 'undefined',
  });
} else {
  const [wasmPath, mode, imagePath, pagesArg, maxArg, workersArg] =
    process.argv.slice(2);
  const pages = Number(pagesArg || 64), max = Number(maxArg || 256);
  const workers = Number(workersArg || 1);
  const { mod, imports } = loadWasm(wasmPath);
  const memory = new WebAssembly.Memory({
    initial: pages, maximum: max, shared: true,
  });
  if (mode === 'host') {
    new Uint8Array(memory.buffer).set(fs.readFileSync(imagePath));
  }
  const worker = () => new Promise((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url), {
      workerData: { wasmPath, memory },
    });
    w.once('message', resolve);
    w.once('error', reject);
  });
  const results = await Promise.all(
    Array.from({ length: workers }, worker));
  const dv = new DataView(memory.buffer);
  const finalTarget = dv.getUint32(0x3000, true);
  const finalInitFlag = dv.getUint32(0x14040, true);
  const report = { imports, workers: results, finalTarget,
    finalInitFlag,
    memoryShared: memory.buffer instanceof SharedArrayBuffer };
  wj(process.argv[2].replace(/\.wasm$/, '') + '.smoke.json', report);
  console.log(JSON.stringify(report));
  const ok = results.every((r) => r.eax >= 42 &&
    r.eax <= 41 + workers && r.target >= r.eax &&
    !r.hasMemoryExport) &&
    finalTarget === 41 + workers &&
    imports.some((i) => i.kind === 'memory' && i.name === 'memory');
  if (!ok) process.exit(1);
}
