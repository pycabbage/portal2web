#include <stdint.h>
#include "p2w_runtime_abi.h"

#define EXPORT(name) __attribute__((export_name(#name)))
#define P2W_IMPORT(name) \
  __attribute__((import_module("env"), import_name(#name)))
#define IMPORT(name) \
  P2W_IMPORT(name) extern int imp_##name(uint32_t esp);
#define P(x) ((uint32_t)(uintptr_t)(x))
#define CHECK(cond, code) \
  do { \
    if (!(cond)) return code; \
  } while (0)
#define CHECK_EQ(a, b, code) CHECK((a) == (b), code)
#define PREP_CTX(min_n, max_n) \
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx; \
  zero_ctx(c); \
  CHECK(n >= (min_n) && n <= (max_n), 1000)
#define ARG_CTX \
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw; \
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx

typedef int (*P2wFn)(uint32_t);
static int ccall(P2wFn fn, uint32_t a, uint32_t b, uint32_t c,
                 uint32_t d, uint32_t e) {
  uint32_t f[6] = {0u, a, b, c, d, e};
  return fn(P(f));
}
#define W0(a, n) IMPORT(n) \
  static int r_##a(void) { return ccall(imp_##n, 0, 0, 0, 0, 0); }
#define U0(a, n) IMPORT(n) \
  static uint32_t r_##a(void) { \
    return (uint32_t)ccall(imp_##n, 0, 0, 0, 0, 0); \
  }
#define W1(a, n) IMPORT(n) \
  static int r_##a(uint32_t x) { return ccall(imp_##n, x, 0, 0, 0, 0); }
#define W2(a, n) IMPORT(n) \
  static int r_##a(uint32_t x, uint32_t y) { \
    return ccall(imp_##n, x, y, 0, 0, 0); \
  }
#define W3(a, n) IMPORT(n) \
  static int r_##a(uint32_t x, uint32_t y, uint32_t z) { \
    return ccall(imp_##n, x, y, z, 0, 0); \
  }
#define W4(a, n) IMPORT(n) \
  static int r_##a(uint32_t x, uint32_t y, uint32_t z, uint32_t w) { \
    return ccall(imp_##n, x, y, z, w, 0); \
  }
#define W5(a, n) IMPORT(n) \
  static int r_##a(uint32_t x, uint32_t y, uint32_t z, uint32_t w, \
                   uint32_t v) { \
    return ccall(imp_##n, x, y, z, w, v); \
  }

W0(pthread_self, pthread_self)
W0(clock, clock)
U0(current_tid, p2w_current_tid)
U0(current_tls_tp, p2w_current_tls_tp)
U0(current_stack_size, p2w_current_stack_size)
U0(errno_loc, __errno_location)
W1(pthread_detach, pthread_detach)
W1(pthread_exit, pthread_exit)
W1(mutex_destroy, pthread_mutex_destroy)
W1(mutex_lock, pthread_mutex_lock)
W1(mutex_trylock, pthread_mutex_trylock)
W1(mutex_unlock, pthread_mutex_unlock)
W1(cond_destroy, pthread_cond_destroy)
W1(cond_broadcast, pthread_cond_broadcast)
W1(key_delete, pthread_key_delete)
W1(getspecific, pthread_getspecific)
W1(mutexattr_init, pthread_mutexattr_init)
W1(mutexattr_destroy, pthread_mutexattr_destroy)
W1(attr_init, pthread_attr_init)
W1(attr_destroy, pthread_attr_destroy)
W1(tls_tpoff, p2w_tls_tpoff)
W1(tls_get_addr, __tls_get_addr)
W1(sem_destroy, sem_destroy)
W1(sem_wait, sem_wait)
W1(sem_trywait, sem_trywait)
W1(sem_post, sem_post)
W1(cxa_acquire, __cxa_guard_acquire)
W1(cxa_release, __cxa_guard_release)
W1(cxa_abort, __cxa_guard_abort)
W1(time, time)
W1(usleep, usleep)
W1(prio_min, sched_get_priority_min)
W1(prio_max, sched_get_priority_max)
W2(pthread_join, pthread_join)
W2(pthread_tryjoin, pthread_tryjoin_np)
W2(mutex_init, pthread_mutex_init)
W2(mutex_timedlock, pthread_mutex_timedlock)
W2(cond_init, pthread_cond_init)
W2(cond_wait, pthread_cond_wait)
W2(mutexattr_settype, pthread_mutexattr_settype)
W2(pthread_once, pthread_once)
W2(key_create, pthread_key_create)
W2(setspecific, pthread_setspecific)
W2(attr_setstacksize, pthread_attr_setstacksize)
W2(attr_getstacksize, pthread_attr_getstacksize)
W2(attr_setdetachstate, pthread_attr_setdetachstate)
W2(attr_getdetachstate, pthread_attr_getdetachstate)
W2(pthread_key_create_underscore, __pthread_key_create)
W2(futex_wake, __futex_wake)
W2(sem_timedwait, sem_timedwait)
W2(clock_gettime, clock_gettime)
W2(gettimeofday, gettimeofday)
W2(nanosleep, nanosleep)
W2(setname_np, pthread_setname_np)
W3(cond_timedwait, pthread_cond_timedwait)
W3(pthread_timedjoin, pthread_timedjoin_np)
W3(sem_init, sem_init)
W3(getschedparam, pthread_getschedparam)
W3(waitpid, waitpid)
W4(pthread_create, pthread_create)
W5(syscall5, syscall)

IMPORT(__futex_wait32)
IMPORT(__futex_wait64)
P2W_IMPORT(__atomic_unaligned_rmw)
extern int64_t imp_unaligned_rmw(uint32_t op, uint32_t width,
    uint32_t addr, uint32_t sl, uint32_t sh, uint32_t el, uint32_t eh);

static int r_futex_wait32(uint32_t addr, uint32_t expected, int64_t to) {
  struct { uint32_t ret, addr, expected, lo, hi; } f = {
      0, addr, expected, (uint32_t)(uint64_t)to,
      (uint32_t)((uint64_t)to >> 32)};
  return imp___futex_wait32(P(&f));
}

static int r_futex_wait64(uint32_t addr, uint64_t expected, int64_t to) {
  struct { uint32_t ret, addr, el, eh, lo, hi; } f = {
      0, addr, (uint32_t)expected, (uint32_t)(expected >> 32),
      (uint32_t)(uint64_t)to, (uint32_t)((uint64_t)to >> 32)};
  return imp___futex_wait64(P(&f));
}

typedef struct P2wTestArg {
  uint32_t ctx, index, iters;
} P2wTestArg;

typedef struct P2wTestCtx {
  uint32_t barrier_arrived, barrier_gen, counter;
  uint32_t mtx_obj[4] __attribute__((aligned(16)));
  uint32_t cond_obj[4] __attribute__((aligned(16)));
  uint32_t once_obj[4] __attribute__((aligned(16)));
  uint32_t sem_obj[4] __attribute__((aligned(16)));
  uint64_t guard_obj __attribute__((aligned(8)));
  uint32_t cond_phase, cond_woken;
  uint32_t once_init_count, once_post_count;
  uint32_t futex_word, futex_ready, futex_done;
  uint64_t futex64 __attribute__((aligned(8)));
  uint32_t key_id, key_plain_id, key_dtor_count;
  uint32_t detach_ready, detach_finish, detach_release;
  uint32_t detach_tids[32], exit_retval;
  uint32_t tls_tp[32], tls_canary[32];
  uint8_t unaligned_buf[64] __attribute__((aligned(8)));
  uint32_t probe_stack_size, probe_done;
  P2wTestArg args[32];
} P2wTestCtx;

enum {
  ENTRY_CREATE_JOIN = 1, ENTRY_MUTEX, ENTRY_RECURSIVE, ENTRY_COND,
  ENTRY_ONCE, ENTRY_FUTEX, ENTRY_TLS, ENTRY_KEY, ENTRY_EXIT,
  ENTRY_DETACH, ENTRY_ONCE_INIT, ENTRY_KEY_DTOR, ENTRY_UNALIGNED,
  ENTRY_STACK_PROBE, ENTRY_HOLD_MTX
};

static const uint32_t k_tls_init[5][3] = {
  {0u, 0u, 0x11111111u},
  {0u, 4u, 0x22222222u},
  {1u, 0u, 0x33333333u},
  {0u, 8u, 0u},
  {1u, 4u, 0u},
};

static const uint32_t k_tls_pat[4][3] = {
  {0u, 0u, 0u},
  {0u, 4u, 0x1111u},
  {0u, 8u, 0x2222u},
  {1u, 0u, 0x3333u},
};

static inline uint32_t aload(uint32_t *p) {
  return __atomic_load_n(p, __ATOMIC_ACQUIRE);
}

static inline void astore(uint32_t *p, uint32_t v) {
  __atomic_store_n(p, v, __ATOMIC_RELEASE);
}

static inline uint32_t aadd(uint32_t *p, uint32_t v) {
  return __atomic_fetch_add(p, v, __ATOMIC_ACQ_REL);
}

static void zero_ctx(P2wTestCtx *c) {
  for (uint32_t i = 0; i < sizeof(P2wTestCtx); ++i) {
    ((uint8_t *)c)[i] = 0;
  }
}

static void sleep_ms(uint32_t ms) {
  uint32_t word = 0u;
  r_futex_wait32(P(&word), 0u, (int64_t)ms * 1000000LL);
}

static void future_ts(uint32_t *ts, uint32_t add_ms) {
  r_clock_gettime(0u, P(ts));
  uint64_t ns = (uint64_t)ts[1] + (uint64_t)add_ms * 1000000ull;
  ts[0] += (uint32_t)(ns / 1000000000ull);
  ts[1] = (uint32_t)(ns % 1000000000ull);
}

static int wait_count(uint32_t *p, uint32_t target) {
  for (uint32_t i = 0; i < 20000u; ++i) {
    uint32_t v = aload(p);
    if (v >= target) return 1;
    r_futex_wait32(P(p), v, 100000LL);
  }
  return aload(p) >= target;
}

static void barrier(P2wTestCtx *c, uint32_t count) {
  uint32_t gen = aload(&c->barrier_gen);
  if (aadd(&c->barrier_arrived, 1u) + 1u == count) {
    astore(&c->barrier_arrived, 0u);
    astore(&c->barrier_gen, gen + 1u);
    r_futex_wake(P(&c->barrier_gen), 0x7fffffffu);
  } else {
    while (aload(&c->barrier_gen) == gen) {
      r_futex_wait32(P(&c->barrier_gen), gen, 1LL);
    }
  }
}

static uint32_t tls_ptr(uint32_t mod, uint32_t off) {
  uint32_t ti[2] = {mod, off};
  return (uint32_t)r_tls_get_addr(P(ti));
}

static uint32_t tls_load(uint32_t mod, uint32_t off) {
  return *(volatile uint32_t *)(uintptr_t)tls_ptr(mod, off);
}

static void tls_store(uint32_t mod, uint32_t off, uint32_t v) {
  *(volatile uint32_t *)(uintptr_t)tls_ptr(mod, off) = v;
}

static int entry_create_join(void *raw) {
  ARG_CTX;
  for (uint32_t i = 0; i < a->iters; ++i) aadd(&c->counter, 1u);
  return 100 + (int)a->index;
}

static int entry_mutex_n(void *raw, uint32_t depth) {
  ARG_CTX;
  uint32_t m = P(c->mtx_obj);
  for (uint32_t i = 0; i < a->iters; ++i) {
    for (uint32_t d = 0; d < depth; ++d) CHECK(r_mutex_lock(m) == 0, 1);
    aadd(&c->counter, 1u);
    for (uint32_t d = 0; d < depth; ++d) CHECK(r_mutex_unlock(m) == 0, 2);
  }
  return 0;
}

static int entry_cond(void *raw) {
  ARG_CTX;
  uint32_t m = P(c->mtx_obj);
  uint32_t cond = P(c->cond_obj);
  CHECK(r_mutex_lock(m) == 0, 1);
  while (aload(&c->cond_phase) == 0u) CHECK(r_cond_wait(cond, m) == 0, 2);
  aadd(&c->cond_woken, 1u);
  CHECK(r_mutex_unlock(m) == 0, 3);
  return 0;
}

static uint32_t g_once_ctx;
static void once_init_entry(void *raw) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)(raw ? P(raw) : g_once_ctx);
  if (c != 0) aadd(&c->once_init_count, 1u);
}

static void key_destructor_entry(void *raw) {
  aadd(&((P2wTestCtx *)raw)->key_dtor_count, 1u);
}

static int entry_once(void *raw) {
  ARG_CTX;
  CHECK(r_pthread_once(P(c->once_obj), ENTRY_ONCE_INIT) == 0, 1);
  aadd(&c->once_post_count, 1u);
  return 0;
}

static int entry_futex(void *raw) {
  ARG_CTX;
  aadd(&c->futex_ready, 1u);
  while (aload(&c->futex_word) == 0u) {
    r_futex_wait32(P(&c->futex_word), 0u, -1LL);
  }
  aadd(&c->futex_done, 1u);
  return 0;
}

static int entry_tls(void *raw) {
  ARG_CTX;
  uint32_t idx = a->index;
  uint32_t count = a->iters & 0xffffu;
  uint32_t tp = r_current_tls_tp();
  CHECK(tp != 0u && *(volatile uint32_t *)(uintptr_t)tp == tp, 1);
  CHECK(*(volatile uint32_t *)(uintptr_t)(tp + 4u) ==
        (uint32_t)r_pthread_self(), 2);
  CHECK(*(volatile uint32_t *)(uintptr_t)(tp + 8u) == 0u, 3);
  uint32_t canary = *(volatile uint32_t *)(uintptr_t)(tp + 0x14u);
  CHECK(canary != 0u, 4);
  for (uint32_t k = 0; k < 5u; ++k) {
    CHECK(tls_load(k_tls_init[k][0], k_tls_init[k][1]) ==
          k_tls_init[k][2], 5 + (int)k);
  }
  astore(&c->tls_tp[idx & 31u], tp);
  astore(&c->tls_canary[idx & 31u], canary);
  barrier(c, count);
  uint32_t pat = 0x51000000u + idx;
  for (uint32_t k = 0; k < 4u; ++k) {
    tls_store(k_tls_pat[k][0], k_tls_pat[k][1], pat ^ k_tls_pat[k][2]);
  }
  barrier(c, count);
  for (uint32_t k = 0; k < 4u; ++k) {
    CHECK(tls_load(k_tls_pat[k][0], k_tls_pat[k][1]) ==
          (pat ^ k_tls_pat[k][2]), 10 + (int)k);
  }
  return 0;
}

static int entry_key(void *raw) {
  ARG_CTX;
  CHECK(r_getspecific(c->key_id) == 0 &&
        r_getspecific(c->key_plain_id) == 0, 1);
  CHECK(r_setspecific(c->key_id, P(c)) == 0, 2);
  uint32_t uniq = 0x5a000000u + a->index;
  CHECK(r_setspecific(c->key_plain_id, uniq) == 0, 3);
  barrier(c, a->iters & 0xffffu);
  CHECK(r_getspecific(c->key_id) == (int)P(c) &&
        r_getspecific(c->key_plain_id) == (int)uniq, 4);
  return 0;
}

static int entry_exit(void *raw) {
  ARG_CTX;
  r_setspecific(c->key_id, P(c));
  aadd(&c->counter, 1u);
  r_pthread_exit(c->exit_retval);
  return 0;
}

static int entry_detach(void *raw) {
  ARG_CTX;
  uint32_t tid = (uint32_t)r_pthread_self();
  CHECK(r_pthread_detach(tid) == 0, 1);
  astore(&c->detach_tids[a->index & 31u], tid);
  aadd(&c->detach_ready, 1u);
  while (aload(&c->detach_release) == 0u) {
    r_futex_wait32(P(&c->detach_release), 0u, -1LL);
  }
  aadd(&c->detach_finish, 1u);
  return 7;
}

static int entry_unaligned(void *raw) {
  ARG_CTX;
  uint32_t base = P(c->unaligned_buf);
  for (uint32_t i = 0; i < a->iters; ++i) {
    imp_unaligned_rmw(1u, 4u, base + 17u, 1u, 0u, 0u, 0u);
    imp_unaligned_rmw(1u, 8u, base + 25u, 1u, 0u, 0u, 0u);
    for (;;) {
      uint64_t old = (uint64_t)imp_unaligned_rmw(
          8u, 8u, base + 41u, 0u, 0u, 0u, 0u);
      uint64_t next = old + 1u;
      uint64_t got = (uint64_t)imp_unaligned_rmw(
          7u, 8u, base + 41u, (uint32_t)next, (uint32_t)(next >> 32),
          (uint32_t)old, (uint32_t)(old >> 32));
      if (got == old) break;
    }
  }
  return 0;
}

static int entry_stack_probe(void *raw) {
  ARG_CTX;
  astore(&c->probe_stack_size, r_current_stack_size());
  aadd(&c->probe_done, 1u);
  return 0;
}

static int entry_hold_mtx(void *raw) {
  ARG_CTX;
  CHECK(r_mutex_lock(P(c->mtx_obj)) == 0, 1);
  astore(&c->detach_ready, 1u);
  r_futex_wake(P(&c->detach_ready), 1u);
  while (aload(&c->detach_release) == 0u) {
    r_futex_wait32(P(&c->detach_release), 0u, -1LL);
  }
  CHECK(r_mutex_unlock(P(c->mtx_obj)) == 0, 2);
  return 42;
}

EXPORT(p2w_invoke) int p2w_invoke(uint32_t addr, uint32_t arg) {
  void *p = (void *)(uintptr_t)arg;
  switch (addr) {
    case ENTRY_CREATE_JOIN: return entry_create_join(p);
    case ENTRY_MUTEX: return entry_mutex_n(p, 1u);
    case ENTRY_RECURSIVE: return entry_mutex_n(p, 2u);
    case ENTRY_COND: return entry_cond(p);
    case ENTRY_ONCE: return entry_once(p);
    case ENTRY_FUTEX: return entry_futex(p);
    case ENTRY_TLS: return entry_tls(p);
    case ENTRY_KEY: return entry_key(p);
    case ENTRY_EXIT: return entry_exit(p);
    case ENTRY_DETACH: return entry_detach(p);
    case ENTRY_ONCE_INIT: once_init_entry(p); return 0;
    case ENTRY_KEY_DTOR: key_destructor_entry(p); return 0;
    case ENTRY_UNALIGNED: return entry_unaligned(p);
    case ENTRY_STACK_PROBE: return entry_stack_probe(p);
    case ENTRY_HOLD_MTX: return entry_hold_mtx(p);
    default: return -99;
  }
}

static void prepare_args(P2wTestCtx *c, uint32_t n, uint32_t iters) {
  for (uint32_t i = 0; i < n; ++i) {
    c->args[i].ctx = P(c);
    c->args[i].index = i;
    c->args[i].iters = iters;
  }
}

static int spawn_workers(P2wTestCtx *c, uint32_t entry, uint32_t n,
                         uint32_t iters, uint32_t *tids) {
  prepare_args(c, n, iters);
  for (uint32_t i = 0; i < n; ++i) {
    int rc = r_pthread_create(P(&tids[i]), 0u, entry, P(&c->args[i]));
    if (rc != 0) return rc;
  }
  return 0;
}

static int join_workers(uint32_t *tids, uint32_t n, uint32_t expect) {
  for (uint32_t i = 0; i < n; ++i) {
    uint32_t rv = 0;
    int rc = r_pthread_join(tids[i], P(&rv));
    CHECK(rc == 0, rc);
    CHECK(expect == 0xffffffffu || rv == expect + i, 1000);
  }
  return 0;
}

static int run_workers(P2wTestCtx *c, uint32_t entry, uint32_t n,
                       uint32_t iters, uint32_t expect) {
  uint32_t tids[32];
  int rc = spawn_workers(c, entry, n, iters, tids);
  CHECK(rc == 0, rc);
  return join_workers(tids, n, expect);
}

EXPORT(p2w_test_create_join)
int p2w_test_create_join(uint32_t ctx, uint32_t n, uint32_t iters) {
  PREP_CTX(2u, 31u);
  int rc = run_workers(c, ENTRY_CREATE_JOIN, n, iters, 100u);
  CHECK(rc == 0, 1001 + rc);
  CHECK_EQ(c->counter, n * iters, 1002);
  return 0;
}

EXPORT(p2w_test_mutex)
int p2w_test_mutex(uint32_t ctx, uint32_t n, uint32_t iters) {
  PREP_CTX(2u, 31u);
  uint32_t m = P(c->mtx_obj);
  CHECK(r_mutex_init(m, 0u) == 0, 1001);
  int rc = run_workers(c, ENTRY_MUTEX, n, iters, 0xffffffffu);
  CHECK(rc == 0, 1002 + rc);
  CHECK_EQ(c->counter, n * iters, 1003);
  CHECK(r_mutex_lock(m) == 0 && r_mutex_trylock(m) == 16, 1004);
  CHECK(r_mutex_unlock(m) == 0 && r_mutex_destroy(m) == 0, 1005);
  return 0;
}

EXPORT(p2w_test_recursive_mutex)
int p2w_test_recursive_mutex(uint32_t ctx, uint32_t n, uint32_t iters) {
  PREP_CTX(2u, 31u);
  uint32_t attr = 0u;
  uint32_t m = P(c->mtx_obj);
  CHECK(r_mutexattr_init(P(&attr)) == 0, 1001);
  CHECK(r_mutexattr_settype(P(&attr), 1u) == 0, 1002);
  CHECK(r_mutex_init(m, P(&attr)) == 0, 1003);
  r_mutexattr_destroy(P(&attr));
  int rc = run_workers(c, ENTRY_RECURSIVE, n, iters, 0xffffffffu);
  CHECK(rc == 0, 1004 + rc);
  CHECK_EQ(c->counter, n * iters, 1005);
  CHECK(r_mutex_lock(m) == 0 && r_mutex_lock(m) == 0, 1006);
  CHECK(r_mutex_unlock(m) == 0 && r_mutex_unlock(m) == 0, 1007);
  CHECK(r_mutex_trylock(m) == 0 && r_mutex_unlock(m) == 0, 1008);
  CHECK(r_mutex_destroy(m) == 0, 1009);
  return 0;
}

EXPORT(p2w_test_cond) int p2w_test_cond(uint32_t ctx, uint32_t n) {
  PREP_CTX(2u, 15u);
  uint32_t m = P(c->mtx_obj);
  uint32_t cond = P(c->cond_obj);
  CHECK(r_mutex_init(m, 0u) == 0 && r_cond_init(cond, 0u) == 0, 1001);
  uint32_t tids[32];
  int rc = spawn_workers(c, ENTRY_COND, n, 0u, tids);
  CHECK(rc == 0, 1002 + rc);
  CHECK(wait_count(&c->cond_obj[1], n), 1003);
  sleep_ms(5u);
  CHECK(r_mutex_lock(m) == 0, 1004);
  astore(&c->cond_phase, 1u);
  CHECK(r_cond_broadcast(cond) == 0 && r_mutex_unlock(m) == 0, 1005);
  rc = join_workers(tids, n, 0xffffffffu);
  CHECK(rc == 0, 1006 + rc);
  CHECK_EQ(c->cond_woken, n, 1007);
  CHECK(r_cond_destroy(cond) == 0 && r_mutex_destroy(m) == 0, 1008);
  return 0;
}

EXPORT(p2w_test_once) int p2w_test_once(uint32_t ctx, uint32_t n) {
  PREP_CTX(2u, 31u);
  g_once_ctx = P(c);
  for (uint32_t round = 0; round < 2u; ++round) {
    c->once_init_count = 0u;
    c->once_post_count = 0u;
    for (uint32_t i = 0; i < 4u; ++i) c->once_obj[i] = 0u;
    int rc = run_workers(c, ENTRY_ONCE, n, 0u, 0xffffffffu);
    CHECK(rc == 0, 1001 + rc);
    CHECK_EQ(c->once_init_count, 1u, 1002);
    CHECK_EQ(c->once_post_count, n, 1003);
  }
  return 0;
}

EXPORT(p2w_test_futex) int p2w_test_futex(uint32_t ctx, uint32_t n) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx;
  zero_ctx(c);
  astore(&c->futex_word, 5u);
  CHECK(r_futex_wait32(P(&c->futex_word), 3u, 1000000LL) == 1, 1000);
  astore(&c->futex_word, 0u);
  CHECK(r_futex_wait32(P(&c->futex_word), 0u, 1000000LL) == 2, 1001);
  __atomic_store_n(&c->futex64, 7ull, __ATOMIC_RELEASE);
  CHECK(r_futex_wait64(P(&c->futex64), 3u, 1000000LL) == 1, 1002);
  astore(&c->futex_word, 0u);
  uint32_t tids[32];
  int rc = spawn_workers(c, ENTRY_FUTEX, n, 0u, tids);
  CHECK(rc == 0, 1003 + rc);
  CHECK(wait_count(&c->futex_ready, n), 1004);
  sleep_ms(5u);
  astore(&c->futex_word, 1u);
  r_futex_wake(P(&c->futex_word), 0x7fffffffu);
  rc = join_workers(tids, n, 0xffffffffu);
  CHECK(rc == 0, 1005 + rc);
  CHECK_EQ(c->futex_done, n, 1006);
  return 0;
}

