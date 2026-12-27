import fs from 'node:fs';

const [wasmPath, cfgPath, outPath] = process.argv.slice(2);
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
let ex = null;
let memory = null;
const env = {};
const hostCalls = [];
const reentrant = [];
for (const d of importDescs) {
  if (d.kind === 'memory') {
    const pages = cfg.memoryPages || 256;
    memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    env[d.name] = memory;
  } else if (d.kind === 'function') {
    env[d.name] = (esp) => {
      const dv = new DataView(memory.buffer);
      const u = esp >>> 0;
      const retBefore = dv.getUint32(u, true) >>> 0;
      const arg = dv.getUint32((u + 4) >>> 0, true) >>> 0;
      const rec = { name: d.name, esp: u, retBefore, arg };
      hostCalls.push(rec);
      if (d.name !== 'call_host') return (arg + 1) | 0;
      const r = ex.p2w_invoke(cfg.stack_calc | 0, cfg.reentrant_arg | 0);
      const retAfter = dv.getUint32(u, true) >>> 0;
      const argAfter = dv.getUint32((u + 4) >>> 0, true) >>> 0;
      const espAfter = ex.esp.value >>> 0;
      reentrant.push({
        arg,
        result: r >>> 0,
        retIntact: retBefore === retAfter,
        argIntact: arg === argAfter,
        espAtEntry: u,
        espAfter,
        espRestored: espAfter === u,
      });
      return r | 0;
    };
  }
}
const inst = new WebAssembly.Instance(mod, { env });
ex = inst.exports;
if (!memory) memory = ex.memory;
const dv = new DataView(memory.buffer);
const entryEsp = cfg.entry_esp >>> 0;
const retSentinel = cfg.ret_sentinel >>> 0;
const rootArg = cfg.root_arg >>> 0;
const unknownAddr = cfg.unknown_addr >>> 0;
const setEsp = (v) => { ex.esp.value = v | 0; };
const espVal = () => ex.esp.value >>> 0;
const u32 = (a) => dv.getUint32(a >>> 0, true) >>> 0;
const i32 = (v) => v | 0;

const exportsOk =
  exportDescs.some((d) => d.name === 'p2w_has_addr' && d.kind === 'function') &&
  exportDescs.some((d) => d.name === 'p2w_invoke' && d.kind === 'function') &&
  exportDescs.some((d) => d.name === 'run' && d.kind === 'function') &&
  typeof ex.p2w_has_addr === 'function' &&
  typeof ex.p2w_invoke === 'function' &&
  ex.p2w_has_addr.length === 2 &&
  ex.p2w_invoke.length === 2;

const has = {
  add_arg: ex.p2w_has_addr(cfg.add_arg | 0),
  stack_calc: ex.p2w_has_addr(cfg.stack_calc | 0),
  helper_add: ex.p2w_has_addr(cfg.helper_add | 0),
  root: ex.p2w_has_addr(cfg.root | 0),
  import_stub_based: ex.p2w_has_addr(cfg.import_stub | 0),
  import_stub_unbased: ex.p2w_has_addr(cfg.import_stub_unbased | 0),
  unbased_internal: ex.p2w_has_addr(cfg.add_arg_unbased | 0),
  unknown: ex.p2w_has_addr(unknownAddr | 0),
};
const hasOk =
  has.add_arg === 1 &&
  has.stack_calc === 1 &&
  has.helper_add === 1 &&
  has.root === 1 &&
  has.import_stub_based === 1 &&
  has.import_stub_unbased === 1 &&
  has.unbased_internal === 0 &&
  has.unknown === 0;

// Fresh-stack invokes: repeated calls with different args, x86 esp restored.
dv.setUint32(entryEsp, retSentinel, true);
dv.setUint32((entryEsp + 4) >>> 0, rootArg, true);
const addCases = [
  { arg: 0x100, expected: 0x1334 },
  { arg: 0x0, expected: 0x1234 },
  { arg: 0xffffff00, expected: 0x1134 },
];
const addResults = [];
let addOk = true;
for (const c of addCases) {
  setEsp(entryEsp);
  const res = ex.p2w_invoke(cfg.add_arg | 0, c.arg | 0);
  const espAfter = espVal();
  const frame = [u32(entryEsp - 8), u32(entryEsp - 4)];
  const ok =
    (res >>> 0) === c.expected &&
    espAfter === entryEsp &&
    frame[0] === 0 &&
    frame[1] === (c.arg >>> 0) &&
    u32(entryEsp) === retSentinel;
  addOk = addOk && ok;
  addResults.push({ arg: c.arg, result: res >>> 0, expected: c.expected, espAfter, frame, ok });
}

setEsp(entryEsp);
const unknownRes = ex.p2w_invoke(unknownAddr | 0, 0x1234);
const unknownEsp = espVal();
const unknownOk =
  unknownRes === -99 &&
  unknownEsp === entryEsp &&
  u32(entryEsp) === retSentinel;

setEsp(0);
const zeroEspRes = ex.p2w_invoke(cfg.add_arg | 0, 0x100);
const zeroEspAfter = espVal();
const zeroEspOk = zeroEspRes === -99 && zeroEspAfter === 0;

// Stack locals + internal call through p2w_invoke.
setEsp(entryEsp);
const stackRes = ex.p2w_invoke(cfg.stack_calc | 0, cfg.reentrant_arg | 0);
const stackEsp = espVal();
const stackOk =
  (stackRes >>> 0) === ((cfg.reentrant_arg + 3 + 0x10 + 5) >>> 0) &&
  stackEsp === entryEsp &&
  u32(entryEsp) === retSentinel;

