import fs from 'node:fs';

const [wasmPath, casesPath, outPath, ...rest] = process.argv.slice(2);
const bytes = fs.readFileSync(wasmPath);
const mod = new WebAssembly.Module(bytes);
const importDescs = WebAssembly.Module.imports(mod);
const state = { inst: null, importCalls: {}, memLen: 0, memory: null };
const flags = {};
for (let i = 0; i < rest.length; i++) {
  if (rest[i] === '--dump-mem') { flags.dumpPath = rest[i + 1]; flags.dumpLen = Number(rest[i + 2] || 0); i += 2; }
  else if (rest[i] === '--dump-mem-offset') { flags.dumpOffset = Number(rest[i + 1] || 0); i += 1; }
  else if (rest[i] === '--shared-memory') flags.shared = true;
  else if (rest[i] === '--memory-pages') flags.pages = Number(rest[++i]);
  else if (rest[i] === '--memory-max') flags.max = Number(rest[++i]);
}

function memViews() {
  const buf = (state.memory || state.inst.exports.memory).buffer;
  return { dv: new DataView(buf), u8: new Uint8Array(buf) };
}

function unalignedStub(op, width, addr, srcLo, srcHi, expLo, expHi) {
  const { dv } = memViews();
  const uaddr = addr >>> 0;
  const read = () => width === 1 ? BigInt(dv.getUint8(uaddr))
    : width === 2 ? BigInt(dv.getUint16(uaddr, true))
    : width === 4 ? BigInt(dv.getUint32(uaddr, true))
    : dv.getBigUint64(uaddr, true);
  const write = (v) => {
    if (width === 1) dv.setUint8(uaddr, Number(v & 0xffn));
    else if (width === 2) dv.setUint16(uaddr, Number(v & 0xffffn), true);
    else if (width === 4) dv.setUint32(uaddr, Number(v & 0xffffffffn), true);
    else dv.setBigUint64(uaddr, v & 0xffffffffffffffffn, true);
  };
  const bits = BigInt(width * 8);
  const mask = (1n << bits) - 1n;
  const src = (BigInt(srcLo >>> 0) | (BigInt(srcHi >>> 0) << 32n)) & mask;
  const exp = (BigInt(expLo >>> 0) | (BigInt(expHi >>> 0) << 32n)) & mask;
  const old = read();
  if (op === 8) return old;
  if (op === 7) {
    if ((old & mask) === (exp & mask)) write(src);
    return old;
  }
  const a = old & mask;
  let nv = 0n;
  if (op === 1) nv = a + src;
  else if (op === 2) nv = a | src;
  else if (op === 3) nv = a & src;
  else if (op === 4) nv = a - src;
  else if (op === 5) nv = a ^ src;
  else if (op === 6) nv = src;
  write(nv & mask);
  return a;
}
function readArgs(esp, n) {
  const { dv } = memViews();
  const a = [];
  for (let i = 0; i < n; i++) a.push(dv.getUint32((esp + 4 + 4 * i) >>> 0, true));
  return a;
}
function readCstr(addr) {
  const { u8 } = memViews();
  let s = '';
  for (let i = 0; addr + i < u8.length; i++) {
    const c = u8[(addr + i) >>> 0];
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s;
}
function emulateStubSaves(esp, regs) {
  const { dv } = memViews();
  for (let i = 0; i < regs.length; i++) {
    dv.setUint32((esp - 4 * (i + 1)) >>> 0, state.inst.exports[regs[i]].value >>> 0, true);
  }
}
function hostStub(name) {
  return (esp) => {
    state.importCalls[name] = (state.importCalls[name] || 0) + 1;
    const { u8 } = memViews();
    try {
      if (name === 'memcpy' || name === 'memmove') {
        const [dst, src, n] = readArgs(esp, 3);
        emulateStubSaves(esp, ['ecx', 'esi', 'edi']);
        for (let i = 0; i < n; i++) u8[(dst + i) >>> 0] = u8[(src + i) >>> 0];
        return dst | 0;
      }
      if (name === 'memset') {
        const [dst, c, n] = readArgs(esp, 3);
        emulateStubSaves(esp, ['ecx', 'edi', 'edx']);
        u8.fill(c & 0xff, dst, dst + n);
        return dst | 0;
      }
      if (name === 'strlen') {
        const [s] = readArgs(esp, 1);
        return readCstr(s).length | 0;
      }
      if (name === 'strcmp' || name === 'memcmp') {
        const [a, b, nOr] = readArgs(esp, 3);
        if (name === 'memcmp') {
          for (let i = 0; i < nOr; i++) {
            const d = u8[(a + i) >>> 0] - u8[(b + i) >>> 0];
            if (d !== 0) return d | 0;
          }
          return 0;
        }
        const sa = readCstr(a), sb = readCstr(b);
        return sa < sb ? -1 : sa > sb ? 1 : 0;
      }
      if (name === 'bzero') {
        const [dst, n] = readArgs(esp, 2);
        u8.fill(0, dst, dst + n);
        return 0;
      }
      if (name === 'malloc') {
        const [sz] = readArgs(esp, 1);
        state.mallocNext = state.mallocNext || 0x100000;
        const p = state.mallocNext;
        state.mallocNext += ((sz + 15) & ~15) + 16;
        return p | 0;
      }
      if (name === 'free') return 0;
    } catch (e) {
      return 0;
    }
    return 0;
  };
}

const env = {};
let sharedMem = null;
for (const d of importDescs) {
  if (d.kind === 'memory') {
    const pages = flags.pages || 256;
    const max = flags.max || Math.max(pages, 1024);
    sharedMem = new WebAssembly.Memory({ initial: pages, maximum: max, shared: true });
    state.memory = sharedMem;
    env[d.name] = sharedMem;
  } else if (d.kind === 'function') {
    if (d.name === '__atomic_unaligned_rmw') env[d.name] = unalignedStub;
    else if (!(d.name in env)) env[d.name] = hostStub(d.name);
  }
}
const inst = new WebAssembly.Instance(mod, { env });
state.inst = inst;
const ex = inst.exports;
const mem = new Uint8Array((sharedMem || ex.memory).buffer);
const initial = mem.slice();
state.memLen = initial.length;

if (flags.dumpPath) {
  const off = flags.dumpOffset || 0;
  const len = flags.dumpLen || (initial.length - off);
  fs.writeFileSync(flags.dumpPath, Buffer.from(initial.slice(off, off + len)));
}

const input = JSON.parse(fs.readFileSync(casesPath, 'utf8'));
const cases = input.cases || [];
const regNames = ['eax', 'ecx', 'edx', 'ebx', 'ebp', 'esi', 'edi'];
const flagBits = [['cf', 0], ['pf', 2], ['af', 4], ['zf', 6], ['sf', 7], ['of', 11]];

function resetXmm(words) {
  for (let i = 0; i < 8; i++) {
    const lo = words && words[i] ? BigInt(words[i][0] >>> 0) | (BigInt(words[i][1] >>> 0) << 32n) : 0n;
    const hi = words && words[i] ? BigInt(words[i][2] >>> 0) | (BigInt(words[i][3] >>> 0) << 32n) : 0n;
    ex.set_xmm(i, 0, lo);
    ex.set_xmm(i, 1, hi);
  }
}
function readXmm() {
  const out = [];
  for (let i = 0; i < 8; i++) {
    const lo = ex.get_xmm(i, 0);
    const hi = ex.get_xmm(i, 1);
    out.push([
      Number(lo & 0xffffffffn) >>> 0, Number((lo >> 32n) & 0xffffffffn) >>> 0,
      Number(hi & 0xffffffffn) >>> 0, Number((hi >> 32n) & 0xffffffffn) >>> 0,
    ]);
  }
  return out;
}

const results = [];
for (const c of cases) {
  mem.set(initial);
  const dv = new DataView((sharedMem || ex.memory).buffer);
  for (let i = 0; i < 7; i++) ex[regNames[i]].value = (c.regs && c.regs[i] !== undefined ? c.regs[i] : 0) | 0;
  ex.esp.value = c.esp | 0;
  const ef = c.eflags >>> 0;
  for (const [n, b] of flagBits) ex[n].value = (ef >>> b) & 1;
  if ('gs_base' in ex) ex.gs_base.value = (c.gs_base !== undefined ? c.gs_base : 0) | 0;
  if ('fs_base' in ex) ex.fs_base.value = (c.fs_base !== undefined ? c.fs_base : 0) | 0;
  resetXmm(c.xmm);
  for (const [addr, words] of (c.patches || [])) {
    for (let k = 0; k < words.length; k++) dv.setUint32((addr + 4 * k) >>> 0, words[k] >>> 0, true);
  }
  let trap = null;
  try {
    ex.run(c.esp | 0);
  } catch (e) {
    trap = String(e && e.message ? e.message : e);
  }
  if (trap) {
    results.push({ trap });
    continue;
  }
  const regsOut = regNames.map((n) => ex[n].value >>> 0);
  const eflagsOut = flagBits.reduce((acc, [n, b]) => acc | ((ex[n].value & 1) << b), 0) >>> 0;
  const memOut = (c.watch || []).map((a) => dv.getUint32(a >>> 0, true));
  results.push({
    regs: regsOut,
    esp: ex.esp.value >>> 0,
    eflags: eflagsOut,
    xmm: readXmm(),
    mem: memOut,
  });
}
fs.writeFileSync(outPath, JSON.stringify({
  valid: WebAssembly.validate(bytes),
  cases: results,
  import_calls: state.importCalls,
}));
console.log('valid:', WebAssembly.validate(bytes), 'cases:', cases.length, 'imports:', importDescs.length);
