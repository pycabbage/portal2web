#include <stdint.h>
#include "p2w_runtime_abi.h"

#define EXPORT(name) __attribute__((export_name(#name)))
#define GET_CFG_OR(v) \
  P2wRuntimeConfig *cfg = get_cfg(); \
  if (!cfg) return v
#define ALIAS(name, target) \
  EXPORT(name) int name##_alias(uint32_t esp) { return target(esp); }
#define STUB0(name, val) \
  EXPORT(name) int name##_stub(uint32_t esp) { \
    (void)esp; \
    return val; \
  }
#define DESTROY_OBJ(name, type) \
  EXPORT(name) int name##_stub(uint32_t esp) { \
    return arg32(esp, 0u) ? 0 : P2W_EINVAL; \
  }
#define DESC_GET(name, field) \
  EXPORT(name) int name##_stub(uint32_t esp) { \
    GET_CFG_OR(0); \
    P2wThreadDesc *d = desc_for_esp(cfg, esp); \
    return d ? (int)d->field : 0; \
  }
#define FORWARD1(name, fn, a) \
  EXPORT(name) int name##_stub(uint32_t esp) { return fn(esp, a); }
#define CFG_FWD1(name, fn, a) \
  EXPORT(name) int name##_stub(uint32_t esp) { \
    GET_CFG_OR(P2W_EINVAL); \
    return fn(cfg, esp, a); \
  }
#define CXA_END(name, val) \
  EXPORT(name) int name##_stub(uint32_t esp) { \
    uint32_t *g = (uint32_t *)(uintptr_t)arg32(esp, 0u); \
    if (g && (AXCHG_REL(g, val) & 0x200u) != 0u) { \
      futex_notify_word(g, 0x7fffffffu); \
    } \
    return 0; \
  }
#define SLEEP_WRAP(name, scale) \
  EXPORT(name) int name##_stub(uint32_t esp) { \
    sleep_ns((int64_t)arg32(esp, 0u) * (scale)); \
    return 0; \
  }
#define ATTR_RESET(name) \
  EXPORT(name) int name##_stub(uint32_t esp) { \
    uint32_t addr = arg32(esp, 0u); \
    if (addr == 0u) return P2W_EINVAL; \
    memset(attr_at(addr), 0, sizeof(P2wPthreadAttr)); \
    return 0; \
  }

#define ALOAD_ACQ(p) __atomic_load_n((p), __ATOMIC_ACQUIRE)
#define ALOAD_RLX(p) __atomic_load_n((p), __ATOMIC_RELAXED)
#define ASTORE_REL(p, v) __atomic_store_n((p), (v), __ATOMIC_RELEASE)
#define ASTORE_RLX(p, v) __atomic_store_n((p), (v), __ATOMIC_RELAXED)
#define AXCHG_ACQ(p, v) __atomic_exchange_n((p), (v), __ATOMIC_ACQUIRE)
#define AXCHG_REL(p, v) __atomic_exchange_n((p), (v), __ATOMIC_RELEASE)
#define ACAS_ACQ(p, e, n) \
  __atomic_compare_exchange_n((p), (e), (n), 0, __ATOMIC_ACQUIRE, \
                              __ATOMIC_RELAXED)
#define ACAS_AR(p, e, n) \
  __atomic_compare_exchange_n((p), (e), (n), 0, __ATOMIC_ACQ_REL, \
                              __ATOMIC_ACQUIRE)

__attribute__((import_module("env"), import_name("p2w_clock_ns")))
extern int64_t p2w_clock_ns(int32_t clock_id);
__attribute__((import_module("env"), import_name("p2w_call_x86")))
extern int32_t p2w_call_x86(uint32_t addr, uint32_t arg);

static volatile uint32_t g_config_ptr;
static uint32_t g_unaligned_fallback_lock;
static uint32_t g_alarm_seconds;
static uint32_t g_fallback_errno;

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

void *memcpy(void *dst, const void *src, unsigned long n) {
  return memmove(dst, src, n);
}