EXPORT(p2w_test_tls)
int p2w_test_tls(uint32_t ctx, uint32_t n, uint32_t rounds) {
  PREP_CTX(2u, 31u);
  uint32_t main_tp = r_current_tls_tp();
  CHECK(main_tp != 0u && r_current_tid() == 1u &&
        r_pthread_self() == 1, 1001);
  int32_t t0 = r_tls_tpoff(0u);
  int32_t t1 = r_tls_tpoff(1u);
  CHECK(t0 < 0 && t1 < 0, 1002);
  CHECK(tls_ptr(0u, 0u) == main_tp + (uint32_t)t0, 1003);
  CHECK(tls_ptr(1u, 0u) == main_tp + (uint32_t)t1, 1004);
  for (uint32_t k = 0; k < 5u; ++k) {
    CHECK(tls_load(k_tls_init[k][0], k_tls_init[k][1]) ==
          k_tls_init[k][2], 1005 + (int)k);
  }
  uint32_t canary = *(volatile uint32_t *)(uintptr_t)(main_tp + 0x14u);
  CHECK(*(volatile uint32_t *)(uintptr_t)main_tp == main_tp &&
        canary != 0u, 1010);
  tls_store(0u, 0u, 0xdead0001u);
  tls_store(1u, 0u, 0xbeef0002u);
  for (uint32_t round = 0; round < rounds; ++round) {
    for (uint32_t i = 0; i < 32u; ++i) c->tls_tp[i] = 0u;
    int rc = run_workers(c, ENTRY_TLS, n, n, 0xffffffffu);
    CHECK(rc == 0, 2000 + rc);
    for (uint32_t i = 0; i < n; ++i) {
      uint32_t tp = aload(&c->tls_tp[i]);
      uint32_t cy = aload(&c->tls_canary[i]);
      CHECK(tp != 0u && tp != main_tp && cy != 0u && cy != canary, 2001);
      for (uint32_t j = 0; j < i; ++j) {
        CHECK(tp != aload(&c->tls_tp[j]) &&
              cy != aload(&c->tls_canary[j]), 2002);
      }
    }
    CHECK(tls_load(0u, 0u) == 0xdead0001u &&
          tls_load(1u, 0u) == 0xbeef0002u, 2003);
    CHECK(tls_load(0u, 8u) == 0u && tls_load(1u, 4u) == 0u, 2004);
  }
  return 0;
}

