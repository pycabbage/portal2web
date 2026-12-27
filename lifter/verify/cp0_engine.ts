import fs from 'node:fs';
import { Worker } from 'node:worker_threads';
import { createSharedRuntimeLayout }
  from '../../app/src/runtime/shared-memory-layout.ts';
import { rj, wj } from './wasm_engine.ts';

const barrier = (ints, base, total) => {
  const gen = Atomics.load(ints, base + 1);
  if (Atomics.add(ints, base, 1) + 1 === total) {
    Atomics.store(ints, base, 0);
    Atomics.add(ints, base + 1, 1);
    Atomics.notify(ints, base + 1);
    return;
  }
  const deadline = Date.now() + 5000;
  while (Atomics.load(ints, base + 1) === gen) {
    if (Date.now() > deadline) throw new Error('barrier timeout');
    Atomics.wait(ints, base + 1, gen, 100);
  }
};
const loadModules = (map) => Object.fromEntries(
  Object.entries(map).map(([k, v]) => [k, {
    mod: new WebAssembly.Module(fs.readFileSync(v.wasm)), meta: v,
  }]));
function writeFrame(ints, frame, args) {
  const b = frame / 4;
  ints[b] = 0;
  args.forEach((v, i) => { ints[b + 1 + i] = v | 0; });
}
function runLifted(inst, ints, frame, args) {
  writeFrame(ints, frame, args);
  inst.exports.run(frame);
  return inst.exports.eax.value >>> 0;
}
function callCdecl(inst, ints, name, args, scratch, top) {
  inst.exports.__stack_pointer.value = top;
  writeFrame(ints, scratch, args);
  return inst.exports[name](scratch) | 0;
}
const tlsCanary = (ints, tp) => ints[(tp + 0x14) >>> 2] >>> 0;
function bindEnv(mod, base) {
  const env = {};
  for (const d of WebAssembly.Module.imports(mod)) {
    if (d.kind === 'memory') env[d.name] = base.memory;
    else if (d.kind === 'function') {
      env[d.name] = d.name in base ? base[d.name] : () => 0;
    }
  }
  return { env };
}

