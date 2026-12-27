import type { HostAllocator } from "../sdl/memory.ts"
import { createHostLibcShims } from "../../runtime/wasm-imports.ts"
import type {
  HostCdeclFunction,
  HostImportContext,
} from "../../runtime/wasm-imports.ts"

export interface HostOsFileSystem {
  readFileSync(path: string, offset?: number, length?: number): Uint8Array
  statSync?(path: string): number | null
  listPaths?(): ReadonlyArray<string>
  writeFileSync?(path: string, bytes: Uint8Array): void
}
export interface HostOsOptions {
  readonly allocator: HostAllocator
  readonly fs?: HostOsFileSystem
  readonly env?: Readonly<Record<string, string>>
  readonly resolveSymbol?: (name: string, handle: number) => number
  readonly invokeCdecl?: (fn: number, args: ReadonlyArray<number>) => number
  readonly clockNs?: (clockId: number) => bigint
  readonly writeStdio?: (fd: number, bytes: Uint8Array) => void
}
export interface HostOsProvider {
  readonly imports: Readonly<Record<string, HostCdeclFunction>>
  readonly symbols: ReadonlyArray<string>
  readonly errno: () => number
}
type Ctx = HostImportContext
interface Fd {
  key: string
  data: Uint8Array
  pos: number
  wr: boolean
  app: boolean
  dirty: boolean
  path: string
}
const [enc, dec, f32] = [
  new TextEncoder(),
  new TextDecoder(),
  new DataView(new ArrayBuffer(4)),
]
const E = { nf: 2, bad: 9, mem: 12, fault: 14, inv: 22 }
const MATH: ReadonlyArray<readonly [string, (x: number, y: number) => number]> =
  [
    ["sin", Math.sin],
    ["cos", Math.cos],
    ["tan", Math.tan],
    ["sqrt", Math.sqrt],
    ["floor", Math.floor],
    ["fabs", Math.abs],
    ["exp", Math.exp],
    ["log", Math.log],
    ["pow", Math.pow],
    ["atan2", Math.atan2],
    ["fmod", (x, y) => x % y],
  ]

function u(c: Ctx, e: number, i: number): number {
  return c.readArg(e, i) >>> 0
}
function f64(c: Ctx, a: number): number {
  return c.view.view.getFloat64(a >>> 0, true)
}
function ok(c: Ctx, p: number, n: number): boolean {
  const q = p >>> 0
  return n >= 0 && q <= c.view.byteLength && n >>> 0 <= c.view.byteLength - q
}
function rstr(c: Ctx, p: number, max = 1 << 20): string {
  const [q, b] = [p >>> 0, c.view.bytes]
  if (!q || q >= b.byteLength) {
    return ""
  }
  const z = b.indexOf(0, q)
  const end = Math.min(b.length, z < 0 ? b.length : z, q + max)
  return dec.decode(b.subarray(q, end))
}
function wstr(c: Ctx, p: number, x: string): boolean {
  const [d, q] = [enc.encode(x), p >>> 0]
  if (!ok(c, q, d.length + 1)) {
    return false
  }
  c.view.bytes.set(d, q)
  c.view.bytes[q + d.length] = 0
  return true
}
function fbits(x: number): number {
  f32.setFloat32(0, Math.fround(x), true)
  return f32.getUint32(0, true) | 0
}
function paths(raw: string): Array<string> {
  const parts = raw
    .replaceAll("\\", "/")
    .replace(/^[A-Za-z]:/, "")
    .toLowerCase()
    .split("/")
    .filter((p) => p && p !== "." && p !== "..")
  const n = parts.join("/")
  const i = parts.findIndex((p) => p === "portal2" || p === "platform")
  if (i > 0) {
    return [n, parts.slice(i).join("/")]
  }
  return i < 0 && n ? [n, "portal2/" + n, "platform/" + n] : [n]
}
function putFmt(c: Ctx, dst: number, sz: number, fp: number, va0: number) {
  let va = va0 >>> 0
  const txt = rstr(c, fp, 4096).replaceAll(
    /%%|%[hljztL]*([diuxfs])/g,
    (_, cv?: string) => {
      if (!cv) {
        return "%"
      }
      const n = ok(c, va, 4) ? c.readU32(va) : 0
      va += cv === "f" ? 8 : 4
      if (cv === "f") {
        return (ok(c, va - 8, 8) ? f64(c, va - 8) : 0).toFixed(6)
      }
      if (cv === "s") {
        return rstr(c, n, 65_536)
      }
      return cv === "x"
        ? (n >>> 0).toString(16)
        : String(cv === "u" ? n >>> 0 : n | 0)
    }
  )
  const d = enc.encode(txt.slice(0, 65_536))
  const n = dst && sz > 0 ? Math.min(d.length, sz - 1) : 0
  if (dst && ok(c, dst, n + 1)) {
    c.view.bytes.set(d.subarray(0, n), dst)
    c.view.bytes[dst + n] = 0
  }
  return d.length
}
function scan(c: Ctx, text: string, fp: number, va0: number): number {
  const [f, re] = [rstr(c, fp, 4096), /%[hljztL]*([dixs])/g]
  let [va, at, got] = [va0 >>> 0, 0, 0]
  for (let m = re.exec(f); m; m = re.exec(f)) {
    at += /^\s*/.exec(text.slice(at))?.[0].length ?? 0
    const dst = ok(c, va, 4) ? c.readU32(va) : 0
    va += 4
    const rx = m[1] === "s" ? /^\S+/ : /^[+-]?(?:0[xX][0-9a-fA-F]+|\d+)/
    const r = rx.exec(text.slice(at))
    if (!r) {
      break
    }
    at += r[0].length
    if (m[1] === "s") {
      wstr(c, dst, r[0])
    } else if (ok(c, dst, 4)) {
      c.writeU32(dst, Number.parseInt(r[0], m[1] === "x" ? 16 : 10) >>> 0)
    }
    got += 1
  }
  return got
}

