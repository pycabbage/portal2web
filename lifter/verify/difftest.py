#!/usr/bin/env python3
"""Differential test: lifted wasm (Node/V8) vs Unicorn x86-32 oracle.

Usage:
  python3 lifter/verify/difftest.py --elf <libtier0.so> --lifter lifter/target/release/lift-poc       --out lifter/verify/difftest-report.json [--num-funcs 32] [--cases 8] [--seed 1]

Requires unicorn (2.1.4) in /tmp/opencode/pylibs or PYTHONPATH, node, pyelftools.
"""
import argparse, json, os, random, struct, subprocess, sys, tempfile, time
from pathlib import Path

for p in ('/tmp/opencode/pylibs',):
    if os.path.isdir(p) and p not in sys.path:
        sys.path.insert(0, p)

from unicorn import Uc, UC_ARCH_X86, UC_MODE_32, UC_PROT_ALL, UcError, UC_HOOK_MEM_WRITE
from unicorn import x86_const as x86
from elftools.elf.elffile import ELFFile

HERE = Path(__file__).resolve().parent
RUNNER = HERE / "run_wasm.mjs"
FLAG_MASK = 0x8d5  # CF PF AF ZF SF OF
REGS = ['eax', 'ecx', 'edx', 'ebx', 'ebp', 'esi', 'edi']
UC_REGS = [x86.UC_X86_REG_EAX, x86.UC_X86_REG_ECX, x86.UC_X86_REG_EDX, x86.UC_X86_REG_EBX,
           x86.UC_X86_REG_EBP, x86.UC_X86_REG_ESI, x86.UC_X86_REG_EDI]

def align_up(v, a): return (v + a - 1) & ~(a - 1)

def elf_image_end(path):
    with open(path, 'rb') as f:
        e = ELFFile(f)
        end = 0
        for seg in e.iter_segments():
            if seg['p_type'] == 'PT_LOAD':
                end = max(end, seg['p_vaddr'] + seg['p_memsz'])
        return align_up(end, 0x1000)

