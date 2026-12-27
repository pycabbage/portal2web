import { bootWasm, rj, trapOf, wj } from './wasm_engine.ts';
const [wasmPath, cfgPath, outPath] = process.argv.slice(2);
const cfg = rj(cfgPath);
const pages = cfg.memoryPages || 256;
const calls = [];
const ctx = bootWasm(wasmPath, { pages, max: pages }, (name) =>
  name === '__p2w_external_call' ? (esp) => {
    const dv = ctx.dv, u = esp >>> 0;
    const rec = {
      esp: u,
      ret: dv.getUint32(u, true) >>> 0,
      target: dv.getUint32(u + 4, true) >>> 0,
      arg0: dv.getUint32(u + 8, true) >>> 0,
      arg1: dv.getUint32(u + 12, true) >>> 0,
      arg2: dv.getUint32(u + 16, true) >>> 0,
    };
    calls.push(rec);
    return ((rec.target + 0x1000) >>> 0) | 0;
  } : () => 0);
const { ex, dv, valid, imports } = ctx;
const esp = cfg.esp >>> 0;
dv.setUint32(esp, cfg.ret_sentinel >>> 0, true);
cfg.args.forEach((v, i) => {
  dv.setUint32((esp + 4 + 4 * i) >>> 0, v >>> 0, true);
});
const trap = trapOf(() => ex.run(esp | 0));
const result = { valid, imports, importCalls: calls, trap };
if (!trap) {
  result.eax = ex.eax.value >>> 0;
  result.esp = ex.esp.value >>> 0;
  result.memory = (cfg.watch || []).map((a) =>
    dv.getUint32(a >>> 0, true) >>> 0);
  result.sentinel = dv.getUint32(esp, true) >>> 0;
}
wj(outPath, result);
console.log(JSON.stringify({
  valid, trap, importCalls: calls.length,
}));