void *memset(void *dst, int c, unsigned long n) {
  uint8_t *d = (uint8_t *)dst;
  for (unsigned long i = 0; i < n; ++i) d[i] = (uint8_t)c;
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

static inline void store_pair(uint32_t addr, uint32_t a, uint32_t b) {
  if (addr == 0u) return;
  store_u32(addr, a);
  store_u32(addr + 4u, b);
}

static inline uint32_t arg32(uint32_t esp, uint32_t index) {
  return load_u32(esp + 4u + index * 4u);
}

static inline int64_t load_i64(uint32_t addr) {
  return (int64_t)(((uint64_t)load_u32(addr + 4u) << 32) | load_u32(addr));
}

static uint64_t load_le_bytes(uint32_t addr, uint32_t width) {
  uint64_t v = 0u;
  const volatile uint8_t *p = (const volatile uint8_t *)(uintptr_t)addr;
  for (uint32_t i = 0u; i < width; ++i) v |= ((uint64_t)p[i]) << (8u * i);
  return v;
}

static void store_le_bytes(uint32_t addr, uint32_t width, uint64_t v) {
  volatile uint8_t *p = (volatile uint8_t *)(uintptr_t)addr;
  for (uint32_t i = 0u; i < width; ++i) p[i] = (uint8_t)(v >> (8u * i));
}

static P2wRuntimeConfig *get_cfg(void) {
  if (g_config_ptr == 0u) return 0;
  P2wRuntimeConfig *cfg = (P2wRuntimeConfig *)(uintptr_t)g_config_ptr;
  if (cfg->magic != P2W_RUNTIME_CONFIG_MAGIC ||
      cfg->version != P2W_RUNTIME_CONFIG_VERSION) {
    return 0;
  }
  return cfg;
}

static P2wThreadDesc *desc_at(P2wRuntimeConfig *cfg, uint32_t slot) {
  return (P2wThreadDesc *)(uintptr_t)(
      cfg->desc_base + slot * cfg->desc_stride);
}

static uint32_t align_up_u32(uint32_t value, uint32_t align) {
  return align <= 1u ? value : (value + align - 1u) & ~(align - 1u);
}

static uint32_t normalized_tls_align(uint32_t align) {
  if (align < 16u) align = 16u;
  if (align > 64u) align = 64u;
  return (align & (align - 1u)) != 0u ? 0u : align;
}

static int validate_config(P2wRuntimeConfig *cfg) {
  if (!cfg || cfg->magic != P2W_RUNTIME_CONFIG_MAGIC ||
      cfg->version != P2W_RUNTIME_CONFIG_VERSION ||
      cfg->desc_stride != P2W_THREAD_DESC_SIZE ||
      cfg->desc_count == 0u || cfg->desc_base == 0u ||
      cfg->jobq_base == 0u || cfg->keys_base == 0u ||
      cfg->jobq_capacity == 0u ||
      (cfg->jobq_capacity & (cfg->jobq_capacity - 1u)) != 0u ||
      cfg->tls_desc_count > 64u ||
      cfg->default_stack_size < P2W_PTHREAD_STACK_MIN ||
      cfg->max_stack_size < cfg->default_stack_size) {
    return P2W_EINVAL;
  }
  if (cfg->tls_desc_count > 0u &&
      (cfg->tls_desc_base == 0u || cfg->tls_tpoff_base == 0u)) {
    return P2W_EINVAL;
  }
  uint32_t cursor = 0u;
  for (int32_t i = (int32_t)cfg->tls_desc_count - 1; i >= 0; --i) {
    uint32_t base = cfg->tls_desc_base + (uint32_t)i * 16u;
    P2wTlsModuleDesc *m = (P2wTlsModuleDesc *)(uintptr_t)base;
    uint32_t align = normalized_tls_align(m->align);
    if (align == 0u) return P2W_EINVAL;
    uint64_t next = (uint64_t)cursor + m->tdata_size + m->tbss_size;
    next = (next + (uint64_t)align - 1u) & ~((uint64_t)align - 1u);
    if (next > 0x7fffffffu) return P2W_EINVAL;
    cursor = (uint32_t)next;
    uint32_t toff = cfg->tls_tpoff_base + (uint32_t)i * 4u;
    if (-(int32_t)cursor != (int32_t)load_u32(toff)) return P2W_EINVAL;
  }
  if (align_up_u32(cursor, 64u) != cfg->tls_total) return P2W_EINVAL;
  for (uint32_t i = 0; i < cfg->desc_count; ++i) {
    P2wThreadDesc *d = desc_at(cfg, i);
    if (d->stack_top <= d->stack_base || d->stack_base == 0u ||
        d->tls_block == 0u || d->tls_size == 0u) {
      return P2W_EINVAL;
    }
  }
  return 0;
}

static void init_thread_tls(P2wRuntimeConfig *cfg, P2wThreadDesc *desc) {
  if (desc->tls_size == 0u) return;
  memset((void *)(uintptr_t)desc->tls_block, 0, desc->tls_size);
  uint32_t tp = desc->tls_block + cfg->tls_total;
  for (uint32_t i = 0; i < cfg->tls_desc_count; ++i) {
    uint32_t base = cfg->tls_desc_base + i * 16u;
    P2wTlsModuleDesc *m = (P2wTlsModuleDesc *)(uintptr_t)base;
    int32_t tpoff = (int32_t)load_u32(cfg->tls_tpoff_base + i * 4u);
    if (m->tdata_size != 0u && m->tdata_addr != 0u) {
      memcpy((void *)(uintptr_t)(tp + (uint32_t)tpoff),
             (const void *)(uintptr_t)m->tdata_addr, m->tdata_size);
    }
  }
  P2wTcb *tcb = (P2wTcb *)(uintptr_t)tp;
  tcb->self = tp;
  tcb->tid = desc->tid;
  uint32_t canary = 0x51ed270bu ^ (desc->tid * 0x9e3779b9u) ^ (tp << 7);
  tcb->stack_canary = canary == 0u ? 0x51ed270bu : canary;
}

static int futex_wait_word(uint32_t *addr, uint32_t exp, int64_t to) {
  return __builtin_wasm_memory_atomic_wait32(
      (void *)addr, (int32_t)exp, to < 0 ? -1LL : to);
}

static int futex_wait64_word(uint64_t *addr, uint64_t exp, int64_t to) {
  return __builtin_wasm_memory_atomic_wait64(
      (void *)addr, (long long)exp, to < 0 ? -1LL : to);
}

static int futex_notify_word(uint32_t *addr, uint32_t count) {
  return __builtin_wasm_memory_atomic_notify((void *)addr, count);
}

static void raw_mutex_lock(uint32_t *word) {
  uint32_t c = ALOAD_RLX(word);
  if (c == 0u && ACAS_ACQ(word, &c, 1u)) return;
  if (c != 2u) c = AXCHG_ACQ(word, 2u);
  while (c != 0u) {
    futex_wait_word(word, 2u, -1LL);
    c = AXCHG_ACQ(word, 2u);
  }
}

static void raw_mutex_unlock(uint32_t *word) {
  if (AXCHG_REL(word, 0u) == 2u) futex_notify_word(word, 1u);
}

EXPORT(__atomic_unaligned_rmw) int64_t
p2w_atomic_unaligned_rmw(uint32_t op, uint32_t width, uint32_t addr,
                         uint32_t src_lo, uint32_t src_hi,
                         uint32_t exp_lo, uint32_t exp_hi) {
  if (width != 1u && width != 2u && width != 4u && width != 8u) return 0;
  uint64_t mask = width == 8u ? ~(uint64_t)0
                              : ((1ull << (width * 8u)) - 1ull);
  uint64_t src = (((uint64_t)src_hi << 32) | src_lo) & mask;
  uint64_t exp = (((uint64_t)exp_hi << 32) | exp_lo) & mask;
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
    default: old = 0u; op = 0u; break;
  }
  if ((op >= 1u && op <= 6u) || (op == 7u && old == exp)) {
    store_le_bytes(addr, width, nv & mask);
  }
  raw_mutex_unlock(lock);
  return (int64_t)old;
}

static P2wThreadDesc *desc_for_esp(P2wRuntimeConfig *cfg, uint32_t esp) {
  for (uint32_t i = 0; i < cfg->desc_count; ++i) {
    P2wThreadDesc *d = desc_at(cfg, i);
    if (esp >= d->stack_base && esp < d->stack_top) return d;
  }
  return 0;
}

static int find_slot_by_tid(P2wRuntimeConfig *cfg, uint32_t tid) {
  if (tid == 0u) return -1;
  for (uint32_t i = 0; i < cfg->desc_count; ++i) {
    P2wThreadDesc *d = desc_at(cfg, i);
    if (ALOAD_ACQ(&d->tid) == tid &&
        ALOAD_ACQ(&d->state) != P2W_THREAD_STATE_FREE) {
      return (int)i;
    }
  }
  return -1;
}

static uint32_t current_tid_for_esp(P2wRuntimeConfig *cfg, uint32_t esp) {
  P2wThreadDesc *d = desc_for_esp(cfg, esp);
  return d ? ALOAD_RLX(&d->tid) : 0u;
}

static uint32_t *errno_slot(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  P2wThreadDesc *d = cfg ? desc_for_esp(cfg, esp) : 0;
  if (!d || d->tls_tp == 0u) return &g_fallback_errno;
  return &((P2wTcb *)(uintptr_t)d->tls_tp)->errno_value;
}

static int set_errno_fail(uint32_t esp, int err) {
  *errno_slot(esp) = (uint32_t)err;
  return -1;
}

