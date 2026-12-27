#include <stdint.h>
#include "p2w_runtime_abi.h"

/* Host imports (provided by the TS host runtime on every Worker/main instance). */
__attribute__((import_module("env"), import_name("p2w_clock_ns"))) extern int64_t
p2w_clock_ns(int32_t clock_id);
__attribute__((import_module("env"), import_name("p2w_call_x86"))) extern int32_t
p2w_call_x86(uint32_t addr, uint32_t arg);

/* The config pointer is a single shared-memory word; all instances see the
 * same value. It is set once by p2w_runtime_init and re-affirmed by each
 * Worker via p2w_runtime_attach. All other per-thread state lives in
 * ThreadDesc/TCB, so runtime-threads.wasm has no per-instance mutable globals
 * besides __stack_pointer (which the host sets per slot). */
static volatile uint32_t g_config_ptr;
static uint32_t g_unaligned_fallback_lock;

static void copy_bytes(void *dst, const void *src, uint32_t n) {
  uint8_t *d = (uint8_t *)dst;
  const uint8_t *s = (const uint8_t *)src;
  for (uint32_t i = 0; i < n; ++i) d[i] = s[i];
}

static void zero_bytes(void *dst, uint32_t n) {
  uint8_t *d = (uint8_t *)dst;
  for (uint32_t i = 0; i < n; ++i) d[i] = 0;
}

void *memcpy(void *dst, const void *src, unsigned long n) {
  copy_bytes(dst, src, (uint32_t)n);
  return dst;
}

void *memset(void *dst, int c, unsigned long n) {
  uint8_t *d = (uint8_t *)dst;
  for (unsigned long i = 0; i < n; ++i) d[i] = (uint8_t)c;
  return dst;
}

void *memmove(void *dst, const void *src, unsigned long n) {
  uint8_t *d = (uint8_t *)dst;
  const uint8_t *s = (const uint8_t *)src;
  if (d < s) {
    for (unsigned long i = 0; i < n; ++i) d[i] = s[i];
  } else {
    for (unsigned long i = n; i > 0; --i) d[i - 1] = s[i - 1];
  }
  return dst;
}

static inline uint32_t load_u32(uint32_t addr) {
  uint32_t value;
  __builtin_memcpy(&value, (const void *)(uintptr_t)addr, 4);
  return value;
}

static inline void store_u32(uint32_t addr, uint32_t value) {
  __builtin_memcpy((void *)(uintptr_t)addr, &value, 4);
}

static inline uint8_t load_u8(uint32_t addr) {
  return *(const volatile uint8_t *)(uintptr_t)addr;
}

static inline void store_u8(uint32_t addr, uint8_t value) {
  *(volatile uint8_t *)(uintptr_t)addr = value;
}

static uint64_t load_le_bytes(uint32_t addr, uint32_t width) {
  uint64_t v = 0u;
  for (uint32_t i = 0u; i < width; ++i) v |= ((uint64_t)load_u8(addr + i)) << (8u * i);
  return v;
}

static void store_le_bytes(uint32_t addr, uint32_t width, uint64_t v) {
  for (uint32_t i = 0u; i < width; ++i) store_u8(addr + i, (uint8_t)(v >> (8u * i)));
}

static inline uint32_t arg32(uint32_t esp, uint32_t index) {
  return load_u32(esp + 4u + index * 4u);
}

static inline int64_t load_i64(uint32_t addr) {
  uint32_t lo = load_u32(addr);
  uint32_t hi = load_u32(addr + 4u);
  return (int64_t)(((uint64_t)hi << 32) | (uint64_t)lo);
}

static P2wRuntimeConfig *get_cfg(void) {
  uint32_t ptr = g_config_ptr;
  if (ptr == 0) return (P2wRuntimeConfig *)0;
  P2wRuntimeConfig *cfg = (P2wRuntimeConfig *)(uintptr_t)ptr;
  if (cfg->magic != P2W_RUNTIME_CONFIG_MAGIC || cfg->version != P2W_RUNTIME_CONFIG_VERSION) {
    return (P2wRuntimeConfig *)0;
  }
  return cfg;
}

static P2wThreadDesc *desc_at(P2wRuntimeConfig *cfg, uint32_t slot) {
  return (P2wThreadDesc *)(uintptr_t)(cfg->desc_base + slot * cfg->desc_stride);
}

static uint32_t align_up_u32(uint32_t value, uint32_t align) {
  if (align <= 1u) return value;
  return (value + align - 1u) & ~(align - 1u);
}

static uint32_t normalized_tls_align(uint32_t align) {
  if (align < 16u) align = 16u;
  if (align > 64u) align = 64u;
  if ((align & (align - 1u)) != 0u) return 0u;
  return align;
}

static int validate_config(P2wRuntimeConfig *cfg) {
  if (!cfg) return P2W_EINVAL;
  if (cfg->magic != P2W_RUNTIME_CONFIG_MAGIC || cfg->version != P2W_RUNTIME_CONFIG_VERSION) {
    return P2W_EINVAL;
  }
  if (cfg->desc_stride != P2W_THREAD_DESC_SIZE || cfg->desc_count == 0u) return P2W_EINVAL;
  if (cfg->desc_base == 0u || cfg->jobq_base == 0u || cfg->keys_base == 0u) return P2W_EINVAL;
  if (cfg->jobq_capacity == 0u || (cfg->jobq_capacity & (cfg->jobq_capacity - 1u)) != 0u) {
    return P2W_EINVAL;
  }
  if (cfg->tls_desc_count > 64u) return P2W_EINVAL;
  if (cfg->tls_desc_count > 0u && (cfg->tls_desc_base == 0u || cfg->tls_tpoff_base == 0u)) {
    return P2W_EINVAL;
  }
  if (cfg->default_stack_size < P2W_PTHREAD_STACK_MIN ||
      cfg->max_stack_size < cfg->default_stack_size) {
    return P2W_EINVAL;
  }
  /* Recompute the variant II layout from the module descriptors and compare
   * with the host-provided TPOFF table. Keeping both sides honest catches ABI
   * drift between abi.ts and C. */
  uint32_t cursor = 0u;
  for (int32_t i = (int32_t)cfg->tls_desc_count - 1; i >= 0; --i) {
    P2wTlsModuleDesc *m =
        (P2wTlsModuleDesc *)(uintptr_t)(cfg->tls_desc_base + (uint32_t)i * 16u);
    uint32_t align = normalized_tls_align(m->align);
    if (align == 0u) return P2W_EINVAL;
    uint64_t size = (uint64_t)m->tdata_size + (uint64_t)m->tbss_size;
    uint64_t next = (uint64_t)cursor + size;
    next = (next + (uint64_t)align - 1u) & ~((uint64_t)align - 1u);
    if (next > 0x7fffffffu) return P2W_EINVAL;
    cursor = (uint32_t)next;
    int32_t expected = -(int32_t)cursor;
    int32_t actual = (int32_t)load_u32(cfg->tls_tpoff_base + (uint32_t)i * 4u);
    if (expected != actual) return P2W_EINVAL;
  }
  uint32_t total = align_up_u32(cursor, 64u);
  if (total != cfg->tls_total) return P2W_EINVAL;
  for (uint32_t i = 0; i < cfg->desc_count; ++i) {
    P2wThreadDesc *d = desc_at(cfg, i);
    if (d->stack_top == 0u || d->stack_base == 0u || d->stack_top <= d->stack_base) {
      return P2W_EINVAL;
    }
    if (d->tls_block == 0u || d->tls_size == 0u) return P2W_EINVAL;
    if (cfg->tls_desc_count > 0u && d->tls_block == 0u) return P2W_EINVAL;
  }
  return 0;
}

static void init_thread_tls(P2wRuntimeConfig *cfg, P2wThreadDesc *desc) {
  uint32_t block = desc->tls_block;
  uint32_t size = desc->tls_size;
  if (size == 0u) return;
  zero_bytes((void *)(uintptr_t)block, size);
  uint32_t tp = block + cfg->tls_total;
  for (uint32_t i = 0; i < cfg->tls_desc_count; ++i) {
    P2wTlsModuleDesc *m =
        (P2wTlsModuleDesc *)(uintptr_t)(cfg->tls_desc_base + i * 16u);
    int32_t tpoff = (int32_t)load_u32(cfg->tls_tpoff_base + i * 4u);
    if (m->tdata_size != 0u && m->tdata_addr != 0u) {
      copy_bytes((void *)(uintptr_t)(tp + (uint32_t)tpoff),
                 (const void *)(uintptr_t)m->tdata_addr, m->tdata_size);
    }
  }
  P2wTcb *tcb = (P2wTcb *)(uintptr_t)tp;
  tcb->self = tp;
  tcb->tid = desc->tid;
  tcb->errno_value = 0u;
  tcb->flags = 0u;
  tcb->dtv = 0u;
  uint32_t canary = 0x51ed270bu ^ (desc->tid * 0x9e3779b9u) ^ (tp << 7);
  tcb->stack_canary = canary == 0u ? 0x51ed270bu : canary;
}

/* ---- low-level futex / atomic helpers ---- */

static int futex_wait_word(uint32_t *addr, uint32_t expected, int64_t timeout_ns) {
  if (timeout_ns < 0) timeout_ns = -1LL;
  return __builtin_wasm_memory_atomic_wait32((void *)addr, (int32_t)expected, timeout_ns);
}

static int futex_wait64_word(uint64_t *addr, uint64_t expected, int64_t timeout_ns) {
  if (timeout_ns < 0) timeout_ns = -1LL;
  return __builtin_wasm_memory_atomic_wait64((void *)addr, (long long)expected, timeout_ns);
}

static int futex_notify_word(uint32_t *addr, uint32_t count) {
  return __builtin_wasm_memory_atomic_notify((void *)addr, count);
}

static int raw_mutex_lock(uint32_t *word) {
  uint32_t c = __atomic_load_n(word, __ATOMIC_RELAXED);
  if (c == 0u &&
      __atomic_compare_exchange_n(word, &c, 1u, 0, __ATOMIC_ACQUIRE, __ATOMIC_RELAXED)) {
    return 0;
  }
  if (c != 2u) c = __atomic_exchange_n(word, 2u, __ATOMIC_ACQUIRE);
  while (c != 0u) {
    futex_wait_word(word, 2u, -1LL);
    c = __atomic_exchange_n(word, 2u, __ATOMIC_ACQUIRE);
  }
  return 0;
}

static void raw_mutex_unlock(uint32_t *word) {
  if (__atomic_exchange_n(word, 0u, __ATOMIC_RELEASE) == 2u) {
    futex_notify_word(word, 1u);
  }
}

/* Direct wasm-ABI helper called by lifted code on misaligned lock RMW.
 * op: 1 add, 2 or, 3 and, 4 sub, 5 xor, 6 xchg, 7 cmpxchg, 8 load. */