export function createHostOsProvider(options: HostOsOptions): HostOsProvider {
  const { allocator, fs, env = {} } = options
  const imports = createHostLibcShims({ allocator, clockNs: options.clockNs })
  const files = new Map<string, Uint8Array>()
  const fds = new Map<number, Fd>()
  const maps = new Map<number, number>()
  let [errnoPtr, lastErrno, nextFd, mmapTotal] = [0, 0, 3, 0]

  function setErrno(c: Ctx, err: number): number {
    lastErrno = err
    errnoPtr ||= alloc(c, 4)
    if (ok(c, errnoPtr, 4)) {
      c.writeU32(errnoPtr, err)
    }
    return -1
  }
  function alloc(c: Ctx, want: number, align = 8): number {
    const n = (Math.max(1, want) + 7) & ~7
    try {
      const raw = allocator.alloc(n + align - 1) >>> 0
      const p = (raw + align - 1) & ~(align - 1)
      return raw && n <= 67_108_864 && ok(c, p, n) ? p : 0
    } catch {
      return 0
    }
  }
  function find(raw: string): { key: string; data: Uint8Array } | null {
    for (const k of paths(raw)) {
      const data = files.get(k)
      if (data) {
        return { key: k, data }
      }
      if (fs) {
        try {
          return { key: k, data: fs.readFileSync(k) }
        } catch {
          /* next */
        }
      }
    }
    return null
  }
  function open(c: Ctx, raw: string, fl = 0): number {
    const acc = fl & 3
    const w = acc === 1 || acc === 2
    const k = paths(raw).at(-1) ?? raw
    const f = find(raw)
    if (!f && (fl & 0x40) === 0) {
      return setErrno(c, E.nf)
    }
    const key = f ? f.key : k
    let data = f ? (w ? new Uint8Array(f.data) : f.data) : new Uint8Array(0)
    if ((fl & 0x2_00) !== 0 && w) {
      data = new Uint8Array(0)
    }
    if (w || !f) {
      files.set(key, data)
    }
    const fd = nextFd++
    fds.set(fd, {
      key,
      data,
      pos: fl & 0x4_00 ? data.byteLength : 0,
      wr: w,
      app: (fl & 0x4_00) !== 0,
      dirty: false,
      path: raw,
    })
    return fd
  }
  function writeBuf(c: Ctx, fd: number, data: Uint8Array): number {
    if (fd === 1 || fd === 2) {
      options.writeStdio?.(fd, data)
      return data.length
    }
    const e = fds.get(fd)
    if (!e || !e.wr) {
      return setErrno(c, E.bad)
    }
    if (e.app) {
      e.pos = e.data.byteLength
    }
    const end = e.pos + data.length
    if (end > 16_777_216) {
      return setErrno(c, E.mem)
    }
    const next = new Uint8Array(Math.max(end, e.data.byteLength))
    next.set(e.data)
    next.set(data, e.pos)
    e.data = next
    files.set(e.key, next)
    e.pos = end
    e.dirty = true
    return data.length
  }
  function lseek(c: Ctx, fd: number, off: number, w: number): number {
    const e = fds.get(fd)
    if (!e) {
      return setErrno(c, E.bad)
    }
    const base = [0, e.pos, e.data.byteLength][w] ?? -1
    if (base < 0 || base + off < 0) {
      return setErrno(c, E.inv)
    }
    e.pos = base + off
    return e.pos | 0
  }
  function closeFd(c: Ctx, fd: number): number {
    const e = fds.get(fd)
    if (!e) {
      return setErrno(c, E.bad)
    }
    if (e.dirty && fs?.writeFileSync) {
      try {
        fs.writeFileSync(e.path, e.data)
      } catch {
        lastErrno = 5
      }
    }
    fds.delete(fd)
    return 0
  }
  function fillStat(c: Ctx, p: number, size: number): number {
    if (!ok(c, p, 96)) {
      return setErrno(c, E.fault)
    }
    c.view.bytes.fill(0, p, p + 96)
    c.writeU32(p + 16, 0o10_0644)
    c.writeU32(p + 44, size >>> 0)
    return 0
  }
  function statPath(c: Ctx, raw: string, p: number): number {
    const f = find(raw)
    return f ? fillStat(c, p, f.data.byteLength) : setErrno(c, E.nf)
  }

  Object.assign(imports, {
    __errno_location: (_e, c) => {
      setErrno(c, lastErrno)
      return errnoPtr | 0
    },
    mmap: (e, c) => {
      const [len, fl] = [u(c, e, 1), u(c, e, 3)]
      const [fd, off] = [u(c, e, 4) | 0, u(c, e, 5)]
      const anon = (fl & 0x20) !== 0
      if (!len || (!anon && off % 4096 !== 0)) {
        return setErrno(c, E.inv)
      }
      const sz = (len + 4095) & ~4095
      if (sz > 16_777_216 || mmapTotal + sz > 16_777_216) {
        return setErrno(c, E.mem)
      }
      const p = alloc(c, sz, 4096)
      if (!p) {
        return setErrno(c, E.mem)
      }
      c.view.bytes.fill(0, p, p + sz)
      if (!anon) {
        const ent = fds.get(fd)
        if (!ent) {
          return setErrno(c, E.bad)
        }
        const n = Math.min(len, Math.max(0, ent.data.byteLength - off))
        if (n) {
          c.view.bytes.set(ent.data.subarray(off, off + n), p)
        }
      }
      maps.set(p, sz)
      mmapTotal += sz
      return p | 0
    },
    munmap: (e, c) => {
      const p = u(c, e, 0),
        sz = maps.get(p)
      if (sz === undefined || !u(c, e, 1)) {
        return setErrno(c, E.inv)
      }
      maps.delete(p)
      mmapTotal -= sz
      return 0
    },
    qsort: (e, c) => {
      const [b, n, s, fn] = [u(c, e, 0), u(c, e, 1), u(c, e, 2), u(c, e, 3)]
      if (n < 2 || !s || !options.invokeCdecl) {
        return 0
      }
      if (!ok(c, b, n * s)) {
        return setErrno(c, E.fault)
      }
      const [buf, tmp] = [c.view.bytes, new Uint8Array(s)]
      for (let i = 1; i < n; i += 1) {
        for (let j = i; j > 0; j -= 1) {
          const [x, y] = [b + (j - 1) * s, b + j * s]
          if ((options.invokeCdecl(fn, [x, y]) | 0) <= 0) {
            break
          }
          tmp.set(buf.subarray(x, x + s))
          buf.copyWithin(x, y, y + s)
          buf.set(tmp, y)
        }
      }
      return 0
    },
    open: (e, c) => open(c, rstr(c, u(c, e, 0)), u(c, e, 1) | 0),
    fopen: (e, c) => {
      const m = rstr(c, u(c, e, 1), 16),
        w = /[wa]/.test(m)
      const fl =
        (m.includes("+") ? 2 : 0) |
        (w ? 0x41 : 0) |
        (m.includes("w") ? 0x2_00 : 0) |
        (m.includes("a") ? 0x4_00 : 0)
      const fd = open(c, rstr(c, u(c, e, 0)), fl)
      return fd < 0 ? 0 : fd | 0x40_00_00_00
    },
    fclose: (e, c) => closeFd(c, u(c, e, 0) & 0x3f_ff_ff_ff),
    read: (e, c) => {
      const [fd, dst, n] = [u(c, e, 0) | 0, u(c, e, 1), u(c, e, 2)]
      if (!n || fd === 0) {
        return 0
      }
      if (!ok(c, dst, n)) {
        return setErrno(c, E.fault)
      }
      const ent = fds.get(fd)
      if (!ent) {
        return setErrno(c, E.bad)
      }
      const k = Math.min(n, Math.max(0, ent.data.byteLength - ent.pos))
      if (k) {
        c.view.bytes.set(ent.data.subarray(ent.pos, ent.pos + k), dst)
      }
      ent.pos += k
      return k
    },
    write: (e, c) => {
      const [fd, p, n] = [u(c, e, 0) | 0, u(c, e, 1), u(c, e, 2)]
      if (!n) {
        return 0
      }
      if (!ok(c, p, n)) {
        return setErrno(c, E.fault)
      }
      return writeBuf(c, fd, c.view.bytes.slice(p, p + n))
    },
    close: (e, c) => closeFd(c, u(c, e, 0) | 0),
    lseek: (e, c) => lseek(c, u(c, e, 0) | 0, u(c, e, 1) | 0, u(c, e, 2) | 0),
    stat: (e, c) => statPath(c, rstr(c, u(c, e, 0)), u(c, e, 1)),
    __xstat: (e, c) => statPath(c, rstr(c, u(c, e, 1)), u(c, e, 2)),
    getenv: (e, c) => {
      const x = env[rstr(c, u(c, e, 0))]
      const p = x === undefined ? 0 : alloc(c, x.length + 1) >>> 0
      return x !== undefined && p && wstr(c, p, x) ? p : 0
    },
    dlsym: (e, c) =>
      (options.resolveSymbol?.(rstr(c, u(c, e, 1)), u(c, e, 0)) ?? 0) | 0,
    snprintf: (e, c) =>
      putFmt(c, u(c, e, 0), u(c, e, 1) | 0, u(c, e, 2), e + 16),
    sprintf: (e, c) => putFmt(c, u(c, e, 0), 1 << 30, u(c, e, 1), e + 12),
    sscanf: (e, c) => scan(c, rstr(c, u(c, e, 0)), u(c, e, 1), e + 12),
  } satisfies Record<string, HostCdeclFunction>)

  imports.mmap64 = imports.mmap
  imports.__isoc99_sscanf = imports.sscanf
  imports.atoi = imports.strtol
  imports.strtoul = imports.strtol
  for (const [k, fn] of MATH) {
    imports[k] = (e, c) =>
      fbits(fn(f64(c, e + 4), fn.length > 1 ? f64(c, e + 12) : 0))
    imports[k + "f"] = (e, c) =>
      fbits(fn(c.view.f32(e + 4), fn.length > 1 ? c.view.f32(e + 8) : 0))
  }
  return {
    imports,
    symbols: Object.keys(imports).sort(),
    errno: () => lastErrno,
  }
}

export function createHostOsImports(
  options: HostOsOptions
): Record<string, HostCdeclFunction> {
  return { ...createHostOsProvider(options).imports }
}
