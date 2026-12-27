export const RUNTIME_CONFIG_MAGIC = 0x50_32_57_54
export const RUNTIME_CONFIG_VERSION = 1
export const THREAD_DESC_SIZE = 128
export const MAX_KEYS = 64
export const TCB_SIZE = 64
export const KEY_VALUES_BYTES = MAX_KEYS * 4
export const P2W_CLOCK_REALTIME = 0
export const P2W_CLOCK_MONOTONIC = 1

export const ThreadState = {
  FREE: 0,
  RESERVED: 1,
  STARTING: 2,
  RUNNING: 3,
  EXITED: 4,
} as const
export type ThreadStateValue = (typeof ThreadState)[keyof typeof ThreadState]

const STATES: ReadonlyArray<ThreadStateValue> = [0, 1, 2, 3, 4]
export function asThreadState(v: number): ThreadStateValue {
  const s = STATES[v]
  if (s === undefined) {
    throw new Error(`unknown thread state: ${v}`)
  }
  return s
}

export const ThreadDescField = {
  tid: 0,
  state: 4,
  entryAddr: 8,
  arg: 12,
  stackBase: 16,
  stackSize: 20,
  stackTop: 24,
  tlsBlock: 28,
  tlsSize: 32,
  detach: 44,
  exited: 48,
  result: 52,
  joinFutex: 56,
  serviceStackTop: 64,
  tlsTp: 68,
} as const
export const ConfigField = {
  defaultStackSize: 76,
  maxStackSize: 80,
  size: 128,
} as const
export const JobQueueField = {
  tail: 0,
  head: 4,
  capacity: 8,
  mask: 12,
  stop: 16,
  headerBytes: 32,
  cellSize: 8,
} as const
export const KeyTableField = { bytes: 16 + MAX_KEYS * 8 } as const
export const TlsModuleDescField = { size: 16 } as const
export const RuntimeError = {
  EPERM: 1,
  ESRCH: 3,
  EINTR: 4,
  EAGAIN: 11,
  ENOMEM: 12,
  EBUSY: 16,
  EINVAL: 22,
  EDEADLK: 35,
  ETIMEDOUT: 110,
} as const