__attribute__((export_name("__atomic_unaligned_rmw"))) int64_t
p2w_atomic_unaligned_rmw(uint32_t op, uint32_t width, uint32_t addr,
                         uint32_t src_lo, uint32_t src_hi,
                         uint32_t exp_lo, uint32_t exp_hi) {
  if (width != 1u && width != 2u && width != 4u && width != 8u) return 0;
  uint64_t mask = width == 8u ? ~(uint64_t)0 : ((1ull << (width * 8u)) - 1ull);
  uint64_t src = (((uint64_t)src_hi << 32) | (uint64_t)src_lo) & mask;
  uint64_t exp = (((uint64_t)exp_hi << 32) | (uint64_t)exp_lo) & mask;
  P2wRuntimeConfig *cfg = get_cfg();
  uint32_t *lock = cfg ? &cfg->unaligned_lock : &g_unaligned_fallback_lock;
  raw_mutex_lock(lock);
  uint64_t old = load_le_bytes(addr, width);
  uint64_t nv = old;
  switch (op) {
    case 1u: nv = old + src; break;
    case 2u: nv = old | src; break;
    case 3u: nv = old & src; break;
    case 4u: nv = old - src; break;
    case 5u: nv = old ^ src; break;
    case 6u: nv = src; break;
    case 7u: if (old == exp) nv = src; break;
    case 8u: break;
    default: old = 0u; nv = old; op = 0u; break;
  }
  if (op >= 1u && op <= 6u) store_le_bytes(addr, width, nv & mask);
  else if (op == 7u && old == exp) store_le_bytes(addr, width, src & mask);
  raw_mutex_unlock(lock);
  return (int64_t)old;
}

/* Current slot is derived from the caller's x86 ESP. Every lifted/test frame
 * runs on the ThreadDesc stack allocated for that slot. */
static int current_slot_for_esp(P2wRuntimeConfig *cfg, uint32_t esp) {
  uint32_t count = cfg->desc_count;
  for (uint32_t i = 0; i < count; ++i) {
    P2wThreadDesc *d = desc_at(cfg, i);
    uint32_t lo = d->stack_base;
    uint32_t hi = d->stack_top;
    if (esp >= lo && esp < hi) return (int)i;
  }
  return -1;
}

static int find_slot_by_tid(P2wRuntimeConfig *cfg, uint32_t tid) {
  if (tid == 0u) return -1;
  for (uint32_t i = 0; i < cfg->desc_count; ++i) {
    P2wThreadDesc *d = desc_at(cfg, i);
    if (__atomic_load_n(&d->tid, __ATOMIC_ACQUIRE) == tid &&
        __atomic_load_n(&d->state, __ATOMIC_ACQUIRE) != P2W_THREAD_STATE_FREE) {
      return (int)i;
    }
  }
  return -1;
}

static uint32_t current_tid_for_esp(P2wRuntimeConfig *cfg, uint32_t esp) {
  int slot = current_slot_for_esp(cfg, esp);
  if (slot < 0) return 0u;
  P2wThreadDesc *d = desc_at(cfg, (uint32_t)slot);
  return __atomic_load_n(&d->tid, __ATOMIC_RELAXED);
}

static void set_errno_for_esp(P2wRuntimeConfig *cfg, uint32_t esp, uint32_t err) {
  int slot = current_slot_for_esp(cfg, esp);
  if (slot < 0) return;
  P2wThreadDesc *d = desc_at(cfg, (uint32_t)slot);
  uint32_t tp = d->tls_tp;
  if (tp == 0u) return;
  P2wTcb *tcb = (P2wTcb *)(uintptr_t)tp;
  tcb->errno_value = err;
}

/* forward declarations for helpers defined near the mutex section */
static int read_timespec_ns(uint32_t ts_ptr, int64_t *out_ns);
static void store_timespec_ns(uint32_t ts_ptr, int64_t ns);
static int64_t clock_now_ns(int32_t clock_id);
static void sleep_ns_for_esp(uint32_t esp, int64_t timeout_ns);
static uint32_t current_stack_size_for_esp(P2wRuntimeConfig *cfg, uint32_t esp);

/* ---- job queue (Vyukov bounded MPMC ring) ---- */

static int jobq_try_enqueue(P2wRuntimeConfig *cfg, uint32_t payload) {
  P2wJobQueue *q = (P2wJobQueue *)(uintptr_t)cfg->jobq_base;
  uint32_t capacity = q->capacity;
  uint32_t mask = q->mask;
  uint32_t pos = __atomic_load_n(&q->tail, __ATOMIC_RELAXED);
  P2wJobCell *cells = q->cells;
  P2wJobCell *cell = (P2wJobCell *)0;
  for (;;) {
    cell = &cells[pos & mask];
    uint32_t seq = __atomic_load_n(&cell->seq, __ATOMIC_ACQUIRE);
    int32_t diff = (int32_t)(seq - pos);
    if (diff == 0) {
      if (__atomic_compare_exchange_n(&q->tail, &pos, pos + 1u, 1, __ATOMIC_ACQ_REL,
                                      __ATOMIC_RELAXED)) {
        break;
      }
    } else if (diff < 0) {
      (void)capacity;
      return 0;
    } else {
      pos = __atomic_load_n(&q->tail, __ATOMIC_RELAXED);
    }
  }
  __atomic_store_n(&cell->payload, payload, __ATOMIC_RELAXED);
  __atomic_store_n(&cell->seq, pos + 1u, __ATOMIC_RELEASE);
  futex_notify_word(&q->tail, 0x7fffffffu);
  return 1;
}

/* ---- TLS / thread control exports ---- */

__attribute__((export_name("p2w_runtime_init"))) int p2w_runtime_init_stub(uint32_t esp) {
  uint32_t cfg_ptr = arg32(esp, 0u);
  P2wRuntimeConfig *cfg = (P2wRuntimeConfig *)(uintptr_t)cfg_ptr;
  int err = validate_config(cfg);
  if (err != 0) return err;
  g_config_ptr = cfg_ptr;
  cfg->unaligned_lock = 0u;

  P2wJobQueue *q = (P2wJobQueue *)(uintptr_t)cfg->jobq_base;
  q->capacity = cfg->jobq_capacity;
  q->mask = cfg->jobq_capacity - 1u;
  q->tail = 0u;
  q->head = 0u;
  q->stop = 0u;
  for (uint32_t i = 0; i < q->capacity; ++i) {
    q->cells[i].seq = i;
    q->cells[i].payload = 0u;
  }

  P2wKeyTable *keys = (P2wKeyTable *)(uintptr_t)cfg->keys_base;
  zero_bytes(keys, sizeof(P2wKeyTable));

  for (uint32_t i = 0; i < cfg->desc_count; ++i) {
    P2wThreadDesc *d = desc_at(cfg, i);
    d->tid = 0u;
    d->state = P2W_THREAD_STATE_FREE;
    d->entry_addr = 0u;
    d->arg = 0u;
    d->fs_base = 0u;
    d->gs_base = 0u;
    d->detach = 0u;
    d->exited = 0u;
    d->result = 0u;
    d->join_futex = 0u;
    d->name_ptr = 0u;
    d->tls_tp = 0u;
  }
  P2wThreadDesc *main_desc = desc_at(cfg, 0u);
  main_desc->tid = cfg->main_tid != 0u ? cfg->main_tid : 1u;
  main_desc->state = P2W_THREAD_STATE_RUNNING;
  main_desc->detach = 1u;
  main_desc->tls_tp = main_desc->tls_block + cfg->tls_total;
  main_desc->gs_base = main_desc->tls_tp;
  main_desc->fs_base = main_desc->tls_tp;
  init_thread_tls(cfg, main_desc);
  __atomic_store_n(&cfg->next_tid, main_desc->tid + 1u, __ATOMIC_RELEASE);
  return 0;
}

__attribute__((export_name("p2w_runtime_attach"))) int p2w_runtime_attach_stub(uint32_t esp) {
  uint32_t cfg_ptr = arg32(esp, 0u);
  P2wRuntimeConfig *cfg = (P2wRuntimeConfig *)(uintptr_t)cfg_ptr;
  int err = validate_config(cfg);
  if (err != 0) return err;
  g_config_ptr = cfg_ptr;
  return 0;
}

__attribute__((export_name("p2w_runtime_version"))) int p2w_runtime_version_stub(uint32_t esp) {
  (void)esp;
  return (int)P2W_RUNTIME_CONFIG_VERSION;
}

__attribute__((export_name("p2w_thread_begin"))) int p2w_thread_begin_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return P2W_EINVAL;
  uint32_t slot = arg32(esp, 0u);
  if (slot >= cfg->desc_count) return P2W_EINVAL;
  P2wThreadDesc *d = desc_at(cfg, slot);
  return d->tid == 0u ? P2W_EINVAL : 0;
}

__attribute__((export_name("p2w_current_tid"))) int p2w_current_tid_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return 0;
  return (int)current_tid_for_esp(cfg, esp);
}

__attribute__((export_name("p2w_current_tls_tp"))) int p2w_current_tls_tp_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return 0;
  int slot = current_slot_for_esp(cfg, esp);
  if (slot < 0) return 0;
  return (int)desc_at(cfg, (uint32_t)slot)->tls_tp;
}

__attribute__((export_name("p2w_tls_tpoff"))) int p2w_tls_tpoff_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return 0;
  uint32_t module_id = arg32(esp, 0u);
  if (module_id >= cfg->tls_desc_count) return 0;
  return (int32_t)load_u32(cfg->tls_tpoff_base + module_id * 4u);
}

__attribute__((export_name("p2w_clock_sec"))) int p2w_clock_sec_stub(uint32_t esp) {
  (void)esp;
  return (int32_t)(p2w_clock_ns(P2W_CLOCK_REALTIME) / 1000000000LL);
}

__attribute__((export_name("p2w_clock_nsec"))) int p2w_clock_nsec_stub(uint32_t esp) {
  (void)esp;
  return (int32_t)(p2w_clock_ns(P2W_CLOCK_REALTIME) % 1000000000LL);
}

int p2w_tls_get_addr_stub(uint32_t esp);

/* ELF symbol is ___tls_get_addr (GLIBC_2.3, three underscores). */
__attribute__((export_name("___tls_get_addr"))) int p2w_tls_get_addr_triple_stub(uint32_t esp) {
  return p2w_tls_get_addr_stub(esp);
}

__attribute__((export_name("__tls_get_addr"))) int p2w_tls_get_addr_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return 0;
  uint32_t ti_ptr = arg32(esp, 0u);
  if (ti_ptr == 0u) return 0;
  int slot = current_slot_for_esp(cfg, esp);
  if (slot < 0) return 0;
  P2wThreadDesc *d = desc_at(cfg, (uint32_t)slot);
  uint32_t module_id = load_u32(ti_ptr);
  uint32_t offset = load_u32(ti_ptr + 4u);
  if (module_id >= cfg->tls_desc_count) return 0;
  int32_t tpoff = (int32_t)load_u32(cfg->tls_tpoff_base + module_id * 4u);
  return (int)(d->tls_tp + (uint32_t)tpoff + offset);
}

__attribute__((export_name("pthread_self"))) int pthread_self_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return 0;
  return (int)current_tid_for_esp(cfg, esp);
}