static uint32_t *key_values(P2wThreadDesc *d) {
  return (uint32_t *)(uintptr_t)(d->tls_tp + P2W_TCB_SIZE);
}

static int64_t clock_now_ns(int32_t clock_id) {
  return p2w_clock_ns(clock_id == P2W_CLOCK_MONOTONIC ? P2W_CLOCK_MONOTONIC
                                                      : P2W_CLOCK_REALTIME);
}

static int parse_timespec_ns(uint32_t ts_ptr, int64_t *out_ns) {
  if (ts_ptr == 0u) return 0;
  int32_t sec = (int32_t)load_u32(ts_ptr);
  int32_t nsec = (int32_t)load_u32(ts_ptr + 4u);
  if (nsec < 0 || nsec >= 1000000000) return 0;
  *out_ns = (int64_t)sec * 1000000000LL + (int64_t)nsec;
  return 1;
}

static void sleep_ns(int64_t ns) {
  if (ns <= 0) return;
  uint32_t word = 0u;
  futex_wait_word(&word, 0u, ns);
}

static int do_clock_gettime(uint32_t esp, int32_t clk_id, uint32_t tp) {
  int32_t mapped;
  if (clk_id == 0 || clk_id == 5) {
    mapped = P2W_CLOCK_REALTIME;
  } else if (clk_id >= 1 && clk_id <= 7) {
    mapped = P2W_CLOCK_MONOTONIC;
  } else {
    return set_errno_fail(esp, P2W_EINVAL);
  }
  if (tp == 0u) return set_errno_fail(esp, P2W_EINVAL);
  int64_t ns = p2w_clock_ns(mapped);
  if (ns < 0) ns = 0;
  store_pair(tp, (uint32_t)(ns / 1000000000LL),
             (uint32_t)(ns % 1000000000LL));
  return 0;
}

static int do_gettimeofday(uint32_t tv, uint32_t tz) {
  int64_t ns = clock_now_ns(P2W_CLOCK_REALTIME);
  if (ns < 0) ns = 0;
  store_pair(tv, (uint32_t)(ns / 1000000000LL),
             (uint32_t)((ns % 1000000000LL) / 1000LL));
  store_pair(tz, 0u, 0u);
  return 0;
}

static int do_time(uint32_t tloc) {
  int64_t ns = clock_now_ns(P2W_CLOCK_REALTIME);
  uint32_t sec = ns > 0 ? (uint32_t)(ns / 1000000000LL) : 0u;
  if (tloc != 0u) store_u32(tloc, sec);
  return (int)sec;
}

static void reap_detached(P2wThreadDesc *d) {
  if (ALOAD_ACQ(&d->detach) == 0u) return;
  uint32_t exp = P2W_THREAD_STATE_EXITED;
  ACAS_AR(&d->state, &exp, P2W_THREAD_STATE_FREE);
}

static int jobq_try_enqueue(P2wRuntimeConfig *cfg, uint32_t payload) {
  P2wJobQueue *q = (P2wJobQueue *)(uintptr_t)cfg->jobq_base;
  uint32_t mask = q->mask;
  uint32_t pos = ALOAD_RLX(&q->tail);
  P2wJobCell *cell = 0;
  for (;;) {
    cell = &q->cells[pos & mask];
    int32_t diff = (int32_t)(ALOAD_ACQ(&cell->seq) - pos);
    if (diff == 0) {
      if (__atomic_compare_exchange_n(&q->tail, &pos, pos + 1u, 1,
                                      __ATOMIC_ACQ_REL,
                                      __ATOMIC_RELAXED)) {
        break;
      }
    } else if (diff < 0) {
      return 0;
    } else {
      pos = ALOAD_RLX(&q->tail);
    }
  }
  ASTORE_RLX(&cell->payload, payload);
  ASTORE_REL(&cell->seq, pos + 1u);
  futex_notify_word(&q->tail, 0x7fffffffu);
  return 1;
}

EXPORT(p2w_runtime_init) int p2w_runtime_init_stub(uint32_t esp) {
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
  memset((void *)(uintptr_t)cfg->keys_base, 0, sizeof(P2wKeyTable));
  for (uint32_t i = 0; i < cfg->desc_count; ++i) {
    P2wThreadDesc *d = desc_at(cfg, i);
    memset(d, 0, 16u);
    memset((uint8_t *)d + 36u, 0, 28u);
    d->tls_tp = 0u;
  }
  P2wThreadDesc *m = desc_at(cfg, 0u);
  m->tid = cfg->main_tid != 0u ? cfg->main_tid : 1u;
  m->state = P2W_THREAD_STATE_RUNNING;
  m->detach = 1u;
  m->tls_tp = m->tls_block + cfg->tls_total;
  m->gs_base = m->tls_tp;
  m->fs_base = m->tls_tp;
  init_thread_tls(cfg, m);
  ASTORE_REL(&cfg->next_tid, m->tid + 1u);
  return 0;
}

EXPORT(p2w_runtime_attach) int p2w_runtime_attach_stub(uint32_t esp) {
  uint32_t cfg_ptr = arg32(esp, 0u);
  int err = validate_config((P2wRuntimeConfig *)(uintptr_t)cfg_ptr);
  if (err != 0) return err;
  g_config_ptr = cfg_ptr;
  return 0;
}

EXPORT(p2w_thread_begin) int p2w_thread_begin_stub(uint32_t esp) {
  GET_CFG_OR(P2W_EINVAL);
  uint32_t slot = arg32(esp, 0u);
  return slot < cfg->desc_count && desc_at(cfg, slot)->tid ? 0 : P2W_EINVAL;
}

EXPORT(p2w_current_tid) int p2w_current_tid_stub(uint32_t esp) {
  GET_CFG_OR(0);
  return (int)current_tid_for_esp(cfg, esp);
}

EXPORT(p2w_tls_tpoff) int p2w_tls_tpoff_stub(uint32_t esp) {
  GET_CFG_OR(0);
  uint32_t id = arg32(esp, 0u);
  return id < cfg->tls_desc_count
             ? (int32_t)load_u32(cfg->tls_tpoff_base + id * 4u)
             : 0;
}

EXPORT(__errno_location) int errno_location_stub(uint32_t esp) {
  return (int)(uintptr_t)errno_slot(esp);
}

EXPORT(__tls_get_addr) int p2w_tls_get_addr_stub(uint32_t esp) {
  GET_CFG_OR(0);
  uint32_t ti = arg32(esp, 0u);
  P2wThreadDesc *d = ti ? desc_for_esp(cfg, esp) : 0;
  if (!d) return 0;
  uint32_t id = load_u32(ti);
  if (id >= cfg->tls_desc_count) return 0;
  int32_t tpoff = (int32_t)load_u32(cfg->tls_tpoff_base + id * 4u);
  return (int)(d->tls_tp + (uint32_t)tpoff + load_u32(ti + 4u));
}