static uint64_t ld_bytes(uint32_t addr, uint32_t width) {
  uint64_t v = 0u;
  for (uint32_t i = 0; i < width; ++i) {
    v |= (uint64_t)(*(volatile uint8_t *)(uintptr_t)(addr + i))
         << (8u * i);
  }
  return v;
}

EXPORT(p2w_test_unaligned)
int p2w_test_unaligned(uint32_t ctx, uint32_t n, uint32_t iters) {
  PREP_CTX(1u, 31u);
  uint32_t base = P(c->unaligned_buf);
  int rc = run_workers(c, ENTRY_UNALIGNED, n, iters, 0xffffffffu);
  CHECK(rc == 0, 1001 + rc);
  uint64_t total = (uint64_t)n * iters;
  CHECK(ld_bytes(base + 17u, 4u) == total, 1002);
  CHECK(ld_bytes(base + 25u, 8u) == total, 1003);
  CHECK(ld_bytes(base + 41u, 8u) == total, 1004);
  return 0;
}

EXPORT(p2w_test_keys)
int p2w_test_keys(uint32_t ctx, uint32_t n, uint32_t rounds) {
  PREP_CTX(2u, 31u);
  CHECK(r_key_create(P(&c->key_id), ENTRY_KEY_DTOR) == 0, 1001);
  CHECK(r_key_create(P(&c->key_plain_id), 0u) == 0, 1002);
  for (uint32_t round = 0; round < rounds; ++round) {
    int rc = run_workers(c, ENTRY_KEY, n, n, 0xffffffffu);
    CHECK(rc == 0, 1003 + rc);
  }
  CHECK_EQ(c->key_dtor_count, n * rounds, 1004);
  CHECK(r_getspecific(c->key_id) == 0, 1005);
  CHECK(r_setspecific(c->key_id, 0x1234u) == 0, 1006);
  CHECK(r_getspecific(c->key_id) == 0x1234, 1007);
  CHECK(r_key_delete(c->key_id) == 0 &&
        r_key_delete(c->key_plain_id) == 0, 1008);
  CHECK(r_setspecific(c->key_plain_id, 1u) == 22, 1009);
  return 0;
}

