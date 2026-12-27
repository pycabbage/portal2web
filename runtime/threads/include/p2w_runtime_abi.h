#ifndef P2W_RUNTIME_ABI_H
#define P2W_RUNTIME_ABI_H

#include <stdint.h>

/* Shared memory ABI between runtime-threads.wasm and app/src/runtime/abi.ts.
 * All fields are little-endian 32-bit words in the shared WebAssembly.Memory. */

#define P2W_RUNTIME_CONFIG_MAGIC 0x50325754u /* "P2WT" */
#define P2W_RUNTIME_CONFIG_VERSION 1u

#define P2W_THREAD_DESC_SIZE 128u
#define P2W_MAX_KEYS 64u
#define P2W_TCB_SIZE 64u
#define P2W_KEY_VALUES_BYTES (P2W_MAX_KEYS * 4u)
#define P2W_JOBQ_HEADER_SIZE 32u
#define P2W_JOBQ_CELL_SIZE 8u

/* ThreadDesc.state values */
#define P2W_THREAD_STATE_FREE 0u
#define P2W_THREAD_STATE_RESERVED 1u
#define P2W_THREAD_STATE_STARTING 2u
#define P2W_THREAD_STATE_RUNNING 3u
#define P2W_THREAD_STATE_EXITED 4u

/* errno values used by the runtime shims (Linux i386 numbers) */
#define P2W_EAGAIN 11
#define P2W_ENOMEM 12
#define P2W_EBUSY 16
#define P2W_EINVAL 22
#define P2W_EDEADLK 35
#define P2W_ESRCH 3
#define P2W_EPERM 1
#define P2W_ETIMEDOUT 110
#define P2W_EINTR 4
#define P2W_ENOSYS 38
#define P2W_ECHILD 10

/* Clock ids for p2w_clock_ns host import. */
#define P2W_CLOCK_REALTIME 0
#define P2W_CLOCK_MONOTONIC 1

typedef struct P2wThreadDesc {
  uint32_t tid;               /* 0 */
  uint32_t state;             /* 4 */
  uint32_t entry_addr;        /* 8 */
  uint32_t arg;               /* 12 */
  uint32_t stack_base;        /* 16 */
  uint32_t stack_size;        /* 20 */
  uint32_t stack_top;         /* 24 */
  uint32_t tls_block;         /* 28 */
  uint32_t tls_size;          /* 32 */
  uint32_t fs_base;           /* 36 */
  uint32_t gs_base;           /* 40 */
  uint32_t detach;            /* 44 */
  uint32_t exited;            /* 48 */
  uint32_t result;            /* 52 */
  uint32_t join_futex;        /* 56 */
  uint32_t name_ptr;          /* 60 */
  uint32_t service_stack_top; /* 64 */
  uint32_t tls_tp;            /* 68 */
  uint32_t reserved[13];      /* 72..123 (reserved for host/runtime extensions) */
  uint32_t pad;               /* 124 */
} P2wThreadDesc;

typedef struct P2wTcb {
  uint32_t self;        /* 0 */
  uint32_t tid;         /* 4 */
  uint32_t errno_value; /* 8 */
  uint32_t flags;       /* 12 */
  uint32_t dtv;         /* 16 */
  uint32_t stack_canary;/* 20 (0x14): per-thread canary for gs:[0x14] */
  uint32_t reserved[10];/* 24..63 */
} P2wTcb;

typedef struct P2wTlsModuleDesc {
  uint32_t tdata_addr;
  uint32_t tdata_size;
  uint32_t tbss_size;
  uint32_t align;
} P2wTlsModuleDesc;

typedef struct P2wJobCell {
  uint32_t seq;
  uint32_t payload;
} P2wJobCell;

typedef struct P2wJobQueue {
  uint32_t tail;     /* 0 producer next position */
  uint32_t head;     /* 4 consumer next position */
  uint32_t capacity; /* 8 power of two */
  uint32_t mask;     /* 12 capacity - 1 */
  uint32_t stop;     /* 16 idle workers exit when nonzero */
  uint32_t reserved[3]; /* 20..31 */
  P2wJobCell cells[];   /* starts at 32 */
} P2wJobQueue;

typedef struct P2wKeyEntry {
  uint32_t in_use;
  uint32_t destructor;
} P2wKeyEntry;

typedef struct P2wKeyTable {
  uint32_t lock;        /* 0: raw futex mutex state */
  uint32_t reserved[3]; /* 4..15 */
  P2wKeyEntry keys[P2W_MAX_KEYS]; /* 16..527 */
} P2wKeyTable;