EXPORT(pthread_equal) int pthread_equal_stub(uint32_t esp) {
  return (int)(arg32(esp, 0u) == arg32(esp, 1u));
}

#define CLK_PART(name, cid, expr) \
  EXPORT(name) int name##_stub(uint32_t esp) { \
    (void)esp; \
    int64_t ns = p2w_clock_ns(cid); \
    return ns > 0 ? (int32_t)(expr) : 0; \
  }

CLK_PART(p2w_clock_sec, P2W_CLOCK_REALTIME, ns / 1000000000LL)
CLK_PART(p2w_clock_nsec, P2W_CLOCK_REALTIME, ns % 1000000000LL)
CLK_PART(clock, P2W_CLOCK_MONOTONIC, ns / 1000LL)
STUB0(p2w_runtime_version, (int)P2W_RUNTIME_CONFIG_VERSION)
ALIAS(pthread_self, p2w_current_tid_stub)
ALIAS(___tls_get_addr, p2w_tls_get_addr_stub)
DESC_GET(p2w_current_tls_tp, tls_tp)
DESC_GET(p2w_current_stack_size, stack_size)
DESC_GET(p2w_current_stack_base, stack_base)

static uint32_t clamp_stack(P2wRuntimeConfig *cfg, uint32_t req) {
  uint32_t mx = cfg->max_stack_size;
  if (mx < P2W_PTHREAD_STACK_MIN) mx = P2W_PTHREAD_STACK_MIN;
  uint32_t v = req ? req : cfg->default_stack_size;
  if (v < P2W_PTHREAD_STACK_MIN) v = P2W_PTHREAD_STACK_MIN;
  if (v > mx) v = mx;
  v &= ~15u;
  if (v < P2W_PTHREAD_STACK_MIN) v = P2W_PTHREAD_STACK_MIN;
  return v > mx ? mx : v;
}

EXPORT(pthread_create) int pthread_create_stub(uint32_t esp) {
  GET_CFG_OR(P2W_EINVAL);
  uint32_t thread_ptr = arg32(esp, 0u);
  uint32_t attr_ptr = arg32(esp, 1u);
  uint32_t start = arg32(esp, 2u);
  uint32_t arg = arg32(esp, 3u);
  if (thread_ptr == 0u || start == 0u) return P2W_EINVAL;
  uint32_t req_stack = 0u;
  uint32_t detachstate = P2W_PTHREAD_CREATE_JOINABLE;
  if (attr_ptr != 0u) {
    detachstate = load_u32(attr_ptr + 4u);
    if (detachstate > P2W_PTHREAD_CREATE_DETACHED) return P2W_EINVAL;
    req_stack = load_u32(attr_ptr);
  }
  uint32_t slot = 0xffffffffu;
  for (uint32_t i = 1u; i < cfg->desc_count; ++i) {
    uint32_t exp = P2W_THREAD_STATE_FREE;
    if (ACAS_ACQ(&desc_at(cfg, i)->state, &exp,
                 P2W_THREAD_STATE_RESERVED)) {
      slot = i;
      break;
    }
  }
  if (slot == 0xffffffffu) return P2W_EAGAIN;
  P2wThreadDesc *d = desc_at(cfg, slot);
  uint32_t stack = clamp_stack(cfg, req_stack);
  uint32_t tid = __atomic_fetch_add(&cfg->next_tid, 1u, __ATOMIC_RELAXED);
  d->tid = tid;
  d->entry_addr = start;
  d->arg = arg;
  d->stack_size = stack;
  d->stack_top = d->stack_base + stack;
  d->detach = detachstate == P2W_PTHREAD_CREATE_DETACHED ? 1u : 0u;
  d->exited = 0u;
  d->result = 0u;
  d->join_futex = 0u;
  d->name_ptr = 0u;
  d->tls_tp = d->tls_block + cfg->tls_total;
  d->fs_base = d->tls_tp;
  d->gs_base = d->tls_tp;
  init_thread_tls(cfg, d);
  ASTORE_REL(&d->tid, tid);
  store_u32(thread_ptr, tid);
  ASTORE_REL(&d->state, P2W_THREAD_STATE_STARTING);
  if (!jobq_try_enqueue(cfg, slot)) {
    ASTORE_REL(&d->state, P2W_THREAD_STATE_FREE);
    return P2W_EAGAIN;
  }
  return 0;
}

static int join_common(P2wRuntimeConfig *cfg, uint32_t esp, int mode) {
  uint32_t tid = arg32(esp, 0u);
  uint32_t retval_ptr = arg32(esp, 1u);
  int64_t deadline = -1LL;
  if (mode == 2 && !parse_timespec_ns(arg32(esp, 2u), &deadline)) {
    return P2W_EINVAL;
  }
  uint32_t caller = current_tid_for_esp(cfg, esp);
  if (tid == 0u) return P2W_ESRCH;
  if (caller != 0u && caller == tid) return P2W_EDEADLK;
  int slot = find_slot_by_tid(cfg, tid);
  if (slot < 0) return P2W_ESRCH;
  P2wThreadDesc *d = desc_at(cfg, (uint32_t)slot);
  if (ALOAD_ACQ(&d->detach) != 0u) return P2W_EINVAL;
  for (;;) {
    uint32_t s = ALOAD_ACQ(&d->state);
    if (s == P2W_THREAD_STATE_EXITED) {
      uint32_t result = ALOAD_RLX(&d->result);
      uint32_t exp = P2W_THREAD_STATE_EXITED;
      if (ACAS_AR(&d->state, &exp, P2W_THREAD_STATE_FREE)) {
        if (retval_ptr != 0u) store_u32(retval_ptr, result);
        return 0;
      }
      continue;
    }
    if (s == P2W_THREAD_STATE_FREE) return P2W_ESRCH;
    if (mode == 1) return P2W_EBUSY;
    int64_t to = -1LL;
    if (mode == 2) {
      int64_t rem = deadline - clock_now_ns(P2W_CLOCK_REALTIME);
      if (rem <= 0) return P2W_ETIMEDOUT;
      to = rem;
    }
    futex_wait_word(&d->join_futex, 0u, to);
  }
}

CFG_FWD1(pthread_join, join_common, 0)
CFG_FWD1(pthread_tryjoin_np, join_common, 1)
CFG_FWD1(pthread_timedjoin_np, join_common, 2)

EXPORT(pthread_detach) int pthread_detach_stub(uint32_t esp) {
  GET_CFG_OR(P2W_EINVAL);
  int slot = find_slot_by_tid(cfg, arg32(esp, 0u));
  if (slot < 0) return P2W_ESRCH;
  P2wThreadDesc *d = desc_at(cfg, (uint32_t)slot);
  ASTORE_REL(&d->detach, 1u);
  reap_detached(d);
  return 0;
}

