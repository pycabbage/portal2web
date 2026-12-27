import fs from 'node:fs';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createSharedRuntimeLayout } from '../../app/src/runtime/shared-memory-layout.ts';

const barrier = (ints, baseWord, total) => {
  const gen = Atomics.load(ints, baseWord + 1);
  const arrived = Atomics.add(ints, baseWord, 1) + 1;
  if (arrived === total) {
    Atomics.store(ints, baseWord, 0);
    Atomics.add(ints, baseWord + 1, 1);
    Atomics.notify(ints, baseWord + 1);
  } else {
    const deadline = Date.now() + 5000;
    while (Atomics.load(ints, baseWord + 1) === gen) {
      if (Date.now() > deadline) throw new Error('barrier timeout');
      Atomics.wait(ints, baseWord + 1, gen, 100);
    }
  }
};

function loadModules(map) {
  const out = {};
  for (const [name, info] of Object.entries(map)) {
    const bytes = fs.readFileSync(info.wasm);
    out[name] = { mod: new WebAssembly.Module(bytes), meta: info };
  }
  return out;
}

function writeFrame(ints, frame, args) {
  const base = frame / 4;
  ints[base] = 0;
  for (let i = 0; i < args.length; i++) ints[base + 1 + i] = args[i] | 0;
}

function runLifted(inst, ints, frame, args) {
  writeFrame(ints, frame, args);
  inst.exports.run(frame);
  return inst.exports.eax.value >>> 0;
}

function callCdecl(inst, ints, name, args, scratch, stackTop) {
  inst.exports.__stack_pointer.value = stackTop;
  writeFrame(ints, scratch, args);
  return inst.exports[name](scratch) | 0;
}

function tlsCanary(ints, tp) {
  return ints[(tp + 0x14) >>> 2] >>> 0;
}

function bindEnv(mod, base) {
  const env = {};
  for (const imp of WebAssembly.Module.imports(mod)) {
    if (imp.kind === 'memory') env[imp.name] = base.memory;
    else if (imp.kind === 'function') env[imp.name] = imp.name in base ? base[imp.name] : (() => 0);
  }
  return { env };
}

