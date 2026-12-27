import { WasmMemory } from "../host/sdl/memory.ts"
import type { HostAllocator } from "../host/sdl/memory.ts"
import { P2W_CLOCK_REALTIME } from "./abi.ts"
import {
  defaultClockNs,
  errorMessage,
  isSharedArrayBuffer,
  moduleFunctionExports,
} from "./wasm-helpers.ts"

export type HostCdeclFunction = (
  esp: number,
  ctx: HostImportContext
) => number | void
export type HostDirectFunction = (...args: Array<number>) => number | void

export interface HostImportContext {
  readonly memory: WebAssembly.Memory
  readonly view: WasmMemory
  readonly readArg: (esp: number, index: number) => number
  readonly readU32: (ptr: number) => number
  readonly writeU32: (ptr: number, value: number) => void
  readonly readU64: (ptr: number) => bigint
  readonly writeU64: (ptr: number, value: bigint) => void
  readonly clockNs: (clockId: number) => bigint
}

export interface WasmImportBinding {
  readonly module: string
  readonly name: string
  readonly kind: "memory" | "runtime" | "host" | "sdl" | "steam" | "stub"
  readonly handler?: HostCdeclFunction
}

export interface UnresolvedWasmImport {
  readonly module: string
  readonly name: string
  readonly kind: string
}

export interface WasmImportPlan {
  readonly module: WebAssembly.Module
  readonly bindings: ReadonlyArray<WasmImportBinding>
  readonly unresolved: ReadonlyArray<UnresolvedWasmImport>
}

export class UnresolvedWasmImportsError extends Error {
  readonly unresolved: ReadonlyArray<UnresolvedWasmImport>
  constructor(unresolved: ReadonlyArray<UnresolvedWasmImport>) {
    super(
      `unresolved wasm imports (${unresolved.length}): ` +
        unresolved.map((i) => `${i.module}.${i.name} (${i.kind})`).join(", ")
    )
    this.name = "UnresolvedWasmImportsError"
    this.unresolved = unresolved
  }
}

export interface WasmImportResolverOptions {
  readonly runtimeExportNames?: ReadonlySet<string>
  readonly sdlImports?: Readonly<Record<string, HostDirectFunction>>
  readonly steamImports?: Readonly<Record<string, HostDirectFunction>>
  readonly hostFunctions?: Readonly<Record<string, HostCdeclFunction>>
  readonly unresolvedPolicy?: "error" | "stub"
  readonly onUnresolvedCall?: (item: UnresolvedWasmImport) => void
  readonly clockNs?: (clockId: number) => bigint
  readonly defaultStackSize?: number
  readonly hostAllocator?: HostAllocator
}

type Ctx = HostImportContext
type Fn = HostCdeclFunction

const [dec, enc] = [new TextDecoder(), new TextEncoder()]
const SYSCONF: Readonly<Record<number, number>> = {
  30: 4096,
  84: 4,
  85: 65_536,
}
const ERRNO: Readonly<Record<number, string>> = {
  1: "Operation not permitted",
  2: "No such file or directory",
  12: "Cannot allocate memory",
  13: "Permission denied",
  22: "Invalid argument",
  38: "Function not implemented",
}