static void run_key_destructors(P2wRuntimeConfig *cfg, P2wThreadDesc *d) {
  if (d->tls_tp == 0u) return;
  uint32_t *values = key_values(d);
  P2wKeyTable *table = (P2wKeyTable *)(uintptr_t)cfg->keys_base;
  for (uint32_t iter = 0; iter < 4u; ++iter) {
    int any = 0;
    for (uint32_t key = 0; key < P2W_MAX_KEYS; ++key) {
      P2wKeyEntry *entry = &table->keys[key];
      if (ALOAD_ACQ(&entry->in_use) == 0u) continue;
      uint32_t val = ALOAD_ACQ(&values[key]);
      if (val == 0u) continue;
      ASTORE_REL(&values[key], 0u);
      any = 1;
      uint32_t dtor = ALOAD_ACQ(&entry->destructor);
      if (dtor != 0u) (void)p2w_call_x86(dtor, val);
    }
    if (!any) break;
  }
}

static void finish_current_thread(P2wRuntimeConfig *cfg, P2wThreadDesc *d,
                                  uint32_t result) {
  run_key_destructors(cfg, d);
  ASTORE_RLX(&d->result, result);
  ASTORE_REL(&d->exited, 1u);
  ASTORE_REL(&d->state, P2W_THREAD_STATE_EXITED);
  ASTORE_REL(&d->join_futex, 1u);
  futex_notify_word(&d->join_futex, 0x7fffffffu);
  reap_detached(d);
}

EXPORT(p2w_thread_finish) int p2w_thread_finish_stub(uint32_t esp) {
  GET_CFG_OR(P2W_EINVAL);
  P2wThreadDesc *d = desc_for_esp(cfg, esp);
  if (!d) return P2W_EINVAL;
  if (ALOAD_ACQ(&d->state) != P2W_THREAD_STATE_EXITED) {
    finish_current_thread(cfg, d, arg32(esp, 0u));
  }
  return 0;
}

EXPORT(pthread_exit) int pthread_exit_stub(uint32_t esp) {
  P2wRuntimeConfig *cfg = get_cfg();
  P2wThreadDesc *d = cfg ? desc_for_esp(cfg, esp) : 0;
  if (d) finish_current_thread(cfg, d, arg32(esp, 0u));
  __builtin_trap();
}

EXPORT(__futex_wait32) int futex_wait32_stub(uint32_t esp) {
  return futex_wait_word((uint32_t *)(uintptr_t)arg32(esp, 0u),
                         arg32(esp, 1u), load_i64(esp + 12u));
}

EXPORT(__futex_wait64) int futex_wait64_stub(uint32_t esp) {
  return futex_wait64_word((uint64_t *)(uintptr_t)arg32(esp, 0u),
                           (uint64_t)load_i64(esp + 8u),
                           load_i64(esp + 16u));
}

EXPORT(__futex_wake) int futex_wake_stub(uint32_t esp) {
  return futex_notify_word((uint32_t *)(uintptr_t)arg32(esp, 0u),
                           arg32(esp, 1u));
}

ALIAS(futex_wait, futex_wait32_stub)
ALIAS(futex_wake, futex_wake_stub)
ALIAS(p2w_futex_wait32, futex_wait32_stub)
ALIAS(p2w_futex_wait64, futex_wait64_stub)
ALIAS(p2w_futex_wake, futex_wake_stub)

static void mutex_set_owner(P2wMutex *m, uint32_t owner) {
  ASTORE_RLX(&m->owner, owner);
  ASTORE_RLX(&m->recursion, 1u);
}

static int mutex_owned_by(P2wMutex *m, uint32_t owner) {
  return owner != 0u && ALOAD_ACQ(&m->state) != 0u &&
         ALOAD_RLX(&m->owner) == owner;
}

static int mutex_lock_obj(P2wMutex *m, uint32_t owner, int has_to,
                          int64_t deadline) {
  if (mutex_owned_by(m, owner)) {
    if (m->type == P2W_MUTEX_RECURSIVE) {
      __atomic_add_fetch(&m->recursion, 1u, __ATOMIC_RELAXED);
      return 0;
    }
    if (m->type == P2W_MUTEX_ERRORCHECK) return P2W_EDEADLK;
  }
  uint32_t c = ALOAD_RLX(&m->state);
  if (c == 0u && ACAS_ACQ(&m->state, &c, 1u)) {
    mutex_set_owner(m, owner);
    return 0;
  }
  if (c != 2u) c = AXCHG_ACQ(&m->state, 2u);
  while (c != 0u) {
    int64_t to = -1LL;
    if (has_to) {
      int64_t rem = deadline - clock_now_ns(P2W_CLOCK_REALTIME);
      if (rem <= 0) return P2W_ETIMEDOUT;
      to = rem;
    }
    futex_wait_word(&m->state, 2u, to);
    c = AXCHG_ACQ(&m->state, 2u);
  }
  mutex_set_owner(m, owner);
  return 0;
}

static void mutex_unlock_all_obj(P2wMutex *m) {
  ASTORE_RLX(&m->recursion, 0u);
  ASTORE_RLX(&m->owner, 0u);
  if (AXCHG_REL(&m->state, 0u) == 2u) futex_notify_word(&m->state, 1u);
}

static int mutex_unlock_obj(P2wMutex *m, uint32_t owner) {
  uint32_t held = ALOAD_ACQ(&m->state);
  if (m->type == P2W_MUTEX_RECURSIVE) {
    if (held != 0u && owner != 0u && ALOAD_RLX(&m->owner) != owner) {
      return P2W_EPERM;
    }
    if (held != 0u) {
      uint32_t rec = ALOAD_RLX(&m->recursion);
      if (rec > 1u) {
        ASTORE_RLX(&m->recursion, rec - 1u);
        return 0;
      }
    }
  } else if (m->type == P2W_MUTEX_ERRORCHECK) {
    if (held == 0u || (owner != 0u && ALOAD_RLX(&m->owner) != owner)) {
      return P2W_EPERM;
    }
  }
  mutex_unlock_all_obj(m);
  return 0;
}

EXPORT(pthread_mutex_init) int pthread_mutex_init_stub(uint32_t esp) {
  P2wMutex *m = (P2wMutex *)(uintptr_t)arg32(esp, 0u);
  uint32_t attr = arg32(esp, 1u);
  if (!m) return P2W_EINVAL;
  memset(m, 0, sizeof(P2wMutex));
  if (attr != 0u) {
    uint32_t type = load_u32(attr) & 0x3u;
    if (type > P2W_MUTEX_ADAPTIVE) return P2W_EINVAL;
    m->type = type;
  }
  return 0;
}

static int mutex_lock_entry(P2wRuntimeConfig *cfg, uint32_t esp,
                            int has_to) {
  P2wMutex *m = (P2wMutex *)(uintptr_t)arg32(esp, 0u);
  int64_t deadline = -1LL;
  if (!m) return P2W_EINVAL;
  if (has_to && !parse_timespec_ns(arg32(esp, 1u), &deadline)) {
    return P2W_EINVAL;
  }
  return mutex_lock_obj(m, current_tid_for_esp(cfg, esp), has_to, deadline);
}