__attribute__((export_name("pthread_equal"))) int pthread_equal_stub(uint32_t esp) {
  uint32_t a = arg32(esp, 0u);
  uint32_t b = arg32(esp, 1u);
  return (int)(a == b);
}

__attribute__((export_name("pthread_create"))) int pthread_create_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return P2W_EINVAL;
  uint32_t thread_ptr = arg32(esp, 0u);
  uint32_t attr_ptr = arg32(esp, 1u);
  uint32_t start = arg32(esp, 2u);
  uint32_t arg = arg32(esp, 3u);
  if (thread_ptr == 0u || start == 0u) return P2W_EINVAL;
  uint32_t requested_stack = 0u;
  uint32_t detachstate = P2W_PTHREAD_CREATE_JOINABLE;
  if (attr_ptr != 0u) {
    uint32_t ds = load_u32(attr_ptr + 4u);
    if (ds > P2W_PTHREAD_CREATE_DETACHED) return P2W_EINVAL;
    detachstate = ds;
    requested_stack = load_u32(attr_ptr);
  }
  uint32_t slot = 0xffffffffu;
  for (uint32_t i = 1u; i < cfg->desc_count; ++i) {
    P2wThreadDesc *d = desc_at(cfg, i);
    uint32_t expected = P2W_THREAD_STATE_FREE;
    if (__atomic_compare_exchange_n(&d->state, &expected, P2W_THREAD_STATE_RESERVED, 0,
                                    __ATOMIC_ACQUIRE, __ATOMIC_RELAXED)) {
      slot = i;
      break;
    }
  }
  if (slot == 0xffffffffu) return P2W_EAGAIN;
  P2wThreadDesc *d = desc_at(cfg, slot);
  uint32_t max_stack = cfg->max_stack_size;
  if (max_stack < P2W_PTHREAD_STACK_MIN) max_stack = P2W_PTHREAD_STACK_MIN;
  uint32_t effective_stack = requested_stack != 0u ? requested_stack : cfg->default_stack_size;
  if (effective_stack < P2W_PTHREAD_STACK_MIN) effective_stack = P2W_PTHREAD_STACK_MIN;
  if (effective_stack > max_stack) effective_stack = max_stack;
  effective_stack &= ~15u;
  if (effective_stack < P2W_PTHREAD_STACK_MIN) effective_stack = P2W_PTHREAD_STACK_MIN;
  if (effective_stack > max_stack) effective_stack = max_stack;
  uint32_t tid = __atomic_fetch_add(&cfg->next_tid, 1u, __ATOMIC_RELAXED);
  d->tid = tid;
  d->entry_addr = start;
  d->arg = arg;
  d->stack_size = effective_stack;
  d->stack_top = d->stack_base + effective_stack;
  d->detach = detachstate == P2W_PTHREAD_CREATE_DETACHED ? 1u : 0u;
  d->exited = 0u;
  d->result = 0u;
  d->join_futex = 0u;
  d->name_ptr = 0u;
  d->tls_tp = d->tls_block + cfg->tls_total;
  d->fs_base = d->tls_tp;
  d->gs_base = d->tls_tp;
  init_thread_tls(cfg, d);
  __atomic_store_n(&d->tid, tid, __ATOMIC_RELEASE);
  if (thread_ptr != 0u) store_u32(thread_ptr, tid);
  __atomic_store_n(&d->state, P2W_THREAD_STATE_STARTING, __ATOMIC_RELEASE);
  if (!jobq_try_enqueue(cfg, slot)) {
    __atomic_store_n(&d->state, P2W_THREAD_STATE_FREE, __ATOMIC_RELEASE);
    return P2W_EAGAIN;
  }
  return 0;
}

static int join_common(P2wRuntimeConfig *cfg, uint32_t esp, uint32_t tid,
                       uint32_t retval_ptr, int mode, uint32_t abstime_ptr) {
  uint32_t caller_tid = current_tid_for_esp(cfg, esp);
  if (tid == 0u) return P2W_ESRCH;
  if (caller_tid != 0u && caller_tid == tid) return P2W_EDEADLK;
  int64_t deadline = 0;
  if (mode == 2 && read_timespec_ns(abstime_ptr, &deadline) != 0) return P2W_EINVAL;
  int slot = find_slot_by_tid(cfg, tid);
  if (slot < 0) return P2W_ESRCH;
  P2wThreadDesc *d = desc_at(cfg, (uint32_t)slot);
  if (__atomic_load_n(&d->detach, __ATOMIC_ACQUIRE) != 0u) return P2W_EINVAL;
  for (;;) {
    uint32_t s = __atomic_load_n(&d->state, __ATOMIC_ACQUIRE);
    if (s == P2W_THREAD_STATE_EXITED) {
      uint32_t result = __atomic_load_n(&d->result, __ATOMIC_RELAXED);
      uint32_t expected = P2W_THREAD_STATE_EXITED;
      if (__atomic_compare_exchange_n(&d->state, &expected, P2W_THREAD_STATE_FREE, 0,
                                      __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
        if (retval_ptr != 0u) store_u32(retval_ptr, result);
        return 0;
      }
      continue;
    }
    if (s == P2W_THREAD_STATE_FREE) return P2W_ESRCH;
    if (mode == 1) return P2W_EBUSY;
    if (mode == 2) {
      int64_t now = clock_now_ns(P2W_CLOCK_REALTIME);
      int64_t remaining = deadline - now;
      if (remaining <= 0) return P2W_ETIMEDOUT;
      int r = futex_wait_word(&d->join_futex, 0u, remaining);
      if (r == 2 && clock_now_ns(P2W_CLOCK_REALTIME) >= deadline) return P2W_ETIMEDOUT;
    } else {
      futex_wait_word(&d->join_futex, 0u, -1LL);
    }
  }
}

__attribute__((export_name("pthread_join"))) int pthread_join_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return P2W_EINVAL;
  return join_common(cfg, esp, arg32(esp, 0u), arg32(esp, 1u), 0, 0u);
}

__attribute__((export_name("pthread_tryjoin_np"))) int pthread_tryjoin_np_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return P2W_EINVAL;
  return join_common(cfg, esp, arg32(esp, 0u), arg32(esp, 1u), 1, 0u);
}

__attribute__((export_name("pthread_timedjoin_np"))) int pthread_timedjoin_np_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return P2W_EINVAL;
  return join_common(cfg, esp, arg32(esp, 0u), arg32(esp, 1u), 2, arg32(esp, 2u));
}

__attribute__((export_name("pthread_detach"))) int pthread_detach_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return P2W_EINVAL;
  uint32_t tid = arg32(esp, 0u);
  int slot = find_slot_by_tid(cfg, tid);
  if (slot < 0) return P2W_ESRCH;
  P2wThreadDesc *d = desc_at(cfg, (uint32_t)slot);
  __atomic_store_n(&d->detach, 1u, __ATOMIC_RELEASE);
  if (__atomic_load_n(&d->state, __ATOMIC_ACQUIRE) == P2W_THREAD_STATE_EXITED) {
    uint32_t expected = P2W_THREAD_STATE_EXITED;
    __atomic_compare_exchange_n(&d->state, &expected, P2W_THREAD_STATE_FREE, 0, __ATOMIC_ACQ_REL,
                                __ATOMIC_ACQUIRE);
  }
  return 0;
}

static void run_key_destructors(P2wRuntimeConfig *cfg, P2wThreadDesc *d) {
  uint32_t tp = d->tls_tp;
  if (tp == 0u) return;
  uint32_t *values = (uint32_t *)(uintptr_t)(tp + P2W_TCB_SIZE);
  P2wKeyTable *table = (P2wKeyTable *)(uintptr_t)cfg->keys_base;
  for (uint32_t iter = 0; iter < 4u; ++iter) {
    int any = 0;
    for (uint32_t key = 0; key < P2W_MAX_KEYS; ++key) {
      P2wKeyEntry *entry = &table->keys[key];
      if (__atomic_load_n(&entry->in_use, __ATOMIC_ACQUIRE) == 0u) continue;
      uint32_t value = __atomic_load_n(&values[key], __ATOMIC_ACQUIRE);
      if (value == 0u) continue;
      __atomic_store_n(&values[key], 0u, __ATOMIC_RELEASE);
      any = 1;
      uint32_t destructor = __atomic_load_n(&entry->destructor, __ATOMIC_ACQUIRE);
      if (destructor != 0u) {
        (void)p2w_call_x86(destructor, value);
      }
    }
    if (!any) break;
  }
}

static void finish_current_thread(P2wRuntimeConfig *cfg, P2wThreadDesc *d, uint32_t result) {
  run_key_destructors(cfg, d);
  __atomic_store_n(&d->result, result, __ATOMIC_RELAXED);
  __atomic_store_n(&d->exited, 1u, __ATOMIC_RELEASE);
  __atomic_store_n(&d->state, P2W_THREAD_STATE_EXITED, __ATOMIC_RELEASE);
  __atomic_store_n(&d->join_futex, 1u, __ATOMIC_RELEASE);
  futex_notify_word(&d->join_futex, 0x7fffffffu);
  if (__atomic_load_n(&d->detach, __ATOMIC_ACQUIRE) != 0u) {
    uint32_t expected = P2W_THREAD_STATE_EXITED;
    __atomic_compare_exchange_n(&d->state, &expected, P2W_THREAD_STATE_FREE, 0, __ATOMIC_ACQ_REL,
                                __ATOMIC_ACQUIRE);
  }
}

__attribute__((export_name("p2w_thread_finish"))) int p2w_thread_finish_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return P2W_EINVAL;
  int slot = current_slot_for_esp(cfg, esp);
  if (slot < 0) return P2W_EINVAL;
  P2wThreadDesc *d = desc_at(cfg, (uint32_t)slot);
  if (__atomic_load_n(&d->state, __ATOMIC_ACQUIRE) == P2W_THREAD_STATE_EXITED) return 0;
  uint32_t result = arg32(esp, 0u);
  finish_current_thread(cfg, d, result);
  return 0;
}

__attribute__((export_name("pthread_exit"))) int pthread_exit_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  uint32_t retval = arg32(esp, 0u);
  if (cfg) {
    int slot = current_slot_for_esp(cfg, esp);
    if (slot >= 0) {
      P2wThreadDesc *d = desc_at(cfg, (uint32_t)slot);
      finish_current_thread(cfg, d, retval);
    }
  }
  __builtin_trap();
}

/* ---- futex exports ---- */

__attribute__((export_name("__futex_wait32"))) int futex_wait32_stub(uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t expected = arg32(esp, 1u);
  int64_t timeout_ns = load_i64(esp + 12u);
  return futex_wait_word((uint32_t *)(uintptr_t)addr, expected, timeout_ns);
}

__attribute__((export_name("__futex_wait64"))) int futex_wait64_stub(uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  int64_t expected = load_i64(esp + 8u);
  int64_t timeout_ns = load_i64(esp + 16u);
  return futex_wait64_word((uint64_t *)(uintptr_t)addr, (uint64_t)expected, timeout_ns);
}

