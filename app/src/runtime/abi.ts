// Shared-memory ABI constants. Keep in sync with runtime/threads/include/p2w_runtime_abi.h.
// Layout offsets are byte offsets inside the shared WebAssembly.Memory.

export const RUNTIME_CONFIG_MAGIC = 0x50_32_57_54
export const RUNTIME_CONFIG_VERSION = 1

export const THREAD_DESC_SIZE = 128
export const MAX_KEYS = 64
export const TCB_SIZE = 64
export const KEY_VALUES_BYTES = MAX_KEYS * 4
export const JOBQ_HEADER_SIZE = 32
export const JOBQ_CELL_SIZE = 8

export const ThreadState = {
  FREE: 0,
  RESERVED: 1,
  STARTING: 2,
  RUNNING: 3,
  EXITED: 4,
} as const

export type ThreadStateValue = (typeof ThreadState)[keyof typeof ThreadState]

export function asThreadState(value: number): ThreadStateValue {
  switch (value) {
    case ThreadState.FREE:
      return ThreadState.FREE
    case ThreadState.RESERVED:
      return ThreadState.RESERVED
    case ThreadState.STARTING:
      return ThreadState.STARTING
    case ThreadState.RUNNING:
      return ThreadState.RUNNING
    case ThreadState.EXITED:
      return ThreadState.EXITED
    default:
      throw new Error(`unknown thread state: ${value}`)
  }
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
  fsBase: 36,
  gsBase: 40,
  detach: 44,
  exited: 48,
  result: 52,
  joinFutex: 56,
  namePtr: 60,
  serviceStackTop: 64,
  tlsTp: 68,
  reserved: 72,
} as const

export const ConfigField = {
  magic: 0,
  version: 4,
  descBase: 8,
  descCount: 12,
  descStride: 16,
  jobqBase: 20,
  jobqCapacity: 24,
  tlsDescBase: 28,
  tlsDescCount: 32,
  tlsTpoffBase: 36,
  tlsTotal: 40,
  tlsSlotBase: 44,
  tlsSlotStride: 48,
  keysBase: 52,
  nextTid: 56,
  mainTid: 60,
  scratchBase: 64,
  userBase: 68,
  unalignedLock: 72,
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
  reserved: 20,
  headerBytes: 32,
  cellSize: 8,
} as const

export const KeyTableField = {
  lock: 0,
  reserved: 4,
  keysOffset: 16,
  entrySize: 8,
  bytes: 16 + MAX_KEYS * 8,
} as const

export const TcbField = {
  self: 0,
  tid: 4,
  errno: 8,
  flags: 12,
  dtv: 16,
  size: 64,
} as const

export const TlsModuleDescField = {
  tdataAddr: 0,
  tdataSize: 4,
  tbssSize: 8,
  align: 12,
  size: 16,
} as const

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

export const P2W_CLOCK_REALTIME = 0
export const P2W_CLOCK_MONOTONIC = 1

export const PTHREAD_ATTR_SIZE = 36
export const PTHREAD_STACK_MIN = 16_384
export const PthreadCreate = {
  JOINABLE: 0,
  DETACHED: 1,
} as const

export const PthreadScope = {
  SYSTEM: 0,
  PROCESS: 1,
} as const

export const PthreadInheritSched = {
  INHERIT: 0,
  EXPLICIT: 1,
} as const

export const RuntimeExportNames = [
  "___tls_get_addr",
  "__atomic_unaligned_rmw",
  "__errno_location",
  "__futex_wait32",
  "__futex_wait64",
  "__futex_wake",
  "__pthread_key_create",
  "__sigsetjmp",
  "__tls_get_addr",
  "alarm",
  "clock",
  "clock_gettime",
  "futex_wait",
  "futex_wake",
  "gettimeofday",
  "nanosleep",
  "p2w_clock_nsec",
  "p2w_clock_sec",
  "p2w_current_stack_base",
  "p2w_current_stack_size",
  "p2w_current_tid",
  "p2w_current_tls_tp",
  "p2w_futex_wait32",
  "p2w_futex_wait64",
  "p2w_futex_wake",
  "p2w_runtime_attach",
  "p2w_runtime_init",
  "p2w_runtime_version",
  "p2w_thread_begin",
  "p2w_thread_finish",
  "p2w_tls_tpoff",
  "pthread_attr_destroy",
  "pthread_attr_getdetachstate",
  "pthread_attr_getguardsize",
  "pthread_attr_getinheritsched",
  "pthread_attr_getschedparam",
  "pthread_attr_getscope",
  "pthread_attr_getstack",
  "pthread_attr_getstacksize",
  "pthread_attr_init",
  "pthread_attr_setdetachstate",
  "pthread_attr_setguardsize",
  "pthread_attr_setinheritsched",
  "pthread_attr_setschedparam",
  "pthread_attr_setscope",
  "pthread_attr_setstack",
  "pthread_attr_setstacksize",
  "pthread_cancel",
  "pthread_cond_broadcast",
  "pthread_cond_destroy",
  "pthread_cond_init",
  "pthread_cond_signal",
  "pthread_cond_timedwait",
  "pthread_cond_wait",
  "pthread_condattr_destroy",
  "pthread_condattr_getclock",
  "pthread_condattr_getpshared",
  "pthread_condattr_init",
  "pthread_condattr_setclock",
  "pthread_condattr_setpshared",
  "pthread_create",
  "pthread_detach",
  "pthread_equal",
  "pthread_exit",
  "pthread_getschedparam",
  "pthread_getspecific",
  "pthread_join",
  "pthread_key_create",
  "pthread_key_delete",
  "pthread_kill",
  "pthread_mutex_destroy",
  "pthread_mutex_init",
  "pthread_mutex_lock",
  "pthread_mutex_timedlock",
  "pthread_mutex_trylock",
  "pthread_mutex_unlock",
  "pthread_mutexattr_destroy",
  "pthread_mutexattr_getpshared",
  "pthread_mutexattr_gettype",
  "pthread_mutexattr_init",
  "pthread_mutexattr_setpshared",
  "pthread_mutexattr_settype",
  "pthread_once",
  "pthread_rwlock_destroy",
  "pthread_rwlock_init",
  "pthread_rwlock_rdlock",
  "pthread_rwlock_tryrdlock",
  "pthread_rwlock_trywrlock",
  "pthread_rwlock_unlock",
  "pthread_rwlock_wrlock",
  "pthread_self",
  "pthread_setaffinity_np",
  "pthread_setname_np",
  "pthread_setschedparam",
  "pthread_setspecific",
  "pthread_timedjoin_np",
  "pthread_tryjoin_np",
  "pthread_yield",
  "sched_get_priority_max",
  "sched_get_priority_min",
  "sched_yield",
  "sem_destroy",
  "sem_init",
  "sem_post",
  "sem_timedwait",
  "sem_trywait",
  "sem_wait",
  "semctl",
  "semget",
  "semop",
  "sigaction",
  "sigaddset",
  "sigemptyset",
  "siglongjmp",
  "signal",
  "sigprocmask",
  "sleep",
  "syscall",
  "time",
  "usleep",
  "wait",
  "waitpid",
] as const

export type RuntimeExportName = (typeof RuntimeExportNames)[number]