export function cp0Worker(d, post) {
  const memory = d.memory;
  const ints = new Int32Array(memory.buffer);
  const dv = new DataView(memory.buffer);
  const dtors = [];
  const runtime = new WebAssembly.Instance(
    new WebAssembly.Module(d.runtimeBytes), {
      env: {
        memory,
        p2w_clock_ns: () => BigInt(Date.now()) * 1000000n,
        p2w_call_x86: (addr, arg) => {
          dtors.push([addr >>> 0, arg >>> 0]);
          return 0;
        },
      },
    });
  const re = runtime.exports;
  const counts = { tls: 0, pthread_self: 0, width4: 0, width8: 0 };
  const env = {
    ...re, memory,
    __atomic_unaligned_rmw: (op, w, ...a) => {
      if (w === 4) counts.width4++;
      if (w === 8) counts.width8++;
      return re.__atomic_unaligned_rmw(op, w, ...a);
    },
    ___tls_get_addr: (esp) => {
      counts.tls++;
      return re.___tls_get_addr(esp);
    },
    pthread_self: (esp) => {
      counts.pthread_self++;
      return re.pthread_self(esp);
    },
  };
  const insts = {};
  for (const [name, path] of Object.entries(d.modulePaths)) {
    const mod = new WebAssembly.Module(fs.readFileSync(path));
    const inst = new WebAssembly.Instance(mod, bindEnv(mod, env));
    inst.exports.gs_base.value = d.info.tlsTp | 0;
    inst.exports.fs_base.value = d.info.tlsTp | 0;
    insts[name] = inst;
  }
  const scratch = d.scratchOffset;
  const stack = d.info.serviceStackTop;
  const finFrame = (d.info.stackTop - 256) & ~3;
  const frame = (d.info.stackTop - 4096) & ~3;
  const c = (name, args, f = scratch, top = stack) =>
    callCdecl(runtime, ints, name, args, f, top);
  const finish = () => {
    try { c('p2w_thread_finish', [0], finFrame); } catch {}
  };
  if (c('p2w_runtime_attach', [d.configPtr]) !== 0) {
    finish();
    post({ ok: false, error: 'attach failed' });
    return;
  }
  if (c('p2w_thread_begin', [d.info.slot]) !== 0) {
    finish();
    post({ ok: false, error: 'thread_begin failed' });
    return;
  }
  const res = { ok: true, slot: d.info.slot, tid: d.info.tid,
    tlsTp: d.info.tlsTp, counts };
  const L = (inst, ...args) => runLifted(inst, ints, frame, args);
  try {
    if (d.phase === 'core') {
      insts.read_magic.exports.__init_memory_once();
      res.magic = L(insts.read_magic);
      res.gs0 = L(insts.gs0);
      res.gs14 = L(insts.gs14);
      res.canary = tlsCanary(ints, d.info.tlsTp);
      const initialTls = L(insts.gd_get);
      const initialBss = L(insts.gd_get_bss, 0);
      barrier(ints, d.barrierWord0, 2);
      const val = (0x1000 + d.info.slot) >>> 0;
      L(insts.gd_set, val);
      L(insts.gd_set_bss, 0, (0x2000 + d.info.slot) >>> 0);
      barrier(ints, d.barrierWord0 + 2, 2);
      res.initialTls = initialTls;
      res.initialBss = initialBss;
      res.tlsGet = L(insts.gd_get);
      barrier(ints, d.barrierWord0 + 4, 2);
      res.currentId = L(insts.thread_get_id);
      res.inMain = L(insts.thread_in_main);
      const u4 = d.u4 >>> 0;
      let sumOld = 0;
      for (let i = 0; i < 500; i++) sumOld += L(insts.ua_add4, u4);
      res.sumOld = sumOld >>> 0;
      barrier(ints, d.barrierWord0 + 6, 2);
      res.u4Final = dv.getUint32(u4 + 1, true);
      const u8 = d.u8 >>> 0;
      const oldLo = 0x55667788, oldHi = 0x11223344;
      const newLo = 0x44332211, newHi = 0x88776655;
      const sig = d.barrierWord0 + 12;
      if (d.info.slot === 1) {
        res.cas8 = L(insts.ua_cmpxchg8b, u8, oldLo, oldHi, newLo, newHi);
        Atomics.store(ints, sig, 1);
        Atomics.notify(ints, sig);
      } else {
        const deadline = Date.now() + 5000;
        while (Atomics.load(ints, sig) === 0) {
          if (Date.now() > deadline) throw new Error('cas8 timeout');
          Atomics.wait(ints, sig, 0, 100);
        }
        res.cas8 = L(insts.ua_cmpxchg8b, u8, oldLo, oldHi, newLo, newHi);
      }
      barrier(ints, d.barrierWord0 + 10, 2);
      res.u8Final = dv.getBigUint64(u8, true).toString(16);
      const kval = (0x9000 + d.info.slot) >>> 0;
      res.keySet = L(insts.key_set, d.keyId, kval);
      res.keyVal = kval;
    } else {
      insts.gs_self.exports.__init_memory_once();
      res.miResult = L(insts.gs_self);
      res.magic = L(insts.read_magic);
      res.gs0 = L(insts.gs0);
      res.gs14 = L(insts.gs14);
      res.canary = tlsCanary(ints, d.info.tlsTp);
      const initialTls = L(insts.gd_get);
      barrier(ints, d.barrierWord0, 2);
      L(insts.gd_set, (0x6000 + d.info.slot) >>> 0);
      barrier(ints, d.barrierWord0 + 2, 2);
      res.initialTls = initialTls;
      res.tlsGet = L(insts.gd_get);
    }
    res.finish = c('p2w_thread_finish', [0], finFrame);
    res.destructorCalls = dtors;
    if (d.phase === 'core') {
      res.destructorOk = dtors.length === 1 && dtors[0][0] === 0x1234 &&
        dtors[0][1] === ((0x9000 + d.info.slot) >>> 0);
    }
    post(res);
  } catch (e) {
    res.ok = false;
    res.error = String(e && e.stack ? e.stack : e);
    finish();
    post(res);
  }
}