__attribute__((export_name("__futex_wake"))) int futex_wake_stub(uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t count = arg32(esp, 1u);
  return futex_notify_word((uint32_t *)(uintptr_t)addr, count);
}

__attribute__((export_name("futex_wait"))) int futex_wait_alias(uint32_t esp) {
  return futex_wait32_stub(esp);
}
__attribute__((export_name("futex_wake"))) int futex_wake_alias(uint32_t esp) {
  return futex_wake_stub(esp);
}
__attribute__((export_name("p2w_futex_wait32"))) int p2w_futex_wait32_alias(uint32_t esp) {
  return futex_wait32_stub(esp);
}
__attribute__((export_name("p2w_futex_wait64"))) int p2w_futex_wait64_alias(uint32_t esp) {
  return futex_wait64_stub(esp);
}
__attribute__((export_name("p2w_futex_wake"))) int p2w_futex_wake_alias(uint32_t esp) {
  return futex_wake_stub(esp);
}

/* ---- time helpers ---- */
static int read_timespec_ns(uint32_t ts_ptr, int64_t *out_ns) {
  if (ts_ptr == 0u || out_ns == 0) return P2W_EINVAL;
  int32_t sec = (int32_t)load_u32(ts_ptr);
  uint32_t nsec = load_u32(ts_ptr + 4u);
  if (sec < 0 || nsec >= 1000000000u) return P2W_EINVAL;
  *out_ns = (int64_t)sec * 1000000000LL + (int64_t)nsec;
  return 0;
}

static void store_timespec_ns(uint32_t ts_ptr, int64_t ns) {
  if (ts_ptr == 0u) return;
  if (ns < 0) ns = 0;
  store_u32(ts_ptr, (uint32_t)(ns / 1000000000LL));
  store_u32(ts_ptr + 4u, (uint32_t)(ns % 1000000000LL));
}

static int64_t clock_now_ns(int32_t clock_id) {
  return p2w_clock_ns(clock_id == P2W_CLOCK_MONOTONIC ? P2W_CLOCK_MONOTONIC : P2W_CLOCK_REALTIME);
}

static void sleep_ns_for_esp(uint32_t esp, int64_t timeout_ns) {
  if (timeout_ns <= 0) return;
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return;
  int slot = current_slot_for_esp(cfg, esp);
  if (slot < 0) return;
  uint32_t tp = desc_at(cfg, (uint32_t)slot)->tls_tp;
  if (tp == 0u) return;
  /* TCB reserved[0] at tp+24 is the per-thread sleep futex word (always 0). */
  futex_wait_word((uint32_t *)(uintptr_t)(tp + 24u), 0u, timeout_ns);
}

static uint32_t current_stack_size_for_esp(P2wRuntimeConfig *cfg, uint32_t esp) {
  int slot = current_slot_for_esp(cfg, esp);
  if (slot < 0) return 0u;
  return desc_at(cfg, (uint32_t)slot)->stack_size;
}

/* ---- mutex ---- */

static int mutex_lock_obj(P2wMutex *m, uint32_t owner) {
  if (owner != 0u) {
    uint32_t held = __atomic_load_n(&m->state, __ATOMIC_ACQUIRE);
    if (held != 0u && __atomic_load_n(&m->owner, __ATOMIC_RELAXED) == owner) {
      if (m->type == P2W_MUTEX_RECURSIVE) {
        __atomic_add_fetch(&m->recursion, 1u, __ATOMIC_RELAXED);
        return 0;
      }
      if (m->type == P2W_MUTEX_ERRORCHECK) return P2W_EDEADLK;
    }
  }
  uint32_t c = __atomic_load_n(&m->state, __ATOMIC_RELAXED);
  if (c == 0u &&
      __atomic_compare_exchange_n(&m->state, &c, 1u, 0, __ATOMIC_ACQUIRE, __ATOMIC_RELAXED)) {
    __atomic_store_n(&m->owner, owner, __ATOMIC_RELAXED);
    __atomic_store_n(&m->recursion, 1u, __ATOMIC_RELAXED);
    return 0;
  }
  if (c != 2u) c = __atomic_exchange_n(&m->state, 2u, __ATOMIC_ACQUIRE);
  while (c != 0u) {
    futex_wait_word(&m->state, 2u, -1LL);
    c = __atomic_exchange_n(&m->state, 2u, __ATOMIC_ACQUIRE);
  }
  __atomic_store_n(&m->owner, owner, __ATOMIC_RELAXED);
  __atomic_store_n(&m->recursion, 1u, __ATOMIC_RELAXED);
  return 0;
}

static void mutex_unlock_all_obj(P2wMutex *m) {
  __atomic_store_n(&m->recursion, 0u, __ATOMIC_RELAXED);
  __atomic_store_n(&m->owner, 0u, __ATOMIC_RELAXED);
  if (__atomic_exchange_n(&m->state, 0u, __ATOMIC_RELEASE) == 2u) {
    futex_notify_word(&m->state, 1u);
  }
}

static int mutex_unlock_obj(P2wMutex *m, uint32_t owner) {
  uint32_t held = __atomic_load_n(&m->state, __ATOMIC_ACQUIRE);
  if (m->type == P2W_MUTEX_RECURSIVE) {
    if (held != 0u && owner != 0u && __atomic_load_n(&m->owner, __ATOMIC_RELAXED) != owner) {
      return P2W_EPERM;
    }
    if (held != 0u) {
      uint32_t rec = __atomic_load_n(&m->recursion, __ATOMIC_RELAXED);
      if (rec > 1u) {
        __atomic_store_n(&m->recursion, rec - 1u, __ATOMIC_RELAXED);
        return 0;
      }
    }
  } else if (m->type == P2W_MUTEX_ERRORCHECK) {
    if (held == 0u) return P2W_EPERM;
    if (owner != 0u && __atomic_load_n(&m->owner, __ATOMIC_RELAXED) != owner) {
      return P2W_EPERM;
    }
  }
  mutex_unlock_all_obj(m);
  return 0;
}

__attribute__((export_name("pthread_mutex_init"))) int pthread_mutex_init_stub(uint32_t esp) {
  P2wMutex *m = (P2wMutex *)(uintptr_t)arg32(esp, 0u);
  uint32_t attr = arg32(esp, 1u);
  if (!m) return P2W_EINVAL;
  zero_bytes(m, sizeof(P2wMutex));
  if (attr != 0u) {
    uint32_t raw = load_u32(attr);
    uint32_t type = raw & 0x3u;
    if (type > P2W_MUTEX_ADAPTIVE) return P2W_EINVAL;
    m->type = type;
  }
  return 0;
}

__attribute__((export_name("pthread_mutex_destroy"))) int pthread_mutex_destroy_stub(uint32_t esp) {
  P2wMutex *m = (P2wMutex *)(uintptr_t)arg32(esp, 0u);
  if (!m) return P2W_EINVAL;
  return 0;
}

__attribute__((export_name("pthread_mutex_lock"))) int pthread_mutex_lock_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return P2W_EINVAL;
  P2wMutex *m = (P2wMutex *)(uintptr_t)arg32(esp, 0u);
  if (!m) return P2W_EINVAL;
  return mutex_lock_obj(m, current_tid_for_esp(cfg, esp));
}

__attribute__((export_name("pthread_mutex_trylock"))) int pthread_mutex_trylock_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return P2W_EINVAL;
  P2wMutex *m = (P2wMutex *)(uintptr_t)arg32(esp, 0u);
  if (!m) return P2W_EINVAL;
  uint32_t owner = current_tid_for_esp(cfg, esp);
  if (m->type == P2W_MUTEX_RECURSIVE && owner != 0u) {
    uint32_t held = __atomic_load_n(&m->state, __ATOMIC_ACQUIRE);
    if (held != 0u && __atomic_load_n(&m->owner, __ATOMIC_RELAXED) == owner) {
      __atomic_add_fetch(&m->recursion, 1u, __ATOMIC_RELAXED);
      return 0;
    }
  }
  uint32_t c = 0u;
  if (__atomic_compare_exchange_n(&m->state, &c, 1u, 0, __ATOMIC_ACQUIRE, __ATOMIC_RELAXED)) {
    __atomic_store_n(&m->owner, owner, __ATOMIC_RELAXED);
    __atomic_store_n(&m->recursion, 1u, __ATOMIC_RELAXED);
    return 0;
  }
  return P2W_EBUSY;
}

__attribute__((export_name("pthread_mutex_unlock"))) int pthread_mutex_unlock_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  P2wMutex *m = (P2wMutex *)(uintptr_t)arg32(esp, 0u);
  if (!m) return P2W_EINVAL;
  uint32_t owner = cfg ? current_tid_for_esp(cfg, esp) : 0u;
  return mutex_unlock_obj(m, owner);
}

static int mutex_timedlock_obj(P2wMutex *m, uint32_t owner, int64_t deadline_ns) {
  if (owner != 0u) {
    uint32_t held = __atomic_load_n(&m->state, __ATOMIC_ACQUIRE);
    if (held != 0u && __atomic_load_n(&m->owner, __ATOMIC_RELAXED) == owner) {
      if (m->type == P2W_MUTEX_RECURSIVE) {
        __atomic_add_fetch(&m->recursion, 1u, __ATOMIC_RELAXED);
        return 0;
      }
      if (m->type == P2W_MUTEX_ERRORCHECK) return P2W_EDEADLK;
    }
  }
  uint32_t c = __atomic_load_n(&m->state, __ATOMIC_RELAXED);
  if (c == 0u &&
      __atomic_compare_exchange_n(&m->state, &c, 1u, 0, __ATOMIC_ACQUIRE, __ATOMIC_RELAXED)) {
    __atomic_store_n(&m->owner, owner, __ATOMIC_RELAXED);
    __atomic_store_n(&m->recursion, 1u, __ATOMIC_RELAXED);
    return 0;
  }
  if (c != 2u) c = __atomic_exchange_n(&m->state, 2u, __ATOMIC_ACQUIRE);
  while (c != 0u) {
    int64_t now = clock_now_ns(P2W_CLOCK_REALTIME);
    int64_t remaining = deadline_ns - now;
    if (remaining <= 0) return P2W_ETIMEDOUT;
    int r = futex_wait_word(&m->state, 2u, remaining);
    if (r == 2 && clock_now_ns(P2W_CLOCK_REALTIME) >= deadline_ns) return P2W_ETIMEDOUT;
    c = __atomic_exchange_n(&m->state, 2u, __ATOMIC_ACQUIRE);
  }
  __atomic_store_n(&m->owner, owner, __ATOMIC_RELAXED);
  __atomic_store_n(&m->recursion, 1u, __ATOMIC_RELAXED);
  return 0;
}

__attribute__((export_name("pthread_mutex_timedlock"))) int pthread_mutex_timedlock_stub(
    uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return P2W_EINVAL;
  P2wMutex *m = (P2wMutex *)(uintptr_t)arg32(esp, 0u);
  uint32_t ts_ptr = arg32(esp, 1u);
  if (!m) return P2W_EINVAL;
  int64_t deadline = 0;
  if (read_timespec_ns(ts_ptr, &deadline) != 0) return P2W_EINVAL;
  return mutex_timedlock_obj(m, current_tid_for_esp(cfg, esp), deadline);
}