def run_lifter(lifter, elf, target, out_wasm, out_meta, max_funcs=64):
    subprocess.run([lifter, elf, target, str(out_wasm), str(out_meta), str(max_funcs)],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return json.loads(Path(out_meta).read_text())

def gen_cases(seed, n, mem_bytes, esp0, scratch, sentinel, safe_vals=False):
    rng = random.Random(seed)
    specials = [0, 1, 2, 3, 4, 5, 7, 0x7f, 0x80, 0x81, 0xff, 0x100, 0x7fff, 0x8000, 0xffff,
                0x7fffffff, 0x80000000, 0xffffffff, 0xfffffffe]
    def val():
        r = rng.random()
        if safe_vals:
            if r < 0.50:
                return scratch + rng.randrange(0, 0xe00)
            if r < 0.94:
                return rng.randrange(0, 0x200)
            return rng.choice([0, 1, 2, 0xff, 0x100, 0x7fffffff, 0xffffffff])
        if r < 0.35:
            return scratch + rng.randrange(0, 0xe00)
        if r < 0.80:
            return rng.randrange(0, min(mem_bytes, 0x400000))
        if r < 0.92:
            return rng.choice(specials)
        return rng.getrandbits(32)
    scratch_words = [val() for _ in range(0x1000 // 4)]
    base_watch = []
    for base, length in ((esp0 - 0x200, 0x400), (scratch, 0x1000)):
        base_watch.extend(range(base, base + length, 4))
    cases = []
    for _ in range(n):
        regs = [val() for _ in range(7)]
        args = [val() for _ in range(16)]
        patches = [[esp0, [sentinel]],
                   [esp0 + 4, args],
                   [scratch, scratch_words]]
        for _k in range(3):
            off = rng.randrange(0, 0xe00) & ~3
            patches.append([esp0 - 0x100 + off, [val(), val()]])
        xmm = [[rng.getrandbits(32) for _ in range(4)] for _ in range(8)]
        eflags = rng.getrandbits(12) & FLAG_MASK
        cases.append({
            'regs': regs, 'esp': esp0, 'eflags': eflags,
            'patches': patches, 'xmm': xmm, 'base_watch': base_watch,
        })
    return cases

# x86-32 cdecl stubs matching lifter/verify/run_wasm.mjs host imports.
# They use only flag-preserving instructions (mov/push/pop/cld/rep) so EFLAGS agree.
STUB_MEMCPY = bytes.fromhex(
    '51 56 57 8b 7c 24 10 8b 74 24 14 8b 4c 24 18 89 f8 fc f3 a4 5f 5e 59 c3')
STUB_MEMSET = bytes.fromhex(
    '51 57 52 8b 7c 24 10 0f b6 44 24 14 8b 4c 24 18 89 fa f3 aa 89 d0 5a 5f 59 c3')
STUB_DEFAULT = bytes.fromhex('b8 00 00 00 00 c3')  # mov eax,0 ; ret

def make_stubs(meta):
    stubs = {}
    for im in meta.get('imports', []):
        addr = int(im['stub'], 16)
        name = im['name']
        if name in ('memcpy', 'memmove'):
            stubs[addr] = STUB_MEMCPY
        elif name == 'memset':
            stubs[addr] = STUB_MEMSET
        else:
            stubs[addr] = STUB_DEFAULT
    return stubs

def native_run(initial, func_addr, case, mem_bytes, sentinel, stubs=None):
    uc = Uc(UC_ARCH_X86, UC_MODE_32)
    uc.mem_map(0, mem_bytes, UC_PROT_ALL)
    uc.mem_write(0, initial)
    if stubs:
        for a, b in stubs.items():
            uc.mem_write(a, b)
    for addr, words in case['patches']:
        uc.mem_write(addr, struct.pack('<%dI' % len(words), *words))
    for reg, v in zip(UC_REGS, case['regs']):
        uc.reg_write(reg, v & 0xffffffff)
    uc.reg_write(x86.UC_X86_REG_ESP, case['esp'] & 0xffffffff)
    uc.reg_write(x86.UC_X86_REG_EFLAGS, (case['eflags'] & FLAG_MASK) | 2)
    for i in range(8):
        w = case['xmm'][i]
        v = w[0] | (w[1] << 32) | (w[2] << 64) | (w[3] << 96)
        uc.reg_write(getattr(x86, f'UC_X86_REG_XMM{i}'), v)
    writes = set()
    def hook_write(uc, access, address, size, value, user):
        start = address & ~3
        end = address + size
        for a in range(start, (end + 3) & ~3, 4):
            writes.add(a)
    uc.hook_add(UC_HOOK_MEM_WRITE, hook_write)
    try:
        uc.emu_start(func_addr, sentinel, timeout=2_000_000, count=300000)
    except UcError as e:
        return {'error': str(e)}
    eip = uc.reg_read(x86.UC_X86_REG_EIP)
    if eip != sentinel:
        return {'error': f'not at sentinel eip={eip:#x}'}
    out_regs = [uc.reg_read(r) & 0xffffffff for r in UC_REGS]
    esp = uc.reg_read(x86.UC_X86_REG_ESP) & 0xffffffff
    eflags = uc.reg_read(x86.UC_X86_REG_EFLAGS) & FLAG_MASK
    xmm_out = []
    for i in range(8):
        v = uc.reg_read(getattr(x86, f'UC_X86_REG_XMM{i}'))
        xmm_out.append([(v >> (32 * k)) & 0xffffffff for k in range(4)])
    watch = sorted(writes | set(case['base_watch']))
    mem_vals = []
    for a in watch:
        try:
            b = uc.mem_read(a, 4)
            mem_vals.append(struct.unpack('<I', b)[0])
        except UcError:
            mem_vals.append(None)
    return {
        'regs': out_regs, 'esp': esp, 'eflags': eflags, 'xmm': xmm_out,
        'watch': watch, 'mem': mem_vals,
    }

def compare_case(native, wasm):
    if 'trap' in wasm:
        return False, f"wasm trap: {wasm['trap']}"
    diffs = []
    for i, name in enumerate(REGS):
        if (native['regs'][i] & 0xffffffff) != (wasm['regs'][i] & 0xffffffff):
            diffs.append(f"{name}: native={native['regs'][i]:#x} wasm={wasm['regs'][i]:#x}")
    if native['esp'] != wasm['esp']:
        diffs.append(f"esp: native={native['esp']:#x} wasm={wasm['esp']:#x}")
    if (native['eflags'] & FLAG_MASK) != (wasm['eflags'] & FLAG_MASK):
        diffs.append(f"eflags: native={native['eflags']:#x} wasm={wasm['eflags']:#x}")
    if native['xmm'] != wasm['xmm']:
        for i in range(8):
            if native['xmm'][i] != wasm['xmm'][i]:
                diffs.append(f"xmm{i}: native={native['xmm'][i]} wasm={wasm['xmm'][i]}")
                break
    if native['mem'] != wasm['mem']:
        for idx, (a, b) in enumerate(zip(native['mem'], wasm['mem'])):
            if a != b:
                diffs.append(f"mem[{native['watch'][idx]:#x}]: native={a} wasm={b}")
                if len(diffs) > 8: break
    return (len(diffs) == 0), '; '.join(diffs)

def select_candidates(scan, rng, limit):
    ok = [f for f in scan['funcs'] if f['traps'] == 0 and 12 <= f['size'] <= 1600 and f.get('indirect', 0) == 0]
    cats = {'sse': [], 'jcc': [], 'calls': [], 'int': []}
    for f in ok:
        if f.get('sse', 0) > 0:
            cats['sse'].append(f)
        elif f.get('jcc', 0) > 0:
            cats['jcc'].append(f)
        elif f.get('has_calls'):
            cats['calls'].append(f)
        elif f['size'] >= 16:
            cats['int'].append(f)
    for c in cats.values():
        rng.shuffle(c)
    out = []
    order = ['sse', 'jcc', 'calls', 'int']
    while len(out) < limit and any(cats[k] for k in order):
        for k in order:
            if cats[k] and len(out) < limit:
                out.append(cats[k].pop())
    return out

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--elf', required=True)
    ap.add_argument('--lifter', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--num-funcs', type=int, default=32)
    ap.add_argument('--cases', type=int, default=8)
    ap.add_argument('--seed', type=int, default=1)
    ap.add_argument('--work', default=None)
    ap.add_argument('--max-try', type=int, default=200)
    ap.add_argument('--allow-imports', action='store_true')
    ap.add_argument('--addrs', default=None, help='comma-separated explicit function addresses (hex)')
    ap.add_argument('--safe-args', action='store_true', help='use small/pointer-only argument values')
    args = ap.parse_args()

    work = Path(args.work) if args.work else Path(tempfile.mkdtemp(prefix='liftdiff_', dir='/tmp/opencode'))
    work.mkdir(parents=True, exist_ok=True)
    rng = random.Random(args.seed)
    elf = args.elf
    lifter = args.lifter

    scan_path = work / 'scan.json'
    subprocess.run([lifter, 'scan', elf, str(scan_path)], check=True, stdout=subprocess.DEVNULL)
    scan = json.loads(scan_path.read_text())
    image_end = elf_image_end(elf)
    # pick candidates deterministically, shuffled by seed
    if args.addrs:
        by_addr = {f['start']: f for f in scan['funcs']}
        candidates = [by_addr[a.strip()] for a in args.addrs.split(',') if a.strip() in by_addr]
    else:
        candidates = select_candidates(scan, rng, min(args.max_try, max(args.num_funcs * 4, 80)))

    selected = []
    for cand in candidates:
        if len(selected) >= args.num_funcs:
            break
        addr = cand['start']
        wasm_path = work / f'f_{addr}.wasm'
        meta_path = work / f'f_{addr}.json'
        try:
            meta = run_lifter(lifter, elf, addr, wasm_path, meta_path)
        except subprocess.CalledProcessError:
            continue
        if meta.get('traps'):
            continue
        if not args.allow_imports and meta.get('used_imports'):
            continue
        if not args.addrs and meta.get('indirect_ops', 0) != 0:
            continue
        selected.append((cand, addr, wasm_path, meta))

    results = []
    total_cases = total_match = total_mismatch = total_skip = 0
    for cand, addr, wasm_path, meta in selected:
        mem_pages = meta['memory_pages']
        mem_bytes = mem_pages * 65536
        esp0 = mem_bytes - 0x100000
        scratch = esp0 - 0x200000
        if scratch <= image_end + 0x20000:
            esp0 = mem_bytes - 0x20000
            scratch = image_end + 0x20000
            if scratch + 0x1000 > esp0:
                scratch = esp0 - 0x2000
        sentinel = mem_bytes - 0x1000
        # dump initial wasm memory
        dump_path = work / f'mem_{addr}.bin'
        empty_cases = work / 'empty.json'
        empty_cases.write_text('{"cases":[]}')
        dump_out = work / 'empty_out.json'
        dump_len = min(mem_bytes, image_end + 0x20000)
        subprocess.run(['node', str(RUNNER), str(wasm_path), str(empty_cases), str(dump_out),
                        '--dump-mem', str(dump_path), str(dump_len)],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        initial = dump_path.read_bytes()
        stubs = make_stubs(meta) if args.allow_imports else None
        native_cases = []
        wasm_cases = []
        attempts = 0
        max_attempts = args.cases * 8
        while len(wasm_cases) < args.cases and attempts < max_attempts:
            attempts += 1
            c = gen_cases(rng.getrandbits(32), 1, mem_bytes, esp0, scratch, sentinel, args.safe_args or args.allow_imports)[0]
            n = native_run(initial, int(addr, 16), c, mem_bytes, sentinel, stubs)
            if 'error' in n:
                continue
            native_cases.append(n)
            wasm_cases.append({
                'regs': c['regs'], 'esp': c['esp'], 'eflags': c['eflags'],
                'xmm': c['xmm'], 'patches': c['patches'], 'watch': n['watch'],
            })
        if not wasm_cases:
            continue
        cases_path = work / f'cases_{addr}.json'
        wasm_out_path = work / f'wasm_{addr}.json'
        cases_path.write_text(json.dumps({'cases': wasm_cases}))
        subprocess.run(['node', str(RUNNER), str(wasm_path), str(cases_path), str(wasm_out_path)],
                       check=True, stdout=subprocess.DEVNULL)
        actual = json.loads(wasm_out_path.read_text())
        if not actual.get('valid'):
            results.append({'addr': addr, 'size': cand['size'], 'error': 'invalid wasm'})
            continue
        matches = mismatches = 0
        first_mismatch = None
        for i, (n, w) in enumerate(zip(native_cases, actual['cases'])):
            ok, detail = compare_case(n, w)
            if ok:
                matches += 1
            else:
                mismatches += 1
                if first_mismatch is None:
                    first_mismatch = f"case {i}: {detail}"
        total_cases += matches + mismatches
        total_match += matches
        total_mismatch += mismatches
        total_skip += attempts - len(wasm_cases)
        results.append({
            'addr': addr, 'size': cand['size'],
            'funcs_lifted': len(meta.get('lifted_functions', [])),
            'insns': cand['insns'], 'cases': matches + mismatches,
            'matches': matches, 'mismatches': mismatches,
            'skipped_native_error': attempts - len(wasm_cases),
            'used_imports': meta.get('used_imports'),
            'import_calls': actual.get('import_calls'),
            'first_mismatch': first_mismatch,
        })

    report = {
        'elf': elf,
        'oracle': 'unicorn 2.1.4 (UC_ARCH_X86/UC_MODE_32)',
        'runtime': 'node WebAssembly (V8)',
        'fde_count': scan['fde_count'],
        'scan_supported_functions': scan['supported_functions'],
        'functions_tested': len(results),
        'functions_all_match': sum(1 for r in results if r.get('mismatches') == 0 and r.get('matches', 0) > 0),
        'cases': total_cases, 'matches': total_match, 'mismatches': total_mismatch,
        'skipped_native_error': total_skip,
        'match_rate': (total_match / total_cases) if total_cases else None,
        'results': results,
    }
    Path(args.out).write_text(json.dumps(report, indent=2))
    print(json.dumps({k: report[k] for k in ('fde_count','scan_supported_functions','functions_tested',
        'functions_all_match','cases','matches','mismatches','skipped_native_error','match_rate')}, indent=2))
    for r in results:
        if r.get('mismatches', 0):
            print('MISMATCH', r['addr'], r['matches'], r['mismatches'], r['first_mismatch'])

if __name__ == '__main__':
    main()
