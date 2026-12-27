import fs from 'node:fs';

const [wasmPath, cfgPath, outPath] = process.argv.slice(2);
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const bytes = fs.readFileSync(wasmPath);
const mod = new WebAssembly.Module(bytes);
const importDescs = WebAssembly.Module.imports(mod).map((d) => ({
  module: d.module,
  name: d.name,
  kind: d.kind,
}));
let memory = null;
const state = { importCalls: [] };
const env = {};
for (const d of importDescs) {
  if (d.kind === 'memory') {
    const pages = cfg.memoryPages || 256;
    memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    env[d.name] = memory;
  } else if (d.kind === 'function' && d.name === '__p2w_external_call') {
    env[d.name] = (esp) => {
      const dv = new DataView(memory.buffer);
      const u = esp >>> 0;
      const rec = {
        esp: u,
        ret: dv.getUint32(u, true) >>> 0,
        target: dv.getUint32((u + 4) >>> 0, true) >>> 0,
        arg0: dv.getUint32((u + 8) >>> 0, true) >>> 0,
        arg1: dv.getUint32((u + 12) >>> 0, true) >>> 0,
        arg2: dv.getUint32((u + 16) >>> 0, true) >>> 0,
      };
      state.importCalls.push(rec);
      return (((rec.target + 0x1000) >>> 0) | 0);
    };
  } else if (d.kind === 'function') {
    env[d.name] = () => 0;
  }
}
const inst = new WebAssembly.Instance(mod, { env });
const ex = inst.exports;
if (!memory) memory = ex.memory;
const dv = new DataView(memory.buffer);
for (const [addr, val] of (cfg.patches || [])) {
  dv.setUint32(addr >>> 0, val >>> 0, true);
}
const esp = cfg.esp >>> 0;
dv.setUint32(esp, cfg.ret_sentinel >>> 0, true);
for (let i = 0; i < cfg.args.length; i++) {
  dv.setUint32((esp + 4 + 4 * i) >>> 0, cfg.args[i] >>> 0, true);
}
let trap = null;
try {
  ex.run(esp | 0);
} catch (e) {
  trap = String(e && e.message ? e.message : e);
}
const result = {
  valid: WebAssembly.validate(bytes),
  imports: importDescs,
  importCalls: state.importCalls,
  trap,
};
if (!trap) {
  result.eax = ex.eax.value >>> 0;
  result.esp = ex.esp.value >>> 0;
  result.memory = (cfg.watch || []).map((a) => dv.getUint32(a >>> 0, true) >>> 0);
  result.sentinel = dv.getUint32(esp, true) >>> 0;
}
fs.writeFileSync(outPath, JSON.stringify(result));
console.log(JSON.stringify({ valid: result.valid, trap: result.trap, importCalls: result.importCalls.length }));