EXPORT(p2w_test_exit) int p2w_test_exit(uint32_t ctx, uint32_t n) {
  PREP_CTX(1u, 15u);
  CHECK(r_key_create(P(&c->key_id), ENTRY_KEY_DTOR) == 0, 1001);
  astore(&c->exit_retval, 0x12345678u);
  uint32_t tids[32];
  int rc = spawn_workers(c, ENTRY_EXIT, n, 0u, tids);
  CHECK(rc == 0, 1002 + rc);
  for (uint32_t i = 0; i < n; ++i) {
    uint32_t rv = 0;
    rc = r_pthread_join(tids[i], P(&rv));
    CHECK(rc == 0 && rv == 0x12345678u, 1003 + (int)i);
  }
  CHECK_EQ(c->counter, n, 1005);
  CHECK_EQ(c->key_dtor_count, n, 1006);
  CHECK(r_key_delete(c->key_id) == 0, 1007);
  return 0;
}

EXPORT(p2w_test_detach) int p2w_test_detach(uint32_t ctx, uint32_t n) {
  PREP_CTX(1u, 15u);
  prepare_args(c, n, 0u);
  for (uint32_t i = 0; i < n; ++i) {
    uint32_t tid = 0u;
    int rc = r_pthread_create(P(&tid), 0u, ENTRY_DETACH, P(&c->args[i]));
    CHECK(rc == 0, 1001 + rc);
  }
  CHECK(wait_count(&c->detach_ready, n), 1002);
  astore(&c->detach_release, 1u);
  r_futex_wake(P(&c->detach_release), 0x7fffffffu);
  CHECK(wait_count(&c->detach_finish, n), 1003);
  sleep_ms(5u);
  for (uint32_t i = 0; i < n; ++i) {
    uint32_t tid = aload(&c->detach_tids[i]);
    uint32_t out = 0u;
    CHECK(tid != 0u, 1004);
    int rc = r_pthread_join(tid, P(&out));
    CHECK(rc == 3 || rc == 22, 1005);
  }
  return 0;
}

