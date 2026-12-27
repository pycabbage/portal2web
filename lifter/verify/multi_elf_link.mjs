import fs from 'node:fs';

const [wasmPath, metaPath, imgPath, cfgPath, outPath] = process.argv.slice(2);
const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const bytes = fs.readFileSync(wasmPath);
const valid = WebAssembly.validate(bytes);
const mod = new WebAssembly.Module(bytes);
const importDescs = WebAssembly.Module.imports(mod).map((d) => ({
  module: d.module,
  name: d.name,
  kind: d.kind,
}));
const exportDescs = WebAssembly.Module.exports(mod).map((d) => ({ name: d.name, kind: d.kind }));
const sym = (name) => {
  const s = meta.symbols && meta.symbols[name];
  return s ? parseInt(s, 16) >>> 0 : 0;
};

let mem = null;
const hostCalls = [];
const extCalls = [];
const tlsCalls = [];
const env = {};
for (const d of importDescs) {
  if (d.kind === 'memory') {
    const pages = cfg.memoryPages || 1024;
    mem = new WebAssembly.Memory({ initial: pages, maximum: pages });
    env[d.name] = mem;
  } else if (d.kind === 'function') {
    if (d.name === 'host_add') {
      env[d.name] = (esp) => {
        const dv = new DataView(mem.buffer);
        const arg = dv.getUint32((esp + 4) >>> 0, true) >>> 0;
        hostCalls.push(arg);
        return (arg + cfg.host_add_bias) | 0;
      };
    } else if (d.name === '___tls_get_addr' || d.name === '__tls_get_addr') {
      env[d.name] = (esp) => {
        const dv = new DataView(mem.buffer);
        const idxPtr = dv.getUint32((esp + 4) >>> 0, true) >>> 0;
        const modId = dv.getUint32(idxPtr, true) >>> 0;
        const off = dv.getUint32((idxPtr + 4) >>> 0, true) >>> 0;
        tlsCalls.push({ esp: esp >>> 0, idxPtr, modId, off });
        return cfg.tls_ptr | 0;
      };
    } else if (d.name === '__p2w_external_call') {
      env[d.name] = (esp) => {
        const dv = new DataView(mem.buffer);
        const ret = dv.getUint32(esp >>> 0, true) >>> 0;
        const target = dv.getUint32((esp + 4) >>> 0, true) >>> 0;
        const arg0 = dv.getUint32((esp + 8) >>> 0, true) >>> 0;
        extCalls.push({ esp: esp >>> 0, ret, target, arg0 });
        return (target + arg0 + cfg.extern_bias) | 0;
      };
    } else {
      env[d.name] = () => 0;
    }
  }
}
const inst = new WebAssembly.Instance(mod, { env });
const ex = inst.exports;
if (!mem) mem = ex.memory;
const dv = new DataView(mem.buffer);
const img = fs.readFileSync(imgPath);
new Uint8Array(mem.buffer, meta.memory_image_offset >>> 0, img.length).set(img);
const u32 = (a) => dv.getUint32(a >>> 0, true) >>> 0;
const espVal = () => ex.esp.value >>> 0;
const setEsp = (v) => {
  ex.esp.value = v | 0;
};
const sentinel = cfg.ret_sentinel >>> 0;
const entryEsp = cfg.entry_esp >>> 0;
const rootArg = cfg.root_arg >>> 0;

const exportMap = new Map(exportDescs.map((d) => [d.name, d.kind]));
const exportsOk =
  exportMap.get('run') === 'function' &&
  exportMap.get('p2w_has_addr') === 'function' &&
  exportMap.get('p2w_invoke') === 'function' &&
  exportMap.get('__wasm_call_ctors') === 'function' &&
  typeof ex.__wasm_call_ctors === 'function' &&
  ex.__wasm_call_ctors.length === 0 &&
  ex.p2w_has_addr.length === 2 &&
  ex.p2w_invoke.length === 2;

const importNames = importDescs.filter((d) => d.kind === 'function').map((d) => d.name);
const hostImportCount = importNames.filter((n) => n === 'host_add').length;
const tlsImportCount = importNames.filter((n) => n === '___tls_get_addr' || n === '__tls_get_addr').length;
const extImportCount = importNames.filter((n) => n === '__p2w_external_call').length;
const forbidden = ['b_add', 'b_global', 'b_counter', 'b_vtable', 'b_tls', 'b_mul', 'b_pure', 'c_bonus'];
const importsOk =
  hostImportCount === 1 &&
  tlsImportCount === 1 &&
  extImportCount === 1 &&
  !forbidden.some((n) => importNames.includes(n));

