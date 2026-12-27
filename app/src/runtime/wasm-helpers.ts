export type WasmNumberFunction = (...args: Array<number>) => number

export function isWasmFunction(
  value: WebAssembly.ExportValue | undefined
): value is WasmNumberFunction {
  return typeof value === "function"
}

export function getWasmFunction(instance: WebAssembly.Instance, name: string): WasmNumberFunction {
  const value = instance.exports[name]
  if (!isWasmFunction(value)) {
    throw new Error(`wasm module missing function export ${name}`)
  }
  return value
}

export function hasWasmFunction(instance: WebAssembly.Instance, name: string): boolean {
  return isWasmFunction(instance.exports[name])
}

export function isMutableGlobal(
  value: WebAssembly.ExportValue | undefined
): value is WebAssembly.Global {
  return typeof value === "object" && value !== null && "value" in value
}

export function setStackPointer(instance: WebAssembly.Instance, value: number): void {
  const global = instance.exports.__stack_pointer
  if (!isMutableGlobal(global) || typeof global.value !== "number") {
    throw new Error("wasm module does not export mutable __stack_pointer")
  }
  global.value = value
}

export function setStackPointerIfPresent(instance: WebAssembly.Instance, value: number): void {
  const global = instance.exports.__stack_pointer
  if (global === undefined) {
    return
  }
  if (!isMutableGlobal(global) || typeof global.value !== "number") {
    throw new Error("wasm module __stack_pointer is not a mutable i32 global")
  }
  global.value = value
}

export function getI32Global(instance: WebAssembly.Instance, name: string): number {
  const global = instance.exports[name]
  if (!isMutableGlobal(global) || typeof global.value !== "number") {
    throw new Error(`wasm module missing numeric global ${name}`)
  }
  return global.value | 0
}

export function isSharedArrayBuffer(value: unknown): value is SharedArrayBuffer {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.prototype.toString.call(value) === "[object SharedArrayBuffer]"
  )
}

export function requireSharedArrayBuffer(value: unknown): SharedArrayBuffer {
  if (!isSharedArrayBuffer(value)) {
    throw new Error("expected a SharedArrayBuffer-backed WebAssembly.Memory")
  }
  return value
}

export function isWasmModuleInput(value: unknown): value is WebAssembly.Module {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.prototype.toString.call(value) === "[object WebAssembly.Module]"
  )
}

export function isArrayBufferInput(value: Uint8Array | ArrayBuffer): value is ArrayBuffer {
  return !("buffer" in value) && "byteLength" in value
}

/** True on the DOM main thread (browser), false in Workers and Node. */
export function isBrowserMainThread(): boolean {
  return typeof window !== "undefined" && typeof document !== "undefined"
}

/** Explicit guard: wasm memory.atomic.wait32 and JS Atomics.wait trap on the browser main thread. */
export function assertBlockingWaitAllowed(operation: string): void {
  if (isBrowserMainThread()) {
    throw new Error(
      `${operation}: blocking wasm Atomics.wait is unavailable on the browser main thread; instantiate RuntimeHost inside a dedicated Worker (Game/Logic Worker)`
    )
  }
}