export async function cp0Main(args) {
const [cfgPath, outPath] = args;
const cfg = rj(cfgPath);
const runtimeBytes = new Uint8Array(fs.readFileSync(cfg.runtime_wasm));
const runtimeModule = new WebAssembly.Module(runtimeBytes);
const modulesA = loadModules(cfg.fx.modules);
const modulesTier = loadModules(cfg.tier.modules);
const modulesMi = loadModules(cfg.mimalloc.modules);
const clock = () => BigInt(Date.now()) * 1000000n;

async function runPhase(phase, mods, opts) {
  const layout = createSharedRuntimeLayout({
    poolSize: 2, maxThreads: 4, stackSize: 256 * 1024,
    serviceStackSize: 64 * 1024, userAreaSize: 64 * 1024,
    tlsModules: [{ ...opts.tls,
      tdata: Uint8Array.from(opts.tls.tdata) }],
  });
  const ints = layout.ints, dv = new DataView(layout.buffer);
  const runtime = new WebAssembly.Instance(runtimeModule, {
    env: { memory: layout.memory, p2w_clock_ns: clock,
      p2w_call_x86: () => 0 },
  });
  const re = runtime.exports;
  const envMain = { ...re, memory: layout.memory };
  const mainInsts = {};
  for (const [name, m] of Object.entries(mods)) {
    if (!opts.mainNeeds.includes(name)) continue;
    mainInsts[name] = new WebAssembly.Instance(m.mod,
      bindEnv(m.mod, envMain));
  }
  const initOnce = (names) => names.forEach((n) =>
    mainInsts[n]?.exports.__init_memory_once());
  if (opts.tier) {
    initOnce(['declare_main', 'thread_in_main', 'thread_get_id']);
  }
  if (opts.mimalloc) initOnce(['gs_self']);
  initOnce(['read_magic']);
  const mainStack = layout.slotStacks[0];
  const cc = (name, args, f, top) =>
    callCdecl(runtime, ints, name, args, f, top);
  const initRc = cc('p2w_runtime_init', [layout.configPtr],
    layout.mainScratchOffset, mainStack.serviceStackTop);
  if (initRc !== 0) throw new Error('runtime init ' + initRc);
  const mainFrame = (mainStack.stackTop - 4096) & ~3;
  const out = { pass: false };
  const mL = (inst, ...args) => runLifted(inst, ints, mainFrame, args);
  if (opts.tier) {
    out.magic = mL(mainInsts.read_magic);
    out.mainTid = ints[layout.descBase / 4] >>> 0;
    const mainTp = ints[layout.descBase / 4 + 68 / 4] >>> 0;
    out.mainTp = mainTp;
    out.mainCanary = tlsCanary(ints, mainTp);
    mL(mainInsts.declare_main);
    out.mainInMain = mL(mainInsts.thread_in_main);
    out.mainGetId = mL(mainInsts.thread_get_id);
    const keyPtr = (layout.userBase + 0x200) >>> 0;
    ints[keyPtr >>> 2] = 0;
    out.keyCreate = mL(mainInsts.key_create, keyPtr);
    out.keyId = ints[keyPtr >>> 2] >>> 0;
  } else {
    out.magic = mL(mainInsts.read_magic);
    out.mainTid = ints[layout.descBase / 4] >>> 0;
    out.mainCanary = 1;
  }
  const tptr = (layout.userBase + 0x280) >>> 0;
  for (let i = 0; i < 2; i++) {
    const rc = cc('pthread_create', [tptr + i * 4, 0, 0x40 + i, i],
      mainFrame, mainStack.serviceStackTop);
    if (rc !== 0) throw new Error('pthread_create ' + rc);
  }
  const infos = [1, 2].map((slot) => {
    const base = layout.descBase / 4 + slot * 32;
    return {
      slot, tid: ints[base] >>> 0, state: ints[base + 1] >>> 0,
      stackTop: ints[base + 6] >>> 0, tlsTp: ints[base + 17] >>> 0,
      serviceStackTop: ints[base + 16] >>> 0,
    };
  });
  if (!infos.every((i) => i.tid && i.tlsTp && i.stackTop)) {
    throw new Error('desc init failed');
  }
  const u4 = (layout.userBase + 0x10) >>> 0;
  const u8 = (layout.userBase + 0x101) >>> 0;
  const bw = (layout.userBase + 0x300) >>> 2;
  for (let i = 0; i < 16; i++) ints[bw + i] = 0;
  dv.setUint32(u4, 0, true);
  dv.setUint8(u4 + 4, 0);
  dv.setBigUint64(u8, 0x1122334455667788n, true);
  if (opts.mimalloc) ints[0x31630 >>> 2] = infos[0].tlsTp;
  const workers = infos.map((info, i) => new Promise(
    (resolve, reject) => {
      const w = new Worker(new URL('./cp0_cp1_smoke.mjs', import.meta.url), {
        workerData: {
          phase, memory: layout.memory, runtimeBytes, info,
          modulePaths: Object.fromEntries(Object.entries(mods)
            .map(([k, m]) => [k, m.meta.wasm])),
          configPtr: layout.configPtr,
          scratchOffset: layout.workerScratchOffsets[i] ??
            layout.mainScratchOffset,
          barrierWord0: bw, u4, u8, keyId: out.keyId ?? 0,
        },
      });
      w.once('message', resolve);
      w.once('error', reject);
    }));
  const results = await Promise.all(workers);
  const checks = {};
  const all = (f) => results.every(f);
  checks.workersOk = all((r) => r.ok);
  checks.magic = all((r) => r.magic === 0x51a7c0de) &&
    out.magic === 0x51a7c0de;
  if (opts.tier) {
    checks.mainInMain = out.mainInMain === 1;
    checks.mainGetId = out.mainGetId === 1;
    checks.threadInMainFalse = all((r) => r.inMain === 0);
    checks.threadGetId = all((r, i) => r.currentId === infos[i].tid);
    checks.pthreadSelfUsed = all((r) => r.counts.pthread_self > 0);
    checks.keyCreated = out.keyCreate === 0 && out.keyId < 64;
  }
  checks.tlsSelf = all((r, i) => r.gs0 === infos[i].tlsTp &&
    r.gs0 === r.tlsTp);
  checks.canary = all((r) => r.gs14 !== 0 && r.gs14 === r.canary) &&
    results[0].canary !== results[1].canary && out.mainCanary !== 0;
  checks.tlsDistinct = results[0].tlsTp !== results[1].tlsTp &&
    all((r) => r.tlsTp !== 0);
  checks.tlsInitial = all((r) => r.initialTls === 0x21300 &&
    (r.initialBss === undefined || r.initialBss === 0));
  checks.tlsIsolation = all((r) => r.tlsGet ===
    (opts.tier ? 0x1000 + r.slot : 0x6000 + r.slot));
  checks.tlsImportUsed = all((r) => r.counts.tls > 0);
  const retvalPtr = (layout.userBase + 0x290) >>> 0;
  const joins = infos.map((info) => cc('pthread_join',
    [info.tid, retvalPtr], mainFrame, mainStack.serviceStackTop));
  if (opts.tier) {
    checks.unaligned4Final = all((r) => r.u4Final === 1000);
    checks.unaligned4Sum =
      ((results[0].sumOld >>> 0) + (results[1].sumOld >>> 0)) %
      0x100000000 === 499500;
    checks.unalignedHelperUsed = all((r) => r.counts.width4 > 0 &&
      r.counts.width8 > 0);
    checks.unaligned8Final =
      all((r) => r.u8Final === '8877665544332211');
    checks.unaligned8Cas = results[0].cas8 === 1 &&
      results[1].cas8 === 0;
    checks.keyDtor = all((r) => r.keySet === 0 &&
      r.destructorOk === true);
    checks.finish = all((r) => r.finish === 0);
    checks.join = joins.every((rc) => rc === 0) &&
      ints[retvalPtr >>> 2] === 0;
    checks.initFlag = (ints[0x3d0000 >>> 2] >>> 0) === 2;
  } else {
    checks.mimallocGsSelf = (results[0].miResult & 0xff) === 1 &&
      (results[1].miResult & 0xff) === 0;
    checks.finish = all((r) => r.finish === 0);
    checks.initFlag = (ints[0x3e0000 >>> 2] >>> 0) === 2;
    checks.join = joins.every((rc) => rc === 0);
  }
  out.pass = Object.values(checks).every(Boolean);
  out.checks = checks;
  out.results = results;
  out.infos = infos;
  return out;
}
const report = { pass: false, phases: {} };
try {
  report.phases.core = await runPhase('core',
    { ...modulesA, ...modulesTier }, {
      tls: cfg.fx.tls,
      mainNeeds: ['read_magic', 'declare_main', 'thread_in_main',
        'thread_get_id', 'key_create'],
      tier: true,
    });
  report.phases.mimalloc = await runPhase('mimalloc',
    { ...modulesA, ...modulesMi }, {
      tls: cfg.fx.tls, mainNeeds: ['read_magic', 'gs_self'],
      mimalloc: true,
    });
  report.pass = report.phases.core.pass &&
    report.phases.mimalloc.pass;
} catch (e) {
  report.error = String(e && e.stack ? e.stack : e);
}
wj(outPath, report);
console.log(JSON.stringify({ pass: report.pass, phases:
  Object.fromEntries(Object.entries(report.phases).map(([k, v]) =>
    [k, { pass: v.pass, checks: v.checks }])) }, null, 2));
if (!report.pass) process.exit(1);
}
