import fs from 'node:fs';
import { bootWasm, rj, trapOf, u32, wj } from './wasm_engine.ts';

const [wasmPath, metaPath, imgPath, cfgPath, outPath] =
  process.argv.slice(2);
const meta = rj(metaPath), cfg = rj(cfgPath);
const sym = (n) => parseInt(meta.symbols?.[n] ?? '0', 16) >>> 0;
const pages = cfg.memoryPages || 1024;
const hostCalls = [], extCalls = [], tlsCalls = [];
const ctx = bootWasm(wasmPath, { pages, max: pages, shared: false },
  (name) => {
    if (name === 'host_add') return (esp) => {
      const arg = u32(ctx.dv, esp + 4);
      hostCalls.push(arg);
      return (arg + cfg.host_add_bias) | 0;
    };
    if (name === '___tls_get_addr' || name === '__tls_get_addr') {
      return (esp) => {
        const idxPtr = u32(ctx.dv, esp + 4);
        const rec = { esp: esp >>> 0, idxPtr,
          modId: u32(ctx.dv, idxPtr), off: u32(ctx.dv, idxPtr + 4) };
        tlsCalls.push(rec);
        return cfg.tls_ptr | 0;
      };
    }
    if (name === '__p2w_external_call') return (esp) => {
      const u = esp >>> 0;
      const rec = { esp: u, ret: u32(ctx.dv, u),
        target: u32(ctx.dv, u + 4), arg0: u32(ctx.dv, u + 8) };
      extCalls.push(rec);
      return (rec.target + rec.arg0 + cfg.extern_bias) | 0;
    };
    return () => 0;
  });
const { ex, dv, imports, exports: exps, valid } = ctx;
const img = fs.readFileSync(imgPath);
new Uint8Array(ctx.memory.buffer, meta.memory_image_offset >>> 0,
  img.length).set(img);
const espVal = () => ex.esp.value >>> 0;
const setEsp = (v) => { ex.esp.value = v | 0; };
const sentinel = cfg.ret_sentinel >>> 0;
const entryEsp = cfg.entry_esp >>> 0;
const rootArg = cfg.root_arg >>> 0;
const exMap = new Map(exps.map((d) => [d.name, d.kind]));
const exOk = ['run', 'p2w_has_addr', 'p2w_invoke', '__wasm_call_ctors']
  .every((n) => exMap.get(n) === 'function') &&
  ex.__wasm_call_ctors?.length === 0 &&
  ex.p2w_has_addr.length === 2 && ex.p2w_invoke.length === 2;
const names = imports.filter((d) => d.kind === 'function')
  .map((d) => d.name);
const count = (f) => names.filter(f).length;
const forbidden = ['b_add', 'b_global', 'b_counter', 'b_vtable', 'b_tls',
  'b_mul', 'b_pure', 'c_bonus'];
const importsOk = count((n) => n === 'host_add') === 1 &&
  count((n) => n === '___tls_get_addr' ||
    n === '__tls_get_addr') === 1 &&
  count((n) => n === '__p2w_external_call') === 1 &&
  !forbidden.some((n) => names.includes(n));
const a = { run: sym('run'), run_ext: sym('run_ext'),
  tls_probe: sym('tls_probe'), a_ext_fn: sym('a_ext_fn'),
  b_add: sym('b_add'), b_pure: sym('b_pure'), b_global: sym('b_global'),
  b_counter: sym('b_counter'), b_ctor_ran: sym('b_ctor_ran'),
  c_bonus: sym('c_bonus') };
const beforeOk = u32(dv, a.b_ctor_ran) === 0 &&
  u32(dv, a.b_counter) === 0 && u32(dv, a.b_global) === 0x100;
dv.setUint32(entryEsp, sentinel, true);
setEsp(entryEsp);
ex.eax.value = 0x1234;
const ctorTrap = trapOf(() => ex.__wasm_call_ctors());
const ctorOk = ctorTrap === null && espVal() === entryEsp &&
  (ex.eax.value >>> 0) === 0x1234 &&
  u32(dv, a.b_ctor_ran) === 1 && u32(dv, a.b_counter) === 7 &&
  u32(dv, entryEsp) === sentinel;
const hasOk = [a.b_add, a.b_pure, a.c_bonus, a.run, a.run_ext,
  a.tls_probe].every((x) => ex.p2w_has_addr(x | 0) === 1) &&
  ex.p2w_has_addr(0xdeadbeef | 0) === 0;