function workerMain() {
  const d = workerData;
  const memory = d.memory;
  const ints = new Int32Array(memory.buffer);
  const dv = new DataView(memory.buffer);
  const destructorCalls = [];
  const runtime = new WebAssembly.Instance(new WebAssembly.Module(d.runtimeBytes), {
    env: {
      memory,
      p2w_clock_ns: () => BigInt(Date.now()) * 1000000n,
      p2w_call_x86: (addr, arg) => {
        destructorCalls.push([addr >>> 0, arg >>> 0]);
        return 0;
      },
    },
  });
  const counts = { unaligned: 0, tls: 0, pthread_self: 0, width4: 0, width8: 0 };
  const re = runtime.exports;
  const env = {
    ...re,
    memory,
    __atomic_unaligned_rmw: (op, width, addr, srcLo, srcHi, expLo, expHi) => {
      counts.unaligned++;
      if (width === 4) counts.width4++;
      if (width === 8) counts.width8++;
      return re.__atomic_unaligned_rmw(op, width, addr, srcLo, srcHi, expLo, expHi);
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
    insts[name] = new WebAssembly.Instance(mod, bindEnv(mod, env));
    insts[name].exports.gs_base.value = d.info.tlsTp | 0;
    insts[name].exports.fs_base.value = d.info.tlsTp | 0;
  }
  const scratch = d.scratchOffset;
  const finFrame = (d.info.stackTop - 256) & ~3;
  const fail = (error) => {
    try { callCdecl(runtime, ints, 'p2w_thread_finish', [0], finFrame, d.info.serviceStackTop); } catch {}
    parentPort.postMessage({ ok: false, error });
  };
  if (callCdecl(runtime, ints, 'p2w_runtime_attach', [d.configPtr], scratch, d.info.serviceStackTop) !== 0) {
    fail('attach failed');
    return;
  }
  if (callCdecl(runtime, ints, 'p2w_thread_begin', [d.info.slot], scratch, d.info.serviceStackTop) !== 0) {
    fail('thread_begin failed');
    return;
  }
  const frame = (d.info.stackTop - 4096) & ~3;
  const res = { ok: true, slot: d.info.slot, tid: d.info.tid, tlsTp: d.info.tlsTp, counts };
  try {
    if (d.phase === 'core') {
      insts.read_magic.exports.__init_memory_once();
      res.magic = runLifted(insts.read_magic, ints, frame, []);
      res.gs0 = runLifted(insts.gs0, ints, frame, []);
      res.gs14 = runLifted(insts.gs14, ints, frame, []);
      res.canary = tlsCanary(ints, d.info.tlsTp);
      const initialTls = runLifted(insts.gd_get, ints, frame, []);
      const initialBss = runLifted(insts.gd_get_bss, ints, frame, [0]);
      barrier(ints, d.barrierWord0, 2);
      const val = (0x1000 + d.info.slot) >>> 0;
      const bval = (0x2000 + d.info.slot) >>> 0;
      runLifted(insts.gd_set, ints, frame, [val]);
      runLifted(insts.gd_set_bss, ints, frame, [0, bval]);
      barrier(ints, d.barrierWord0 + 2, 2);
      res.initialTls = initialTls;
      res.initialBss = initialBss;
      res.tlsGet = runLifted(insts.gd_get, ints, frame, []);
      res.tlsBss = runLifted(insts.gd_get_bss, ints, frame, [0]);
      barrier(ints, d.barrierWord0 + 4, 2);
      res.tlsGet2 = runLifted(insts.gd_get, ints, frame, []);
      res.currentId = runLifted(insts.thread_get_id, ints, frame, []);
      res.inMain = runLifted(insts.thread_in_main, ints, frame, []);
      const u4 = d.u4 >>> 0;
      let sumOld = 0;
      for (let i = 0; i < 500; i++) sumOld += runLifted(insts.ua_add4, ints, frame, [u4]);
      res.sumOld = sumOld >>> 0;
      barrier(ints, d.barrierWord0 + 6, 2);
      res.u4Final = dv.getUint32(u4 + 1, true);
      const u8 = d.u8 >>> 0;
      const oldLo = 0x55667788, oldHi = 0x11223344, newLo = 0x44332211, newHi = 0x88776655;
      const sig = d.barrierWord0 + 12;
      if (d.info.slot === 1) {
        res.cas8 = runLifted(insts.ua_cmpxchg8b, ints, frame, [u8, oldLo, oldHi, newLo, newHi]);
        Atomics.store(ints, sig, 1);
        Atomics.notify(ints, sig);
      } else {
        const deadline = Date.now() + 5000;
        while (Atomics.load(ints, sig) === 0) {
          if (Date.now() > deadline) throw new Error('cas8 signal timeout');
          Atomics.wait(ints, sig, 0, 100);
        }
        res.cas8 = runLifted(insts.ua_cmpxchg8b, ints, frame, [u8, oldLo, oldHi, newLo, newHi]);
      }
      barrier(ints, d.barrierWord0 + 10, 2);
      res.u8Final = dv.getBigUint64(u8, true).toString(16);
      const kval = (0x9000 + d.info.slot) >>> 0;
      res.keySet = runLifted(insts.key_set, ints, frame, [d.keyId, kval]);
      res.keyVal = kval;
    } else {
      insts.gs_self.exports.__init_memory_once();
      res.miResult = runLifted(insts.gs_self, ints, frame, []);
      res.magic = runLifted(insts.read_magic, ints, frame, []);
      res.gs0 = runLifted(insts.gs0, ints, frame, []);
      res.gs14 = runLifted(insts.gs14, ints, frame, []);
      res.canary = tlsCanary(ints, d.info.tlsTp);
      const initialTls = runLifted(insts.gd_get, ints, frame, []);
      barrier(ints, d.barrierWord0, 2);
      runLifted(insts.gd_set, ints, frame, [(0x6000 + d.info.slot) >>> 0]);
      barrier(ints, d.barrierWord0 + 2, 2);
      res.initialTls = initialTls;
      res.tlsGet = runLifted(insts.gd_get, ints, frame, []);
    }
    res.finish = callCdecl(runtime, ints, 'p2w_thread_finish', [0], finFrame, d.info.serviceStackTop);
    res.destructorCalls = destructorCalls;
    if (d.phase === 'core') {
      res.destructorOk = destructorCalls.length === 1 &&
        destructorCalls[0][0] === 0x1234 && destructorCalls[0][1] === ((0x9000 + d.info.slot) >>> 0);
    }
    parentPort.postMessage(res);
  } catch (e) {
    res.ok = false;
    res.error = String(e && e.stack ? e.stack : e);
    try { callCdecl(runtime, ints, 'p2w_thread_finish', [0], finFrame, d.info.serviceStackTop); } catch {}
    parentPort.postMessage(res);
  }
}

if (!isMainThread) {
  workerMain();
} else {
  const [cfgPath, outPath] = process.argv.slice(2);
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const runtimeBytes = new Uint8Array(fs.readFileSync(cfg.runtime_wasm));
  const runtimeModule = new WebAssembly.Module(runtimeBytes);
  const modulesA = loadModules(cfg.fx.modules);
  const modulesTier = loadModules(cfg.tier.modules);
  const modulesMi = loadModules(cfg.mimalloc.modules);
  const clock = () => BigInt(Date.now()) * 1000000n;

  async function runPhase(phase, mods, opts) {
    const layout = createSharedRuntimeLayout({
      poolSize: 2, maxThreads: 4, stackSize: 256 * 1024, serviceStackSize: 64 * 1024,
      tlsModules: [{ ...opts.tls, tdata: Uint8Array.from(opts.tls.tdata) }], userAreaSize: 64 * 1024,
    });
    const ints = layout.ints;
    const dv = new DataView(layout.buffer);
    const runtime = new WebAssembly.Instance(runtimeModule, {
      env: { memory: layout.memory, p2w_clock_ns: clock, p2w_call_x86: () => 0 },
    });
    const re = runtime.exports;
    const envMain = { ...re, memory: layout.memory };
    const mainInsts = {};
    for (const [name, m] of Object.entries(mods)) {
      if (opts.mainNeeds.includes(name)) mainInsts[name] = new WebAssembly.Instance(m.mod, bindEnv(m.mod, envMain));
    }
    if (opts.tier) {
      for (const name of ['declare_main', 'thread_in_main', 'thread_get_id']) {
        mainInsts[name]?.exports.__init_memory_once();
      }
    }
    if (opts.mimalloc) mainInsts.gs_self?.exports.__init_memory_once();
    mainInsts.read_magic?.exports.__init_memory_once();
    const mainStack = layout.slotStacks[0];
    const initRc = callCdecl(runtime, ints, 'p2w_runtime_init', [layout.configPtr],
      layout.mainScratchOffset, mainStack.serviceStackTop);
    if (initRc !== 0) throw new Error('runtime init ' + initRc);
    const mainFrame = (mainStack.stackTop - 4096) & ~3;
    const out = { pass: false };
    if (opts.tier) {
      out.magic = runLifted(mainInsts.read_magic, ints, mainFrame, []);
      out.mainTid = ints[layout.descBase / 4] >>> 0;
      const mainTp = ints[layout.descBase / 4 + 68 / 4] >>> 0;
      out.mainTp = mainTp;
      out.mainCanary = tlsCanary(ints, mainTp);
      runLifted(mainInsts.declare_main, ints, mainFrame, []);
      out.mainInMain = runLifted(mainInsts.thread_in_main, ints, mainFrame, []);
      out.mainGetId = runLifted(mainInsts.thread_get_id, ints, mainFrame, []);
      const keyPtr = (layout.userBase + 0x200) >>> 0;
      ints[keyPtr >>> 2] = 0;
      out.keyCreate = runLifted(mainInsts.key_create, ints, mainFrame, [keyPtr]);
      out.keyId = ints[keyPtr >>> 2] >>> 0;
    } else {
      out.magic = runLifted(mainInsts.read_magic, ints, mainFrame, []);
      out.mainTid = ints[layout.descBase / 4] >>> 0;
      out.mainCanary = 1;
    }
    const tptr = (layout.userBase + 0x280) >>> 0;
    for (let i = 0; i < 2; i++) {
      const rc = callCdecl(runtime, ints, 'pthread_create', [tptr + i * 4, 0, 0x40 + i, i],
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
    for (const info of infos) {
      if (!info.tid || !info.tlsTp || !info.stackTop) throw new Error('desc init failed');
    }
    const u4 = (layout.userBase + 0x10) >>> 0;
    const u8 = (layout.userBase + 0x101) >>> 0;
    const barrierWord0 = ((layout.userBase + 0x300) >>> 2);
    for (let i = 0; i < 16; i++) ints[barrierWord0 + i] = 0;
    dv.setUint32(u4, 0, true);
    dv.setUint8(u4 + 4, 0);
    dv.setBigUint64(u8, 0x1122334455667788n, true);
    if (opts.mimalloc) ints[0x31630 >>> 2] = infos[0].tlsTp;
    const workers = infos.map((info, i) => new Promise((resolve, reject) => {
      const w = new Worker(new URL(import.meta.url), {
        workerData: {
          phase, memory: layout.memory, runtimeBytes,
          modulePaths: Object.fromEntries(Object.entries(mods).map(([k, m]) => [k, m.meta.wasm])), info,
          configPtr: layout.configPtr, scratchOffset: layout.workerScratchOffsets[i] ?? layout.mainScratchOffset,
          barrierWord0, u4, u8, keyId: out.keyId ?? 0,
        },
      });
      w.once('message', resolve);
      w.once('error', reject);
    }));
    const results = await Promise.all(workers);
    const checks = {};
    checks.workersOk = results.every((r) => r.ok);
    checks.magic = results.every((r) => r.magic === 0x51a7c0de) && out.magic === 0x51a7c0de;
    if (opts.tier) {
      checks.mainInMain = out.mainInMain === 1;
      checks.mainGetId = out.mainGetId === 1;
      checks.threadInMainFalse = results.every((r) => r.inMain === 0);
      checks.threadGetId = results.every((r, i) => r.currentId === infos[i].tid);
      checks.pthreadSelfUsed = results.every((r) => r.counts.pthread_self > 0);
      checks.keyCreated = out.keyCreate === 0 && out.keyId < 64;
    }
    checks.tlsSelf = results.every((r, i) => r.gs0 === infos[i].tlsTp && r.gs0 === r.tlsTp);
    checks.canary = results.every((r) => r.gs14 !== 0 && r.gs14 === r.canary) &&
      results[0].canary !== results[1].canary && out.mainCanary !== 0;
    checks.tlsDistinct = results[0].tlsTp !== results[1].tlsTp && results.every((r) => r.tlsTp !== 0);
    checks.tlsInitial = results.every((r) => r.initialTls === 0x21300 &&
      (r.initialBss === undefined || r.initialBss === 0));
    checks.tlsIsolation = results.every((r) => r.tlsGet === (opts.tier ? 0x1000 + r.slot : 0x6000 + r.slot));
    checks.tlsImportUsed = results.every((r) => r.counts.tls > 0);
    if (opts.tier) {
      checks.unaligned4Final = results.every((r) => r.u4Final === 1000);
      checks.unaligned4Sum = ((results[0].sumOld >>> 0) + (results[1].sumOld >>> 0)) % 0x100000000 === 499500;
      checks.unalignedHelperUsed = results.every((r) => r.counts.width4 > 0 && r.counts.width8 > 0);
      checks.unaligned8Final = results.every((r) => r.u8Final === '8877665544332211');
      checks.unaligned8Cas = results[0].cas8 === 1 && results[1].cas8 === 0;
      checks.keyDtor = results.every((r) => r.keySet === 0 && r.destructorOk === true);
      checks.finish = results.every((r) => r.finish === 0);
      const retvalPtr = (layout.userBase + 0x290) >>> 0;
      const joins = infos.map((info) => callCdecl(runtime, ints, 'pthread_join',
        [info.tid, retvalPtr], mainFrame, mainStack.serviceStackTop));
      checks.join = joins.every((rc) => rc === 0) && ints[retvalPtr >>> 2] === 0;
      checks.initFlag = (ints[0x3d0000 >>> 2] >>> 0) === 2;
    } else {
      checks.mimallocGsSelf = (results[0].miResult & 0xff) === 1 && (results[1].miResult & 0xff) === 0;
      checks.finish = results.every((r) => r.finish === 0);
      checks.initFlag = (ints[0x3e0000 >>> 2] >>> 0) === 2;
      const retvalPtr = (layout.userBase + 0x290) >>> 0;
      const joins = infos.map((info) => callCdecl(runtime, ints, 'pthread_join',
        [info.tid, retvalPtr], mainFrame, mainStack.serviceStackTop));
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
    report.phases.core = await runPhase('core', { ...modulesA, ...modulesTier }, {
      tls: cfg.fx.tls,
      mainNeeds: ['read_magic', 'declare_main', 'thread_in_main', 'thread_get_id', 'key_create'],
      tier: true,
    });
    report.phases.mimalloc = await runPhase('mimalloc', { ...modulesA, ...modulesMi }, {
      tls: cfg.fx.tls,
      mainNeeds: ['read_magic', 'gs_self'],
      mimalloc: true,
    });
    report.pass = report.phases.core.pass && report.phases.mimalloc.pass;
  } catch (e) {
    report.error = String(e && e.stack ? e.stack : e);
  }
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ pass: report.pass, phases: Object.fromEntries(
    Object.entries(report.phases).map(([k, v]) => [k, { pass: v.pass, checks: v.checks }])) }, null, 2));
  if (!report.pass) process.exit(1);
}