function u(c: Ctx, e: number, i: number): number {
  return c.readArg(e, i) >>> 0
}
function chk(b: Uint8Array, p: number, n: number): void {
  if ((p >>> 0) + (n >>> 0) > b.byteLength) {
    throw new RangeError(`host libc OOB: 0x${(p >>> 0).toString(16)}`)
  }
}
function slen(b: Uint8Array, p: number, max = b.byteLength): number {
  const q = p >>> 0
  if (!q || q >= b.byteLength) {
    return 0
  }
  const lim = Math.min(b.byteLength, q + (max >>> 0))
  const z = b.indexOf(0, q)
  return z < 0 || z > lim ? lim - q : z - q
}
function rstr(b: Uint8Array, p: number): string {
  const n = slen(b, p)
  return n ? dec.decode(b.subarray(p >>> 0, (p >>> 0) + n)) : ""
}
function wstr(b: Uint8Array, d: number, s: string): number {
  const [q, raw] = [d >>> 0, enc.encode(s)]
  chk(b, q, raw.length + 1)
  b.set(raw, q)
  b[q + raw.length] = 0
  return q + raw.length
}
function retVal(v: number): Fn {
  return () => v
}
function trap(msg: string): Fn {
  return (e) => {
    throw new Error(`${msg}(${e})`)
  }
}
function memCopy(e: number, c: Ctx): number {
  const [d, s, n, b] = [u(c, e, 0), u(c, e, 1), u(c, e, 2), c.view.bytes]
  chk(b, d, n)
  chk(b, s, n)
  b.copyWithin(d, s, s + n)
  return d | 0
}
function cmpStr(bnd: boolean, low: boolean): Fn {
  return (e, c) => {
    const b = c.view.bytes
    let [x, y] = [rstr(b, u(c, e, 0)), rstr(b, u(c, e, 1))]
    if (low) {
      ;[x, y] = [x.toLowerCase(), y.toLowerCase()]
    }
    if (bnd) {
      const n = u(c, e, 2)
      ;[x, y] = [x.slice(0, n), y.slice(0, n)]
    }
    return x < y ? -1 : x > y ? 1 : 0
  }
}
function strCopy(app: boolean, bnd: boolean, retEnd: boolean): Fn {
  return (e, c) => {
    const [d, b] = [u(c, e, 0), c.view.bytes]
    const raw = rstr(b, u(c, e, 1))
    const end = wstr(
      b,
      app ? d + slen(b, d) : d,
      bnd ? raw.slice(0, u(c, e, 2)) : raw
    )
    return (retEnd ? end : d) | 0
  }
}
function strFind(sub: boolean, last: boolean, low: boolean): Fn {
  return (e, c) => {
    const [p, b] = [u(c, e, 0), c.view.bytes]
    let [hay, ndl] = [
      rstr(b, p),
      sub ? rstr(b, u(c, e, 1)) : String.fromCharCode(u(c, e, 1) & 0xff),
    ]
    if (low) {
      ;[hay, ndl] = [hay.toLowerCase(), ndl.toLowerCase()]
    }
    const i = last ? hay.lastIndexOf(ndl) : hay.indexOf(ndl)
    return i < 0 ? 0 : (p + i) | 0
  }
}
function nul(sized: boolean): Fn {
  return (e, c) => {
    const p = u(c, e, 0)
    if ((!sized || u(c, e, 1) > 0) && p < c.view.byteLength) {
      c.view.bytes[p] = 0
    }
    return 0
  }
}
function zeroAt(idx: number, n: number): Fn {
  return (e, c) => {
    const p = u(c, e, idx)
    if (p && p + n <= c.view.byteLength) {
      c.view.bytes.fill(0, p, p + n)
    }
    return 0
  }
}
function setAttr(idx: number): Fn {
  return (e, c) => {
    const a = u(c, e, 0)
    if (a) {
      c.writeU32(a, u(c, e, idx))
    }
    return 0
  }
}
function caseMap(lo: number, hi: number, delta: number): Fn {
  return (e, c) => {
    const x = u(c, e, 0) & 0xff
    return x >= lo && x <= hi ? x + delta : x
  }
}