setEsp(entryEsp);
const pureRes = ex.p2w_invoke(a.b_pure | 0, 0x20) >>> 0;
const pureEsp = espVal();
setEsp(entryEsp);
const addRes = ex.p2w_invoke(a.b_add | 0, 5) >>> 0;
const addEsp = espVal();
const invokeOk = pureRes === 0x1020 && pureEsp === entryEsp &&
  addRes === 0x105 && addEsp === entryEsp;
const tlsPair = { indexAddr: cfg.tls_index_addr >>> 0,
  moduleId: u32(dv, cfg.tls_index_addr),
  offset: u32(dv, (cfg.tls_index_addr >>> 0) + 4) };
dv.setUint32(cfg.tls_ptr >>> 0, cfg.b_tls_value >>> 0, true);
setEsp(entryEsp);
const tlsRes = ex.p2w_invoke(a.tls_probe | 0, 0) >>> 0;
const tlsEsp = espVal(), tlsCall = tlsCalls[0] || null;
const tlsOk = tlsPair.moduleId === (cfg.expected_tls_mod >>> 0) &&
  tlsPair.offset === (cfg.expected_tls_off >>> 0) &&
  tlsRes === (cfg.b_tls_value >>> 0) && tlsEsp === entryEsp &&
  tlsCalls.length === 1 && !!tlsCall &&
  tlsCall.idxPtr === tlsPair.indexAddr &&
  tlsCall.modId === tlsPair.moduleId &&
  tlsCall.off === tlsPair.offset;
setEsp(entryEsp);
const noPtrRes = ex.p2w_invoke(a.run_ext | 0, 0x33) >>> 0;
const noPtrEsp = espVal();
const noPtrOk = noPtrRes === 0x33 && noPtrEsp === entryEsp &&
  extCalls.length === 0;
dv.setUint32(a.a_ext_fn, cfg.extern_target >>> 0, true);
setEsp(entryEsp);
const extRes = ex.p2w_invoke(a.run_ext | 0, cfg.extern_arg | 0) >>> 0;
const extEsp = espVal(), extCall = extCalls[0] || null;
const extExpected =
  (cfg.extern_target + cfg.extern_arg + cfg.extern_bias) >>> 0;
const extOk = noPtrOk && extCalls.length === 1 && !!extCall &&
  extCall.target === (cfg.extern_target >>> 0) &&
  extCall.arg0 === (cfg.extern_arg >>> 0) &&
  extRes === extExpected && extEsp === entryEsp &&
  u32(dv, a.a_ext_fn) === (cfg.extern_target >>> 0);
hostCalls.length = 0;
dv.setUint32(entryEsp, sentinel, true);
dv.setUint32((entryEsp + 4) >>> 0, rootArg, true);
setEsp(entryEsp);
const runTrap = trapOf(() => ex.run(entryEsp | 0));
const bias = cfg.host_add_bias >>> 0;
const expectedRoot = ((rootArg + 0x100) + ((rootArg + 1) * 3 + 1) +
  (rootArg + 2 + 0x1000) + ((rootArg + 1 + bias) >>> 0) +
  ((rootArg + 2 + 0x100) >>> 0) + 7 + ((rootArg + bias) >>> 0)) >>> 0;
const expectedGlobal = (0x100 + expectedRoot) >>> 0;
const root = { trap: runTrap, eax: ex.eax.value >>> 0,
  expected_eax: expectedRoot, espAfter: espVal(),
  expected_esp: (entryEsp + 4) >>> 0, retSentinel: u32(dv, entryEsp),
  argSlot: u32(dv, entryEsp + 4), b_global: u32(dv, a.b_global),
  expected_b_global: expectedGlobal, b_counter: u32(dv, a.b_counter),
  b_ctor_ran: u32(dv, a.b_ctor_ran), hostCalls: hostCalls.slice() };
const rootOk = runTrap === null && root.eax === expectedRoot &&
  root.espAfter === ((entryEsp + 4) >>> 0) &&
  root.retSentinel === sentinel && root.argSlot === rootArg &&
  root.b_global === expectedGlobal && root.b_counter === 7 &&
  root.b_ctor_ran === 1 && hostCalls.length === 2 &&
  hostCalls[0] === ((rootArg + 1) >>> 0) &&
  hostCalls[1] === rootArg && extCalls.length === 1;
const pass = valid && exOk && importsOk && beforeOk && ctorOk &&
  hasOk && invokeOk && tlsOk && extOk && rootOk;
const report = { valid, pass, ctorOk, has_addr_ok: hasOk,
  invoke: { ok: invokeOk }, tls: { ok: tlsOk },
  extern_range: { ok: extOk }, root, rootOk };
wj(outPath, report);
console.log(JSON.stringify({ valid, pass, ctorOk, hasOk, invokeOk,
  tlsOk, externOk: extOk, rootOk }));
