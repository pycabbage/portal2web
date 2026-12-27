import fs from 'node:fs';

const [kind, base] = process.argv.slice(2);
const meta = JSON.parse(fs.readFileSync(base + '.meta.json', 'utf8'));
const need = ['Direct3DCreate9'];
if (kind === 'matq') {
  need.push('pthread_create', 'pthread_join', 'pthread_self');
}
const miss = need.filter((n) => !(meta.used_imports ?? []).includes(n));
if (miss.length) {
  throw new Error(kind + ' missing used_imports: ' + miss.join(','));
}
if (!(meta.runtime_imports ?? []).includes('__p2w_external_call')) {
  throw new Error(kind + ' missing runtime import __p2w_external_call');
}
if (kind === 'matq') {
  const mod = new WebAssembly.Module(fs.readFileSync(base + '.wasm'));
  const ex = new Set(WebAssembly.Module.exports(mod)
    .map((e) => e.name));
  if (!ex.has('p2w_has_addr') || !ex.has('p2w_invoke')) {
    throw new Error('cp3-matq-frame wasm missing p2w exports');
  }
  if (!Array.isArray(meta.lifted_functions) ||
    meta.lifted_functions.length < 2 ||
    !meta.lifted_functions.some((f) => f.addr !== meta.func_addr)) {
    throw new Error('cp3-matq-frame must lift matq_entry along with run');
  }
}
const er = meta.extern_range;
if (!er || er.base_u32 !== 0x6d000000 || er.size !== 0x10000) {
  throw new Error(kind + ' meta missing/invalid extern_range');
}
if (!Array.isArray(meta.traps) || meta.traps.length !== 0) {
  throw new Error(kind + ' has lift traps: ' + JSON.stringify(meta.traps));
}