const a = {
  run: sym('run'),
  run_ext: sym('run_ext'),
  tls_probe: sym('tls_probe'),
  a_ext_fn: sym('a_ext_fn'),
  b_add: sym('b_add'),
  b_pure: sym('b_pure'),
  b_mul: sym('b_mul'),
  b_global: sym('b_global'),
  b_counter: sym('b_counter'),
  b_ctor_ran: sym('b_ctor_ran'),
  b_tls: sym('b_tls'),
  b_vtable: sym('b_vtable'),
  c_bonus: sym('c_bonus'),
};

const beforeCtor = {
  b_ctor_ran: u32(a.b_ctor_ran),
  b_counter: u32(a.b_counter),
  b_global: u32(a.b_global),
};
const beforeCtorOk =
  beforeCtor.b_ctor_ran === 0 && beforeCtor.b_counter === 0 && beforeCtor.b_global === 0x100;

// __wasm_call_ctors: no-arg cdecl frame, saves/restores ESP and EAX, early return.
dv.setUint32(entryEsp, sentinel, true);
setEsp(entryEsp);
ex.eax.value = 0x1234;
let ctorTrap = null;
try {
  ex.__wasm_call_ctors();
} catch (e) {
  ctorTrap = String(e && e.message ? e.message : e);
}
const ctorRun = {
  trap: ctorTrap,
  espAfter: espVal(),
  eaxAfter: ex.eax.value >>> 0,
  b_ctor_ran: u32(a.b_ctor_ran),
  b_counter: u32(a.b_counter),
};
const ctorOk =
  ctorTrap === null &&
  ctorRun.espAfter === entryEsp &&
  ctorRun.eaxAfter === 0x1234 &&
  ctorRun.b_ctor_ran === 1 &&
  ctorRun.b_counter === 7 &&
  u32(entryEsp) === sentinel;

const has = {
  b_add: ex.p2w_has_addr(a.b_add | 0),
  b_pure: ex.p2w_has_addr(a.b_pure | 0),
  c_bonus: ex.p2w_has_addr(a.c_bonus | 0),
  run: ex.p2w_has_addr(a.run | 0),
  run_ext: ex.p2w_has_addr(a.run_ext | 0),
  tls_probe: ex.p2w_has_addr(a.tls_probe | 0),
  unknown: ex.p2w_has_addr(0xdeadbeef | 0),
};
const hasOk =
  has.b_add === 1 &&
  has.b_pure === 1 &&
  has.c_bonus === 1 &&
  has.run === 1 &&
  has.run_ext === 1 &&
  has.tls_probe === 1 &&
  has.unknown === 0;

setEsp(entryEsp);
const pureRes = ex.p2w_invoke(a.b_pure | 0, 0x20) >>> 0;
const pureEsp = espVal();
setEsp(entryEsp);
const addRes = ex.p2w_invoke(a.b_add | 0, 5) >>> 0;
const addEsp = espVal();
const invokeOk =
  pureRes === 0x1020 &&
  pureEsp === entryEsp &&
  addRes === 0x105 &&
  addEsp === entryEsp;

// Cross-module TLS: A's DTPMOD32/DTPOFF32 GOT pair points at B's TLS module id/offset.
const tlsPairMem = {
  indexAddr: cfg.tls_index_addr >>> 0,
  moduleId: u32(cfg.tls_index_addr),
  offset: u32((cfg.tls_index_addr >>> 0) + 4),
};
dv.setUint32(cfg.tls_ptr >>> 0, cfg.b_tls_value >>> 0, true);
setEsp(entryEsp);
const tlsRes = ex.p2w_invoke(a.tls_probe | 0, 0) >>> 0;
const tlsEsp = espVal();
const tlsCall = tlsCalls[0] || null;
const tlsOk =
  tlsPairMem.moduleId === (cfg.expected_tls_mod >>> 0) &&
  tlsPairMem.offset === (cfg.expected_tls_off >>> 0) &&
  tlsRes === (cfg.b_tls_value >>> 0) &&
  tlsEsp === entryEsp &&
  tlsCalls.length === 1 &&
  !!tlsCall &&
  tlsCall.idxPtr === tlsPairMem.indexAddr &&
  tlsCall.moduleId === tlsPairMem.moduleId &&
  tlsCall.offset === tlsPairMem.offset;