CFG_FWD1(pthread_mutex_lock, mutex_lock_entry, 0)
CFG_FWD1(pthread_mutex_timedlock, mutex_lock_entry, 1)
DESTROY_OBJ(pthread_mutex_destroy, P2wMutex)
DESTROY_OBJ(pthread_mutexattr_destroy, uint32_t)

EXPORT(pthread_mutex_trylock)
int pthread_mutex_trylock_stub(uint32_t esp) {
  GET_CFG_OR(P2W_EINVAL);
  P2wMutex *m = (P2wMutex *)(uintptr_t)arg32(esp, 0u);
  if (!m) return P2W_EINVAL;
  uint32_t owner = current_tid_for_esp(cfg, esp);
  if (m->type == P2W_MUTEX_RECURSIVE && mutex_owned_by(m, owner)) {
    __atomic_add_fetch(&m->recursion, 1u, __ATOMIC_RELAXED);
    return 0;
  }
  uint32_t c = 0u;
  if (ACAS_ACQ(&m->state, &c, 1u)) {
    mutex_set_owner(m, owner);
    return 0;
  }
  return P2W_EBUSY;
}

EXPORT(pthread_mutex_unlock) int pthread_mutex_unlock_stub(uint32_t esp) {
  P2wMutex *m = (P2wMutex *)(uintptr_t)arg32(esp, 0u);
  if (!m) return P2W_EINVAL;
  P2wRuntimeConfig *cfg = get_cfg();
  return mutex_unlock_obj(m, cfg ? current_tid_for_esp(cfg, esp) : 0u);
}

EXPORT(pthread_mutexattr_init)
int pthread_mutexattr_init_stub(uint32_t esp) {
  uint32_t attr = arg32(esp, 0u);
  if (attr == 0u) return P2W_EINVAL;
  store_u32(attr, P2W_MUTEX_NORMAL);
  return 0;
}

EXPORT(pthread_mutexattr_settype)
int pthread_mutexattr_settype_stub(uint32_t esp) {
  uint32_t attr = arg32(esp, 0u);
  uint32_t type = arg32(esp, 1u);
  if (attr == 0u || type > P2W_MUTEX_ADAPTIVE) return P2W_EINVAL;
  store_u32(attr, (load_u32(attr) & ~0x3u) | (type & 0x3u));
  return 0;
}

EXPORT(pthread_cond_init) int pthread_cond_init_stub(uint32_t esp) {
  P2wCond *c = (P2wCond *)(uintptr_t)arg32(esp, 0u);
  uint32_t attr = arg32(esp, 1u);
  if (!c) return P2W_EINVAL;
  memset(c, 0, sizeof(P2wCond));
  if (attr != 0u) {
    uint32_t raw = load_u32(attr);
    uint32_t mask = P2W_CONDATTR_CLOCK_MASK | P2W_CONDATTR_PSHARED_BIT;
    if (raw & ~mask) return P2W_EINVAL;
    c->clock_id = raw & P2W_CONDATTR_CLOCK_MASK;
  }
  return 0;
}

static int cond_wait_common(P2wRuntimeConfig *cfg, uint32_t esp,
                            int has_timeout) {
  P2wCond *c = (P2wCond *)(uintptr_t)arg32(esp, 0u);
  P2wMutex *m = (P2wMutex *)(uintptr_t)arg32(esp, 1u);
  if (!c || !m) return P2W_EINVAL;
  int64_t deadline = -1;
  if (has_timeout && !parse_timespec_ns(arg32(esp, 2u), &deadline)) {
    return P2W_EINVAL;
  }
  int32_t clk = c->clock_id == P2W_CLOCK_MONOTONIC ? P2W_CLOCK_MONOTONIC
                                                   : P2W_CLOCK_REALTIME;
  uint32_t owner = current_tid_for_esp(cfg, esp);
  uint32_t saved = ALOAD_RLX(&m->recursion);
  if (saved == 0u) saved = 1u;
  uint32_t old_seq = ALOAD_ACQ(&c->seq);
  __atomic_fetch_add(&c->waiters, 1u, __ATOMIC_ACQ_REL);
  mutex_unlock_all_obj(m);
  int timed_out = 0;
  for (;;) {
    if (ALOAD_ACQ(&c->seq) != old_seq) break;
    int64_t to = -1;
    if (has_timeout) {
      int64_t rem = deadline - clock_now_ns(clk);
      if (rem <= 0) {
        timed_out = 1;
        break;
      }
      to = rem;
    }
    if (futex_wait_word(&c->seq, old_seq, to) == 2 && has_timeout &&
        clock_now_ns(clk) >= deadline) {
      timed_out = 1;
      break;
    }
  }
  __atomic_fetch_sub(&c->waiters, 1u, __ATOMIC_ACQ_REL);
  mutex_lock_obj(m, owner, 0, -1LL);
  if (m->type == P2W_MUTEX_RECURSIVE) ASTORE_RLX(&m->recursion, saved);
  return timed_out ? P2W_ETIMEDOUT : 0;
}

static int cond_wake(uint32_t esp, uint32_t count) {
  P2wCond *c = (P2wCond *)(uintptr_t)arg32(esp, 0u);
  if (!c) return P2W_EINVAL;
  if (ALOAD_ACQ(&c->waiters) != 0u) {
    __atomic_fetch_add(&c->seq, 1u, __ATOMIC_ACQ_REL);
    futex_notify_word(&c->seq, count);
  }
  return 0;
}

DESTROY_OBJ(pthread_cond_destroy, P2wCond)
CFG_FWD1(pthread_cond_wait, cond_wait_common, 0)
CFG_FWD1(pthread_cond_timedwait, cond_wait_common, 1)
FORWARD1(pthread_cond_signal, cond_wake, 1u)
FORWARD1(pthread_cond_broadcast, cond_wake, 0x7fffffffu)

EXPORT(sem_init) int sem_init_stub(uint32_t esp) {
  P2wSem *s = (P2wSem *)(uintptr_t)arg32(esp, 0u);
  uint32_t val = arg32(esp, 2u);
  if (!s || val > 0x7fffffffu) return set_errno_fail(esp, P2W_EINVAL);
  s->count = val;
  s->waiters = 0u;
  s->pshared = arg32(esp, 1u);
  s->reserved = 0u;
  return 0;
}

EXPORT(sem_destroy) int sem_destroy_stub(uint32_t esp) {
  return arg32(esp, 0u) ? 0 : set_errno_fail(esp, P2W_EINVAL);
}