/* glibc i386 pthread_mutexattr_t is a single 32-bit word. */
__attribute__((export_name("pthread_mutexattr_init"))) int pthread_mutexattr_init_stub(
    uint32_t esp) {
  uint32_t attr = arg32(esp, 0u);
  if (attr == 0u) return P2W_EINVAL;
  store_u32(attr, P2W_MUTEX_NORMAL);
  return 0;
}

__attribute__((export_name("pthread_mutexattr_settype"))) int pthread_mutexattr_settype_stub(
    uint32_t esp) {
  uint32_t attr = arg32(esp, 0u);
  uint32_t type = arg32(esp, 1u);
  if (attr == 0u || type > P2W_MUTEX_ADAPTIVE) return P2W_EINVAL;
  uint32_t raw = load_u32(attr);
  store_u32(attr, (raw & ~0x3u) | (type & 0x3u));
  return 0;
}

__attribute__((export_name("pthread_mutexattr_gettype"))) int pthread_mutexattr_gettype_stub(
    uint32_t esp) {
  uint32_t attr = arg32(esp, 0u);
  uint32_t out = arg32(esp, 1u);
  if (attr == 0u || out == 0u) return P2W_EINVAL;
  uint32_t type = load_u32(attr) & 0x3u;
  if (type > P2W_MUTEX_ADAPTIVE) return P2W_EINVAL;
  store_u32(out, type);
  return 0;
}

__attribute__((export_name("pthread_mutexattr_setpshared"))) int pthread_mutexattr_setpshared_stub(
    uint32_t esp) {
  uint32_t attr = arg32(esp, 0u);
  uint32_t pshared = arg32(esp, 1u);
  if (attr == 0u || pshared > 1u) return P2W_EINVAL;
  uint32_t raw = load_u32(attr);
  store_u32(attr, (raw & ~0x100u) | (pshared ? 0x100u : 0u));
  return 0;
}

__attribute__((export_name("pthread_mutexattr_getpshared"))) int pthread_mutexattr_getpshared_stub(
    uint32_t esp) {
  uint32_t attr = arg32(esp, 0u);
  uint32_t out = arg32(esp, 1u);
  if (attr == 0u || out == 0u) return P2W_EINVAL;
  store_u32(out, (load_u32(attr) & 0x100u) ? 1u : 0u);
  return 0;
}

__attribute__((export_name("pthread_mutexattr_destroy"))) int pthread_mutexattr_destroy_stub(
    uint32_t esp) {
  uint32_t attr = arg32(esp, 0u);
  if (attr == 0u) return P2W_EINVAL;
  return 0;
}

/* ---- condition variable ---- */

__attribute__((export_name("pthread_cond_init"))) int pthread_cond_init_stub(uint32_t esp) {
  P2wCond *c = (P2wCond *)(uintptr_t)arg32(esp, 0u);
  uint32_t attr = arg32(esp, 1u);
  if (!c) return P2W_EINVAL;
  zero_bytes(c, sizeof(P2wCond));
  if (attr != 0u) {
    uint32_t raw = load_u32(attr);
    if ((raw & ~(P2W_CONDATTR_CLOCK_MASK | P2W_CONDATTR_PSHARED_BIT)) != 0u) return P2W_EINVAL;
    c->clock_id = raw & P2W_CONDATTR_CLOCK_MASK;
  }
  return 0;
}

__attribute__((export_name("pthread_condattr_init"))) int pthread_condattr_init_stub(uint32_t esp) {
  uint32_t attr = arg32(esp, 0u);
  if (attr == 0u) return P2W_EINVAL;
  store_u32(attr, 0u);
  return 0;
}

__attribute__((export_name("pthread_condattr_destroy"))) int pthread_condattr_destroy_stub(
    uint32_t esp) {
  uint32_t attr = arg32(esp, 0u);
  if (attr == 0u) return P2W_EINVAL;
  return 0;
}

__attribute__((export_name("pthread_condattr_setclock"))) int pthread_condattr_setclock_stub(
    uint32_t esp) {
  uint32_t attr = arg32(esp, 0u);
  uint32_t clock_id = arg32(esp, 1u);
  if (attr == 0u || (clock_id != P2W_CLOCK_REALTIME && clock_id != P2W_CLOCK_MONOTONIC)) {
    return P2W_EINVAL;
  }
  uint32_t raw = load_u32(attr);
  store_u32(attr, (raw & ~P2W_CONDATTR_CLOCK_MASK) | (clock_id & P2W_CONDATTR_CLOCK_MASK));
  return 0;
}

__attribute__((export_name("pthread_condattr_getclock"))) int pthread_condattr_getclock_stub(
    uint32_t esp) {
  uint32_t attr = arg32(esp, 0u);
  uint32_t out = arg32(esp, 1u);
  if (attr == 0u || out == 0u) return P2W_EINVAL;
  store_u32(out, load_u32(attr) & P2W_CONDATTR_CLOCK_MASK);
  return 0;
}

__attribute__((export_name("pthread_condattr_setpshared"))) int pthread_condattr_setpshared_stub(
    uint32_t esp) {
  uint32_t attr = arg32(esp, 0u);
  uint32_t pshared = arg32(esp, 1u);
  if (attr == 0u || pshared > 1u) return P2W_EINVAL;
  uint32_t raw = load_u32(attr);
  store_u32(attr, (raw & ~P2W_CONDATTR_PSHARED_BIT) | (pshared ? P2W_CONDATTR_PSHARED_BIT : 0u));
  return 0;
}

__attribute__((export_name("pthread_condattr_getpshared"))) int pthread_condattr_getpshared_stub(
    uint32_t esp) {
  uint32_t attr = arg32(esp, 0u);
  uint32_t out = arg32(esp, 1u);
  if (attr == 0u || out == 0u) return P2W_EINVAL;
  store_u32(out, (load_u32(attr) & P2W_CONDATTR_PSHARED_BIT) ? 1u : 0u);
  return 0;
}

__attribute__((export_name("pthread_cond_destroy"))) int pthread_cond_destroy_stub(uint32_t esp) {
  P2wCond *c = (P2wCond *)(uintptr_t)arg32(esp, 0u);
  if (!c) return P2W_EINVAL;
  return 0;
}

static int cond_wait_common(P2wRuntimeConfig *cfg, uint32_t esp, int has_timeout) {
  P2wCond *c = (P2wCond *)(uintptr_t)arg32(esp, 0u);
  P2wMutex *m = (P2wMutex *)(uintptr_t)arg32(esp, 1u);
  uint32_t ts_ptr = has_timeout ? arg32(esp, 2u) : 0u;
  if (!c || !m) return P2W_EINVAL;
  int64_t deadline_ns = -1;
  if (has_timeout) {
    if (ts_ptr == 0u) return P2W_EINVAL;
    int32_t sec = (int32_t)load_u32(ts_ptr);
    int32_t nsec = (int32_t)load_u32(ts_ptr + 4u);
    if (nsec < 0 || nsec >= 1000000000) return P2W_EINVAL;
    deadline_ns = (int64_t)sec * 1000000000LL + (int64_t)nsec;
  }
  int32_t clock_id = (c->clock_id == P2W_CLOCK_MONOTONIC) ? P2W_CLOCK_MONOTONIC : P2W_CLOCK_REALTIME;
  uint32_t owner = current_tid_for_esp(cfg, esp);
  uint32_t saved_recursion = __atomic_load_n(&m->recursion, __ATOMIC_RELAXED);
  if (saved_recursion == 0u) saved_recursion = 1u;
  uint32_t old_seq = __atomic_load_n(&c->seq, __ATOMIC_ACQUIRE);
  __atomic_fetch_add(&c->waiters, 1u, __ATOMIC_ACQ_REL);
  mutex_unlock_all_obj(m);
  int timed_out = 0;
  for (;;) {
    uint32_t cur = __atomic_load_n(&c->seq, __ATOMIC_ACQUIRE);
    if (cur != old_seq) break;
    int64_t timeout_ns = -1;
    if (has_timeout) {
      int64_t now = clock_now_ns(clock_id);
      int64_t remaining = deadline_ns - now;
      if (remaining <= 0) {
        timed_out = 1;
        break;
      }
      timeout_ns = remaining;
    }
    int r = futex_wait_word(&c->seq, old_seq, timeout_ns);
    if (r == 2 && has_timeout) {
      int64_t now = clock_now_ns(clock_id);
      if (now >= deadline_ns) {
        timed_out = 1;
        break;
      }
    }
  }
  __atomic_fetch_sub(&c->waiters, 1u, __ATOMIC_ACQ_REL);
  mutex_lock_obj(m, owner);
  if (m->type == P2W_MUTEX_RECURSIVE) {
    __atomic_store_n(&m->recursion, saved_recursion, __ATOMIC_RELAXED);
  }
  return timed_out ? P2W_ETIMEDOUT : 0;
}

__attribute__((export_name("pthread_cond_wait"))) int pthread_cond_wait_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return P2W_EINVAL;
  return cond_wait_common(cfg, esp, 0);
}

__attribute__((export_name("pthread_cond_timedwait"))) int pthread_cond_timedwait_stub(
    uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return P2W_EINVAL;
  return cond_wait_common(cfg, esp, 1);
}

__attribute__((export_name("pthread_cond_signal"))) int pthread_cond_signal_stub(uint32_t esp) {
  P2wCond *c = (P2wCond *)(uintptr_t)arg32(esp, 0u);
  if (!c) return P2W_EINVAL;
  if (__atomic_load_n(&c->waiters, __ATOMIC_ACQUIRE) != 0u) {
    __atomic_fetch_add(&c->seq, 1u, __ATOMIC_ACQ_REL);
    futex_notify_word(&c->seq, 1u);
  }
  return 0;
}

__attribute__((export_name("pthread_cond_broadcast"))) int pthread_cond_broadcast_stub(
    uint32_t esp) {
  P2wCond *c = (P2wCond *)(uintptr_t)arg32(esp, 0u);
  if (!c) return P2W_EINVAL;
  if (__atomic_load_n(&c->waiters, __ATOMIC_ACQUIRE) != 0u) {
    __atomic_fetch_add(&c->seq, 1u, __ATOMIC_ACQ_REL);
    futex_notify_word(&c->seq, 0x7fffffffu);
  }
  return 0;
}

/* ---- rwlock ---- */

#define P2W_RWLOCK_READERS_MASK 0x3fffffffu
#define P2W_RWLOCK_WRITER 0x40000000u
#define P2W_RWLOCK_WAITING 0x80000000u

__attribute__((export_name("pthread_rwlock_init"))) int pthread_rwlock_init_stub(uint32_t esp) {
  P2wRwlock *rw = (P2wRwlock *)(uintptr_t)arg32(esp, 0u);
  if (!rw) return P2W_EINVAL;
  zero_bytes(rw, sizeof(P2wRwlock));
  return 0;
}