// External reserved range dispatch via run_ext -> env.__p2w_external_call.
setEsp(entryEsp);
const runExtNoPtr = ex.p2w_invoke(a.run_ext | 0, 0x33) >>> 0;
const runExtNoPtrEsp = espVal();
const noPtrOk = runExtNoPtr === 0x33 && runExtNoPtrEsp === entryEsp && extCalls.length === 0;
dv.setUint32(a.a_ext_fn, cfg.extern_target >>> 0, true);
setEsp(entryEsp);
const runExtRes = ex.p2w_invoke(a.run_ext | 0, cfg.extern_arg | 0) >>> 0;
const runExtEsp = espVal();
const extCall = extCalls[0] || null;
const externExpected = (cfg.extern_target + cfg.extern_arg + cfg.extern_bias) >>> 0;
const externOk =
  noPtrOk &&
  extCalls.length === 1 &&
  !!extCall &&
  extCall.target === (cfg.extern_target >>> 0) &&
  extCall.arg0 === (cfg.extern_arg >>> 0) &&
  runExtRes === externExpected &&
  runExtEsp === entryEsp &&
  u32(a.a_ext_fn) === (cfg.extern_target >>> 0);

// Root computation across A/B/C + host import + ctor counter + globals.
hostCalls.length = 0;
dv.setUint32(entryEsp, sentinel, true);
dv.setUint32((entryEsp + 4) >>> 0, rootArg, true);
setEsp(entryEsp);
let runTrap = null;
try {
  ex.run(entryEsp | 0);
} catch (e) {
  runTrap = String(e && e.message ? e.message : e);
}
const bAdd = (x) => (x + 0x100) >>> 0;
const bMul = (x) => (x * 3 + 1) >>> 0;
const bPure = (x) => (x + 0x1000) >>> 0;
const hostAdd = (x) => (x + (cfg.host_add_bias >>> 0)) >>> 0;
const expectedRoot =
  (bAdd(rootArg) +
    bMul(rootArg + 1) +
    bPure(rootArg + 2) +
    (hostAdd(rootArg + 1) + bAdd(rootArg + 2)) +
    7 +
    hostAdd(rootArg)) >>>
  0;
const expectedGlobal = (0x100 + expectedRoot) >>> 0;
const rootResult = {
  trap: runTrap,
  eax: ex.eax.value >>> 0,
  expected_eax: expectedRoot,
  espAfter: espVal(),
  expected_esp: (entryEsp + 4) >>> 0,
  retSentinel: u32(entryEsp),
  argSlot: u32(entryEsp + 4),
  b_global: u32(a.b_global),
  expected_b_global: expectedGlobal,
  b_counter: u32(a.b_counter),
  b_ctor_ran: u32(a.b_ctor_ran),
  hostCalls: hostCalls.slice(),
};
const rootOk =
  runTrap === null &&
  rootResult.eax === expectedRoot &&
  rootResult.espAfter === ((entryEsp + 4) >>> 0) &&
  rootResult.retSentinel === sentinel &&
  rootResult.argSlot === rootArg &&
  rootResult.b_global === expectedGlobal &&
  rootResult.b_counter === 7 &&
  rootResult.b_ctor_ran === 1 &&
  hostCalls.length === 2 &&
  hostCalls[0] === (rootArg + 1) >>> 0 &&
  hostCalls[1] === rootArg &&
  extCalls.length === 1;

const pass =
  valid && exportsOk && importsOk && beforeCtorOk && ctorOk && hasOk && invokeOk && tlsOk && externOk && rootOk;
const report = {
  valid,
  pass,
  exports: exportDescs,
  imports: importDescs,
  exportsOk,
  importsOk,
  hostImportCount,
  tlsImportCount,
  extImportCount,
  beforeCtor,
  beforeCtorOk,
  ctor: ctorRun,
  ctorOk,
  has_addr: has,
  has_addr_ok: hasOk,
  invoke: { pureRes, pureEsp, addRes, addEsp, ok: invokeOk },
  tls: { pair: tlsPairMem, result: tlsRes, espAfter: tlsEsp, call: tlsCall, calls: tlsCalls, ok: tlsOk },
  extern_range: {
    noPtrResult: runExtNoPtr,
    result: runExtRes,
    expected: externExpected,
    espAfter: runExtEsp,
    calls: extCalls,
    ok: externOk,
  },
  root: rootResult,
  rootOk,
};
fs.writeFileSync(outPath, JSON.stringify(report));
console.log(JSON.stringify({ valid, pass, ctorOk, hasOk, invokeOk, tlsOk, externOk, rootOk }));