#ifndef P2W_RUNTIME_ABI_H
#define P2W_RUNTIME_ABI_H

#include <stdint.h>

enum {
  P2W_RUNTIME_CONFIG_MAGIC = 0x50325754u,
  P2W_RUNTIME_CONFIG_VERSION = 1u,
  P2W_THREAD_DESC_SIZE = 128u,
  P2W_MAX_KEYS = 64u,
  P2W_TCB_SIZE = 64u,
  P2W_KEY_VALUES_BYTES = P2W_MAX_KEYS * 4u,
  P2W_JOBQ_HEADER_SIZE = 32u,
  P2W_JOBQ_CELL_SIZE = 8u,
  P2W_THREAD_STATE_FREE = 0u,
  P2W_THREAD_STATE_RESERVED = 1u,
  P2W_THREAD_STATE_STARTING = 2u,
  P2W_THREAD_STATE_RUNNING = 3u,
  P2W_THREAD_STATE_EXITED = 4u,
  P2W_EAGAIN = 11, P2W_ENOMEM = 12, P2W_EBUSY = 16,
  P2W_EINVAL = 22, P2W_EDEADLK = 35, P2W_ESRCH = 3,
  P2W_EPERM = 1, P2W_ETIMEDOUT = 110, P2W_EINTR = 4,
  P2W_ENOSYS = 38, P2W_ECHILD = 10,
  P2W_CLOCK_REALTIME = 0, P2W_CLOCK_MONOTONIC = 1,
  P2W_MUTEX_NORMAL = 0u, P2W_MUTEX_RECURSIVE = 1u,
  P2W_MUTEX_ERRORCHECK = 2u, P2W_MUTEX_ADAPTIVE = 3u,
  P2W_PTHREAD_ATTR_SIZE = 36u,
  P2W_PTHREAD_STACK_MIN = 16384u,
  P2W_PTHREAD_CREATE_JOINABLE = 0u,
  P2W_PTHREAD_CREATE_DETACHED = 1u,
  P2W_PTHREAD_SCOPE_SYSTEM = 0u,
  P2W_PTHREAD_SCOPE_PROCESS = 1u,
  P2W_PTHREAD_INHERIT_SCHED = 0u,
  P2W_PTHREAD_EXPLICIT_SCHED = 1u,
  P2W_CONDATTR_CLOCK_MASK = 0x1u,
  P2W_CONDATTR_PSHARED_BIT = 0x100u
};

typedef struct P2wThreadDesc {
  uint32_t tid, state, entry_addr, arg;
  uint32_t stack_base, stack_size, stack_top;
  uint32_t tls_block, tls_size;
  uint32_t fs_base, gs_base, detach, exited;
  uint32_t result, join_futex, name_ptr;
  uint32_t service_stack_top, tls_tp;
  uint32_t reserved[13];
  uint32_t pad;
} P2wThreadDesc;

typedef struct P2wTcb {
  uint32_t self, tid, errno_value, flags, dtv, stack_canary;
  uint32_t reserved[10];
} P2wTcb;

typedef struct P2wTlsModuleDesc {
  uint32_t tdata_addr, tdata_size, tbss_size, align;
} P2wTlsModuleDesc;

typedef struct P2wJobCell {
  uint32_t seq, payload;
} P2wJobCell;

typedef struct P2wJobQueue {
  uint32_t tail, head, capacity, mask, stop;
  uint32_t reserved[3];
  P2wJobCell cells[];
} P2wJobQueue;

typedef struct P2wKeyEntry {
  uint32_t in_use, destructor;
} P2wKeyEntry;

typedef struct P2wKeyTable {
  uint32_t lock;
  uint32_t reserved[3];
  P2wKeyEntry keys[P2W_MAX_KEYS];
} P2wKeyTable;

typedef struct P2wRuntimeConfig {
  uint32_t magic, version, desc_base, desc_count, desc_stride;
  uint32_t jobq_base, jobq_capacity;
  uint32_t tls_desc_base, tls_desc_count, tls_tpoff_base;
  uint32_t tls_total, tls_slot_base, tls_slot_stride, keys_base;
  uint32_t next_tid, main_tid, scratch_base, user_base, unaligned_lock;
  uint32_t default_stack_size, max_stack_size;
  uint32_t reserved[11];
} P2wRuntimeConfig;

typedef struct P2wMutex {
  uint32_t state, owner, recursion, type;
} P2wMutex;

typedef struct P2wPthreadAttr {
  uint32_t stacksize, detachstate, guardsize, stackaddr;
  uint32_t sched_priority, inheritsched, scope;
  uint32_t cpuset_size, reserved;
} P2wPthreadAttr;

typedef struct P2wCond {
  uint32_t seq, waiters, clock_id, reserved;
} P2wCond;

typedef struct P2wOnce {
  uint32_t state;
  uint32_t reserved[3];
} P2wOnce;

typedef struct P2wSem {
  uint32_t count, waiters, pshared, reserved;
} P2wSem;

_Static_assert(sizeof(P2wThreadDesc) == P2W_THREAD_DESC_SIZE, "desc");
_Static_assert(sizeof(P2wSem) == 16, "sem");
_Static_assert(sizeof(P2wTcb) == P2W_TCB_SIZE, "tcb");
_Static_assert(sizeof(P2wRuntimeConfig) == 128, "config");
_Static_assert(sizeof(P2wTlsModuleDesc) == 16, "tls desc");
_Static_assert(sizeof(P2wPthreadAttr) == P2W_PTHREAD_ATTR_SIZE, "attr");
_Static_assert(sizeof(P2wJobCell) == P2W_JOBQ_CELL_SIZE, "cell");
_Static_assert(sizeof(P2wJobQueue) == P2W_JOBQ_HEADER_SIZE, "jobq");
_Static_assert(sizeof(P2wKeyTable) == 16 + P2W_MAX_KEYS * 8, "keys");

#endif