__attribute__((export_name("pthread_rwlock_destroy"))) int pthread_rwlock_destroy_stub(
    uint32_t esp) {
  P2wRwlock *rw = (P2wRwlock *)(uintptr_t)arg32(esp, 0u);
  if (!rw) return P2W_EINVAL;
  return 0;
}

__attribute__((export_name("pthread_rwlock_rdlock"))) int pthread_rwlock_rdlock_stub(
    uint32_t esp) {
  P2wRwlock *rw = (P2wRwlock *)(uintptr_t)arg32(esp, 0u);
  if (!rw) return P2W_EINVAL;
  for (;;) {
    uint32_t seq = __atomic_load_n(&rw->seq, __ATOMIC_ACQUIRE);
    uint32_t s = __atomic_load_n(&rw->state, __ATOMIC_ACQUIRE);
    if ((s & (P2W_RWLOCK_WRITER | P2W_RWLOCK_WAITING)) == 0u) {
      if (__atomic_compare_exchange_n(&rw->state, &s, s + 1u, 0, __ATOMIC_ACQUIRE,
                                      __ATOMIC_RELAXED)) {
        return 0;
      }
      continue;
    }
    futex_wait_word(&rw->seq, seq, -1LL);
  }
}

__attribute__((export_name("pthread_rwlock_tryrdlock"))) int pthread_rwlock_tryrdlock_stub(
    uint32_t esp) {
  P2wRwlock *rw = (P2wRwlock *)(uintptr_t)arg32(esp, 0u);
  if (!rw) return P2W_EINVAL;
  uint32_t s = __atomic_load_n(&rw->state, __ATOMIC_ACQUIRE);
  if ((s & (P2W_RWLOCK_WRITER | P2W_RWLOCK_WAITING)) != 0u) return P2W_EBUSY;
  if (__atomic_compare_exchange_n(&rw->state, &s, s + 1u, 0, __ATOMIC_ACQUIRE,
                                  __ATOMIC_RELAXED)) {
    return 0;
  }
  return P2W_EBUSY;
}

__attribute__((export_name("pthread_rwlock_wrlock"))) int pthread_rwlock_wrlock_stub(
    uint32_t esp) {
  P2wRwlock *rw = (P2wRwlock *)(uintptr_t)arg32(esp, 0u);
  if (!rw) return P2W_EINVAL;
  __atomic_fetch_or(&rw->state, P2W_RWLOCK_WAITING, __ATOMIC_ACQ_REL);
  for (;;) {
    uint32_t seq = __atomic_load_n(&rw->seq, __ATOMIC_ACQUIRE);
    uint32_t s = __atomic_load_n(&rw->state, __ATOMIC_ACQUIRE);
    if ((s & P2W_RWLOCK_READERS_MASK) == 0u && (s & P2W_RWLOCK_WRITER) == 0u) {
      uint32_t next = P2W_RWLOCK_WRITER | P2W_RWLOCK_WAITING;
      if (__atomic_compare_exchange_n(&rw->state, &s, next, 0, __ATOMIC_ACQUIRE,
                                      __ATOMIC_RELAXED)) {
        return 0;
      }
      continue;
    }
    futex_wait_word(&rw->seq, seq, -1LL);
  }
}

__attribute__((export_name("pthread_rwlock_trywrlock"))) int pthread_rwlock_trywrlock_stub(
    uint32_t esp) {
  P2wRwlock *rw = (P2wRwlock *)(uintptr_t)arg32(esp, 0u);
  if (!rw) return P2W_EINVAL;
  uint32_t expected = 0u;
  if (__atomic_compare_exchange_n(&rw->state, &expected, P2W_RWLOCK_WRITER, 0, __ATOMIC_ACQUIRE,
                                  __ATOMIC_RELAXED)) {
    return 0;
  }
  return P2W_EBUSY;
}

__attribute__((export_name("pthread_rwlock_unlock"))) int pthread_rwlock_unlock_stub(
    uint32_t esp) {
  P2wRwlock *rw = (P2wRwlock *)(uintptr_t)arg32(esp, 0u);
  if (!rw) return P2W_EINVAL;
  for (;;) {
    uint32_t s = __atomic_load_n(&rw->state, __ATOMIC_ACQUIRE);
    uint32_t next;
    if ((s & P2W_RWLOCK_WRITER) != 0u) {
      next = 0u;
    } else if ((s & P2W_RWLOCK_READERS_MASK) != 0u) {
      next = s - 1u;
    } else {
      return P2W_EPERM;
    }
    if (__atomic_compare_exchange_n(&rw->state, &s, next, 0, __ATOMIC_ACQ_REL,
                                    __ATOMIC_ACQUIRE)) {
      break;
    }
  }
  __atomic_fetch_add(&rw->seq, 1u, __ATOMIC_ACQ_REL);
  futex_notify_word(&rw->seq, 0x7fffffffu);
  return 0;
}

/* ---- semaphore ---- */

__attribute__((export_name("sem_init"))) int sem_init_stub(uint32_t esp) {
  P2wSem *s = (P2wSem *)(uintptr_t)arg32(esp, 0u);
  uint32_t value = arg32(esp, 2u);
  if (!s || value > 0x7fffffffu) return P2W_EINVAL;
  zero_bytes(s, sizeof(P2wSem));
  __atomic_store_n(&s->count, value, __ATOMIC_RELEASE);
  return 0;
}

__attribute__((export_name("sem_destroy"))) int sem_destroy_stub(uint32_t esp) {
  P2wSem *s = (P2wSem *)(uintptr_t)arg32(esp, 0u);
  if (!s) return P2W_EINVAL;
  return 0;
}

__attribute__((export_name("sem_wait"))) int sem_wait_stub(uint32_t esp) {
  P2wSem *s = (P2wSem *)(uintptr_t)arg32(esp, 0u);
  if (!s) return -1;
  for (;;) {
    uint32_t c = __atomic_load_n(&s->count, __ATOMIC_ACQUIRE);
    if (c > 0u) {
      if (__atomic_compare_exchange_n(&s->count, &c, c - 1u, 0, __ATOMIC_ACQ_REL,
                                      __ATOMIC_ACQUIRE)) {
        return 0;
      }
      continue;
    }
    futex_wait_word(&s->count, 0u, -1LL);
  }
}

__attribute__((export_name("sem_timedwait"))) int sem_timedwait_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  P2wSem *s = (P2wSem *)(uintptr_t)arg32(esp, 0u);
  uint32_t ts_ptr = arg32(esp, 1u);
  if (!s) {
    if (cfg) set_errno_for_esp(cfg, esp, P2W_EINVAL);
    return -1;
  }
  int64_t deadline = 0;
  if (read_timespec_ns(ts_ptr, &deadline) != 0) {
    if (cfg) set_errno_for_esp(cfg, esp, P2W_EINVAL);
    return -1;
  }
  for (;;) {
    uint32_t c = __atomic_load_n(&s->count, __ATOMIC_ACQUIRE);
    while (c > 0u) {
      if (__atomic_compare_exchange_n(&s->count, &c, c - 1u, 0, __ATOMIC_ACQ_REL,
                                      __ATOMIC_ACQUIRE)) {
        return 0;
      }
    }
    int64_t now = clock_now_ns(P2W_CLOCK_REALTIME);
    int64_t remaining = deadline - now;
    if (remaining <= 0) {
      if (cfg) set_errno_for_esp(cfg, esp, P2W_ETIMEDOUT);
      return -1;
    }
    int r = futex_wait_word(&s->count, 0u, remaining);
    if (r == 2 && clock_now_ns(P2W_CLOCK_REALTIME) >= deadline) {
      if (cfg) set_errno_for_esp(cfg, esp, P2W_ETIMEDOUT);
      return -1;
    }
  }
}

__attribute__((export_name("sem_trywait"))) int sem_trywait_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  P2wSem *s = (P2wSem *)(uintptr_t)arg32(esp, 0u);
  if (!s) {
    if (cfg) set_errno_for_esp(cfg, esp, P2W_EINVAL);
    return -1;
  }
  uint32_t c = __atomic_load_n(&s->count, __ATOMIC_ACQUIRE);
  while (c > 0u) {
    if (__atomic_compare_exchange_n(&s->count, &c, c - 1u, 0, __ATOMIC_ACQ_REL,
                                    __ATOMIC_ACQUIRE)) {
      return 0;
    }
  }
  if (cfg) set_errno_for_esp(cfg, esp, P2W_EAGAIN);
  return -1;
}

__attribute__((export_name("sem_post"))) int sem_post_stub(uint32_t esp) {
  P2wSem *s = (P2wSem *)(uintptr_t)arg32(esp, 0u);
  if (!s) return -1;
  __atomic_fetch_add(&s->count, 1u, __ATOMIC_ACQ_REL);
  futex_notify_word(&s->count, 1u);
  return 0;
}

/* ---- once / keys ---- */

__attribute__((export_name("pthread_once"))) int pthread_once_stub(uint32_t esp) {
  P2wOnce *o = (P2wOnce *)(uintptr_t)arg32(esp, 0u);
  uint32_t init = arg32(esp, 1u);
  if (!o || init == 0u) return P2W_EINVAL;
  if (__atomic_load_n(&o->state, __ATOMIC_ACQUIRE) == 2u) return 0;
  uint32_t expected = 0u;
  if (__atomic_compare_exchange_n(&o->state, &expected, 1u, 0, __ATOMIC_ACQ_REL,
                                  __ATOMIC_ACQUIRE)) {
    (void)p2w_call_x86(init, 0u);
    __atomic_store_n(&o->state, 2u, __ATOMIC_RELEASE);
    futex_notify_word(&o->state, 0x7fffffffu);
    return 0;
  }
  for (;;) {
    uint32_t s = __atomic_load_n(&o->state, __ATOMIC_ACQUIRE);
    if (s == 2u) return 0;
    if (s == 1u) {
      futex_wait_word(&o->state, 1u, -1LL);
    } else {
      futex_wait_word(&o->state, 0u, -1LL);
    }
  }
}

__attribute__((export_name("pthread_key_create"))) int pthread_key_create_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return P2W_EINVAL;
  uint32_t key_ptr = arg32(esp, 0u);
  uint32_t destructor = arg32(esp, 1u);
  if (key_ptr == 0u) return P2W_EINVAL;
  P2wKeyTable *table = (P2wKeyTable *)(uintptr_t)cfg->keys_base;
  raw_mutex_lock(&table->lock);
  int found = -1;
  for (uint32_t i = 0; i < P2W_MAX_KEYS; ++i) {
    if (__atomic_load_n(&table->keys[i].in_use, __ATOMIC_ACQUIRE) == 0u) {
      table->keys[i].in_use = 1u;
      table->keys[i].destructor = destructor;
      found = (int)i;
      break;
    }
  }
  raw_mutex_unlock(&table->lock);
  if (found < 0) return P2W_ENOMEM;
  store_u32(key_ptr, (uint32_t)found);
  return 0;
}

