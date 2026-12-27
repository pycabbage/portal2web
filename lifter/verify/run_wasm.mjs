import fs from 'node:fs';
import { bootWasm, makeHostStub, makeUnalignedStub, trapOf, u32 }
  from './wasm_engine.ts';

const [wasmPath, casesPath, outPath, ...rest] = process.argv.slice(2);
const flags = {};
for (let i = 0; i < rest.length; i++) {
  const k = rest[i];
  if (k === '--dump-mem') {
    flags.dump = rest[i + 1];
    flags.dumpLen = Number(rest[i + 2] || 0);
    i += 2;
  } else if (k === '--dump-mem-offset') {
    flags.dumpOff = Number(rest[++i] || 0);
  } else if (k === '--memory-pages') flags.pages = Number(rest[++i]);
  else if (k === '--memory-max') flags.max = Number(rest[++i]);
}
const pages = flags.pages || 256;
const max = flags.max || Math.max(pages, 1024);
const state = { importCalls: {}, mallocNext: 0, ex: null };
let ctx;
const views = () => ({ dv: ctx.dv, u8: new Uint8Array(ctx.memory.buffer) });
ctx = bootWasm(wasmPath, { pages, max, shared: true }, (name) =>
  name === '__atomic_unaligned_rmw' ? makeUnalignedStub(views)
    : makeHostStub(name, state, views));
state.ex = ctx.ex;
const { mod, imports, valid, ex } = ctx;
const mem = new Uint8Array(ctx.memory.buffer);
const initial = mem.slice();
if (flags.dump) {
  const off = flags.dumpOff || 0;
  const len = flags.dumpLen || (initial.length - off);
  fs.writeFileSync(flags.dump, Buffer.from(initial.slice(off, off + len)));
}
const cases = JSON.parse(fs.readFileSync(casesPath, 'utf8')).cases || [];
const regNames = ['eax', 'ecx', 'edx', 'ebx', 'ebp', 'esi', 'edi'];
const flagBits = [['cf', 0], ['pf', 2], ['af', 4], ['zf', 6],
  ['sf', 7], ['of', 11]];
function setXmm(words) {
  for (let i = 0; i < 8; i++) {
    const w = words && words[i];
    const lo = w ? BigInt(w[0] >>> 0) | (BigInt(w[1] >>> 0) << 32n) : 0n;
    const hi = w ? BigInt(w[2] >>> 0) | (BigInt(w[3] >>> 0) << 32n) : 0n;
    ex.set_xmm(i, 0, lo);
    ex.set_xmm(i, 1, hi);
  }
}
function getXmm() {
  const out = [];
  for (let i = 0; i < 8; i++) {
    const lo = ex.get_xmm(i, 0), hi = ex.get_xmm(i, 1);
    out.push([0, 1, 2, 3].map((k) => Number(
      ((k < 2 ? lo : hi) >> BigInt(32 * (k & 1))) & 0xffffffffn) >>> 0));
  }
  return out;
}
const results = [];
for (const c of cases) {
  mem.set(initial);
  const dv = new DataView(ctx.memory.buffer);
  for (let i = 0; i < 7; i++) {
    ex[regNames[i]].value = (c.regs && c.regs[i] !== undefined
      ? c.regs[i] : 0) | 0;
  }
  ex.esp.value = c.esp | 0;
  const ef = c.eflags >>> 0;
  for (const [n, b] of flagBits) ex[n].value = (ef >>> b) & 1;
  if ('gs_base' in ex) ex.gs_base.value = (c.gs_base ?? 0) | 0;
  if ('fs_base' in ex) ex.fs_base.value = (c.fs_base ?? 0) | 0;
  setXmm(c.xmm);
  for (const [addr, words] of c.patches || []) {
    for (let k = 0; k < words.length; k++) {
      dv.setUint32((addr + 4 * k) >>> 0, words[k] >>> 0, true);
    }
  }
  const trap = trapOf(() => ex.run(c.esp | 0));
  if (trap) { results.push({ trap }); continue; }
  const regs = regNames.map((n) => ex[n].value >>> 0);
  const eflags = flagBits.reduce((a, [n, b]) =>
    a | ((ex[n].value & 1) << b), 0) >>> 0;
  const memOut = (c.watch || []).map((a) => u32(dv, a));
  results.push({ regs, esp: ex.esp.value >>> 0, eflags,
    xmm: getXmm(), mem: memOut });
}
fs.writeFileSync(outPath, JSON.stringify({
  valid, cases: results, import_calls: state.importCalls,
}));
console.log('valid:', valid, 'cases:', cases.length,
  'imports:', imports.length);
