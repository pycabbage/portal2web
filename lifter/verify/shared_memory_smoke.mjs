import fs from 'node:fs';
import { isMainThread, parentPort, workerData, Worker } from 'node:worker_threads';

function unalignedStub() { return 0n; }

function makeEnv(memory) {
  return { memory, __atomic_unaligned_rmw: unalignedStub };
}

if (!isMainThread) {
  const { wasmPath, memory } = workerData;
  const bytes = fs.readFileSync(wasmPath);
  const mod = new WebAssembly.Module(bytes);
  const inst = new WebAssembly.Instance(mod, { env: makeEnv(memory) });
  const ex = inst.exports;
  const hasInit = typeof ex.__init_memory_once === 'function';
  if (hasInit) ex.__init_memory_once();
  ex.run(0xfff0);
  const dv = new DataView(memory.buffer);
  parentPort.postMessage({
    eax: ex.eax.value >>> 0,
    target: dv.getUint32(0x3000, true),
    initFlag: dv.getUint32(0x14040, true),
    hasInit,
    hasMemoryExport: typeof ex.memory !== 'undefined',
  });
} else {
  const [wasmPath, mode, imagePath, pagesArg, maxArg, workersArg] = process.argv.slice(2);
  const pages = Number(pagesArg || 64);
  const max = Number(maxArg || 256);
  const workers = Number(workersArg || 1);
  const bytes = fs.readFileSync(wasmPath);
  const mod = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(mod).map((d) => ({ module: d.module, name: d.name, kind: d.kind }));
  const exportsList = WebAssembly.Module.exports(mod).map((d) => ({ name: d.name, kind: d.kind }));
  const memory = new WebAssembly.Memory({ initial: pages, maximum: max, shared: true });
  if (mode === 'host') {
    const img = fs.readFileSync(imagePath);
    new Uint8Array(memory.buffer).set(img);
  }
  const results = await Promise.all(Array.from({ length: workers }, () => new Promise((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url), {
      workerData: { wasmPath, memory },
    });
    w.once('message', resolve);
    w.once('error', reject);
  })));
  const dv = new DataView(memory.buffer);
  const report = {
    wasm: wasmPath,
    mode,
    imports,
    exports: exportsList,
    memoryShared: memory.buffer instanceof SharedArrayBuffer,
    workers: results,
    finalTarget: dv.getUint32(0x3000, true),
    finalInitFlag: dv.getUint32(0x14040, true),
  };
  fs.writeFileSync(process.argv[2].replace(/\.wasm$/, '') + '.smoke.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  const ok = results.every((r) => r.eax >= 42 && r.eax <= 41 + workers && r.target >= r.eax && !r.hasMemoryExport)
    && dv.getUint32(0x3000, true) === 41 + workers
    && imports.some((i) => i.kind === 'memory' && i.name === 'memory');
  if (!ok) process.exit(1);
}