__attribute__((export_name("pthread_key_delete"))) int pthread_key_delete_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return P2W_EINVAL;
  uint32_t key = arg32(esp, 0u);
  if (key >= P2W_MAX_KEYS) return P2W_EINVAL;
  P2wKeyTable *table = (P2wKeyTable *)(uintptr_t)cfg->keys_base;
  raw_mutex_lock(&table->lock);
  table->keys[key].in_use = 0u;
  table->keys[key].destructor = 0u;
  raw_mutex_unlock(&table->lock);
  return 0;
}

__attribute__((export_name("pthread_getspecific"))) int pthread_getspecific_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return 0;
  uint32_t key = arg32(esp, 0u);
  if (key >= P2W_MAX_KEYS) return 0;
  int slot = current_slot_for_esp(cfg, esp);
  if (slot < 0) return 0;
  P2wThreadDesc *d = desc_at(cfg, (uint32_t)slot);
  if (d->tls_tp == 0u) return 0;
  uint32_t *values = (uint32_t *)(uintptr_t)(d->tls_tp + P2W_TCB_SIZE);
  return (int)__atomic_load_n(&values[key], __ATOMIC_RELAXED);
}

__attribute__((export_name("pthread_setspecific"))) int pthread_setspecific_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return P2W_EINVAL;
  uint32_t key = arg32(esp, 0u);
  uint32_t value = arg32(esp, 1u);
  if (key >= P2W_MAX_KEYS) return P2W_EINVAL;
  P2wKeyTable *table = (P2wKeyTable *)(uintptr_t)cfg->keys_base;
  if (__atomic_load_n(&table->keys[key].in_use, __ATOMIC_ACQUIRE) == 0u) return P2W_EINVAL;
  int slot = current_slot_for_esp(cfg, esp);
  if (slot < 0) return P2W_EINVAL;
  P2wThreadDesc *d = desc_at(cfg, (uint32_t)slot);
  if (d->tls_tp == 0u) return P2W_EINVAL;
  uint32_t *values = (uint32_t *)(uintptr_t)(d->tls_tp + P2W_TCB_SIZE);
  __atomic_store_n(&values[key], value, __ATOMIC_RELEASE);
  return 0;
}

/* ---- extended pthread/attr/time/TLS shims (V13 follow-up) ---- */

__attribute__((export_name("p2w_current_stack_size"))) int p2w_current_stack_size_stub(
    uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return 0;
  return (int)current_stack_size_for_esp(cfg, esp);
}

__attribute__((export_name("p2w_current_stack_base"))) int p2w_current_stack_base_stub(
    uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return 0;
  int slot = current_slot_for_esp(cfg, esp);
  if (slot < 0) return 0;
  return (int)desc_at(cfg, (uint32_t)slot)->stack_base;
}

__attribute__((export_name("__errno_location"))) int errno_location_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  if (!cfg) return 0;
  int slot = current_slot_for_esp(cfg, esp);
  if (slot < 0) return 0;
  P2wThreadDesc *d = desc_at(cfg, (uint32_t)slot);
  if (d->tls_tp == 0u) return 0;
  return (int)(d->tls_tp + 8u);
}

__attribute__((export_name("__pthread_key_create"))) int pthread_key_create_underscore_stub(
    uint32_t esp) {
  return pthread_key_create_stub(esp);
}

static P2wPthreadAttr *attr_at(uint32_t addr) {
  return (P2wPthreadAttr *)(uintptr_t)addr;
}

__attribute__((export_name("pthread_attr_init"))) int pthread_attr_init_stub(uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  if (addr == 0u) return P2W_EINVAL;
  zero_bytes(attr_at(addr), sizeof(P2wPthreadAttr));
  return 0;
}

__attribute__((export_name("pthread_attr_destroy"))) int pthread_attr_destroy_stub(uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  if (addr == 0u) return P2W_EINVAL;
  zero_bytes(attr_at(addr), sizeof(P2wPthreadAttr));
  return 0;
}

__attribute__((export_name("pthread_attr_setstacksize"))) int pthread_attr_setstacksize_stub(
    uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t size = arg32(esp, 1u);
  if (addr == 0u || size < P2W_PTHREAD_STACK_MIN || size > 0x7ff00000u) return P2W_EINVAL;
  attr_at(addr)->stacksize = align_up_u32(size, 16u);
  return 0;
}

__attribute__((export_name("pthread_attr_getstacksize"))) int pthread_attr_getstacksize_stub(
    uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t out = arg32(esp, 1u);
  if (addr == 0u || out == 0u) return P2W_EINVAL;
  P2wRuntimeConfig *cfg = get_cfg();
  uint32_t size = attr_at(addr)->stacksize;
  if (size == 0u) size = cfg ? cfg->default_stack_size : P2W_PTHREAD_STACK_MIN;
  store_u32(out, size);
  return 0;
}

__attribute__((export_name("pthread_attr_setdetachstate"))) int pthread_attr_setdetachstate_stub(
    uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t state = arg32(esp, 1u);
  if (addr == 0u || (state != P2W_PTHREAD_CREATE_JOINABLE && state != P2W_PTHREAD_CREATE_DETACHED)) {
    return P2W_EINVAL;
  }
  attr_at(addr)->detachstate = state;
  return 0;
}

__attribute__((export_name("pthread_attr_getdetachstate"))) int pthread_attr_getdetachstate_stub(
    uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t out = arg32(esp, 1u);
  if (addr == 0u || out == 0u) return P2W_EINVAL;
  uint32_t state = attr_at(addr)->detachstate;
  if (state > P2W_PTHREAD_CREATE_DETACHED) return P2W_EINVAL;
  store_u32(out, state);
  return 0;
}

__attribute__((export_name("pthread_attr_setguardsize"))) int pthread_attr_setguardsize_stub(
    uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t size = arg32(esp, 1u);
  if (addr == 0u) return P2W_EINVAL;
  attr_at(addr)->guardsize = align_up_u32(size, 16u);
  return 0;
}

__attribute__((export_name("pthread_attr_getguardsize"))) int pthread_attr_getguardsize_stub(
    uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t out = arg32(esp, 1u);
  if (addr == 0u || out == 0u) return P2W_EINVAL;
  store_u32(out, attr_at(addr)->guardsize);
  return 0;
}

__attribute__((export_name("pthread_attr_setstack"))) int pthread_attr_setstack_stub(uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t stackaddr = arg32(esp, 1u);
  uint32_t size = arg32(esp, 2u);
  if (addr == 0u || stackaddr == 0u || size < P2W_PTHREAD_STACK_MIN) return P2W_EINVAL;
  P2wPthreadAttr *a = attr_at(addr);
  a->stackaddr = stackaddr;
  a->stacksize = align_up_u32(size, 16u);
  return 0;
}

__attribute__((export_name("pthread_attr_getstack"))) int pthread_attr_getstack_stub(uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t out_addr = arg32(esp, 1u);
  uint32_t out_size = arg32(esp, 2u);
  if (addr == 0u || out_addr == 0u || out_size == 0u) return P2W_EINVAL;
  P2wPthreadAttr *a = attr_at(addr);
  P2wRuntimeConfig *cfg = get_cfg();
  uint32_t size = a->stacksize;
  if (size == 0u) size = cfg ? cfg->default_stack_size : P2W_PTHREAD_STACK_MIN;
  store_u32(out_addr, a->stackaddr);
  store_u32(out_size, size);
  return 0;
}

__attribute__((export_name("pthread_attr_setschedparam"))) int pthread_attr_setschedparam_stub(
    uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t param = arg32(esp, 1u);
  if (addr == 0u || param == 0u) return P2W_EINVAL;
  attr_at(addr)->sched_priority = load_u32(param);
  return 0;
}

__attribute__((export_name("pthread_attr_getschedparam"))) int pthread_attr_getschedparam_stub(
    uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t param = arg32(esp, 1u);
  if (addr == 0u || param == 0u) return P2W_EINVAL;
  store_u32(param, attr_at(addr)->sched_priority);
  return 0;
}

__attribute__((export_name("pthread_attr_setinheritsched"))) int pthread_attr_setinheritsched_stub(
    uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t value = arg32(esp, 1u);
  if (addr == 0u || value > P2W_PTHREAD_EXPLICIT_SCHED) return P2W_EINVAL;
  attr_at(addr)->inheritsched = value;
  return 0;
}

__attribute__((export_name("pthread_attr_getinheritsched"))) int pthread_attr_getinheritsched_stub(
    uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t out = arg32(esp, 1u);
  if (addr == 0u || out == 0u) return P2W_EINVAL;
  store_u32(out, attr_at(addr)->inheritsched);
  return 0;
}

__attribute__((export_name("pthread_attr_setscope"))) int pthread_attr_setscope_stub(uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t scope = arg32(esp, 1u);
  if (addr == 0u || scope > P2W_PTHREAD_SCOPE_PROCESS) return P2W_EINVAL;
  attr_at(addr)->scope = scope;
  return 0;
}

__attribute__((export_name("pthread_attr_getscope"))) int pthread_attr_getscope_stub(uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t out = arg32(esp, 1u);
  if (addr == 0u || out == 0u) return P2W_EINVAL;
  store_u32(out, attr_at(addr)->scope);
  return 0;
}

/* ---- clocks, sleeps, scheduling ---- */

__attribute__((export_name("clock_gettime"))) int clock_gettime_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  uint32_t clock_id = arg32(esp, 0u);
  uint32_t ts_ptr = arg32(esp, 1u);
  if (ts_ptr == 0u || clock_id > 3u) {
    if (cfg) set_errno_for_esp(cfg, esp, P2W_EINVAL);
    return -1;
  }
  int32_t id = (clock_id == P2W_CLOCK_REALTIME) ? P2W_CLOCK_REALTIME : P2W_CLOCK_MONOTONIC;
  store_timespec_ns(ts_ptr, clock_now_ns(id));
  return 0;
}

__attribute__((export_name("gettimeofday"))) int gettimeofday_stub(uint32_t esp) {
  uint32_t tv = arg32(esp, 0u);
  uint32_t tz = arg32(esp, 1u);
  int64_t now = clock_now_ns(P2W_CLOCK_REALTIME);
  if (tv != 0u) {
    store_u32(tv, (uint32_t)(now / 1000000000LL));
    store_u32(tv + 4u, (uint32_t)((now % 1000000000LL) / 1000LL));
  }
  if (tz != 0u) {
    store_u32(tz, 0u);
    store_u32(tz + 4u, 0u);
  }
  return 0;
}

__attribute__((export_name("time"))) int time_stub(uint32_t esp) {
  uint32_t out = arg32(esp, 0u);
  uint32_t sec = (uint32_t)(clock_now_ns(P2W_CLOCK_REALTIME) / 1000000000LL);
  if (out != 0u) store_u32(out, sec);
  return (int)sec;
}

__attribute__((export_name("nanosleep"))) int nanosleep_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  uint32_t req = arg32(esp, 0u);
  uint32_t rem = arg32(esp, 1u);
  int64_t ns = 0;
  if (read_timespec_ns(req, &ns) != 0) {
    if (cfg) set_errno_for_esp(cfg, esp, P2W_EINVAL);
    return -1;
  }
  sleep_ns_for_esp(esp, ns);
  if (rem != 0u) store_timespec_ns(rem, 0);
  return 0;
}