static int stack_probe(P2wTestCtx *c, uint32_t attr, uint32_t *obs) {
  astore(&c->probe_stack_size, 0u);
  astore(&c->probe_done, 0u);
  prepare_args(c, 1u, 0u);
  uint32_t tid = 0u;
  uint32_t rv = 0u;
  int rc = r_pthread_create(P(&tid), attr, ENTRY_STACK_PROBE,
                            P(&c->args[0]));
  CHECK(rc == 0, rc);
  rc = r_pthread_join(tid, P(&rv));
  CHECK(rc == 0 && rv == 0u && c->probe_done == 1u, 99);
  *obs = aload(&c->probe_stack_size);
  return 0;
}

EXPORT(p2w_test_attr)
int p2w_test_attr(uint32_t ctx, uint32_t def, uint32_t max_stack) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx;
  zero_ctx(c);
  CHECK(def >= P2W_PTHREAD_STACK_MIN && max_stack >= def, 1000);
  P2wPthreadAttr attr;
  uint32_t a = P(&attr);
  uint32_t out = 0u;
  uint32_t obs = 0u;
  CHECK(r_attr_init(0u) == 22 && r_attr_init(a) == 0, 1001);
  CHECK(r_attr_getstacksize(a, P(&out)) == 0 && out == def, 1002);
  CHECK(r_attr_getdetachstate(a, P(&out)) == 0 && out == 0u, 1003);
  CHECK(r_attr_setstacksize(a, 8192u) == 22, 1004);
  CHECK(r_attr_setstacksize(a, 0x8000u) == 0, 1005);
  CHECK(r_attr_getstacksize(a, P(&out)) == 0 && out == 0x8000u, 1006);
  CHECK(r_attr_setdetachstate(a, 2u) == 22, 1007);
  CHECK(r_attr_setdetachstate(a, 1u) == 0, 1008);
  CHECK(r_attr_getdetachstate(a, P(&out)) == 0 && out == 1u, 1009);
  CHECK(r_attr_setdetachstate(a, 0u) == 0, 1010);
  int rc = stack_probe(c, a, &obs);
  CHECK(rc == 0, 1011 + rc);
  uint32_t want = 0x8000u > max_stack ? max_stack : 0x8000u;
  CHECK_EQ(obs, want & ~15u, 1012);
  CHECK(r_attr_destroy(a) == 0, 1013);
  return 0;
}