const GROUPS: ReadonlyArray<readonly [string, Fn]> = [
  [
    "pthread_attr_destroy pthread_mutexattr_destroy pthread_getschedparam " +
      "pthread_kill pthread_attr_setdetachstate pthread_condattr_init " +
      "pthread_condattr_destroy pthread_condattr_setclock sched_yield " +
      "nanosleep usleep sleep __cxa_atexit __cxa_finalize __gmon_start__ " +
      "_ITM_RU1 _ITM_RU4 _ITM_addUserCommitAction _ITM_memcpyRnWt " +
      "_ITM_memcpyRtWn _ZGTtdlPv _ZGTtnaj dlsym dlclose dlerror " +
      "dl_iterate_phdr syscall srand rand getppid alarm getenv printf " +
      "fprintf vfprintf __fprintf_chk __printf_chk clearerr setbuf rewind " +
      "putchar __isoc99_sscanf __isoc99_fscanf sscanf puts fputs fputc putc " +
      "fgets fread fwrite fopen fopen64 freopen fclose fdopen ferror fflush " +
      "setvbuf popen asctime asctime_r ctime_r gmtime gmtime_r localtime " +
      "localtime_r timegm getcwd realpath opendir closedir readdir munmap " +
      "mprotect madvise",
    retVal(0),
  ],
  [
    "ungetc getchar fgetc getc fseek ftell fileno pclose ioctl chdir open " +
      "open64 creat read write close lseek ftruncate access chmod chown " +
      "lchown symlink link mount unlink mkfifo rename utime utimes mkdir " +
      "rmdir scandir readlink pathconf mmap __xstat __lxstat __xstat64 " +
      "__lxstat64 __xmknod",
    retVal(-1),
  ],
  ["sprintf __sprintf_chk __vsprintf_chk vsprintf", nul(false)],
  ["snprintf vsnprintf __snprintf_chk __vsnprintf_chk", nul(true)],
]