typedef struct P2wRuntimeConfig {
  uint32_t magic;           /* 0 */
  uint32_t version;         /* 4 */
  uint32_t desc_base;       /* 8 */
  uint32_t desc_count;      /* 12 */
  uint32_t desc_stride;     /* 16 */
  uint32_t jobq_base;       /* 20 */
  uint32_t jobq_capacity;   /* 24 */
  uint32_t tls_desc_base;   /* 28 */
  uint32_t tls_desc_count;  /* 32 */
  uint32_t tls_tpoff_base;  /* 36 */
  uint32_t tls_total;       /* 40 aligned module TLS bytes (before TCB) */
  uint32_t tls_slot_base;   /* 44 */
  uint32_t tls_slot_stride; /* 48 */
  uint32_t keys_base;       /* 52 */
  uint32_t next_tid;        /* 56 atomic next tid, initialized to 2 */
  uint32_t main_tid;        /* 60 */
  uint32_t scratch_base;    /* 64 host cdecl scratch area */
  uint32_t user_base;       /* 68 user shared area base */
  uint32_t unaligned_lock;  /* 72 internal lock for __atomic_unaligned_rmw */
  uint32_t default_stack_size; /* 76 host configured default stack (bytes) */
  uint32_t max_stack_size;  /* 80 host configured maximum stack (bytes), pthread_create clamp */
  uint32_t reserved[11];    /* 84..127 */
} P2wRuntimeConfig;

/* Mutex/cond/rwlock/sem/once object layouts (shared memory, 4-byte aligned). */
#define P2W_MUTEX_NORMAL 0u
#define P2W_MUTEX_RECURSIVE 1u
#define P2W_MUTEX_ERRORCHECK 2u
#define P2W_MUTEX_ADAPTIVE 3u

typedef struct P2wMutex {
  uint32_t state;     /* 0 unlocked, 1 locked, 2 contended */
  uint32_t owner;     /* tid */
  uint32_t recursion;
  uint32_t type;      /* P2W_MUTEX_* from pthread_mutex_init attr */
} P2wMutex; /* 16 bytes; callers may allocate larger pthread_mutex_t */

/* pthread_attr_t ABI (i386 glibc: __SIZEOF_PTHREAD_ATTR_T = 36 bytes).
 * Our runtime owns the contents; the target only allocates the 36-byte union. */
#define P2W_PTHREAD_ATTR_SIZE 36u
#define P2W_PTHREAD_STACK_MIN 16384u
#define P2W_PTHREAD_CREATE_JOINABLE 0u
#define P2W_PTHREAD_CREATE_DETACHED 1u
#define P2W_PTHREAD_SCOPE_SYSTEM 0u
#define P2W_PTHREAD_SCOPE_PROCESS 1u
#define P2W_PTHREAD_INHERIT_SCHED 0u
#define P2W_PTHREAD_EXPLICIT_SCHED 1u

typedef struct P2wPthreadAttr {
  uint32_t stacksize;      /* 0 = host default, else requested bytes */
  uint32_t detachstate;    /* P2W_PTHREAD_CREATE_* */
  uint32_t guardsize;      /* recorded (layout guard remains fixed 4 KiB) */
  uint32_t stackaddr;      /* optional explicit stack address (recorded) */
  uint32_t sched_priority;
  uint32_t inheritsched;
  uint32_t scope;
  uint32_t cpuset_size;
  uint32_t reserved;
} P2wPthreadAttr; /* 36 bytes */

#define P2W_CONDATTR_CLOCK_MASK 0x1u
#define P2W_CONDATTR_PSHARED_BIT 0x100u

_Static_assert(sizeof(P2wPthreadAttr) == P2W_PTHREAD_ATTR_SIZE, "pthread_attr_t size");

typedef struct P2wCond {
  uint32_t seq;
  uint32_t waiters;
  uint32_t clock_id;  /* 0 CLOCK_REALTIME, 1 CLOCK_MONOTONIC (condattr) */
  uint32_t reserved;
} P2wCond; /* 16 bytes */

typedef struct P2wRwlock {
  uint32_t state; /* low 30 bits readers, bit30 writer, bit31 writer waiting */
  uint32_t seq;   /* futex sequence word */
  uint32_t reserved[6];
} P2wRwlock; /* 32 bytes */

typedef struct P2wSem {
  uint32_t count;
  uint32_t reserved[3];
} P2wSem; /* 16 bytes */

typedef struct P2wOnce {
  uint32_t state; /* 0 unstarted, 1 in progress, 2 done */
  uint32_t reserved[3];
} P2wOnce; /* 16 bytes */

_Static_assert(sizeof(P2wThreadDesc) == P2W_THREAD_DESC_SIZE, "ThreadDesc size");
_Static_assert(sizeof(P2wTcb) == P2W_TCB_SIZE, "TCB size");
_Static_assert(sizeof(P2wRuntimeConfig) == 128, "RuntimeConfig size");
_Static_assert(sizeof(P2wTlsModuleDesc) == 16, "TlsModuleDesc size");
_Static_assert(sizeof(P2wJobCell) == P2W_JOBQ_CELL_SIZE, "JobCell size");
_Static_assert(sizeof(P2wJobQueue) == P2W_JOBQ_HEADER_SIZE, "JobQueue header size");
_Static_assert(sizeof(P2wKeyTable) == 16 + P2W_MAX_KEYS * 8, "KeyTable size");

#endif
