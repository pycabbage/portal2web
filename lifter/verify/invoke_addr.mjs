import { bootWasm, rj, trapOf, u32, wj, writeFrame }
  from './wasm_engine.ts';
const [wasmPath, cfgPath, outPath] = process.argv.slice(2);
const cfg = rj(cfgPath);
const pages = cfg.memoryPages || 256;
let host = null, re = null, res = 0, calls = 0, recs = 0;
const ctx = bootWasm(wasmPath, { pages, max: pages }, (name) => (esp) => {
  const dv = ctx.dv, ex = ctx.ex, u = esp >>> 0;
  const retBefore = u32(dv, u), arg = u32(dv, u + 4);
  host = { name, esp: u, retBefore, arg };
  calls++;
  if (name !== 'call_host') return (arg + 1) | 0;
  const r = ex.p2w_invoke(cfg.stack_calc | 0, cfg.reentrant_arg | 0);
  const espAfter = ex.esp.value >>> 0;
  re = {
    arg, result: r >>> 0, retIntact: retBefore === u32(dv, u),
    argIntact: arg === u32(dv, u + 4), espAtEntry: u,
    espAfter, espRestored: espAfter === u,
  };
  recs++;
  res = r;
  return r | 0;
});
const { ex, dv, exports: exps, valid } = ctx;
const entryEsp = cfg.entry_esp >>> 0;
const rootArg = cfg.root_arg >>> 0;
const sentinel = cfg.ret_sentinel >>> 0;
const setEsp = (v) => { ex.esp.value = v | 0; };
const espVal = () => ex.esp.value >>> 0;
const frame = () => [u32(dv, entryEsp - 8), u32(dv, entryEsp - 4)];
const reset = () => { host = re = null; res = calls = recs = 0; };
const reOk = (r, entry) => !!r && r.retIntact && r.argIntact &&
  r.espRestored && (entry === undefined || r.espAtEntry === entry);

const exOk = ['p2w_has_addr', 'p2w_invoke', 'run'].every((n) =>
  exps.some((d) => d.name === n && d.kind === 'function') &&
  typeof ex[n] === 'function') &&
  ex.p2w_has_addr.length === 2 && ex.p2w_invoke.length === 2;
const has1 = [cfg.add_arg, cfg.stack_calc, cfg.helper_add, cfg.root,
  cfg.import_stub, cfg.import_stub_unbased];
const hasOk = has1.every((a) => ex.p2w_has_addr(a | 0) === 1) &&
  ex.p2w_has_addr(cfg.add_arg_unbased | 0) === 0 &&
  ex.p2w_has_addr(cfg.unknown_addr | 0) === 0;
const addCases = [[0x100, 0x1334], [0, 0x1234],
  [0xffffff00, 0x1134]];
const addCalls = [];
let addOk = true;
writeFrame(dv, entryEsp, sentinel, [rootArg]);
for (const [arg, expected] of addCases) {
  setEsp(entryEsp);
  const r = ex.p2w_invoke(cfg.add_arg | 0, arg | 0);
  const espAfter = espVal(), fr = frame();
  const ok = (r >>> 0) === expected && espAfter === entryEsp &&
    fr[0] === 0 && fr[1] === (arg >>> 0) &&
    u32(dv, entryEsp) === sentinel;
  addOk &&= ok;
  addCalls.push({ arg, result: r >>> 0, ok });
}
setEsp(entryEsp);
const unknownRes = ex.p2w_invoke(cfg.unknown_addr | 0, 0x1234);
const unknownEsp = espVal();
const unknownOk = unknownRes === -99 && unknownEsp === entryEsp &&
  u32(dv, entryEsp) === sentinel;
setEsp(0);
const zeroRes = ex.p2w_invoke(cfg.add_arg | 0, 0x100);
const zeroEsp = espVal();
const zeroOk = zeroRes === -99 && zeroEsp === 0;
setEsp(entryEsp);
const stackRes = ex.p2w_invoke(cfg.stack_calc | 0, cfg.reentrant_arg | 0);
const stackEsp = espVal();
const stackExpected = (cfg.reentrant_arg + 3 + 0x10 + 5) >>> 0;
const stackOk = (stackRes >>> 0) === stackExpected &&
  stackEsp === entryEsp && u32(dv, entryEsp) === sentinel;

reset();
setEsp(entryEsp);
const stubRes = ex.p2w_invoke(cfg.import_stub | 0, cfg.stub_arg_based | 0);
const stubEsp = espVal(), stubFrame = frame();
const stubCall = host, stubRe = re;
const stubOk = (stubRes >>> 0) === 0x6d && stubEsp === entryEsp &&
  stubFrame[0] === 0 && stubFrame[1] === (cfg.stub_arg_based >>> 0) &&
  !!stubCall && stubCall.name === 'call_host' &&
  stubCall.arg === (cfg.stub_arg_based >>> 0) &&
  !!stubRe && stubRe.result === 0x6d && reOk(stubRe, entryEsp - 8);

reset();
setEsp(entryEsp);
const unbasedRes = ex.p2w_invoke(cfg.import_stub_unbased | 0,
  cfg.stub_arg_unbased | 0);
const unbasedEsp = espVal(), unbasedCall = host, unbasedRe = re;
const unbasedOk = (unbasedRes >>> 0) === 0x6d &&
  unbasedEsp === entryEsp && !!unbasedCall &&
  unbasedCall.arg === (cfg.stub_arg_unbased >>> 0) &&
  !!unbasedRe && unbasedRe.result === 0x6d && reOk(unbasedRe);

reset();
writeFrame(dv, entryEsp, sentinel, [rootArg]);
dv.setUint32(cfg.g_root_result >>> 0, 0, true);
const rootTrap = trapOf(() => ex.run(entryEsp | 0));
const rootEax = ex.eax.value >>> 0, rootEsp = espVal();
const rootMem = u32(dv, cfg.g_root_result);
const rootCall = host, rootRe = re;
const rootExpected = (0x6d + rootArg) >>> 0;
const rootOk = rootTrap === null && calls === 1 && recs === 1 &&
  !!rootCall && rootCall.name === 'call_host' &&
  rootCall.arg === (cfg.host_arg >>> 0) &&
  !!rootRe && rootRe.arg === (cfg.host_arg >>> 0) &&
  rootRe.result === 0x6d && reOk(rootRe) &&
  rootEax === rootExpected && rootMem === rootExpected &&
  rootEsp === ((entryEsp + 4) >>> 0) &&
  u32(dv, entryEsp) === sentinel &&
  u32(dv, entryEsp + 4) === rootArg;
const pass = valid && exOk && hasOk && addOk && unknownOk &&
  zeroOk && stackOk && stubOk && unbasedOk && rootOk;
const report = { valid, pass, exportsOkay: exOk, has_addr_ok: hasOk,
  add_calls: addCalls, add_ok: addOk, unknown_ok: unknownOk,
  zero_esp_ok: zeroOk, stack_ok: stackOk, import_stub_ok: stubOk,
  import_stub_unbased_ok: unbasedOk, reentrant_root_ok: rootOk };
wj(outPath, report);
console.log(JSON.stringify({ valid, pass, has_addr_ok: hasOk,
  add_ok: addOk, reentrant_ok: rootOk }));