export function createHostLibcShims(options?: {
  readonly clockNs?: (clockId: number) => bigint
  readonly defaultStackSize?: number
  readonly allocator?: HostAllocator
}): Record<string, Fn> {
  const clockNs = options?.clockNs ?? defaultClockNs
  const defStack = options?.defaultStackSize ?? 1024 * 1024
  const alloc = options?.allocator
  const sizes = new Map<number, number>()
  let [errnoPtr, strerrorPtr, nextDl] = [0, 0, 0x10_00]

  function clk(id: number): readonly [number, number] {
    const ns = clockNs(id)
    return ns >= 0n
      ? [
          Number((ns / 1_000_000_000n) & 0xff_ff_ff_ffn),
          Number(ns % 1_000_000_000n),
        ]
      : [0, 0]
  }
  function allocMem(n: number): number {
    if (!alloc) {
      return 0
    }
    const req = Math.max(1, n)
    const p = alloc.alloc(req) >>> 0
    if (p) {
      sizes.set(p, req)
    }
    return p
  }
  function freeMem(p: number): void {
    const q = p >>> 0
    if (q) {
      sizes.delete(q)
      alloc?.free(q)
    }
  }
  function openDl(): number {
    return nextDl++ >>> 0
  }

  const shims: Record<string, Fn> = {}
  for (const [names, fn] of GROUPS) {
    for (const name of names.split(" ")) {
      shims[name] = fn
    }
  }
  return Object.assign(shims, {
    clock_gettime: (e, c) => {
      const tp = u(c, e, 1)
      if (tp) {
        const [s, ns] = clk(u(c, e, 0))
        c.writeU32(tp, s)
        c.writeU32(tp + 4, ns)
      }
      return 0
    },
    gettimeofday: (e, c) => {
      const [tv, tz, [s, ns]] = [
        u(c, e, 0),
        u(c, e, 1),
        clk(P2W_CLOCK_REALTIME),
      ]
      if (tv) {
        c.writeU32(tv, s)
        c.writeU32(tv + 4, Math.floor(ns / 1000))
      }
      if (tz) {
        c.writeU32(tz, 0)
        c.writeU32(tz + 4, 0)
      }
      return 0
    },
    time: (e, c) => {
      const [[s], out] = [clk(P2W_CLOCK_REALTIME), u(c, e, 0)]
      if (out) {
        c.writeU32(out, s)
      }
      return s
    },
    pthread_attr_init: (e, c) => {
      const a = u(c, e, 0)
      if (a) {
        c.view.bytes.fill(0, a, Math.min(a + 36, c.view.byteLength))
        c.writeU32(a, defStack)
      }
      return 0
    },
    pthread_attr_setstack: setAttr(2),
    pthread_attr_setstacksize: setAttr(1),
    pthread_attr_getstacksize: (e, c) => {
      const [a, out] = [u(c, e, 0), u(c, e, 1)]
      if (out) {
        c.writeU32(out, a ? c.readU32(a) : defStack)
      }
      return 0
    },
    memcpy: memCopy,
    memmove: memCopy,
    memset: (e, c) => {
      const [d, v, n, b] = [
        u(c, e, 0),
        u(c, e, 1) & 0xff,
        u(c, e, 2),
        c.view.bytes,
      ]
      chk(b, d, n)
      b.fill(v, d, d + n)
      return d | 0
    },
    bzero: (e, c) => {
      const [d, n, b] = [u(c, e, 0), u(c, e, 1), c.view.bytes]
      chk(b, d, n)
      b.fill(0, d, d + n)
      return 0
    },
    memcmp: (e, c) => {
      const [a, b0, n, b] = [u(c, e, 0), u(c, e, 1), u(c, e, 2), c.view.bytes]
      chk(b, a, n)
      chk(b, b0, n)
      for (let i = 0; i < n; i += 1) {
        const d = (b[a + i] ?? 0) - (b[b0 + i] ?? 0)
        if (d) {
          return d < 0 ? -1 : 1
        }
      }
      return 0
    },
    memchr: (e, c) => {
      const [p, n, b] = [u(c, e, 0), u(c, e, 2), c.view.bytes]
      chk(b, p, n)
      const i = b.subarray(p, p + n).indexOf(u(c, e, 1) & 0xff)
      return i < 0 ? 0 : (p + i) | 0
    },
    strlen: (e, c) => slen(c.view.bytes, u(c, e, 0)) | 0,
    strnlen: (e, c) => slen(c.view.bytes, u(c, e, 0), u(c, e, 1)) | 0,
    strcmp: cmpStr(false, false),
    strncmp: cmpStr(true, false),
    strcasecmp: cmpStr(false, true),
    strncasecmp: cmpStr(true, true),
    strcpy: strCopy(false, false, false),
    stpcpy: strCopy(false, false, true),
    strcat: strCopy(true, false, false),
    strncat: strCopy(true, true, false),
    strncpy: (e, c) => {
      const [d, s, n, b] = [u(c, e, 0), u(c, e, 1), u(c, e, 2), c.view.bytes]
      chk(b, d, n)
      const k = Math.min(n, slen(b, s, n))
      b.copyWithin(d, s, s + k)
      b.fill(0, d + k, d + n)
      return d | 0
    },
    strchr: strFind(false, false, false),
    strrchr: strFind(false, true, false),
    strstr: strFind(true, false, false),
    strcasestr: strFind(true, false, true),
    strpbrk: (e, c) => {
      const [hay, b] = [u(c, e, 0), c.view.bytes]
      const [val, acc] = [rstr(b, hay), rstr(b, u(c, e, 1))]
      for (let i = 0; i < val.length; i += 1) {
        if (acc.includes(val[i] ?? "")) {
          return (hay + i) | 0
        }
      }
      return 0
    },
    strdup: (e, c) => {
      const s = rstr(c.view.bytes, u(c, e, 0))
      const p = allocMem(s.length + 1)
      if (p) {
        wstr(c.view.bytes, p, s)
      }
      return p | 0
    },
    strtol: (e, c) => {
      const [p, ep, b] = [u(c, e, 0), u(c, e, 1), u(c, e, 2)]
      const m = /^\s*[+-]?(?:0[xX][0-9a-fA-F]+|[0-9a-zA-Z]+)/.exec(
        rstr(c.view.bytes, p)
      )
      const raw = m?.[0].trimStart() ?? ""
      const base = b || (raw.startsWith("0x") || raw.startsWith("0X") ? 16 : 10)
      const val = raw ? Number.parseInt(raw, base) : 0
      if (ep) {
        c.writeU32(ep, (p + (m ? m[0].length : 0)) >>> 0)
      }
      return (Number.isNaN(val) ? 0 : val) | 0
    },
    strtod: (e, c) =>
      Number.parseFloat(rstr(c.view.bytes, u(c, e, 0)).trimStart()) || 0,
    tolower: caseMap(65, 90, 32),
    toupper: caseMap(97, 122, -32),
    malloc: (e, c) => allocMem(u(c, e, 0)) | 0,
    free: (e, c) => {
      freeMem(u(c, e, 0))
      return 0
    },
    calloc: (e, c) => {
      const n = u(c, e, 0) * u(c, e, 1)
      const p = n > 0xff_ff_ff_ff ? 0 : allocMem(n)
      if (p && n) {
        chk(c.view.bytes, p, n)
        c.view.bytes.fill(0, p, p + n)
      }
      return p | 0
    },
    realloc: (e, c) => {
      const [oldP, n] = [u(c, e, 0), u(c, e, 1)]
      if (!oldP) {
        return allocMem(n) | 0
      }
      if (!n) {
        freeMem(oldP)
        return 0
      }
      const next = allocMem(n)
      const k = next ? Math.min(sizes.get(oldP) ?? 0, n) : 0
      if (k) {
        chk(c.view.bytes, oldP, k)
        chk(c.view.bytes, next, k)
        c.view.bytes.copyWithin(next, oldP, oldP + k)
      }
      if (next) {
        freeMem(oldP)
      }
      return next | 0
    },
    malloc_usable_size: (e, c) => sizes.get(u(c, e, 0)) ?? 0,
    __errno_location: () => (errnoPtr ||= allocMem(4)) | 0,
    abort: trap("host libc abort"),
    _exit: trap("host libc _exit"),
    __stack_chk_fail: trap("host libc __stack_chk_fail"),
    dlopen: openDl,
    dlmopen: openDl,
    dladdr: zeroAt(1, 16),
    getrusage: zeroAt(1, 72),
    gettext: (e, c) => c.readArg(e, 0) | 0,
    vasprintf: (e, c) => {
      const sp = u(c, e, 0)
      if (sp) {
        c.writeU32(sp, 0)
      }
      return -1
    },
    feof: retVal(1),
    sysconf: (e, c) => SYSCONF[c.readArg(e, 0) | 0] ?? -1,
    strerror: (e, c) => {
      strerrorPtr ||= allocMem(48)
      if (strerrorPtr) {
        wstr(c.view.bytes, strerrorPtr, ERRNO[c.readArg(e, 0) | 0] ?? "Unknown")
      }
      return strerrorPtr | 0
    },
  } satisfies Record<string, Fn>)
}

