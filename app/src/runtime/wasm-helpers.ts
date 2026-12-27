import { P2W_CLOCK_REALTIME } from "./abi.ts"

export type WasmNumberFunction = (...args: Array<number>) => number
export type WasmInput = Uint8Array | ArrayBuffer | WebAssembly.Module

export interface SharedShimOptions {
  readonly unresolvedPolicy?: "error" | "stub"
  readonly sdlShared?: SharedArrayBuffer
  readonly gpuCommands?: SharedArrayBuffer
  readonly d3d9Shared?: SharedArrayBuffer
  readonly d3d9Width?: number
  readonly d3d9Height?: number
  readonly d3d9FixtureShaders?: boolean
}

export function alignUp(v: number, align: number): number {
  return Math.ceil(v / align) * align
}
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
export function isWasmFunction(
  v: WebAssembly.ExportValue | undefined
): v is WasmNumberFunction {
  return typeof v === "function"
}
export function getWasmFunction(
  inst: WebAssembly.Instance,
  name: string
): WasmNumberFunction {
  const fn = inst.exports[name]
  if (!isWasmFunction(fn)) {
    throw new Error(`wasm module missing function export ${name}`)
  }
  return fn
}
export function hasWasmFunction(
  inst: WebAssembly.Instance,
  name: string
): boolean {
  return typeof inst.exports[name] === "function"
}
export function isMutableGlobal(
  v: WebAssembly.ExportValue | undefined
): v is WebAssembly.Global {
  return typeof v === "object" && v !== null && "value" in v
}
function setNumGlobal(
  inst: WebAssembly.Instance,
  name: string,
  val: number,
  req: boolean
): void {
  const g = inst.exports[name]
  if (g === undefined && !req) {
    return
  }
  if (!isMutableGlobal(g) || typeof g.value !== "number") {
    throw new Error(`wasm ${name} is not a mutable i32 global`)
  }
  g.value = val
}
export function setStackPointer(inst: WebAssembly.Instance, v: number): void {
  setNumGlobal(inst, "__stack_pointer", v, true)
}
export function setEntryStackPointer(
  inst: WebAssembly.Instance,
  v: number
): void {
  setNumGlobal(inst, "__stack_pointer", v, false)
  setNumGlobal(inst, "esp", v, false)
}
export function getI32Global(inst: WebAssembly.Instance, name: string): number {
  const g = inst.exports[name]
  if (!isMutableGlobal(g) || typeof g.value !== "number") {
    throw new Error(`wasm module missing numeric global ${name}`)
  }
  return g.value | 0
}
function hasTag(v: unknown, tag: string): boolean {
  return (
    typeof v === "object" &&
    v !== null &&
    Object.prototype.toString.call(v) === tag
  )
}
export function isSharedArrayBuffer(v: unknown): v is SharedArrayBuffer {
  return hasTag(v, "[object SharedArrayBuffer]")
}
export function requireSharedArrayBuffer(v: unknown): SharedArrayBuffer {
  if (!isSharedArrayBuffer(v)) {
    throw new Error("expected a SharedArrayBuffer-backed WebAssembly.Memory")
  }
  return v
}
export function isWasmModuleInput(v: unknown): v is WebAssembly.Module {
  return hasTag(v, "[object WebAssembly.Module]")
}
export function compileWasmInput(
  input: WasmInput,
  compile: (b: Uint8Array) => Promise<WebAssembly.Module> = (b) =>
    WebAssembly.compile(b)
): Promise<WebAssembly.Module> {
  if (isWasmModuleInput(input)) {
    return Promise.resolve(input)
  }
  return compile(
    !("buffer" in input) && "byteLength" in input
      ? new Uint8Array(input)
      : input
  )
}
export function moduleFunctionExports(mod: WebAssembly.Module): Set<string> {
  return new Set(
    WebAssembly.Module.exports(mod).flatMap((e) =>
      e.kind === "function" ? [e.name] : []
    )
  )
}
export function defaultClockNs(clockId: number): bigint {
  return clockId === P2W_CLOCK_REALTIME
    ? BigInt(Date.now()) * 1_000_000n
    : BigInt(Math.floor(performance.now() * 1_000_000))
}
export function writeHostArgs(
  ints: Int32Array,
  scratch: number,
  args: ReadonlyArray<number>
): void {
  const b = scratch / 4
  ints[b] = 0
  for (let i = 0; i < args.length; i += 1) {
    ints[b + 1 + i] = args[i] ?? 0
  }
}
export function isBrowserMainThread(): boolean {
  return typeof document !== "undefined"
}
export function assertBlockingWaitAllowed(op: string): void {
  if (isBrowserMainThread()) {
    throw new Error(`${op}: Atomics.wait unavailable on browser main thread`)
  }
}
