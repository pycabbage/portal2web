import fs from 'node:fs';

export const rj = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
export const wj = (p, v) => fs.writeFileSync(p, JSON.stringify(v));
export const u32 = (dv, a) => dv.getUint32(a >>> 0, true) >>> 0;

export function loadWasm(path) {
  const bytes = fs.readFileSync(path);
  const mod = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(mod).map((d) =>
    ({ module: d.module, name: d.name, kind: d.kind }));
  const exports = WebAssembly.Module.exports(mod).map((d) =>
    ({ name: d.name, kind: d.kind }));
  return { bytes, mod, imports, exports,
    valid: WebAssembly.validate(bytes) };
}

export function makeMemory(imports, opts) {
  const imp = imports.find((x) => x.kind === 'memory');
  if (!imp) return { env: {}, memory: null };
  const memory = new WebAssembly.Memory(opts);
  return { env: { [imp.name]: memory }, memory };
}

export function writeFrame(dv, esp, ret, args) {
  dv.setUint32(esp >>> 0, ret >>> 0, true);
  args.forEach((v, i) => {
    dv.setUint32((esp + 4 + 4 * i) >>> 0, v >>> 0, true);
  });
}

export function bootWasm(wasmPath, opts = {}, onFn = () => () => 0) {
  const meta = loadWasm(wasmPath);
  const pages = opts.pages ?? 256;
  const max = opts.max ?? Math.max(pages, 1024);
  const imp = meta.imports.find((x) => x.kind === 'memory');
  const memory = imp ? new WebAssembly.Memory({
    initial: pages, maximum: max, shared: opts.shared !== false,
  }) : null;
  const env = imp ? { [imp.name]: memory } : {};
  const ctx = { ...meta, memory, ex: null, dv: null };
  for (const d of meta.imports) {
    if (d.kind === 'function') env[d.name] = onFn(d.name, ctx);
  }
  ctx.ex = new WebAssembly.Instance(meta.mod, { env }).exports;
  if (!ctx.memory) ctx.memory = ctx.ex.memory;
  ctx.dv = new DataView(ctx.memory.buffer);
  return ctx;
}

export function readArgs(views, esp, n) {
  const { dv } = views();
  return Array.from({ length: n }, (_, i) => u32(dv, esp + 4 + 4 * i));
}

export function readCstr(views, addr) {
  const { u8 } = views();
  let s = '';
  for (let i = addr >>> 0; i < u8.length && u8[i]; i++) {
    s += String.fromCharCode(u8[i]);
  }
  return s;
}

export function makeUnalignedStub(views) {
  return (op, width, addr, srcLo, srcHi, expLo, expHi) => {
    const { dv } = views();
    const u = addr >>> 0;
    const get = () => width === 1 ? BigInt(dv.getUint8(u))
      : width === 2 ? BigInt(dv.getUint16(u, true))
      : width === 4 ? BigInt(dv.getUint32(u, true))
      : dv.getBigUint64(u, true);
    const put = (v) => {
      if (width === 1) dv.setUint8(u, Number(v & 0xffn));
      else if (width === 2) {
        dv.setUint16(u, Number(v & 0xffffn), true);
      } else if (width === 4) {
        dv.setUint32(u, Number(v & 0xffffffffn), true);
      } else dv.setBigUint64(u, v & 0xffffffffffffffffn, true);
    };
    const mask = (1n << BigInt(width * 8)) - 1n;
    const src = (BigInt(srcLo >>> 0) |
      (BigInt(srcHi >>> 0) << 32n)) & mask;
    const exp = (BigInt(expLo >>> 0) |
      (BigInt(expHi >>> 0) << 32n)) & mask;
    const old = get();
    if (op === 8) return old;
    if (op === 7) {
      if ((old & mask) === exp) put(src);
      return old;
    }
    const a = old & mask;
    const ops = { 1: a + src, 2: a | src, 3: a & src, 4: a - src,
      5: a ^ src, 6: src };
    put((ops[op] ?? 0n) & mask);
    return a;
  };
}

export function makeHostStub(name, state, views) {
  const saveRegs = (esp, regs) => {
    const { dv } = views();
    regs.forEach((r, i) => dv.setUint32(
      (esp - 4 * (i + 1)) >>> 0,
      state.ex[r].value >>> 0, true));
  };
  return (esp) => {
    state.importCalls[name] = (state.importCalls[name] || 0) + 1;
    const { u8 } = views();
    try {
      if (name === 'memcpy' || name === 'memmove') {
        const [dst, src, n] = readArgs(views, esp, 3);
        saveRegs(esp, ['ecx', 'esi', 'edi']);
        for (let i = 0; i < n; i++) {
          u8[(dst + i) >>> 0] = u8[(src + i) >>> 0];
        }
        return dst | 0;
      }
      if (name === 'memset') {
        const [dst, c, n] = readArgs(views, esp, 3);
        saveRegs(esp, ['ecx', 'edi', 'edx']);
        u8.fill(c & 0xff, dst, dst + n);
        return dst | 0;
      }
      if (name === 'strlen') {
        return readCstr(views, readArgs(views, esp, 1)[0]).length | 0;
      }
      if (name === 'strcmp' || name === 'memcmp') {
        const [a, b, n] = readArgs(views, esp, 3);
        if (name === 'memcmp') {
          for (let i = 0; i < n; i++) {
            const d = u8[(a + i) >>> 0] - u8[(b + i) >>> 0];
            if (d !== 0) return d | 0;
          }
          return 0;
        }
        const sa = readCstr(views, a), sb = readCstr(views, b);
        return sa < sb ? -1 : sa > sb ? 1 : 0;
      }
      if (name === 'bzero') {
        const [dst, n] = readArgs(views, esp, 2);
        u8.fill(0, dst, dst + n);
        return 0;
      }
      if (name === 'malloc') {
        const [sz] = readArgs(views, esp, 1);
        state.mallocNext = state.mallocNext || 0x100000;
        const p = state.mallocNext;
        state.mallocNext += ((sz + 15) & ~15) + 16;
        return p | 0;
      }
      return 0;
    } catch { return 0; }
  };
}

export const trapOf = (fn) => {
  try { fn(); return null; } catch (e) { return String(e?.message ?? e); }
};