function wrapDirect(name: string, fn: HostDirectFunction): Fn {
  return (esp, ctx) => {
    const args = Array.from({ length: 6 }, (_v, i) => {
      const p = (esp + 4 + i * 4) >>> 0
      return p + 4 <= ctx.view.byteLength ? ctx.readU32(p) : 0
    })
    try {
      return fn(...args) ?? 0
    } catch (error) {
      throw new Error(`wasm import env.${name}: ${errorMessage(error)}`, {
        cause: error,
      })
    }
  }
}

export class WasmImportResolver {
  private readonly opts: WasmImportResolverOptions
  private readonly cache = new WeakMap<WebAssembly.Module, WasmImportPlan>()
  constructor(opts: WasmImportResolverOptions = {}) {
    this.opts = opts
  }

  plan(module: WebAssembly.Module): WasmImportPlan {
    const hit = this.cache.get(module)
    if (hit) {
      return hit
    }
    const o = this.opts
    const rtNames = o.runtimeExportNames ?? new Set<string>()
    const hostFns = Object.assign(
      createHostLibcShims({
        clockNs: o.clockNs,
        defaultStackSize: o.defaultStackSize,
        allocator: o.hostAllocator,
      }),
      o.hostFunctions ?? {}
    )
    const policy = o.unresolvedPolicy ?? "error"
    const bindings: Array<WasmImportBinding> = []
    const unresolved: Array<UnresolvedWasmImport> = []
    for (const { module: mod, name, kind } of WebAssembly.Module.imports(
      module
    )) {
      if (kind === "memory" && mod === "env" && name === "memory") {
        bindings.push({ module: mod, name, kind: "memory" })
      } else if (kind !== "function") {
        unresolved.push({ module: mod, name, kind })
      } else if (rtNames.has(name)) {
        bindings.push({ module: mod, name, kind: "runtime" })
      } else if (hostFns[name]) {
        bindings.push({
          module: mod,
          name,
          kind: "host",
          handler: hostFns[name],
        })
      } else if (o.sdlImports?.[name] || o.steamImports?.[name]) {
        const sdl = o.sdlImports?.[name]
        const fn = sdl ?? o.steamImports?.[name]
        if (fn) {
          bindings.push({
            module: mod,
            name,
            kind: sdl ? "sdl" : "steam",
            handler: wrapDirect(name, fn),
          })
        }
      } else {
        unresolved.push({ module: mod, name, kind })
        if (policy === "stub") {
          bindings.push({ module: mod, name, kind: "stub" })
        }
      }
    }
    if (unresolved.length && policy === "error") {
      throw new UnresolvedWasmImportsError(unresolved)
    }
    const plan: WasmImportPlan = { module, bindings, unresolved }
    this.cache.set(module, plan)
    return plan
  }