EXPORT(p2w_test_sync_extras)
int p2w_test_sync_extras(uint32_t ctx, uint32_t n, uint32_t iters) {
  PREP_CTX(1u, 4u);
  (void)iters;
  uint32_t m = P(c->mtx_obj);
  uint32_t cond = P(c->cond_obj);
  uint32_t sem = P(c->sem_obj);
  uint32_t mattr = 0u;
  uint32_t ts[2] = {0u, 0u};
  uint32_t tv[2] = {0u, 0u};
  CHECK(r_mutexattr_init(P(&mattr)) == 0, 1001);
  CHECK(r_mutexattr_settype(P(&mattr), 2u) == 0, 1002);
  CHECK(r_mutex_init(m, P(&mattr)) == 0, 1003);
  CHECK(r_mutexattr_destroy(P(&mattr)) == 0, 1004);
  CHECK(r_mutex_lock(m) == 0 && r_mutex_lock(m) == 35, 1005);
  CHECK(r_mutex_trylock(m) == 16 && r_mutex_unlock(m) == 0, 1006);
  CHECK(r_mutex_unlock(m) == 1 && r_mutex_destroy(m) == 0, 1007);
  CHECK(r_mutex_init(m, 0u) == 0 && r_cond_init(cond, 0u) == 0, 1100);
  future_ts(ts, 15u);
  CHECK(r_mutex_lock(m) == 0, 1101);
  CHECK(r_cond_timedwait(cond, m, P(ts)) == 110, 1102);
  CHECK(r_mutex_unlock(m) == 0 && r_cond_destroy(cond) == 0, 1103);
  uint32_t tid = 0u;
  uint32_t rv = 0u;
  prepare_args(c, 1u, 0u);
  CHECK(r_pthread_create(P(&tid), 0u, ENTRY_HOLD_MTX, P(&c->args[0])) == 0,
        1110);
  CHECK(wait_count(&c->detach_ready, 1u), 1111);
  future_ts(ts, 10u);
  CHECK(r_mutex_timedlock(m, P(ts)) == 110, 1112);
  CHECK(r_pthread_tryjoin(tid, P(&rv)) == 16, 1113);
  future_ts(ts, 10u);
  CHECK(r_pthread_timedjoin(tid, P(&rv), P(ts)) == 110, 1114);
  astore(&c->detach_release, 1u);
  r_futex_wake(P(&c->detach_release), 1u);
  future_ts(ts, 1000u);
  CHECK(r_pthread_timedjoin(tid, P(&rv), P(ts)) == 0 && rv == 42u, 1115);
  CHECK(r_mutex_timedlock(m, P(ts)) == 0 && r_mutex_unlock(m) == 0, 1116);
  CHECK(r_mutex_destroy(m) == 0, 1117);
  uint32_t *ep = (uint32_t *)(uintptr_t)r_errno_loc();
  CHECK(P(ep) == r_current_tls_tp() + 8u, 1200);
  CHECK(r_sem_init(sem, 0u, 1u) == 0 && r_sem_wait(sem) == 0, 1201);
  CHECK(r_sem_trywait(sem) == -1 && *ep == 11u, 1202);
  future_ts(ts, 10u);
  CHECK(r_sem_timedwait(sem, P(ts)) == -1 && *ep == 110u, 1203);
  CHECK(r_sem_post(sem) == 0 && r_sem_timedwait(sem, P(ts)) == 0, 1204);
  CHECK(r_sem_destroy(sem) == 0, 1205);
  CHECK(r_cxa_acquire(P(&c->guard_obj)) == 1, 1210);
  r_cxa_abort(P(&c->guard_obj));
  CHECK(r_cxa_acquire(P(&c->guard_obj)) == 1, 1211);
  r_cxa_release(P(&c->guard_obj));
  CHECK(r_cxa_acquire(P(&c->guard_obj)) == 0, 1212);
  CHECK(r_clock_gettime(1u, P(ts)) == 0 &&
        r_gettimeofday(P(tv), 0u) == 0, 1220);
  CHECK(r_time(0u) > 0 && r_clock() >= 0, 1221);
  uint32_t req[2] = {0u, 1000000u};
  CHECK(r_nanosleep(P(req), 0u) == 0 && r_usleep(100u) == 0, 1222);
  CHECK(r_syscall5(224u, 0u, 0u, 0u, 0u) == (int)r_current_tid(), 1223);
  CHECK(r_syscall5(265u, 1u, P(ts), 0u, 0u) == 0, 1224);
  uint32_t fw = 5u;
  CHECK(r_syscall5(240u, P(&fw), 0x80u, 3u, 0u) == -1 && *ep == 11u, 1225);
  CHECK(r_syscall5(240u, P(&fw), 0x80u, 5u, P(req)) == -1 && *ep == 110u,
        1226);
  CHECK(r_syscall5(240u, P(&fw), 0x81u, 1u, 0u) == 0, 1227);
  CHECK(r_prio_min(1u) == 1 && r_prio_max(1u) == 99, 1228);
  uint32_t pol = 9u;
  uint32_t prm = 9u;
  CHECK(r_getschedparam(r_current_tid(), P(&pol), P(&prm)) == 0 &&
        pol == 0u && prm == 0u, 1229);
  CHECK(r_setname_np(r_current_tid(), 0x1234u) == 0, 1230);
  CHECK(r_waitpid(0u, 0u, 0u) == -1 && *ep == 10u, 1231);
  uint32_t ukey = 999u;
  CHECK(r_pthread_key_create_underscore(P(&ukey), 0u) == 0, 1232);
  CHECK(r_setspecific(ukey, 0xabcd1234u) == 0 &&
        (uint32_t)r_getspecific(ukey) == 0xabcd1234u, 1233);
  r_setspecific(ukey, 0u);
  r_key_delete(ukey);
  return 0;
}