static int sem_wait_common(uint32_t esp, int mode) {
  P2wSem *s = (P2wSem *)(uintptr_t)arg32(esp, 0u);
  if (!s) return set_errno_fail(esp, P2W_EINVAL);
  int64_t deadline = 0;
  if (mode == 2 && !parse_timespec_ns(arg32(esp, 1u), &deadline)) {
    return set_errno_fail(esp, P2W_EINVAL);
  }
  for (;;) {
    uint32_t c = ALOAD_ACQ(&s->count);
    while (c > 0u) {
      if (ACAS_AR(&s->count, &c, c - 1u)) return 0;
    }
    if (mode == 1) return set_errno_fail(esp, P2W_EAGAIN);
    int64_t to = -1LL;
    if (mode == 2) {
      int64_t rem = deadline - clock_now_ns(P2W_CLOCK_REALTIME);
      if (rem <= 0) return set_errno_fail(esp, P2W_ETIMEDOUT);
      to = rem;
    }
    __atomic_fetch_add(&s->waiters, 1u, __ATOMIC_SEQ_CST);
    futex_wait_word(&s->count, 0u, to);
    __atomic_fetch_sub(&s->waiters, 1u, __ATOMIC_SEQ_CST);
  }
}

EXPORT(sem_post) int sem_post_stub(uint32_t esp) {
  P2wSem *s = (P2wSem *)(uintptr_t)arg32(esp, 0u);
  if (!s) return set_errno_fail(esp, P2W_EINVAL);
  __atomic_fetch_add(&s->count, 1u, __ATOMIC_SEQ_CST);
  if (__atomic_load_n(&s->waiters, __ATOMIC_SEQ_CST) != 0u) {
    futex_notify_word(&s->count, 1u);
  }
  return 0;
}

FORWARD1(sem_wait, sem_wait_common, 0)
FORWARD1(sem_trywait, sem_wait_common, 1)
FORWARD1(sem_timedwait, sem_wait_common, 2)

EXPORT(pthread_once) int pthread_once_stub(uint32_t esp) {
  P2wOnce *o = (P2wOnce *)(uintptr_t)arg32(esp, 0u);
  uint32_t init = arg32(esp, 1u);
  if (!o || init == 0u) return P2W_EINVAL;
  if (ALOAD_ACQ(&o->state) == 2u) return 0;
  uint32_t exp = 0u;
  if (ACAS_AR(&o->state, &exp, 1u)) {
    (void)p2w_call_x86(init, 0u);
    ASTORE_REL(&o->state, 2u);
    futex_notify_word(&o->state, 0x7fffffffu);
    return 0;
  }
  for (;;) {
    uint32_t s = ALOAD_ACQ(&o->state);
    if (s == 2u) return 0;
    futex_wait_word(&o->state, s, -1LL);
  }
}

EXPORT(__cxa_guard_acquire) int cxa_guard_acquire_stub(uint32_t esp) {
  uint32_t *g = (uint32_t *)(uintptr_t)arg32(esp, 0u);
  if (!g) return 0;
  for (;;) {
    uint32_t v = ALOAD_ACQ(g);
    if ((v & 0xffu) != 0u) return 0;
    if (v == 0u) {
      if (ACAS_AR(g, &v, 0x100u)) return 1;
      continue;
    }
    if (v == 0x100u) {
      if (!ACAS_AR(g, &v, 0x200u)) continue;
      v = 0x200u;
    }
    futex_wait_word(g, v, -1LL);
  }
}

CXA_END(__cxa_guard_release, 1u)
CXA_END(__cxa_guard_abort, 0u)

EXPORT(pthread_key_create) int pthread_key_create_stub(uint32_t esp) {
  GET_CFG_OR(P2W_EINVAL);
  uint32_t key_ptr = arg32(esp, 0u);
  uint32_t dtor = arg32(esp, 1u);
  if (key_ptr == 0u) return P2W_EINVAL;
  P2wKeyTable *table = (P2wKeyTable *)(uintptr_t)cfg->keys_base;
  raw_mutex_lock(&table->lock);
  int found = -1;
  for (uint32_t i = 0; i < P2W_MAX_KEYS; ++i) {
    if (ALOAD_ACQ(&table->keys[i].in_use) == 0u) {
      table->keys[i].in_use = 1u;
      table->keys[i].destructor = dtor;
      found = (int)i;
      break;
    }
  }
  raw_mutex_unlock(&table->lock);
  if (found < 0) return P2W_ENOMEM;
  store_u32(key_ptr, (uint32_t)found);
  return 0;
}

ALIAS(__pthread_key_create, pthread_key_create_stub)

EXPORT(pthread_key_delete) int pthread_key_delete_stub(uint32_t esp) {
  GET_CFG_OR(P2W_EINVAL);
  uint32_t key = arg32(esp, 0u);
  if (key >= P2W_MAX_KEYS) return P2W_EINVAL;
  P2wKeyTable *table = (P2wKeyTable *)(uintptr_t)cfg->keys_base;
  raw_mutex_lock(&table->lock);
  table->keys[key].in_use = 0u;
  table->keys[key].destructor = 0u;
  raw_mutex_unlock(&table->lock);
  return 0;
}

EXPORT(pthread_getspecific) int pthread_getspecific_stub(uint32_t esp) {
  GET_CFG_OR(0);
  uint32_t key = arg32(esp, 0u);
  if (key >= P2W_MAX_KEYS) return 0;
  P2wThreadDesc *d = desc_for_esp(cfg, esp);
  return d && d->tls_tp ? (int)ALOAD_RLX(&key_values(d)[key]) : 0;
}

EXPORT(pthread_setspecific) int pthread_setspecific_stub(uint32_t esp) {
  GET_CFG_OR(P2W_EINVAL);
  uint32_t key = arg32(esp, 0u);
  if (key >= P2W_MAX_KEYS) return P2W_EINVAL;
  P2wKeyTable *table = (P2wKeyTable *)(uintptr_t)cfg->keys_base;
  if (ALOAD_ACQ(&table->keys[key].in_use) == 0u) return P2W_EINVAL;
  P2wThreadDesc *d = desc_for_esp(cfg, esp);
  if (!d || d->tls_tp == 0u) return P2W_EINVAL;
  ASTORE_REL(&key_values(d)[key], arg32(esp, 1u));
  return 0;
}

static P2wPthreadAttr *attr_at(uint32_t addr) {
  return (P2wPthreadAttr *)(uintptr_t)addr;
}

ATTR_RESET(pthread_attr_init)
ATTR_RESET(pthread_attr_destroy)

EXPORT(pthread_attr_setstacksize)
int pthread_attr_setstacksize_stub(uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t size = arg32(esp, 1u);
  if (addr == 0u || size < P2W_PTHREAD_STACK_MIN || size > 0x7ff00000u) {
    return P2W_EINVAL;
  }
  attr_at(addr)->stacksize = align_up_u32(size, 16u);
  return 0;
}