  instantiateImportObject(
    plan: WasmImportPlan,
    options: {
      readonly memory: WebAssembly.Memory
      readonly runtimeExports?: Readonly<
        Record<string, WebAssembly.ExportValue>
      >
    }
  ): Record<string, Record<string, WebAssembly.ImportValue>> {
    const { memory } = options
    if (!isSharedArrayBuffer(memory.buffer)) {
      throw new Error("wasm loader requires a shared WebAssembly.Memory")
    }
    const view = new WasmMemory(memory)
    const ctx: Ctx = {
      memory,
      view,
      readArg: (esp, i) => view.u32((esp + 4 + i * 4) >>> 0),
      readU32: (p) => view.u32(p),
      writeU32: (p, v) => view.setU32(p, v),
      readU64: (p) => BigInt(view.u32(p)) | (BigInt(view.u32(p + 4)) << 32n),
      writeU64: (p, v) => {
        view.setU32(p, Number(v & 0xff_ff_ff_ffn))
        view.setU32(p + 4, Number((v >> 32n) & 0xff_ff_ff_ffn))
      },
      clockNs: this.opts.clockNs ?? defaultClockNs,
    }
    const result: Record<string, Record<string, WebAssembly.ImportValue>> = {}
    for (const b of plan.bindings) {
      const target = (result[b.module] ??= {})
      if (b.kind === "memory") {
        target[b.name] = memory
      } else if (b.kind === "runtime") {
        const fn = options.runtimeExports?.[b.name]
        if (typeof fn !== "function") {
          throw new Error(`wasm import ${b.module}.${b.name} missing`)
        }
        target[b.name] = fn
      } else if (b.kind === "stub") {
        const item = { module: b.module, name: b.name, kind: "function" }
        target[b.name] = () => {
          this.opts.onUnresolvedCall?.(item)
          throw new Error(`unresolved wasm import: ${b.module}.${b.name}`)
        }
      } else if (b.handler) {
        const { handler } = b
        target[b.name] = (esp: number) => {
          const v = handler(esp | 0, ctx)
          return typeof v === "number" ? v | 0 : 0
        }
      }
    }
    return result
  }
}

export const runtimeExportNameSet = moduleFunctionExports

export function createSharedAtomicHostAllocator(layout: {
  readonly buffer: SharedArrayBuffer
  readonly hostHeapBase: number
  readonly hostHeapSize: number
}): HostAllocator {
  if (layout.hostHeapSize <= 0) {
    throw new Error("shared host heap is not configured")
  }
  const [metaIdx, start, end] = [
    layout.hostHeapBase / 4,
    layout.hostHeapBase + 64,
    layout.hostHeapBase + 64 + layout.hostHeapSize,
  ]
  const ints = new Int32Array(layout.buffer)
  return {
    alloc(req: number): number {
      const sz = (Math.max(1, req) + 7) & ~7
      const p = (start + (Atomics.add(ints, metaIdx, sz) >>> 0) + 7) & ~7
      if (p < start || p + sz > end || p + sz > layout.buffer.byteLength) {
        throw new RangeError("shared host allocator out of memory")
      }
      return p
    },
    free(): void {},
  }
}