// ELF import stub dispatch (based and unbased addresses) with reentrant host call.
hostCalls.length = 0;
reentrant.length = 0;
setEsp(entryEsp);
const stubRes = ex.p2w_invoke(cfg.import_stub | 0, cfg.stub_arg_based | 0);
const stubEsp = espVal();
const stubFrame = [u32(entryEsp - 8), u32(entryEsp - 4)];
const stubCall = hostCalls[0] || null;
const stubReentrant = reentrant[0] || null;
const stubOk =
  (stubRes >>> 0) === 0x6d &&
  stubEsp === entryEsp &&
  stubFrame[0] === 0 &&
  stubFrame[1] === (cfg.stub_arg_based >>> 0) &&
  !!stubCall &&
  stubCall.name === 'call_host' &&
  stubCall.arg === (cfg.stub_arg_based >>> 0) &&
  !!stubReentrant &&
  stubReentrant.result === 0x6d &&
  stubReentrant.retIntact &&
  stubReentrant.argIntact &&
  stubReentrant.espRestored &&
  stubReentrant.espAtEntry === (entryEsp - 8 >>> 0);

hostCalls.length = 0;
reentrant.length = 0;
setEsp(entryEsp);
const unbasedRes = ex.p2w_invoke(cfg.import_stub_unbased | 0, cfg.stub_arg_unbased | 0);
const unbasedEsp = espVal();
const unbasedCall = hostCalls[0] || null;
const unbasedReentrant = reentrant[0] || null;
const unbasedStubOk =
  (unbasedRes >>> 0) === 0x6d &&
  unbasedEsp === entryEsp &&
  !!unbasedCall &&
  unbasedCall.arg === (cfg.stub_arg_unbased >>> 0) &&
  !!unbasedReentrant &&
  unbasedReentrant.retIntact &&
  unbasedReentrant.argIntact &&
  unbasedReentrant.espRestored;

// Reentrant invoke from root -> call_host(0x40), while call_host calls planted stack_calc.
hostCalls.length = 0;
reentrant.length = 0;
dv.setUint32(entryEsp, retSentinel, true);
dv.setUint32((entryEsp + 4) >>> 0, rootArg, true);
dv.setUint32(cfg.g_root_result >>> 0, 0, true);
let runTrap = null;
try {
  ex.run(entryEsp | 0);
} catch (e) {
  runTrap = String(e && e.message ? e.message : e);
}
const rootEax = ex.eax.value >>> 0;
const rootEsp = espVal();
const rootMem = u32(cfg.g_root_result);
const rootCall = hostCalls[0] || null;
const rootReentrant = reentrant[0] || null;
const rootExpected = (0x6d + rootArg) >>> 0;
const reentrantOk =
  runTrap === null &&
  hostCalls.length === 1 &&
  !!rootCall &&
  rootCall.name === 'call_host' &&
  rootCall.arg === (cfg.host_arg >>> 0) &&
  reentrant.length === 1 &&
  !!rootReentrant &&
  rootReentrant.arg === (cfg.host_arg >>> 0) &&
  rootReentrant.result === 0x6d &&
  rootReentrant.retIntact &&
  rootReentrant.argIntact &&
  rootReentrant.espRestored &&
  rootEax === rootExpected &&
  rootMem === rootExpected &&
  rootEsp === ((entryEsp + 4) >>> 0) &&
  u32(entryEsp) === retSentinel &&
  u32(entryEsp + 4) === rootArg;

const pass =
  valid &&
  exportsOk &&
  hasOk &&
  addOk &&
  unknownOk &&
  zeroEspOk &&
  stackOk &&
  stubOk &&
  unbasedStubOk &&
  reentrantOk;

const report = {
  valid,
  pass,
  exports: exportDescs,
  imports: importDescs,
  exportsOkay: exportsOk,
  has_addr: has,
  has_addr_ok: hasOk,
  add_calls: addResults,
  add_ok: addOk,
  unknown: { addr: unknownAddr, result: unknownRes, espAfter: unknownEsp, ok: unknownOk },
  zero_esp: { result: zeroEspRes, espAfter: zeroEspAfter, ok: zeroEspOk },
  stack_calc: {
    result: stackRes >>> 0,
    espAfter: stackEsp,
    expected: ((cfg.reentrant_arg + 3 + 0x10 + 5) >>> 0),
    ok: stackOk,
  },
  import_stub: {
    result: stubRes >>> 0,
    espAfter: stubEsp,
    frame: stubFrame,
    call: stubCall,
    reentrant: stubReentrant,
    ok: stubOk,
  },
  import_stub_unbased: {
    result: unbasedRes >>> 0,
    espAfter: unbasedEsp,
    call: unbasedCall,
    reentrant: unbasedReentrant,
    ok: unbasedStubOk,
  },
  reentrant_root: {
    trap: runTrap,
    eax: rootEax,
    expected_eax: rootExpected,
    espAfter: rootEsp,
    result_mem: rootMem,
    call: rootCall,
    reentrant: rootReentrant,
    ok: reentrantOk,
  },
};
fs.writeFileSync(outPath, JSON.stringify(report));
console.log(JSON.stringify({ valid, pass, has_addr_ok: hasOk, add_ok: addOk, reentrant_ok: reentrantOk }));