__attribute__((export_name("usleep"))) int usleep_stub(uint32_t esp) {
  uint32_t usec = arg32(esp, 0u);
  sleep_ns_for_esp(esp, (int64_t)usec * 1000LL);
  return 0;
}

static uint32_t g_alarm_seconds;

__attribute__((export_name("sleep"))) int sleep_stub(uint32_t esp) {
  uint32_t seconds = arg32(esp, 0u);
  sleep_ns_for_esp(esp, (int64_t)seconds * 1000000000LL);
  return 0;
}

__attribute__((export_name("alarm"))) int alarm_stub(uint32_t esp) {
  uint32_t seconds = arg32(esp, 0u);
  uint32_t previous = g_alarm_seconds;
  g_alarm_seconds = seconds;
  return (int)previous;
}

__attribute__((export_name("sched_yield"))) int sched_yield_stub(uint32_t esp) {
  (void)esp;
  return 0;
}

__attribute__((export_name("pthread_yield"))) int pthread_yield_stub(uint32_t esp) {
  (void)esp;
  return 0;
}

__attribute__((export_name("sched_get_priority_min"))) int sched_get_priority_min_stub(
    uint32_t esp) {
  uint32_t policy = arg32(esp, 0u);
  P2wRuntimeConfig *cfg = get_cfg();
  if (policy > 6u) {
    if (cfg) set_errno_for_esp(cfg, esp, P2W_EINVAL);
    return -1;
  }
  return 0;
}

__attribute__((export_name("sched_get_priority_max"))) int sched_get_priority_max_stub(
    uint32_t esp) {
  uint32_t policy = arg32(esp, 0u);
  P2wRuntimeConfig *cfg = get_cfg();
  if (policy > 6u) {
    if (cfg) set_errno_for_esp(cfg, esp, P2W_EINVAL);
    return -1;
  }
  return 0;
}

__attribute__((export_name("pthread_getschedparam"))) int pthread_getschedparam_stub(
    uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  uint32_t tid = arg32(esp, 0u);
  uint32_t policy_ptr = arg32(esp, 1u);
  uint32_t param_ptr = arg32(esp, 2u);
  if (cfg && tid != 0u && find_slot_by_tid(cfg, tid) < 0) return P2W_ESRCH;
  if (policy_ptr != 0u) store_u32(policy_ptr, 0u);
  if (param_ptr != 0u) store_u32(param_ptr, 0u);
  return 0;
}

__attribute__((export_name("pthread_setschedparam"))) int pthread_setschedparam_stub(
    uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  uint32_t tid = arg32(esp, 0u);
  uint32_t policy = arg32(esp, 1u);
  uint32_t param = arg32(esp, 2u);
  (void)param;
  if (cfg && tid != 0u && find_slot_by_tid(cfg, tid) < 0) return P2W_ESRCH;
  if (policy > 6u) return P2W_EINVAL;
  return 0;
}

__attribute__((export_name("pthread_setaffinity_np"))) int pthread_setaffinity_np_stub(
    uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  uint32_t tid = arg32(esp, 0u);
  if (cfg && tid != 0u && find_slot_by_tid(cfg, tid) < 0) return P2W_ESRCH;
  return 0;
}

__attribute__((export_name("pthread_setname_np"))) int pthread_setname_np_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  uint32_t tid = arg32(esp, 0u);
  if (cfg && tid != 0u && find_slot_by_tid(cfg, tid) < 0) return P2W_ESRCH;
  return 0;
}

__attribute__((export_name("pthread_kill"))) int pthread_kill_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  uint32_t tid = arg32(esp, 0u);
  if (cfg && tid != 0u && find_slot_by_tid(cfg, tid) < 0) return P2W_ESRCH;
  return 0;
}

__attribute__((export_name("pthread_cancel"))) int pthread_cancel_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  uint32_t tid = arg32(esp, 0u);
  if (cfg && tid != 0u && find_slot_by_tid(cfg, tid) < 0) return P2W_ESRCH;
  return 0;
}

__attribute__((export_name("syscall"))) int syscall_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  uint32_t nr = arg32(esp, 0u);
  switch (nr) {
    case 13u: { /* time */
      uint32_t out = arg32(esp, 1u);
      uint32_t sec = (uint32_t)(clock_now_ns(P2W_CLOCK_REALTIME) / 1000000000LL);
      if (out != 0u) store_u32(out, sec);
      return (int)sec;
    }
    case 78u: { /* gettimeofday */
      uint32_t tv = arg32(esp, 1u);
      uint32_t tz = arg32(esp, 2u);
      int64_t now = clock_now_ns(P2W_CLOCK_REALTIME);
      if (tv != 0u) {
        store_u32(tv, (uint32_t)(now / 1000000000LL));
        store_u32(tv + 4u, (uint32_t)((now % 1000000000LL) / 1000LL));
      }
      if (tz != 0u) {
        store_u32(tz, 0u);
        store_u32(tz + 4u, 0u);
      }
      return 0;
    }
    case 158u: /* sched_yield */
      return 0;
    case 224u: /* gettid */
      return (int)current_tid_for_esp(cfg, esp);
    case 240u: { /* futex */
      uint32_t uaddr = arg32(esp, 1u);
      uint32_t op = arg32(esp, 2u);
      uint32_t val = arg32(esp, 3u);
      uint32_t timeout_ptr = arg32(esp, 4u);
      uint32_t op_clean = op & ~(128u | 256u);
      if (op_clean == 0u) { /* FUTEX_WAIT */
        int64_t timeout = -1;
        if (timeout_ptr != 0u) {
          int64_t raw = 0;
          if (read_timespec_ns(timeout_ptr, &raw) != 0) {
            if (cfg) set_errno_for_esp(cfg, esp, P2W_EINVAL);
            return -1;
          }
          if ((op & 256u) != 0u) {
            timeout = raw - clock_now_ns(P2W_CLOCK_REALTIME);
            if (timeout <= 0) {
              if (cfg) set_errno_for_esp(cfg, esp, P2W_ETIMEDOUT);
              return -1;
            }
          } else {
            timeout = raw;
          }
        }
        int r = futex_wait_word((uint32_t *)(uintptr_t)uaddr, val, timeout);
        if (r == 0) return 0;
        if (cfg) set_errno_for_esp(cfg, esp, r == 1 ? P2W_EAGAIN : P2W_ETIMEDOUT);
        return -1;
      }
      if (op_clean == 1u) { /* FUTEX_WAKE */
        return futex_notify_word((uint32_t *)(uintptr_t)uaddr, val);
      }
      if (cfg) set_errno_for_esp(cfg, esp, P2W_EINVAL);
      return -1;
    }
    case 242u: /* sched_getaffinity */
      return 0;
    case 265u: { /* clock_gettime */
      uint32_t clock_id = arg32(esp, 1u);
      uint32_t ts_ptr = arg32(esp, 2u);
      if (ts_ptr == 0u || clock_id > 3u) {
        if (cfg) set_errno_for_esp(cfg, esp, P2W_EINVAL);
        return -1;
      }
      int32_t id = (clock_id == P2W_CLOCK_REALTIME) ? P2W_CLOCK_REALTIME : P2W_CLOCK_MONOTONIC;
      store_timespec_ns(ts_ptr, clock_now_ns(id));
      return 0;
    }
    case 318u: { /* getcpu */
      uint32_t cpu = arg32(esp, 1u);
      uint32_t node = arg32(esp, 2u);
      if (cpu != 0u) store_u32(cpu, 0u);
      if (node != 0u) store_u32(node, 0u);
      return 0;
    }
    default:
      if (cfg) set_errno_for_esp(cfg, esp, P2W_ENOSYS);
      return -1;
  }
}

/* ---- signal shims (minimal; no asynchronous signal delivery in CP1) ---- */

#define P2W_SIGSET_BYTES 128u

__attribute__((export_name("sigemptyset"))) int sigemptyset_stub(uint32_t esp) {
  uint32_t set = arg32(esp, 0u);
  if (set == 0u) return -1;
  zero_bytes((void *)(uintptr_t)set, P2W_SIGSET_BYTES);
  return 0;
}

__attribute__((export_name("sigaddset"))) int sigaddset_stub(uint32_t esp) {
  uint32_t set = arg32(esp, 0u);
  uint32_t sig = arg32(esp, 1u);
  if (set == 0u || sig < 1u || sig > 64u) return -1;
  uint32_t word = (sig - 1u) / 32u;
  uint32_t bit = (sig - 1u) % 32u;
  uint32_t addr = set + word * 4u;
  store_u32(addr, load_u32(addr) | (1u << bit));
  return 0;
}

__attribute__((export_name("sigprocmask"))) int sigprocmask_stub(uint32_t esp) {
  uint32_t oldset = arg32(esp, 2u);
  if (oldset != 0u) zero_bytes((void *)(uintptr_t)oldset, P2W_SIGSET_BYTES);
  return 0;
}

__attribute__((export_name("sigaction"))) int sigaction_stub(uint32_t esp) {
  uint32_t oldact = arg32(esp, 2u);
  if (oldact != 0u) zero_bytes((void *)(uintptr_t)oldact, 20u);
  return 0;
}

__attribute__((export_name("signal"))) int signal_stub(uint32_t esp) {
  (void)esp;
  return 0;
}

__attribute__((export_name("__sigsetjmp"))) int sigsetjmp_stub(uint32_t esp) {
  uint32_t env = arg32(esp, 0u);
  if (env != 0u) store_u32(env, 0u);
  return 0;
}

__attribute__((export_name("siglongjmp"))) int siglongjmp_stub(uint32_t esp) {
  (void)esp;
  return 0;
}

__attribute__((export_name("clock"))) int clock_stub(uint32_t esp) {
  (void)esp;
  int64_t ns = p2w_clock_ns(P2W_CLOCK_MONOTONIC);
  return (int)((ns / 1000LL) & 0x7fffffffLL);
}

/* Minimal SysV IPC / process wait stubs (source imports resolve at link time). */
__attribute__((export_name("semget"))) int semget_stub(uint32_t esp) {
  (void)esp;
  return 0;
}

__attribute__((export_name("semctl"))) int semctl_stub(uint32_t esp) {
  (void)esp;
  return 0;
}

__attribute__((export_name("semop"))) int semop_stub(uint32_t esp) {
  (void)esp;
  return 0;
}

__attribute__((export_name("wait"))) int wait_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  uint32_t status = arg32(esp, 0u);
  if (status != 0u) store_u32(status, 0u);
  if (cfg) set_errno_for_esp(cfg, esp, P2W_ECHILD);
  return -1;
}

__attribute__((export_name("waitpid"))) int waitpid_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  uint32_t status = arg32(esp, 1u);
  if (status != 0u) store_u32(status, 0u);
  if (cfg) set_errno_for_esp(cfg, esp, P2W_ECHILD);
  return -1;
}

__attribute__((export_name("kill"))) int kill_stub(uint32_t esp) {
  (void)esp;
  return 0;
}

__attribute__((export_name("raise"))) int raise_stub(uint32_t esp) {
  (void)esp;
  return 0;
}