EXPORT(pthread_attr_getstacksize)
int pthread_attr_getstacksize_stub(uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t out = arg32(esp, 1u);
  if (addr == 0u || out == 0u) return P2W_EINVAL;
  uint32_t sz = attr_at(addr)->stacksize;
  if (sz == 0u) {
    P2wRuntimeConfig *cfg = get_cfg();
    sz = cfg ? cfg->default_stack_size : P2W_PTHREAD_STACK_MIN;
  }
  store_u32(out, sz);
  return 0;
}

EXPORT(pthread_attr_setdetachstate)
int pthread_attr_setdetachstate_stub(uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t state = arg32(esp, 1u);
  if (addr == 0u || state > P2W_PTHREAD_CREATE_DETACHED) {
    return P2W_EINVAL;
  }
  attr_at(addr)->detachstate = state;
  return 0;
}

EXPORT(pthread_attr_getdetachstate)
int pthread_attr_getdetachstate_stub(uint32_t esp) {
  uint32_t addr = arg32(esp, 0u);
  uint32_t out = arg32(esp, 1u);
  if (addr == 0u || out == 0u) return P2W_EINVAL;
  uint32_t state = attr_at(addr)->detachstate;
  if (state > P2W_PTHREAD_CREATE_DETACHED) return P2W_EINVAL;
  store_u32(out, state);
  return 0;
}

EXPORT(clock_gettime) int clock_gettime_stub(uint32_t esp) {
  return do_clock_gettime(esp, (int32_t)arg32(esp, 0u), arg32(esp, 1u));
}

EXPORT(gettimeofday) int gettimeofday_stub(uint32_t esp) {
  return do_gettimeofday(arg32(esp, 0u), arg32(esp, 1u));
}

EXPORT(time) int time_stub(uint32_t esp) {
  return do_time(arg32(esp, 0u));
}

EXPORT(alarm) int alarm_stub(uint32_t esp) {
  return (int)__atomic_exchange_n(
      &g_alarm_seconds, arg32(esp, 0u), __ATOMIC_ACQ_REL);
}

EXPORT(nanosleep) int nanosleep_stub(uint32_t esp) {
  int64_t ns = 0;
  if (!parse_timespec_ns(arg32(esp, 0u), &ns) || ns < 0) {
    return set_errno_fail(esp, P2W_EINVAL);
  }
  sleep_ns(ns);
  store_pair(arg32(esp, 1u), 0u, 0u);
  return 0;
}

SLEEP_WRAP(usleep, 1000LL)
SLEEP_WRAP(sleep, 1000000000LL)

EXPORT(pthread_getschedparam)
int pthread_getschedparam_stub(uint32_t esp) {
  uint32_t policy = arg32(esp, 1u);
  uint32_t param = arg32(esp, 2u);
  if (policy != 0u) store_u32(policy, 0u);
  if (param != 0u) store_u32(param, 0u);
  return 0;
}

EXPORT(pthread_setname_np) int pthread_setname_np_stub(uint32_t esp) {
  GET_CFG_OR(P2W_EINVAL);
  int slot = find_slot_by_tid(cfg, arg32(esp, 0u));
  if (slot < 0) return P2W_ESRCH;
  desc_at(cfg, (uint32_t)slot)->name_ptr = arg32(esp, 1u);
  return 0;
}

static int sched_prio(uint32_t esp, int rt_val) {
  uint32_t pol = arg32(esp, 0u);
  if (pol == 0u) return 0;
  if (pol == 1u || pol == 2u) return rt_val;
  return set_errno_fail(esp, P2W_EINVAL);
}

FORWARD1(sched_get_priority_min, sched_prio, 1)
FORWARD1(sched_get_priority_max, sched_prio, 99)

EXPORT(syscall) int syscall_stub(uint32_t esp) {
  uint32_t num = arg32(esp, 0u);
  uint32_t a0 = arg32(esp, 1u);
  uint32_t a1 = arg32(esp, 2u);
  uint32_t a2 = arg32(esp, 3u);
  uint32_t a3 = arg32(esp, 4u);
  switch (num) {
    case 13u: return do_time(a0);
    case 78u: return do_gettimeofday(a0, a1);
    case 158u: return 0;
    case 224u: {
      GET_CFG_OR(0);
      return (int)current_tid_for_esp(cfg, esp);
    }
    case 240u: {
      uint32_t op = a1 & 0x7fu;
      if (op == 0u || op == 9u) {
        int64_t to = -1LL;
        if (a3 != 0u) {
          if (!parse_timespec_ns(a3, &to)) {
            return set_errno_fail(esp, P2W_EINVAL);
          }
          if (op == 9u) {
            int32_t clk = (a1 & 0x100u) ? P2W_CLOCK_REALTIME
                                        : P2W_CLOCK_MONOTONIC;
            to -= clock_now_ns(clk);
            if (to <= 0) return set_errno_fail(esp, P2W_ETIMEDOUT);
          } else if (to < 0) {
            return set_errno_fail(esp, P2W_EINVAL);
          }
        }
        int r = futex_wait_word((uint32_t *)(uintptr_t)a0, a2, to);
        if (r == 1) return set_errno_fail(esp, P2W_EAGAIN);
        if (r == 2) return set_errno_fail(esp, P2W_ETIMEDOUT);
        return 0;
      }
      if (op == 1u || op == 10u) {
        return futex_notify_word((uint32_t *)(uintptr_t)a0, a2);
      }
      return set_errno_fail(esp, P2W_ENOSYS);
    }
    case 242u:
      if (a2 == 0u || a1 < 4u) return set_errno_fail(esp, P2W_EINVAL);
      memset((void *)(uintptr_t)a2, 0, a1);
      store_u32(a2, 1u);
      return 4;
    case 265u: return do_clock_gettime(esp, (int32_t)a0, a1);
    case 318u:
      if (a0 != 0u) store_u32(a0, 0u);
      if (a1 != 0u) store_u32(a1, 0u);
      return 0;
    default: return set_errno_fail(esp, P2W_ENOSYS);
  }
}

EXPORT(wait) int wait_stub(uint32_t esp) {
  return set_errno_fail(esp, P2W_ECHILD);
}

ALIAS(waitpid, wait_stub)
STUB0(sched_yield, 0)
STUB0(pthread_yield, 0)
STUB0(pthread_cancel, 0)
STUB0(pthread_kill, 0)
STUB0(pthread_setaffinity_np, 0)
STUB0(pthread_setschedparam, 0)
STUB0(semget, 0)
STUB0(semctl, 0)
STUB0(semop, 0)
STUB0(signal, 0)
STUB0(sigaction, 0)
STUB0(sigemptyset, 0)
STUB0(sigaddset, 0)
STUB0(sigprocmask, 0)
STUB0(__sigsetjmp, 0)
STUB0(siglongjmp, 0)
STUB0(kill, 0)
