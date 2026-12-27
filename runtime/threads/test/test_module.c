#include <stdint.h>
#include "p2w_runtime_abi.h"

/* Runtime ABI imports: all exported slots have (esp)->eax cdecl stubs.
 * Explicit import attributes keep the object free of undefined symbols so the
 * module links with both clang+wasm-ld and zig cc. */
#define P2W_IMPORT(name) __attribute__((import_module("env"), import_name(#name)))

P2W_IMPORT(pthread_create) extern int imp_pthread_create(uint32_t esp);
P2W_IMPORT(pthread_join) extern int imp_pthread_join(uint32_t esp);
P2W_IMPORT(pthread_detach) extern int imp_pthread_detach(uint32_t esp);
P2W_IMPORT(pthread_self) extern int imp_pthread_self(uint32_t esp);
P2W_IMPORT(pthread_exit) extern int imp_pthread_exit(uint32_t esp) __attribute__((noreturn));

P2W_IMPORT(__tls_get_addr) extern int imp_tls_get_addr(uint32_t esp);
P2W_IMPORT(__futex_wait32) extern int imp_futex_wait32(uint32_t esp);
P2W_IMPORT(__futex_wait64) extern int imp_futex_wait64(uint32_t esp);
P2W_IMPORT(__futex_wake) extern int imp_futex_wake(uint32_t esp);

P2W_IMPORT(p2w_current_tid) extern int imp_current_tid(uint32_t esp);
P2W_IMPORT(p2w_current_tls_tp) extern int imp_current_tls_tp(uint32_t esp);
P2W_IMPORT(p2w_tls_tpoff) extern int imp_tls_tpoff(uint32_t esp);
P2W_IMPORT(p2w_clock_sec) extern int imp_clock_sec(uint32_t esp);
P2W_IMPORT(p2w_clock_nsec) extern int imp_clock_nsec(uint32_t esp);

P2W_IMPORT(pthread_mutex_init) extern int imp_mutex_init(uint32_t esp);
P2W_IMPORT(pthread_mutex_destroy) extern int imp_mutex_destroy(uint32_t esp);
P2W_IMPORT(pthread_mutex_lock) extern int imp_mutex_lock(uint32_t esp);
P2W_IMPORT(pthread_mutex_trylock) extern int imp_mutex_trylock(uint32_t esp);
P2W_IMPORT(pthread_mutex_unlock) extern int imp_mutex_unlock(uint32_t esp);
P2W_IMPORT(pthread_mutexattr_init) extern int imp_mutexattr_init(uint32_t esp);
P2W_IMPORT(pthread_mutexattr_settype) extern int imp_mutexattr_settype(uint32_t esp);
P2W_IMPORT(pthread_mutexattr_destroy) extern int imp_mutexattr_destroy(uint32_t esp);
P2W_IMPORT(pthread_mutexattr_gettype) extern int imp_mutexattr_gettype(uint32_t esp);
P2W_IMPORT(pthread_mutex_timedlock) extern int imp_mutex_timedlock(uint32_t esp);
P2W_IMPORT(pthread_condattr_init) extern int imp_condattr_init(uint32_t esp);
P2W_IMPORT(pthread_condattr_destroy) extern int imp_condattr_destroy(uint32_t esp);
P2W_IMPORT(pthread_condattr_setclock) extern int imp_condattr_setclock(uint32_t esp);
P2W_IMPORT(pthread_condattr_getclock) extern int imp_condattr_getclock(uint32_t esp);
P2W_IMPORT(pthread_attr_init) extern int imp_attr_init(uint32_t esp);
P2W_IMPORT(pthread_attr_destroy) extern int imp_attr_destroy(uint32_t esp);
P2W_IMPORT(pthread_attr_setstacksize) extern int imp_attr_setstacksize(uint32_t esp);
P2W_IMPORT(pthread_attr_getstacksize) extern int imp_attr_getstacksize(uint32_t esp);
P2W_IMPORT(pthread_attr_setdetachstate) extern int imp_attr_setdetachstate(uint32_t esp);
P2W_IMPORT(pthread_attr_getdetachstate) extern int imp_attr_getdetachstate(uint32_t esp);
P2W_IMPORT(pthread_attr_setguardsize) extern int imp_attr_setguardsize(uint32_t esp);
P2W_IMPORT(pthread_attr_getguardsize) extern int imp_attr_getguardsize(uint32_t esp);
P2W_IMPORT(pthread_timedjoin_np) extern int imp_timedjoin_np(uint32_t esp);
P2W_IMPORT(pthread_tryjoin_np) extern int imp_tryjoin_np(uint32_t esp);
P2W_IMPORT(sem_timedwait) extern int imp_sem_timedwait(uint32_t esp);
P2W_IMPORT(clock_gettime) extern int imp_clock_gettime(uint32_t esp);
P2W_IMPORT(gettimeofday) extern int imp_gettimeofday(uint32_t esp);
P2W_IMPORT(time) extern int imp_time(uint32_t esp);
P2W_IMPORT(nanosleep) extern int imp_nanosleep(uint32_t esp);
P2W_IMPORT(usleep) extern int imp_usleep(uint32_t esp);
P2W_IMPORT(sleep) extern int imp_sleep(uint32_t esp);
P2W_IMPORT(alarm) extern int imp_alarm(uint32_t esp);
P2W_IMPORT(sched_yield) extern int imp_sched_yield(uint32_t esp);
P2W_IMPORT(sched_get_priority_min) extern int imp_sched_priority_min(uint32_t esp);
P2W_IMPORT(sched_get_priority_max) extern int imp_sched_priority_max(uint32_t esp);
P2W_IMPORT(pthread_yield) extern int imp_pthread_yield(uint32_t esp);
P2W_IMPORT(pthread_getschedparam) extern int imp_pthread_getschedparam(uint32_t esp);
P2W_IMPORT(pthread_setschedparam) extern int imp_pthread_setschedparam(uint32_t esp);
P2W_IMPORT(pthread_setaffinity_np) extern int imp_pthread_setaffinity_np(uint32_t esp);
P2W_IMPORT(pthread_setname_np) extern int imp_pthread_setname_np(uint32_t esp);
P2W_IMPORT(pthread_kill) extern int imp_pthread_kill(uint32_t esp);
P2W_IMPORT(pthread_cancel) extern int imp_pthread_cancel(uint32_t esp);
P2W_IMPORT(syscall) extern int imp_syscall(uint32_t esp);
P2W_IMPORT(__errno_location) extern int imp_errno_location(uint32_t esp);
P2W_IMPORT(__pthread_key_create) extern int imp_pthread_key_create_underscore(uint32_t esp);
P2W_IMPORT(p2w_current_stack_size) extern int imp_current_stack_size(uint32_t esp);
P2W_IMPORT(p2w_current_stack_base) extern int imp_current_stack_base(uint32_t esp);
P2W_IMPORT(sigemptyset) extern int imp_sigemptyset(uint32_t esp);
P2W_IMPORT(sigaddset) extern int imp_sigaddset(uint32_t esp);
P2W_IMPORT(sigprocmask) extern int imp_sigprocmask(uint32_t esp);
P2W_IMPORT(sigaction) extern int imp_sigaction(uint32_t esp);
P2W_IMPORT(signal) extern int imp_signal(uint32_t esp);
P2W_IMPORT(__sigsetjmp) extern int imp_sigsetjmp(uint32_t esp);
P2W_IMPORT(siglongjmp) extern int imp_siglongjmp(uint32_t esp);
P2W_IMPORT(clock) extern int imp_clock(uint32_t esp);
P2W_IMPORT(semget) extern int imp_semget(uint32_t esp);
P2W_IMPORT(semctl) extern int imp_semctl(uint32_t esp);
P2W_IMPORT(semop) extern int imp_semop(uint32_t esp);
P2W_IMPORT(wait) extern int imp_wait(uint32_t esp);
P2W_IMPORT(waitpid) extern int imp_waitpid(uint32_t esp);
P2W_IMPORT(kill) extern int imp_kill(uint32_t esp);
P2W_IMPORT(raise) extern int imp_raise(uint32_t esp);

P2W_IMPORT(pthread_cond_init) extern int imp_cond_init(uint32_t esp);
P2W_IMPORT(pthread_cond_destroy) extern int imp_cond_destroy(uint32_t esp);
P2W_IMPORT(pthread_cond_wait) extern int imp_cond_wait(uint32_t esp);
P2W_IMPORT(pthread_cond_timedwait) extern int imp_cond_timedwait(uint32_t esp);
P2W_IMPORT(pthread_cond_signal) extern int imp_cond_signal(uint32_t esp);
P2W_IMPORT(pthread_cond_broadcast) extern int imp_cond_broadcast(uint32_t esp);

P2W_IMPORT(pthread_rwlock_init) extern int imp_rwlock_init(uint32_t esp);
P2W_IMPORT(pthread_rwlock_destroy) extern int imp_rwlock_destroy(uint32_t esp);
P2W_IMPORT(pthread_rwlock_rdlock) extern int imp_rwlock_rdlock(uint32_t esp);
P2W_IMPORT(pthread_rwlock_tryrdlock) extern int imp_rwlock_tryrdlock(uint32_t esp);
P2W_IMPORT(pthread_rwlock_wrlock) extern int imp_rwlock_wrlock(uint32_t esp);
P2W_IMPORT(pthread_rwlock_trywrlock) extern int imp_rwlock_trywrlock(uint32_t esp);
P2W_IMPORT(pthread_rwlock_unlock) extern int imp_rwlock_unlock(uint32_t esp);

P2W_IMPORT(sem_init) extern int imp_sem_init(uint32_t esp);
P2W_IMPORT(sem_destroy) extern int imp_sem_destroy(uint32_t esp);
P2W_IMPORT(sem_wait) extern int imp_sem_wait(uint32_t esp);
P2W_IMPORT(sem_trywait) extern int imp_sem_trywait(uint32_t esp);
P2W_IMPORT(sem_post) extern int imp_sem_post(uint32_t esp);

P2W_IMPORT(pthread_once) extern int imp_pthread_once(uint32_t esp);
P2W_IMPORT(pthread_key_create) extern int imp_key_create(uint32_t esp);
P2W_IMPORT(pthread_key_delete) extern int imp_key_delete(uint32_t esp);
P2W_IMPORT(pthread_getspecific) extern int imp_key_getspecific(uint32_t esp);
P2W_IMPORT(pthread_setspecific) extern int imp_key_setspecific(uint32_t esp);
P2W_IMPORT(__atomic_unaligned_rmw) extern int64_t imp_unaligned_rmw(
    uint32_t op, uint32_t width, uint32_t addr, uint32_t src_lo, uint32_t src_hi,
    uint32_t exp_lo, uint32_t exp_hi);

/* ---- cdecl frame wrappers ---- */

static int r_pthread_create(uint32_t a0, uint32_t a1, uint32_t a2, uint32_t a3) {
  struct { uint32_t ret, a0, a1, a2, a3; } f;
  f.ret = 0; f.a0 = a0; f.a1 = a1; f.a2 = a2; f.a3 = a3;
  return imp_pthread_create((uint32_t)(uintptr_t)&f);
}
static int r_pthread_join(uint32_t a0, uint32_t a1) {
  struct { uint32_t ret, a0, a1; } f;
  f.ret = 0; f.a0 = a0; f.a1 = a1;
  return imp_pthread_join((uint32_t)(uintptr_t)&f);
}
static int r_pthread_detach(uint32_t a0) {
  struct { uint32_t ret, a0; } f;
  f.ret = 0; f.a0 = a0;
  return imp_pthread_detach((uint32_t)(uintptr_t)&f);
}
static int r_pthread_self(void) {
  struct { uint32_t ret; } f;
  f.ret = 0;
  return imp_pthread_self((uint32_t)(uintptr_t)&f);
}
static int r_pthread_exit(uint32_t a0) __attribute__((noreturn));
static int r_pthread_exit(uint32_t a0) {
  struct { uint32_t ret, a0; } f;
  f.ret = 0; f.a0 = a0;
  (void)imp_pthread_exit((uint32_t)(uintptr_t)&f);
  __builtin_trap();
}
static int r_current_tid(void) {
  struct { uint32_t ret; } f;
  f.ret = 0;
  return imp_current_tid((uint32_t)(uintptr_t)&f);
}
static uint32_t r_current_tls_tp(void) {
  struct { uint32_t ret; } f;
  f.ret = 0;
  return (uint32_t)imp_current_tls_tp((uint32_t)(uintptr_t)&f);
}
static int r_tls_tpoff(uint32_t module_id) {
  struct { uint32_t ret, a0; } f;
  f.ret = 0; f.a0 = module_id;
  return imp_tls_tpoff((uint32_t)(uintptr_t)&f);
}
static uint32_t r_tls_get_addr(uint32_t ti_ptr) {
  struct { uint32_t ret, a0; } f;
  f.ret = 0; f.a0 = ti_ptr;
  return (uint32_t)imp_tls_get_addr((uint32_t)(uintptr_t)&f);
}
static int r_clock_sec(void) {
  struct { uint32_t ret; } f;
  f.ret = 0;
  return imp_clock_sec((uint32_t)(uintptr_t)&f);
}
static int r_clock_nsec(void) {
  struct { uint32_t ret; } f;
  f.ret = 0;
  return imp_clock_nsec((uint32_t)(uintptr_t)&f);
}
static int r_futex_wait32(uint32_t addr, uint32_t expected, int64_t timeout_ns) {
  struct { uint32_t ret, addr, expected, to_lo, to_hi; } f;
  f.ret = 0; f.addr = addr; f.expected = expected;
  f.to_lo = (uint32_t)(uint64_t)timeout_ns;
  f.to_hi = (uint32_t)((uint64_t)timeout_ns >> 32);
  return imp_futex_wait32((uint32_t)(uintptr_t)&f);
}
static int r_futex_wait64(uint32_t addr, uint64_t expected, int64_t timeout_ns) {
  struct { uint32_t ret, addr, exp_lo, exp_hi, to_lo, to_hi; } f;
  f.ret = 0; f.addr = addr;
  f.exp_lo = (uint32_t)expected;
  f.exp_hi = (uint32_t)(expected >> 32);
  f.to_lo = (uint32_t)(uint64_t)timeout_ns;
  f.to_hi = (uint32_t)((uint64_t)timeout_ns >> 32);
  return imp_futex_wait64((uint32_t)(uintptr_t)&f);
}
static int r_futex_wake(uint32_t addr, uint32_t count) {
  struct { uint32_t ret, addr, count; } f;
  f.ret = 0; f.addr = addr; f.count = count;
  return imp_futex_wake((uint32_t)(uintptr_t)&f);
}
static int r_mutex_init(uint32_t p, uint32_t attr) { struct { uint32_t ret, p, attr; } f = {0, p, attr}; return imp_mutex_init((uint32_t)(uintptr_t)&f); }
static int r_mutexattr_init(uint32_t a) { struct { uint32_t ret, a; } f = {0, a}; return imp_mutexattr_init((uint32_t)(uintptr_t)&f); }
static int r_mutexattr_settype(uint32_t a, uint32_t t) { struct { uint32_t ret, a, t; } f = {0, a, t}; return imp_mutexattr_settype((uint32_t)(uintptr_t)&f); }
static int r_mutexattr_destroy(uint32_t a) { struct { uint32_t ret, a; } f = {0, a}; return imp_mutexattr_destroy((uint32_t)(uintptr_t)&f); }
static int r_mutexattr_gettype(uint32_t a, uint32_t out) { struct { uint32_t ret, a, out; } f = {0, a, out}; return imp_mutexattr_gettype((uint32_t)(uintptr_t)&f); }
static int r_mutex_timedlock(uint32_t p, uint32_t ts) { struct { uint32_t ret, p, ts; } f = {0, p, ts}; return imp_mutex_timedlock((uint32_t)(uintptr_t)&f); }
static int r_condattr_init(uint32_t a) { struct { uint32_t ret, a; } f = {0, a}; return imp_condattr_init((uint32_t)(uintptr_t)&f); }
static int r_condattr_destroy(uint32_t a) { struct { uint32_t ret, a; } f = {0, a}; return imp_condattr_destroy((uint32_t)(uintptr_t)&f); }
static int r_condattr_setclock(uint32_t a, uint32_t c) { struct { uint32_t ret, a, c; } f = {0, a, c}; return imp_condattr_setclock((uint32_t)(uintptr_t)&f); }
static int r_condattr_getclock(uint32_t a, uint32_t out) { struct { uint32_t ret, a, out; } f = {0, a, out}; return imp_condattr_getclock((uint32_t)(uintptr_t)&f); }
static int r_attr_init(uint32_t a) { struct { uint32_t ret, a; } f = {0, a}; return imp_attr_init((uint32_t)(uintptr_t)&f); }
static int r_attr_destroy(uint32_t a) { struct { uint32_t ret, a; } f = {0, a}; return imp_attr_destroy((uint32_t)(uintptr_t)&f); }
static int r_attr_setstacksize(uint32_t a, uint32_t sz) { struct { uint32_t ret, a, sz; } f = {0, a, sz}; return imp_attr_setstacksize((uint32_t)(uintptr_t)&f); }
static int r_attr_getstacksize(uint32_t a, uint32_t out) { struct { uint32_t ret, a, out; } f = {0, a, out}; return imp_attr_getstacksize((uint32_t)(uintptr_t)&f); }
static int r_attr_setdetachstate(uint32_t a, uint32_t st) { struct { uint32_t ret, a, st; } f = {0, a, st}; return imp_attr_setdetachstate((uint32_t)(uintptr_t)&f); }
static int r_attr_getdetachstate(uint32_t a, uint32_t out) { struct { uint32_t ret, a, out; } f = {0, a, out}; return imp_attr_getdetachstate((uint32_t)(uintptr_t)&f); }
static int r_attr_setguardsize(uint32_t a, uint32_t sz) { struct { uint32_t ret, a, sz; } f = {0, a, sz}; return imp_attr_setguardsize((uint32_t)(uintptr_t)&f); }
static int r_attr_getguardsize(uint32_t a, uint32_t out) { struct { uint32_t ret, a, out; } f = {0, a, out}; return imp_attr_getguardsize((uint32_t)(uintptr_t)&f); }
static int r_timedjoin_np(uint32_t tid, uint32_t out, uint32_t ts) { struct { uint32_t ret, tid, out, ts; } f = {0, tid, out, ts}; return imp_timedjoin_np((uint32_t)(uintptr_t)&f); }
static int r_tryjoin_np(uint32_t tid, uint32_t out) { struct { uint32_t ret, tid, out; } f = {0, tid, out}; return imp_tryjoin_np((uint32_t)(uintptr_t)&f); }
static int r_sem_timedwait(uint32_t s, uint32_t ts) { struct { uint32_t ret, s, ts; } f = {0, s, ts}; return imp_sem_timedwait((uint32_t)(uintptr_t)&f); }
static int r_clock_gettime(uint32_t c, uint32_t ts) { struct { uint32_t ret, c, ts; } f = {0, c, ts}; return imp_clock_gettime((uint32_t)(uintptr_t)&f); }
static int r_gettimeofday(uint32_t tv, uint32_t tz) { struct { uint32_t ret, tv, tz; } f = {0, tv, tz}; return imp_gettimeofday((uint32_t)(uintptr_t)&f); }
static int r_time(uint32_t out) { struct { uint32_t ret, out; } f = {0, out}; return imp_time((uint32_t)(uintptr_t)&f); }
static int r_nanosleep(uint32_t req, uint32_t rem) { struct { uint32_t ret, req, rem; } f = {0, req, rem}; return imp_nanosleep((uint32_t)(uintptr_t)&f); }
static int r_usleep(uint32_t usec) { struct { uint32_t ret, usec; } f = {0, usec}; return imp_usleep((uint32_t)(uintptr_t)&f); }
static int r_sleep(uint32_t sec) { struct { uint32_t ret, sec; } f = {0, sec}; return imp_sleep((uint32_t)(uintptr_t)&f); }
static int r_alarm(uint32_t sec) { struct { uint32_t ret, sec; } f = {0, sec}; return imp_alarm((uint32_t)(uintptr_t)&f); }
static int r_sched_yield(void) { struct { uint32_t ret; } f = {0}; return imp_sched_yield((uint32_t)(uintptr_t)&f); }
static int r_sched_priority_min(uint32_t policy) { struct { uint32_t ret, policy; } f = {0, policy}; return imp_sched_priority_min((uint32_t)(uintptr_t)&f); }
static int r_sched_priority_max(uint32_t policy) { struct { uint32_t ret, policy; } f = {0, policy}; return imp_sched_priority_max((uint32_t)(uintptr_t)&f); }
static int r_pthread_yield(void) { struct { uint32_t ret; } f = {0}; return imp_pthread_yield((uint32_t)(uintptr_t)&f); }
static int r_pthread_getschedparam(uint32_t tid, uint32_t pol, uint32_t par) { struct { uint32_t ret, tid, pol, par; } f = {0, tid, pol, par}; return imp_pthread_getschedparam((uint32_t)(uintptr_t)&f); }
static int r_pthread_setschedparam(uint32_t tid, uint32_t pol, uint32_t par) { struct { uint32_t ret, tid, pol, par; } f = {0, tid, pol, par}; return imp_pthread_setschedparam((uint32_t)(uintptr_t)&f); }
static int r_pthread_setaffinity_np(uint32_t tid, uint32_t sz, uint32_t mask) { struct { uint32_t ret, tid, sz, mask; } f = {0, tid, sz, mask}; return imp_pthread_setaffinity_np((uint32_t)(uintptr_t)&f); }
static int r_pthread_setname_np(uint32_t tid, uint32_t name) { struct { uint32_t ret, tid, name; } f = {0, tid, name}; return imp_pthread_setname_np((uint32_t)(uintptr_t)&f); }
static int r_pthread_kill(uint32_t tid, uint32_t sig) { struct { uint32_t ret, tid, sig; } f = {0, tid, sig}; return imp_pthread_kill((uint32_t)(uintptr_t)&f); }
static int r_pthread_cancel(uint32_t tid) { struct { uint32_t ret, tid; } f = {0, tid}; return imp_pthread_cancel((uint32_t)(uintptr_t)&f); }
static int r_syscall(uint32_t nr, uint32_t a1, uint32_t a2, uint32_t a3, uint32_t a4, uint32_t a5, uint32_t a6) { struct { uint32_t ret, nr, a1, a2, a3, a4, a5, a6; } f = {0, nr, a1, a2, a3, a4, a5, a6}; return imp_syscall((uint32_t)(uintptr_t)&f); }
static uint32_t r_errno_location(void) { struct { uint32_t ret; } f = {0}; return (uint32_t)imp_errno_location((uint32_t)(uintptr_t)&f); }
static int r_pthread_key_create_underscore(uint32_t keyp, uint32_t dtor) { struct { uint32_t ret, keyp, dtor; } f = {0, keyp, dtor}; return imp_pthread_key_create_underscore((uint32_t)(uintptr_t)&f); }
static int r_current_stack_size(void) { struct { uint32_t ret; } f = {0}; return imp_current_stack_size((uint32_t)(uintptr_t)&f); }
static int r_current_stack_base(void) { struct { uint32_t ret; } f = {0}; return imp_current_stack_base((uint32_t)(uintptr_t)&f); }
static int r_sigemptyset(uint32_t set) { struct { uint32_t ret, set; } f = {0, set}; return imp_sigemptyset((uint32_t)(uintptr_t)&f); }
static int r_sigaddset(uint32_t set, uint32_t sig) { struct { uint32_t ret, set, sig; } f = {0, set, sig}; return imp_sigaddset((uint32_t)(uintptr_t)&f); }
static int r_sigprocmask(uint32_t how, uint32_t set, uint32_t old) { struct { uint32_t ret, how, set, old; } f = {0, how, set, old}; return imp_sigprocmask((uint32_t)(uintptr_t)&f); }
static int r_sigaction(uint32_t sig, uint32_t act, uint32_t old) { struct { uint32_t ret, sig, act, old; } f = {0, sig, act, old}; return imp_sigaction((uint32_t)(uintptr_t)&f); }
static int r_signal(uint32_t sig, uint32_t handler) { struct { uint32_t ret, sig, handler; } f = {0, sig, handler}; return imp_signal((uint32_t)(uintptr_t)&f); }
static int r_sigsetjmp(uint32_t env, uint32_t mask) { struct { uint32_t ret, env, mask; } f = {0, env, mask}; return imp_sigsetjmp((uint32_t)(uintptr_t)&f); }
static int r_siglongjmp(uint32_t env, uint32_t val) { struct { uint32_t ret, env, val; } f = {0, env, val}; return imp_siglongjmp((uint32_t)(uintptr_t)&f); }
static int r_clock(void) { struct { uint32_t ret; } f = {0}; return imp_clock((uint32_t)(uintptr_t)&f); }
static int r_semget(uint32_t key, uint32_t nsems, uint32_t flg) { struct { uint32_t ret, key, nsems, flg; } f = {0, key, nsems, flg}; return imp_semget((uint32_t)(uintptr_t)&f); }
static int r_semctl(uint32_t id, uint32_t num, uint32_t cmd, uint32_t arg) { struct { uint32_t ret, id, num, cmd, arg; } f = {0, id, num, cmd, arg}; return imp_semctl((uint32_t)(uintptr_t)&f); }
static int r_semop(uint32_t id, uint32_t sops, uint32_t nops) { struct { uint32_t ret, id, sops, nops; } f = {0, id, sops, nops}; return imp_semop((uint32_t)(uintptr_t)&f); }
static int r_wait(uint32_t status) { struct { uint32_t ret, status; } f = {0, status}; return imp_wait((uint32_t)(uintptr_t)&f); }
static int r_waitpid(uint32_t pid, uint32_t status, uint32_t opts) { struct { uint32_t ret, pid, status, opts; } f = {0, pid, status, opts}; return imp_waitpid((uint32_t)(uintptr_t)&f); }
static int r_kill(uint32_t pid, uint32_t sig) { struct { uint32_t ret, pid, sig; } f = {0, pid, sig}; return imp_kill((uint32_t)(uintptr_t)&f); }
static int r_raise(uint32_t sig) { struct { uint32_t ret, sig; } f = {0, sig}; return imp_raise((uint32_t)(uintptr_t)&f); }
static int r_mutex_destroy(uint32_t p) { struct { uint32_t ret, p; } f = {0, p}; return imp_mutex_destroy((uint32_t)(uintptr_t)&f); }
static int r_mutex_lock(uint32_t p) { struct { uint32_t ret, p; } f = {0, p}; return imp_mutex_lock((uint32_t)(uintptr_t)&f); }
static int r_mutex_trylock(uint32_t p) { struct { uint32_t ret, p; } f = {0, p}; return imp_mutex_trylock((uint32_t)(uintptr_t)&f); }
static int r_mutex_unlock(uint32_t p) { struct { uint32_t ret, p; } f = {0, p}; return imp_mutex_unlock((uint32_t)(uintptr_t)&f); }
static int r_cond_init(uint32_t p) { struct { uint32_t ret, p; } f = {0, p}; return imp_cond_init((uint32_t)(uintptr_t)&f); }
static int r_cond_init_attr(uint32_t p, uint32_t a) { struct { uint32_t ret, p, a; } f = {0, p, a}; return imp_cond_init((uint32_t)(uintptr_t)&f); }
static int r_cond_destroy(uint32_t p) { struct { uint32_t ret, p; } f = {0, p}; return imp_cond_destroy((uint32_t)(uintptr_t)&f); }
static int r_cond_wait(uint32_t c, uint32_t m) { struct { uint32_t ret, c, m; } f = {0, c, m}; return imp_cond_wait((uint32_t)(uintptr_t)&f); }
static int r_cond_timedwait(uint32_t c, uint32_t m, uint32_t ts) {
  struct { uint32_t ret, c, m, ts; } f = {0, c, m, ts};
  return imp_cond_timedwait((uint32_t)(uintptr_t)&f);
}
static int r_cond_signal(uint32_t c) { struct { uint32_t ret, c; } f = {0, c}; return imp_cond_signal((uint32_t)(uintptr_t)&f); }
static int r_cond_broadcast(uint32_t c) { struct { uint32_t ret, c; } f = {0, c}; return imp_cond_broadcast((uint32_t)(uintptr_t)&f); }
static int r_rwlock_init(uint32_t p) { struct { uint32_t ret, p; } f = {0, p}; return imp_rwlock_init((uint32_t)(uintptr_t)&f); }
static int r_rwlock_destroy(uint32_t p) { struct { uint32_t ret, p; } f = {0, p}; return imp_rwlock_destroy((uint32_t)(uintptr_t)&f); }
static int r_rwlock_rdlock(uint32_t p) { struct { uint32_t ret, p; } f = {0, p}; return imp_rwlock_rdlock((uint32_t)(uintptr_t)&f); }
static int r_rwlock_tryrdlock(uint32_t p) { struct { uint32_t ret, p; } f = {0, p}; return imp_rwlock_tryrdlock((uint32_t)(uintptr_t)&f); }
static int r_rwlock_wrlock(uint32_t p) { struct { uint32_t ret, p; } f = {0, p}; return imp_rwlock_wrlock((uint32_t)(uintptr_t)&f); }
static int r_rwlock_trywrlock(uint32_t p) { struct { uint32_t ret, p; } f = {0, p}; return imp_rwlock_trywrlock((uint32_t)(uintptr_t)&f); }
static int r_rwlock_unlock(uint32_t p) { struct { uint32_t ret, p; } f = {0, p}; return imp_rwlock_unlock((uint32_t)(uintptr_t)&f); }
static int r_sem_init(uint32_t s, uint32_t pshared, uint32_t val) {
  struct { uint32_t ret, s, pshared, val; } f = {0, s, pshared, val};
  return imp_sem_init((uint32_t)(uintptr_t)&f);
}
static int r_sem_destroy(uint32_t s) { struct { uint32_t ret, s; } f = {0, s}; return imp_sem_destroy((uint32_t)(uintptr_t)&f); }
static int r_sem_wait(uint32_t s) { struct { uint32_t ret, s; } f = {0, s}; return imp_sem_wait((uint32_t)(uintptr_t)&f); }
static int r_sem_trywait(uint32_t s) { struct { uint32_t ret, s; } f = {0, s}; return imp_sem_trywait((uint32_t)(uintptr_t)&f); }
static int r_sem_post(uint32_t s) { struct { uint32_t ret, s; } f = {0, s}; return imp_sem_post((uint32_t)(uintptr_t)&f); }
static int r_pthread_once(uint32_t p, uint32_t init) {
  struct { uint32_t ret, p, init; } f = {0, p, init};
  return imp_pthread_once((uint32_t)(uintptr_t)&f);
}
static int r_key_create(uint32_t keyp, uint32_t dtor) {
  struct { uint32_t ret, keyp, dtor; } f = {0, keyp, dtor};
  return imp_key_create((uint32_t)(uintptr_t)&f);
}
static int r_key_delete(uint32_t key) { struct { uint32_t ret, key; } f = {0, key}; return imp_key_delete((uint32_t)(uintptr_t)&f); }
static int r_key_getspecific(uint32_t key) { struct { uint32_t ret, key; } f = {0, key}; return imp_key_getspecific((uint32_t)(uintptr_t)&f); }
static int r_key_setspecific(uint32_t key, uint32_t value) {
  struct { uint32_t ret, key, value; } f = {0, key, value};
  return imp_key_setspecific((uint32_t)(uintptr_t)&f);
}

/* ---- shared test context ---- */

typedef struct P2wTestArg {
  uint32_t ctx;
  uint32_t index;
  uint32_t iters;
} P2wTestArg;

typedef struct P2wTestCtx {
  uint32_t barrier_arrived;
  uint32_t barrier_gen;
  uint32_t sleep_word;
  uint32_t counter;
  uint32_t errors;
  uint32_t shared_a;
  uint32_t shared_b;
  uint32_t mtx_obj[4] __attribute__((aligned(16)));
  uint32_t cond_obj[4] __attribute__((aligned(16)));
  uint32_t rw_obj[8] __attribute__((aligned(16)));
  uint32_t sem_obj[4] __attribute__((aligned(16)));
  uint32_t once_obj[4] __attribute__((aligned(16)));
  uint32_t cond_phase;
  uint32_t cond_value;
  uint32_t cond_woken;
  uint32_t cond_timed_ret;
  uint32_t once_init_count;
  uint32_t once_post_count;
  uint32_t futex_word;
  uint32_t futex_ready;
  uint32_t futex_done;
  uint32_t futex_wait_ret;
  uint64_t futex64 __attribute__((aligned(8)));
  uint32_t key_id;
  uint32_t key_plain_id;
  uint32_t key_dtor_count;
  uint32_t key_errors;
  uint32_t detach_ready;
  uint32_t detach_finish;
  uint32_t detach_release;
  uint32_t detach_tids[32];
  uint32_t exit_retval;
  uint32_t tls_errors;
  uint32_t tls_tpoff0;
  uint32_t tls_tpoff1;
  uint32_t tls_tp[32];
  uint32_t tls_canary[32];
  uint32_t tls_ready;
  uint8_t unaligned_buf[64] __attribute__((aligned(8)));
  uint32_t sem_produced;
  uint32_t sem_consumed;
  uint32_t sleep_ms_helper;
  uint32_t probe_stack_size;
  uint32_t probe_stack_base;
  uint32_t probe_done;
  uint32_t sync_ready;
  uint32_t sync_done;
  uint32_t sync_misc[8];
  uint32_t sigset_buf[32];
  P2wTestArg args[32];
} P2wTestCtx;

#define ENTRY_CREATE_JOIN 1u
#define ENTRY_MUTEX 2u
#define ENTRY_COND 3u
#define ENTRY_RW_READER 4u
#define ENTRY_RW_WRITER 5u
#define ENTRY_SEM 6u
#define ENTRY_ONCE 7u
#define ENTRY_FUTEX 8u
#define ENTRY_TLS 9u
#define ENTRY_KEY 10u
#define ENTRY_EXIT 11u
#define ENTRY_DETACH 12u
#define ENTRY_ONCE_INIT 13u
#define ENTRY_KEY_DTOR 14u
#define ENTRY_RECURSIVE 15u
#define ENTRY_UNALIGNED 16u
#define ENTRY_STACK_PROBE 17u
#define ENTRY_HOLD_MUTEX 18u
#define ENTRY_SLEEPY 19u

#define ERR_INITIAL_TDATA 1u
#define ERR_INITIAL_TBSS 2u
#define ERR_TCB 3u
#define ERR_TPOFF 4u
#define ERR_ISOLATION 5u
#define ERR_GETSPECIFIC 6u
#define ERR_SETSPECIFIC 7u

static inline uint32_t aload(uint32_t *p) { return __atomic_load_n(p, __ATOMIC_ACQUIRE); }
static inline void astore(uint32_t *p, uint32_t v) { __atomic_store_n(p, v, __ATOMIC_RELEASE); }
static inline uint32_t aadd(uint32_t *p, uint32_t v) { return __atomic_fetch_add(p, v, __ATOMIC_ACQ_REL); }

static void sleep_us(P2wTestCtx *c, uint32_t us) {
  r_futex_wait32((uint32_t)(uintptr_t)&c->sleep_word, 0, (int64_t)us * 1000LL);
}

static uint64_t now_ms(void) {
  int sec = r_clock_sec();
  int nsec = r_clock_nsec();
  return (uint64_t)(uint32_t)sec * 1000ull + (uint64_t)(uint32_t)nsec / 1000000ull;
}

static int wait_count_ge(P2wTestCtx *c, volatile uint32_t *p, uint32_t target, uint32_t timeout_ms) {
  uint64_t started = now_ms();
  while (__atomic_load_n(p, __ATOMIC_ACQUIRE) < target) {
    if (now_ms() - started >= (uint64_t)timeout_ms) return 0;
    sleep_us(c, 1000u);
  }
  return 1;
}

static int wait_count_eq(P2wTestCtx *c, volatile uint32_t *p, uint32_t target, uint32_t timeout_ms) {
  uint64_t started = now_ms();
  while (__atomic_load_n(p, __ATOMIC_ACQUIRE) != target) {
    if (now_ms() - started >= (uint64_t)timeout_ms) return 0;
    sleep_us(c, 1000u);
  }
  return 1;
}

static void zero_ctx(P2wTestCtx *c) {
  uint32_t *words = (uint32_t *)(uintptr_t)c;
  uint32_t count = (uint32_t)(sizeof(P2wTestCtx) / sizeof(uint32_t));
  for (uint32_t i = 0; i < count; ++i) words[i] = 0u;
}

static void barrier(P2wTestCtx *c, uint32_t count) {
  uint32_t gen = aload(&c->barrier_gen);
  uint32_t arrived = aadd(&c->barrier_arrived, 1u) + 1u;
  if (arrived == count) {
    astore(&c->barrier_arrived, 0u);
    aadd(&c->barrier_gen, 1u);
    r_futex_wake((uint32_t)(uintptr_t)&c->barrier_gen, 0x7fffffffu);
  } else {
    while (aload(&c->barrier_gen) == gen) {
      r_futex_wait32((uint32_t)(uintptr_t)&c->barrier_gen, gen, -1LL);
    }
  }
}

static uint64_t ld_bytes_u32(uint32_t addr, uint32_t width) {
  uint64_t v = 0u;
  for (uint32_t i = 0u; i < width; ++i) v |= ((uint64_t)*(const volatile uint8_t *)(uintptr_t)(addr + i)) << (8u * i);
  return v;
}

static void put_bytes_u32(uint32_t addr, uint32_t width, uint64_t v) {
  for (uint32_t i = 0u; i < width; ++i) {
    *(volatile uint8_t *)(uintptr_t)(addr + i) = (uint8_t)(v >> (8u * i));
  }
}

static uint32_t tls_ptr(uint32_t module_id, uint32_t offset) {
  struct { uint32_t module_id; uint32_t offset; } ti;
  ti.module_id = module_id;
  ti.offset = offset;
  return r_tls_get_addr((uint32_t)(uintptr_t)&ti);
}

static uint32_t tls_load(uint32_t module_id, uint32_t offset) {
  uint32_t addr = tls_ptr(module_id, offset);
  return *(volatile uint32_t *)(uintptr_t)addr;
}

static void tls_store(uint32_t module_id, uint32_t offset, uint32_t value) {
  uint32_t addr = tls_ptr(module_id, offset);
  *(volatile uint32_t *)(uintptr_t)addr = value;
}

/* ---- worker entry functions ---- */

static int entry_create_join(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  for (uint32_t i = 0; i < a->iters; ++i) {
    aadd(&c->counter, 1u);
  }
  return 100 + (int)a->index;
}

static int entry_mutex(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  for (uint32_t i = 0; i < a->iters; ++i) {
    if (r_mutex_lock((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 1;
    c->counter = c->counter + 1u;
    if (r_mutex_unlock((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 2;
  }
  return 0;
}

static int entry_recursive(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  uint32_t m = (uint32_t)(uintptr_t)c->mtx_obj;
  for (uint32_t i = 0; i < a->iters; ++i) {
    if (r_mutex_lock(m) != 0) return 1;
    if (r_mutex_lock(m) != 0) return 2;
    if (r_mutex_trylock(m) != 0) return 3;
    uint32_t v = aload(&c->counter);
    astore(&c->counter, v + 1u);
    if (r_mutex_unlock(m) != 0) return 4;
    if (r_mutex_unlock(m) != 0) return 5;
    if (r_mutex_unlock(m) != 0) return 6;
  }
  return 0;
}

static int entry_cond(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  if (r_mutex_lock((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 1;
  if (a->index == 1u || a->index == 2u) {
    struct { uint32_t sec; uint32_t nsec; } ts;
    int sec = r_clock_sec();
    int nsec = r_clock_nsec();
    uint32_t add_ns = a->index == 1u ? 30u * 1000000u : 500u * 1000000u;
    uint64_t total = (uint64_t)(uint32_t)nsec + (uint64_t)add_ns;
    if (total >= 1000000000ull) {
      sec += 1;
      total -= 1000000000ull;
    }
    ts.sec = (uint32_t)sec;
    ts.nsec = (uint32_t)total;
    int rc = r_cond_timedwait((uint32_t)(uintptr_t)c->cond_obj,
                              (uint32_t)(uintptr_t)c->mtx_obj,
                              (uint32_t)(uintptr_t)&ts);
    if (a->index == 1u) {
      astore(&c->cond_timed_ret, (uint32_t)rc);
      r_mutex_unlock((uint32_t)(uintptr_t)c->mtx_obj);
      return rc == 110 ? 0 : 10;
    }
    if (rc != 0) {
      r_mutex_unlock((uint32_t)(uintptr_t)c->mtx_obj);
      return 11;
    }
    aadd(&c->cond_woken, 1u);
    r_mutex_unlock((uint32_t)(uintptr_t)c->mtx_obj);
    return 0;
  }
  while (aload(&c->cond_phase) == 0u) {
    int rc = r_cond_wait((uint32_t)(uintptr_t)c->cond_obj, (uint32_t)(uintptr_t)c->mtx_obj);
    if (rc != 0) {
      r_mutex_unlock((uint32_t)(uintptr_t)c->mtx_obj);
      return 2;
    }
  }
  if (aload(&c->cond_value) != 42u) {
    r_mutex_unlock((uint32_t)(uintptr_t)c->mtx_obj);
    return 3;
  }
  aadd(&c->cond_woken, 1u);
  r_mutex_unlock((uint32_t)(uintptr_t)c->mtx_obj);
  return 0;
}

static int entry_rw_reader(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  for (uint32_t i = 0; i < a->iters; ++i) {
    if (r_rwlock_rdlock((uint32_t)(uintptr_t)c->rw_obj) != 0) return 1;
    uint32_t av = aload(&c->shared_a);
    uint32_t bv = aload(&c->shared_b);
    if (av != bv) aadd(&c->errors, 1u);
    if (r_rwlock_unlock((uint32_t)(uintptr_t)c->rw_obj) != 0) return 2;
  }
  return 0;
}

static int entry_rw_writer(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  for (uint32_t i = 0; i < a->iters; ++i) {
    if (r_rwlock_wrlock((uint32_t)(uintptr_t)c->rw_obj) != 0) return 1;
    uint32_t v = aload(&c->shared_a) + 1u;
    astore(&c->shared_a, v);
    astore(&c->shared_b, v);
    if (r_rwlock_unlock((uint32_t)(uintptr_t)c->rw_obj) != 0) return 2;
  }
  return 0;
}

static int entry_sem(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  for (uint32_t i = 0; i < a->iters; ++i) {
    if (a->index == 0u) {
      aadd(&c->sem_produced, 1u);
      if (r_sem_post((uint32_t)(uintptr_t)c->sem_obj) != 0) return 1;
    } else {
      if (r_sem_wait((uint32_t)(uintptr_t)c->sem_obj) != 0) return 2;
      aadd(&c->sem_consumed, 1u);
    }
  }
  return 0;
}

static int entry_once(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  int rc = r_pthread_once((uint32_t)(uintptr_t)c->once_obj, ENTRY_ONCE_INIT);
  if (rc != 0) return 1;
  aadd(&c->once_post_count, 1u);
  return 0;
}

static int entry_futex(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  aadd(&c->futex_ready, 1u);
  int r = 1;
  while (aload(&c->futex_word) == 0u) {
    r = r_futex_wait32((uint32_t)(uintptr_t)&c->futex_word, 0u, -1LL);
    if (aload(&c->futex_word) != 0u) break;
  }
  astore(&c->futex_wait_ret, (uint32_t)r);
  aadd(&c->futex_done, 1u);
  return 0;
}

static int entry_tls(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  uint32_t idx = a->index;
  uint32_t tp = r_current_tls_tp();
  uint32_t self = (uint32_t)r_pthread_self();
  uint32_t cur = (uint32_t)r_current_tid();
  if (tp == 0u || self != cur || self == 1u) return ERR_TCB;
  if (*(volatile uint32_t *)(uintptr_t)tp != tp) return ERR_TCB;
  if (*(volatile uint32_t *)(uintptr_t)(tp + 4u) != self) return ERR_TCB;
  if (*(volatile uint32_t *)(uintptr_t)(tp + 8u) != 0u) return ERR_TCB;
  uint32_t canary = *(volatile uint32_t *)(uintptr_t)(tp + 0x14u);
  if (canary == 0u) return ERR_TCB;
  int32_t tpoff0 = r_tls_tpoff(0u);
  int32_t tpoff1 = r_tls_tpoff(1u);
  if (tpoff0 >= 0 || tpoff1 >= 0) return ERR_TPOFF;
  if ((uint32_t)tpoff0 != c->tls_tpoff0 || (uint32_t)tpoff1 != c->tls_tpoff1) {
    return ERR_TPOFF;
  }
  if (tls_ptr(0u, 0u) != tp + (uint32_t)tpoff0) return ERR_TPOFF;
  if (tls_ptr(1u, 0u) != tp + (uint32_t)tpoff1) return ERR_TPOFF;
  if (tls_load(0u, 0u) != 0x11111111u || tls_load(0u, 4u) != 0x22222222u) {
    return ERR_INITIAL_TDATA;
  }
  if (tls_load(1u, 0u) != 0x33333333u) return ERR_INITIAL_TDATA;
  if (tls_load(0u, 8u) != 0u || tls_load(0u, 12u) != 0u || tls_load(1u, 4u) != 0u) {
    return ERR_INITIAL_TBSS;
  }
  astore(&c->tls_tp[idx & 31u], tp);
  astore(&c->tls_canary[idx & 31u], canary);
  barrier(c, (uint32_t)(a->iters & 0xffffu));
  uint32_t pattern = 0x51000000u + idx;
  tls_store(0u, 0u, pattern);
  tls_store(0u, 4u, pattern ^ 0x1111u);
  tls_store(0u, 8u, pattern ^ 0x2222u);
  tls_store(0u, 12u, pattern ^ 0x3333u);
  tls_store(1u, 0u, pattern ^ 0x4444u);
  tls_store(1u, 4u, pattern ^ 0x5555u);
  barrier(c, (uint32_t)(a->iters & 0xffffu));
  if (tls_load(0u, 0u) != pattern) return ERR_ISOLATION;
  if (tls_load(0u, 4u) != (pattern ^ 0x1111u)) return ERR_ISOLATION;
  if (tls_load(0u, 8u) != (pattern ^ 0x2222u)) return ERR_ISOLATION;
  if (tls_load(0u, 12u) != (pattern ^ 0x3333u)) return ERR_ISOLATION;
  if (tls_load(1u, 0u) != (pattern ^ 0x4444u)) return ERR_ISOLATION;
  if (tls_load(1u, 4u) != (pattern ^ 0x5555u)) return ERR_ISOLATION;
  return 0;
}

static int entry_key(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  uint32_t idx = a->index;
  if ((uint32_t)r_key_getspecific(c->key_id) != 0u) return ERR_GETSPECIFIC;
  if ((uint32_t)r_key_getspecific(c->key_plain_id) != 0u) return ERR_GETSPECIFIC;
  if (r_key_setspecific(c->key_id, (uint32_t)(uintptr_t)c) != 0) return ERR_SETSPECIFIC;
  uint32_t unique = 0x5a000000u + idx;
  if (r_key_setspecific(c->key_plain_id, unique) != 0) return ERR_SETSPECIFIC;
  barrier(c, (uint32_t)(a->iters & 0xffffu));
  if ((uint32_t)r_key_getspecific(c->key_id) != (uint32_t)(uintptr_t)c) return ERR_GETSPECIFIC;
  if ((uint32_t)r_key_getspecific(c->key_plain_id) != unique) return ERR_GETSPECIFIC;
  return 0;
}

static int entry_exit(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  r_key_setspecific(c->key_id, (uint32_t)(uintptr_t)c);
  aadd(&c->counter, 1u);
  r_pthread_exit(c->exit_retval);
}

static int entry_detach(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  uint32_t tid = (uint32_t)r_pthread_self();
  if (r_pthread_detach(tid) != 0) return 1;
  astore(&c->detach_tids[a->index & 31u], tid);
  aadd(&c->detach_ready, 1u);
  while (aload(&c->detach_release) == 0u) {
    r_futex_wait32((uint32_t)(uintptr_t)&c->detach_release, 0u, -1LL);
  }
  aadd(&c->detach_finish, 1u);
  return 7;
}

static int entry_unaligned(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  uint32_t base = (uint32_t)(uintptr_t)c->unaligned_buf;
  for (uint32_t i = 0u; i < a->iters; ++i) {
    (void)imp_unaligned_rmw(1u, 4u, base + 17u, 1u, 0u, 0u, 0u);
    (void)imp_unaligned_rmw(1u, 8u, base + 25u, 1u, 0u, 0u, 0u);
    for (;;) {
      uint64_t old = (uint64_t)imp_unaligned_rmw(8u, 8u, base + 41u, 0u, 0u, 0u, 0u);
      uint64_t next = old + 1u;
      uint64_t got = (uint64_t)imp_unaligned_rmw(7u, 8u, base + 41u, (uint32_t)next,
                                                  (uint32_t)(next >> 32), (uint32_t)old,
                                                  (uint32_t)(old >> 32));
      if (got == old) break;
    }
  }
  return 0;
}

static int entry_stack_probe(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  astore(&c->probe_stack_size, (uint32_t)r_current_stack_size());
  astore(&c->probe_stack_base, (uint32_t)r_current_stack_base());
  aadd(&c->probe_done, 1u);
  return 0;
}

static int entry_hold_mutex(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  if (r_mutex_lock((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 1;
  aadd(&c->sync_ready, 1u);
  for (uint32_t i = 0; i < 50u; ++i) sleep_us(c, 1000u);
  if (r_mutex_unlock((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 2;
  aadd(&c->sync_done, 1u);
  return 0;
}

static int entry_sleepy(void *raw) {
  P2wTestArg *a = (P2wTestArg *)(uintptr_t)raw;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)a->ctx;
  for (uint32_t i = 0; i < 30u; ++i) sleep_us(c, 1000u);
  aadd(&c->sync_done, 1u);
  return 55;
}

/* Shared test-module word (linear memory is shared across all instances). */
static uint32_t g_once_ctx;

static void once_init_entry(void *raw) {
  uint32_t ctx_addr = raw != (void *)0 ? (uint32_t)(uintptr_t)raw : g_once_ctx;
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  volatile uint32_t spin = 0u;
  for (uint32_t i = 0; i < 20000u; ++i) spin += i;
  aadd(&c->once_init_count, 1u);
}

static void key_destructor_entry(void *raw) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)raw;
  aadd(&c->key_dtor_count, 1u);
}

__attribute__((export_name("p2w_invoke"))) int p2w_invoke(uint32_t addr, uint32_t arg) {
  switch (addr) {
    case ENTRY_CREATE_JOIN: return entry_create_join((void *)(uintptr_t)arg);
    case ENTRY_MUTEX: return entry_mutex((void *)(uintptr_t)arg);
    case ENTRY_COND: return entry_cond((void *)(uintptr_t)arg);
    case ENTRY_RW_READER: return entry_rw_reader((void *)(uintptr_t)arg);
    case ENTRY_RW_WRITER: return entry_rw_writer((void *)(uintptr_t)arg);
    case ENTRY_SEM: return entry_sem((void *)(uintptr_t)arg);
    case ENTRY_ONCE: return entry_once((void *)(uintptr_t)arg);
    case ENTRY_FUTEX: return entry_futex((void *)(uintptr_t)arg);
    case ENTRY_TLS: return entry_tls((void *)(uintptr_t)arg);
    case ENTRY_KEY: return entry_key((void *)(uintptr_t)arg);
    case ENTRY_EXIT: return entry_exit((void *)(uintptr_t)arg);
    case ENTRY_DETACH: return entry_detach((void *)(uintptr_t)arg);
    case ENTRY_ONCE_INIT: once_init_entry((void *)(uintptr_t)arg); return 0;
    case ENTRY_KEY_DTOR: key_destructor_entry((void *)(uintptr_t)arg); return 0;
    case ENTRY_RECURSIVE: return entry_recursive((void *)(uintptr_t)arg);
    case ENTRY_UNALIGNED: return entry_unaligned((void *)(uintptr_t)arg);
    case ENTRY_STACK_PROBE: return entry_stack_probe((void *)(uintptr_t)arg);
    case ENTRY_HOLD_MUTEX: return entry_hold_mutex((void *)(uintptr_t)arg);
    case ENTRY_SLEEPY: return entry_sleepy((void *)(uintptr_t)arg);
    default: return -99;
  }
}

/* ---- test drivers (called from main thread) ---- */

static void prepare_args(P2wTestCtx *c, uint32_t n, uint32_t iters) {
  for (uint32_t i = 0; i < n; ++i) {
    c->args[i].ctx = (uint32_t)(uintptr_t)c;
    c->args[i].index = i;
    c->args[i].iters = iters;
  }
}

__attribute__((export_name("p2w_reset_ctx"))) void p2w_reset_ctx(uint32_t ctx_addr) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  zero_ctx(c);
}

__attribute__((export_name("p2w_test_create_join"))) int p2w_test_create_join(
    uint32_t ctx_addr, uint32_t nthreads, uint32_t iters) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  zero_ctx(c);
  if (nthreads < 2u || nthreads > 31u) return 1000;
  prepare_args(c, nthreads, iters);
  uint32_t tids[32];
  for (uint32_t i = 0; i < nthreads; ++i) {
    int rc = r_pthread_create((uint32_t)(uintptr_t)&tids[i], 0u, ENTRY_CREATE_JOIN,
                              (uint32_t)(uintptr_t)&c->args[i]);
    if (rc != 0) return 2000 + (int)i * 100 + rc;
  }
  for (uint32_t i = 0; i < nthreads; ++i) {
    uint32_t retval = 0;
    int rc = r_pthread_join(tids[i], (uint32_t)(uintptr_t)&retval);
    if (rc != 0) return 3000 + (int)i * 100 + rc;
    if (retval != 100u + i) return 4000 + (int)i;
  }
  if (c->counter != nthreads * iters) return 5001;
  return 0;
}

__attribute__((export_name("p2w_test_mutex"))) int p2w_test_mutex(
    uint32_t ctx_addr, uint32_t nthreads, uint32_t iters) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  zero_ctx(c);
  if (nthreads < 2u || nthreads > 31u) return 1000;
  if (r_mutex_init((uint32_t)(uintptr_t)c->mtx_obj, 0u) != 0) return 1001;
  prepare_args(c, nthreads, iters);
  uint32_t tids[32];
  for (uint32_t i = 0; i < nthreads; ++i) {
    int rc = r_pthread_create((uint32_t)(uintptr_t)&tids[i], 0u, ENTRY_MUTEX,
                              (uint32_t)(uintptr_t)&c->args[i]);
    if (rc != 0) return 2000 + (int)i * 100 + rc;
  }
  for (uint32_t i = 0; i < nthreads; ++i) {
    uint32_t retval = 0;
    int rc = r_pthread_join(tids[i], (uint32_t)(uintptr_t)&retval);
    if (rc != 0) return 3000 + (int)i * 100 + rc;
    if (retval != 0u) return 4000 + (int)i * 100 + (int)retval;
  }
  if (c->counter != nthreads * iters) return 5001;
  if (r_mutex_lock((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 6001;
  int tl = r_mutex_trylock((uint32_t)(uintptr_t)c->mtx_obj);
  if (tl != 16) {
    if (tl == 0) r_mutex_unlock((uint32_t)(uintptr_t)c->mtx_obj);
    r_mutex_unlock((uint32_t)(uintptr_t)c->mtx_obj);
    return 6002;
  }
  if (r_mutex_unlock((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 6003;
  if (r_mutex_trylock((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 6004;
  if (r_mutex_unlock((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 6005;
  if (r_mutex_destroy((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 6006;
  return 0;
}

__attribute__((export_name("p2w_test_recursive_mutex"))) int p2w_test_recursive_mutex(
    uint32_t ctx_addr, uint32_t nthreads, uint32_t iters) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  zero_ctx(c);
  if (nthreads < 2u || nthreads > 31u) return 1000;
  uint32_t attr = 0u;
  if (r_mutexattr_init((uint32_t)(uintptr_t)&attr) != 0) return 1001;
  if (attr != 0u) return 1002;
  if (r_mutexattr_settype((uint32_t)(uintptr_t)&attr, 1u) != 0) return 1003;
  if (attr != 1u) return 1004;
  if (r_mutex_init((uint32_t)(uintptr_t)c->mtx_obj, (uint32_t)(uintptr_t)&attr) != 0) return 1005;
  if (r_mutexattr_destroy((uint32_t)(uintptr_t)&attr) != 0) return 1006;
  prepare_args(c, nthreads, iters);
  uint32_t tids[32];
  for (uint32_t i = 0; i < nthreads; ++i) {
    int rc = r_pthread_create((uint32_t)(uintptr_t)&tids[i], 0u, ENTRY_RECURSIVE,
                              (uint32_t)(uintptr_t)&c->args[i]);
    if (rc != 0) return 2000 + (int)i * 100 + rc;
  }
  for (uint32_t i = 0; i < nthreads; ++i) {
    uint32_t retval = 0;
    int rc = r_pthread_join(tids[i], (uint32_t)(uintptr_t)&retval);
    if (rc != 0) return 3000 + (int)i * 100 + rc;
    if (retval != 0u) return 4000 + (int)i * 100 + (int)retval;
  }
  if (c->counter != nthreads * iters) return 5001;
  uint32_t m = (uint32_t)(uintptr_t)c->mtx_obj;
  if (r_mutex_lock(m) != 0) return 6001;
  if (r_mutex_trylock(m) != 0) return 6002;
  if (r_mutex_lock(m) != 0) return 6003;
  if (r_mutex_unlock(m) != 0) return 6004;
  if (r_mutex_unlock(m) != 0) return 6005;
  if (r_mutex_unlock(m) != 0) return 6006;
  if (r_mutex_trylock(m) != 0) return 6007;
  if (r_mutex_unlock(m) != 0) return 6008;
  if (r_mutex_destroy(m) != 0) return 6009;
  return 0;
}

__attribute__((export_name("p2w_test_cond"))) int p2w_test_cond(
    uint32_t ctx_addr, uint32_t nwaiters) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  zero_ctx(c);
  if (nwaiters < 2u || nwaiters > 15u) return 1000;
  if (r_mutex_init((uint32_t)(uintptr_t)c->mtx_obj, 0u) != 0) return 1001;
  if (r_cond_init((uint32_t)(uintptr_t)c->cond_obj) != 0) return 1002;
  prepare_args(c, nwaiters, 0u);
  for (uint32_t i = 0; i < nwaiters; ++i) c->args[i].index = 0u;
  uint32_t tids[16];
  for (uint32_t i = 0; i < nwaiters; ++i) {
    int rc = r_pthread_create((uint32_t)(uintptr_t)&tids[i], 0u, ENTRY_COND,
                              (uint32_t)(uintptr_t)&c->args[i]);
    if (rc != 0) return 2000 + (int)i * 100 + rc;
  }
  if (!wait_count_eq(c, &c->cond_obj[1], nwaiters, 2000u)) {
    return 2100 + (int)aload(&c->cond_obj[1]);
  }
  sleep_us(c, 5000u);
  if (r_mutex_lock((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 2201;
  astore(&c->cond_phase, 1u);
  astore(&c->cond_value, 42u);
  if (r_cond_signal((uint32_t)(uintptr_t)c->cond_obj) != 0) return 2202;
  if (r_mutex_unlock((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 2203;
  if (!wait_count_ge(c, &c->cond_woken, 1u, 2000u)) return 2250;
  sleep_us(c, 5000u);
  if (aload(&c->cond_woken) != 1u) return 2300 + (int)aload(&c->cond_woken);
  if (r_mutex_lock((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 2401;
  if (r_cond_broadcast((uint32_t)(uintptr_t)c->cond_obj) != 0) return 2402;
  if (r_mutex_unlock((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 2403;
  for (uint32_t i = 0; i < nwaiters; ++i) {
    uint32_t retval = 0;
    int rc = r_pthread_join(tids[i], (uint32_t)(uintptr_t)&retval);
    if (rc != 0) return 2500 + (int)i * 100 + rc;
    if (retval != 0u) return 2600 + (int)i * 100 + (int)retval;
  }
  if (c->cond_woken != nwaiters) return 2701;

  /* timedwait timeout */
  c->cond_woken = 0u;
  c->cond_phase = 0u;
  c->cond_value = 0u;
  c->cond_timed_ret = 0u;
  c->cond_obj[0] = 0u;
  c->cond_obj[1] = 0u;
  c->args[0].ctx = (uint32_t)(uintptr_t)c;
  c->args[0].index = 1u;
  c->args[0].iters = 0u;
  uint32_t tid = 0;
  int rc = r_pthread_create((uint32_t)(uintptr_t)&tid, 0u, ENTRY_COND,
                            (uint32_t)(uintptr_t)&c->args[0]);
  if (rc != 0) return 2800 + rc;
  uint32_t retval = 0;
  rc = r_pthread_join(tid, (uint32_t)(uintptr_t)&retval);
  if (rc != 0 || retval != 0u) return 2900 + (rc != 0 ? rc : (int)retval);

  /* timedwait signal before deadline */
  c->cond_woken = 0u;
  c->cond_phase = 0u;
  c->cond_value = 0u;
  c->cond_obj[0] = 0u;
  c->cond_obj[1] = 0u;
  c->args[0].index = 2u;
  rc = r_pthread_create((uint32_t)(uintptr_t)&tid, 0u, ENTRY_COND,
                        (uint32_t)(uintptr_t)&c->args[0]);
  if (rc != 0) return 3000 + rc;
  if (!wait_count_eq(c, &c->cond_obj[1], 1u, 2000u)) return 3050;
  sleep_us(c, 5000u);
  if (r_mutex_lock((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 3101;
  astore(&c->cond_phase, 1u);
  astore(&c->cond_value, 42u);
  if (r_cond_signal((uint32_t)(uintptr_t)c->cond_obj) != 0) return 3102;
  if (r_mutex_unlock((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 3103;
  rc = r_pthread_join(tid, (uint32_t)(uintptr_t)&retval);
  if (rc != 0 || retval != 0u) return 3200 + (rc != 0 ? rc : (int)retval);
  if (c->cond_woken != 1u) return 3301;
  if (r_cond_destroy((uint32_t)(uintptr_t)c->cond_obj) != 0) return 3401;
  if (r_mutex_destroy((uint32_t)(uintptr_t)c->mtx_obj) != 0) return 3402;
  return 0;
}

__attribute__((export_name("p2w_test_rwlock"))) int p2w_test_rwlock(
    uint32_t ctx_addr, uint32_t nreaders, uint32_t nwriters, uint32_t iters) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  zero_ctx(c);
  if (nreaders < 1u || nwriters < 1u || nreaders + nwriters > 15u) return 1000;
  if (r_rwlock_init((uint32_t)(uintptr_t)c->rw_obj) != 0) return 1001;
  uint32_t total = nreaders + nwriters;
  prepare_args(c, total, iters);
  uint32_t tids[16];
  for (uint32_t i = 0; i < total; ++i) {
    uint32_t entry = i < nreaders ? ENTRY_RW_READER : ENTRY_RW_WRITER;
    int rc = r_pthread_create((uint32_t)(uintptr_t)&tids[i], 0u, entry,
                              (uint32_t)(uintptr_t)&c->args[i]);
    if (rc != 0) return 2000 + (int)i * 100 + rc;
  }
  for (uint32_t i = 0; i < total; ++i) {
    uint32_t retval = 0;
    int rc = r_pthread_join(tids[i], (uint32_t)(uintptr_t)&retval);
    if (rc != 0) return 3000 + (int)i * 100 + rc;
    if (retval != 0u) return 4000 + (int)i * 100 + (int)retval;
  }
  if (c->errors != 0u) return 5000 + (int)c->errors;
  uint32_t expected = nwriters * iters;
  if (aload(&c->shared_a) != expected || aload(&c->shared_b) != expected) return 5001;
  if (r_rwlock_rdlock((uint32_t)(uintptr_t)c->rw_obj) != 0) return 6001;
  if (r_rwlock_rdlock((uint32_t)(uintptr_t)c->rw_obj) != 0) return 6002;
  if (r_rwlock_trywrlock((uint32_t)(uintptr_t)c->rw_obj) != 16) return 6003;
  if (r_rwlock_unlock((uint32_t)(uintptr_t)c->rw_obj) != 0) return 6004;
  if (r_rwlock_unlock((uint32_t)(uintptr_t)c->rw_obj) != 0) return 6005;
  if (r_rwlock_wrlock((uint32_t)(uintptr_t)c->rw_obj) != 0) return 6006;
  if (r_rwlock_tryrdlock((uint32_t)(uintptr_t)c->rw_obj) != 16) return 6007;
  if (r_rwlock_trywrlock((uint32_t)(uintptr_t)c->rw_obj) != 16) return 6008;
  if (r_rwlock_unlock((uint32_t)(uintptr_t)c->rw_obj) != 0) return 6009;
  if (r_rwlock_trywrlock((uint32_t)(uintptr_t)c->rw_obj) != 0) return 6010;
  if (r_rwlock_unlock((uint32_t)(uintptr_t)c->rw_obj) != 0) return 6011;
  if (r_rwlock_destroy((uint32_t)(uintptr_t)c->rw_obj) != 0) return 6012;
  return 0;
}

__attribute__((export_name("p2w_test_sem"))) int p2w_test_sem(
    uint32_t ctx_addr, uint32_t nproducers, uint32_t nconsumers, uint32_t iters) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  zero_ctx(c);
  if (nproducers < 1u || nconsumers < 1u || nproducers + nconsumers > 15u) return 1000;
  if (r_sem_init((uint32_t)(uintptr_t)c->sem_obj, 0u, 0u) != 0) return 1001;
  uint32_t total = nproducers + nconsumers;
  for (uint32_t i = 0; i < total; ++i) {
    c->args[i].ctx = (uint32_t)(uintptr_t)c;
    c->args[i].index = i < nproducers ? 0u : 1u;
    c->args[i].iters = iters;
  }
  uint32_t tids[16];
  for (uint32_t i = 0; i < total; ++i) {
    int rc = r_pthread_create((uint32_t)(uintptr_t)&tids[i], 0u, ENTRY_SEM,
                              (uint32_t)(uintptr_t)&c->args[i]);
    if (rc != 0) return 2000 + (int)i * 100 + rc;
  }
  for (uint32_t i = 0; i < total; ++i) {
    uint32_t retval = 0;
    int rc = r_pthread_join(tids[i], (uint32_t)(uintptr_t)&retval);
    if (rc != 0) return 3000 + (int)i * 100 + rc;
    if (retval != 0u) return 4000 + (int)i * 100 + (int)retval;
  }
  if (c->sem_produced != nproducers * iters) return 5001;
  if (c->sem_consumed != nconsumers * iters) return 5002;
  if (c->sem_produced != c->sem_consumed) return 5003;
  if (r_sem_trywait((uint32_t)(uintptr_t)c->sem_obj) != -1) return 6001;
  uint32_t tp = r_current_tls_tp();
  if (tp == 0u || *(volatile uint32_t *)(uintptr_t)(tp + 8u) != 11u) return 6002;
  if (r_sem_post((uint32_t)(uintptr_t)c->sem_obj) != 0) return 6003;
  if (r_sem_wait((uint32_t)(uintptr_t)c->sem_obj) != 0) return 6004;
  if (r_sem_destroy((uint32_t)(uintptr_t)c->sem_obj) != 0) return 6005;
  return 0;
}

__attribute__((export_name("p2w_test_once"))) int p2w_test_once(
    uint32_t ctx_addr, uint32_t nthreads) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  zero_ctx(c);
  if (nthreads < 2u || nthreads > 31u) return 1000;
  g_once_ctx = (uint32_t)(uintptr_t)c;
  for (uint32_t round = 0; round < 2u; ++round) {
    c->once_init_count = 0u;
    c->once_post_count = 0u;
    for (uint32_t i = 0; i < 4u; ++i) c->once_obj[i] = 0u;
    prepare_args(c, nthreads, 0u);
    uint32_t tids[32];
    for (uint32_t i = 0; i < nthreads; ++i) {
      int rc = r_pthread_create((uint32_t)(uintptr_t)&tids[i], 0u, ENTRY_ONCE,
                                (uint32_t)(uintptr_t)&c->args[i]);
      if (rc != 0) return 2000 + (int)i * 100 + rc;
    }
    for (uint32_t i = 0; i < nthreads; ++i) {
      uint32_t retval = 0;
      int rc = r_pthread_join(tids[i], (uint32_t)(uintptr_t)&retval);
      if (rc != 0) return 3000 + (int)i * 100 + rc;
      if (retval != 0u) return 4000 + (int)i * 100 + (int)retval;
    }
    if (c->once_init_count != 1u) return 5000 + (int)round * 10 + (int)c->once_init_count;
    if (c->once_post_count != nthreads) return 5100 + (int)round;
  }
  return 0;
}

__attribute__((export_name("p2w_test_futex"))) int p2w_test_futex(
    uint32_t ctx_addr, uint32_t nwaiters) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  zero_ctx(c);
  astore(&c->futex_word, 5u);
  if (r_futex_wait32((uint32_t)(uintptr_t)&c->futex_word, 3u, 1000000LL) != 1) return 1001;
  astore(&c->futex_word, 0u);
  if (r_futex_wait32((uint32_t)(uintptr_t)&c->futex_word, 0u, 5000000LL) != 2) return 1002;
  __atomic_store_n(&c->futex64, 7ull, __ATOMIC_RELEASE);
  if (r_futex_wait64((uint32_t)(uintptr_t)&c->futex64, 3u, 1000000LL) != 1) return 1003;
  __atomic_store_n(&c->futex64, 0ull, __ATOMIC_RELEASE);
  if (r_futex_wait64((uint32_t)(uintptr_t)&c->futex64, 0u, 5000000LL) != 2) return 1004;
  if (nwaiters < 1u || nwaiters > 15u) return 1005;
  astore(&c->futex_word, 0u);
  prepare_args(c, nwaiters, 0u);
  uint32_t tids[16];
  for (uint32_t i = 0; i < nwaiters; ++i) {
    int rc = r_pthread_create((uint32_t)(uintptr_t)&tids[i], 0u, ENTRY_FUTEX,
                              (uint32_t)(uintptr_t)&c->args[i]);
    if (rc != 0) return 2000 + (int)i * 100 + rc;
  }
  if (!wait_count_eq(c, &c->futex_ready, nwaiters, 2000u)) {
    return 2100 + (int)aload(&c->futex_ready);
  }
  sleep_us(c, 10000u);
  astore(&c->futex_word, 1u);
  int woke = 0;
  for (uint32_t i = 0; i < nwaiters; ++i) {
    int n = r_futex_wake((uint32_t)(uintptr_t)&c->futex_word, 1u);
    if (n > 0) woke += n;
  }
  for (uint32_t i = 0; i < nwaiters; ++i) {
    uint32_t retval = 0;
    int rc = r_pthread_join(tids[i], (uint32_t)(uintptr_t)&retval);
    if (rc != 0 || retval != 0u) return 3000 + (int)i;
  }
  if (woke < 1) return 3100;
  if (c->futex_done != nwaiters) return 3200;
  return 0;
}

__attribute__((export_name("p2w_test_tls"))) int p2w_test_tls(
    uint32_t ctx_addr, uint32_t nthreads, uint32_t rounds) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  zero_ctx(c);
  if (nthreads < 2u || nthreads > 31u) return 1000;
  uint32_t main_tp = r_current_tls_tp();
  if (main_tp == 0u || (uint32_t)r_current_tid() != 1u || (uint32_t)r_pthread_self() != 1u) {
    return 1001;
  }
  int32_t tpoff0 = r_tls_tpoff(0u);
  int32_t tpoff1 = r_tls_tpoff(1u);
  if (tpoff0 >= 0 || tpoff1 >= 0) return 1002;
  astore(&c->tls_tpoff0, (uint32_t)tpoff0);
  astore(&c->tls_tpoff1, (uint32_t)tpoff1);
  if (tls_ptr(0u, 0u) != main_tp + (uint32_t)tpoff0) return 1003;
  if (tls_ptr(1u, 0u) != main_tp + (uint32_t)tpoff1) return 1004;
  if (tls_load(0u, 0u) != 0x11111111u || tls_load(0u, 4u) != 0x22222222u ||
      tls_load(1u, 0u) != 0x33333333u) {
    return 1005;
  }
  if (tls_load(0u, 8u) != 0u || tls_load(1u, 4u) != 0u) return 1006;
  uint32_t main_canary = *(volatile uint32_t *)(uintptr_t)(main_tp + 0x14u);
  if (*(volatile uint32_t *)(uintptr_t)main_tp != main_tp ||
      *(volatile uint32_t *)(uintptr_t)(main_tp + 4u) != 1u || main_canary == 0u) {
    return 1007;
  }
  tls_store(0u, 0u, 0xdead0001u);
  tls_store(1u, 0u, 0xbeef0002u);
  for (uint32_t round = 0; round < rounds; ++round) {
    for (uint32_t i = 0; i < 32u; ++i) astore(&c->tls_tp[i], 0u);
    prepare_args(c, nthreads, nthreads);
    uint32_t tids[32];
    for (uint32_t i = 0; i < nthreads; ++i) {
      int rc = r_pthread_create((uint32_t)(uintptr_t)&tids[i], 0u, ENTRY_TLS,
                                (uint32_t)(uintptr_t)&c->args[i]);
      if (rc != 0) return 2000 + (int)round * 1000 + (int)i * 100 + rc;
    }
    for (uint32_t i = 0; i < nthreads; ++i) {
      uint32_t retval = 0;
      int rc = r_pthread_join(tids[i], (uint32_t)(uintptr_t)&retval);
      if (rc != 0) return 3000 + (int)round * 1000 + (int)i * 100 + rc;
      if (retval != 0u) return 4000 + (int)round * 1000 + (int)i * 100 + (int)retval;
    }
    for (uint32_t i = 0; i < nthreads; ++i) {
      uint32_t tp = aload(&c->tls_tp[i]);
      uint32_t canary = aload(&c->tls_canary[i]);
      if (tp == 0u || tp == main_tp) return 5000 + (int)round * 1000 + (int)i;
      if (canary == 0u || canary == main_canary) return 5100 + (int)round * 1000 + (int)i;
      for (uint32_t j = 0; j < i; ++j) {
        if (tp == aload(&c->tls_tp[j])) return 5500 + (int)i * 100 + (int)j;
        if (canary == aload(&c->tls_canary[j])) return 5600 + (int)i * 100 + (int)j;
      }
    }
    if (tls_load(0u, 0u) != 0xdead0001u || tls_load(1u, 0u) != 0xbeef0002u) {
      return 6000 + (int)round;
    }
    if (tls_load(0u, 8u) != 0u || tls_load(1u, 4u) != 0u) return 6100 + (int)round;
  }
  return 0;
}

__attribute__((export_name("p2w_test_unaligned"))) int p2w_test_unaligned(
    uint32_t ctx_addr, uint32_t nthreads, uint32_t iters) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  zero_ctx(c);
  if (nthreads < 2u || nthreads > 31u) return 1000;
  uint32_t base = (uint32_t)(uintptr_t)c->unaligned_buf;
  static const uint32_t widths[4] = {1u, 2u, 4u, 8u};
  uint64_t seed = 0x1122334455667788ull;
  uint64_t src = 0x0f0e0d0c0b0a0908ull;
  for (uint32_t wi = 0u; wi < 4u; ++wi) {
    uint32_t w = widths[wi];
    uint64_t mask = w == 8u ? ~(uint64_t)0 : ((1ull << (w * 8u)) - 1ull);
    uint64_t old = seed & mask;
    uint64_t sv = src & mask;
    uint32_t addr = base + 1u;
    for (uint32_t op = 1u; op <= 8u; ++op) {
      put_bytes_u32(addr, w, old);
      uint64_t nv = old;
      if (op == 1u) nv = (old + sv) & mask;
      else if (op == 2u) nv = (old | sv) & mask;
      else if (op == 3u) nv = (old & sv) & mask;
      else if (op == 4u) nv = (old - sv) & mask;
      else if (op == 5u) nv = (old ^ sv) & mask;
      else if (op == 6u || op == 7u) nv = sv;
      uint64_t exp = old;
      int64_t ret = imp_unaligned_rmw(op, w, addr, (uint32_t)sv, (uint32_t)(sv >> 32),
                                      (uint32_t)exp, (uint32_t)(exp >> 32));
      if ((uint64_t)ret != old || ld_bytes_u32(addr, w) != nv) {
        return 7000 + (int)wi * 100 + (int)op;
      }
    }
    put_bytes_u32(addr, w, old);
    uint64_t wrong = (old ^ 1u) & mask;
    int64_t ret = imp_unaligned_rmw(7u, w, addr, (uint32_t)sv, (uint32_t)(sv >> 32),
                                    (uint32_t)wrong, (uint32_t)(wrong >> 32));
    if ((uint64_t)ret != old || ld_bytes_u32(addr, w) != old) return 7500 + (int)wi;
  }
  put_bytes_u32(base + 17u, 4u, 0u);
  put_bytes_u32(base + 25u, 8u, 0u);
  put_bytes_u32(base + 41u, 8u, 0u);
  prepare_args(c, nthreads, iters);
  uint32_t tids[32];
  for (uint32_t i = 0u; i < nthreads; ++i) {
    int rc = r_pthread_create((uint32_t)(uintptr_t)&tids[i], 0u, ENTRY_UNALIGNED,
                              (uint32_t)(uintptr_t)&c->args[i]);
    if (rc != 0) return 8000 + (int)i * 100 + rc;
  }
  for (uint32_t i = 0u; i < nthreads; ++i) {
    uint32_t retval = 0u;
    int rc = r_pthread_join(tids[i], (uint32_t)(uintptr_t)&retval);
    if (rc != 0 || retval != 0u) return 9000 + (int)i * 100 + (rc != 0 ? rc : (int)retval);
  }
  uint64_t total = (uint64_t)nthreads * (uint64_t)iters;
  if (ld_bytes_u32(base + 17u, 4u) != total) return 9501;
  if (ld_bytes_u32(base + 25u, 8u) != total) return 9502;
  if (ld_bytes_u32(base + 41u, 8u) != total) return 9503;
  return 0;
}

__attribute__((export_name("p2w_test_keys"))) int p2w_test_keys(
    uint32_t ctx_addr, uint32_t nthreads, uint32_t rounds) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  zero_ctx(c);
  if (nthreads < 2u || nthreads > 31u) return 1000;
  if (r_key_create((uint32_t)(uintptr_t)&c->key_id, ENTRY_KEY_DTOR) != 0) return 1001;
  if (r_key_create((uint32_t)(uintptr_t)&c->key_plain_id, 0u) != 0) return 1002;
  for (uint32_t round = 0; round < rounds; ++round) {
    prepare_args(c, nthreads, nthreads);
    uint32_t tids[32];
    for (uint32_t i = 0; i < nthreads; ++i) {
      int rc = r_pthread_create((uint32_t)(uintptr_t)&tids[i], 0u, ENTRY_KEY,
                                (uint32_t)(uintptr_t)&c->args[i]);
      if (rc != 0) return 2000 + (int)round * 1000 + (int)i * 100 + rc;
    }
    for (uint32_t i = 0; i < nthreads; ++i) {
      uint32_t retval = 0;
      int rc = r_pthread_join(tids[i], (uint32_t)(uintptr_t)&retval);
      if (rc != 0) return 3000 + (int)round * 1000 + (int)i * 100 + rc;
      if (retval != 0u) return 4000 + (int)round * 1000 + (int)i * 100 + (int)retval;
    }
  }
  if (c->key_dtor_count != nthreads * rounds) return 5000 + (int)c->key_dtor_count;
  if ((uint32_t)r_key_getspecific(c->key_id) != 0u) return 5001;
  if (r_key_setspecific(c->key_id, 0x1234u) != 0) return 5002;
  if ((uint32_t)r_key_getspecific(c->key_id) != 0x1234u) return 5003;
  if (r_key_delete(c->key_id) != 0) return 5004;
  if (r_key_delete(c->key_plain_id) != 0) return 5005;
  if (r_key_setspecific(c->key_plain_id, 1u) != 22) return 5006;
  return 0;
}

__attribute__((export_name("p2w_test_exit"))) int p2w_test_exit(
    uint32_t ctx_addr, uint32_t nthreads) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  zero_ctx(c);
  if (nthreads < 1u || nthreads > 15u) return 1000;
  if (r_key_create((uint32_t)(uintptr_t)&c->key_id, ENTRY_KEY_DTOR) != 0) return 1001;
  astore(&c->exit_retval, 0x12345678u);
  prepare_args(c, nthreads, 0u);
  uint32_t tids[16];
  for (uint32_t i = 0; i < nthreads; ++i) {
    int rc = r_pthread_create((uint32_t)(uintptr_t)&tids[i], 0u, ENTRY_EXIT,
                              (uint32_t)(uintptr_t)&c->args[i]);
    if (rc != 0) return 2000 + (int)i * 100 + rc;
  }
  for (uint32_t i = 0; i < nthreads; ++i) {
    uint32_t retval = 0;
    int rc = r_pthread_join(tids[i], (uint32_t)(uintptr_t)&retval);
    if (rc != 0) return 3000 + (int)i * 100 + rc;
    if (retval != 0x12345678u) return 4000 + (int)i * 100 + (int)retval;
  }
  if (c->counter != nthreads) return 5001;
  if (c->key_dtor_count != nthreads) return 5002 + (int)c->key_dtor_count;
  if (r_key_delete(c->key_id) != 0) return 5003;
  return 0;
}

__attribute__((export_name("p2w_test_detach"))) int p2w_test_detach(
    uint32_t ctx_addr, uint32_t nthreads) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  zero_ctx(c);
  if (nthreads < 1u || nthreads > 15u) return 1000;
  prepare_args(c, nthreads, 0u);
  for (uint32_t i = 0; i < nthreads; ++i) {
    uint32_t tid = 0;
    int rc = r_pthread_create((uint32_t)(uintptr_t)&tid, 0u, ENTRY_DETACH,
                              (uint32_t)(uintptr_t)&c->args[i]);
    if (rc != 0) return 2000 + (int)i * 100 + rc;
  }
  if (!wait_count_eq(c, &c->detach_ready, nthreads, 2000u)) {
    return 2100 + (int)aload(&c->detach_ready);
  }
  astore(&c->detach_release, 1u);
  r_futex_wake((uint32_t)(uintptr_t)&c->detach_release, 0x7fffffffu);
  if (!wait_count_eq(c, &c->detach_finish, nthreads, 2000u)) {
    return 2200 + (int)aload(&c->detach_finish);
  }
  sleep_us(c, 10000u);
  for (uint32_t i = 0; i < nthreads; ++i) {
    uint32_t tid = aload(&c->detach_tids[i]);
    if (tid == 0u) return 2300 + (int)i;
    uint32_t out = 0;
    int rc = r_pthread_join(tid, (uint32_t)(uintptr_t)&out);
    if (rc != 3 && rc != 22) return 2400 + (int)i * 100 + rc;
  }
  return 0;
}

/* ---- V13 follow-up: pthread_attr and sync/time/TLS shim tests ---- */

static void ts_add_ms(uint32_t ts_addr, uint32_t ms) {
  uint32_t sec = *(volatile uint32_t *)(uintptr_t)ts_addr;
  uint32_t nsec = *(volatile uint32_t *)(uintptr_t)(ts_addr + 4u);
  nsec += ms * 1000000u;
  sec += nsec / 1000000000u;
  nsec %= 1000000000u;
  *(volatile uint32_t *)(uintptr_t)ts_addr = sec;
  *(volatile uint32_t *)(uintptr_t)(ts_addr + 4u) = nsec;
}

static int stack_probe_with_attr(P2wTestCtx *c, uint32_t attr_addr, uint32_t *observed) {
  astore(&c->probe_stack_size, 0u);
  astore(&c->probe_stack_base, 0u);
  astore(&c->probe_done, 0u);
  c->args[0].ctx = (uint32_t)(uintptr_t)c;
  c->args[0].index = 0u;
  c->args[0].iters = 0u;
  uint32_t tid = 0u;
  int rc = r_pthread_create((uint32_t)(uintptr_t)&tid, attr_addr, ENTRY_STACK_PROBE,
                            (uint32_t)(uintptr_t)&c->args[0]);
  if (rc != 0) return 1000 + rc;
  uint32_t rv = 0u;
  rc = r_pthread_join(tid, (uint32_t)(uintptr_t)&rv);
  if (rc != 0 || rv != 0u) return 2000 + (rc != 0 ? rc : (int)rv);
  if (aload(&c->probe_done) != 1u) return 3000 + (int)aload(&c->probe_done);
  *observed = aload(&c->probe_stack_size);
  return 0;
}

static uint32_t expected_stack(uint32_t req, uint32_t def, uint32_t max_stack) {
  uint32_t v = req != 0u ? req : def;
  if (v < P2W_PTHREAD_STACK_MIN) v = P2W_PTHREAD_STACK_MIN;
  if (v > max_stack) v = max_stack;
  return v & ~15u;
}

__attribute__((export_name("p2w_test_attr"))) int p2w_test_attr(
    uint32_t ctx_addr, uint32_t default_stack, uint32_t max_stack) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  zero_ctx(c);
  if (default_stack < P2W_PTHREAD_STACK_MIN || max_stack < default_stack) return 1000;
  P2wPthreadAttr attr;
  uint32_t a = (uint32_t)(uintptr_t)&attr;
  uint32_t out = 0u;
  if (r_attr_init(0u) != 22) return 1001;
  if (r_attr_init(a) != 0) return 1002;
  if (r_attr_getstacksize(a, (uint32_t)(uintptr_t)&out) != 0 || out != default_stack) return 1003;
  if (r_attr_getdetachstate(a, (uint32_t)(uintptr_t)&out) != 0 || out != 0u) return 1004;
  if (r_attr_getguardsize(a, (uint32_t)(uintptr_t)&out) != 0 || out != 0u) return 1005;
  if (r_attr_setstacksize(a, 8192u) != 22) return 1006;
  if (r_attr_setstacksize(a, 0x8000u) != 0) return 1007;
  if (r_attr_getstacksize(a, (uint32_t)(uintptr_t)&out) != 0 || out != 0x8000u) return 1008;
  if (r_attr_setdetachstate(a, 2u) != 22) return 1009;
  if (r_attr_setdetachstate(a, 1u) != 0) return 1010;
  if (r_attr_getdetachstate(a, (uint32_t)(uintptr_t)&out) != 0 || out != 1u) return 1011;
  if (r_attr_setdetachstate(a, 0u) != 0) return 1012;
  if (r_attr_setguardsize(a, 0x2000u) != 0) return 1013;
  if (r_attr_getguardsize(a, (uint32_t)(uintptr_t)&out) != 0 || out != 0x2000u) return 1014;
  if (r_attr_destroy(a) != 0) return 1015;

  uint32_t observed = 0u;
  if (r_attr_init(a) != 0) return 1100;
  int rc = stack_probe_with_attr(c, a, &observed);
  if (rc != 0) return 1100 + rc;
  if (observed != expected_stack(0u, default_stack, max_stack)) return 1200;

  /* CThread::Start clamps to >= 1 MiB; MatQueue/Blobulator raw requests are
   * 256 KiB / 32 KiB. Verify explicit attr sizes and defensive min/max clamp. */
  const uint32_t reqs[4] = {0x8000u, 0x4000u, 0x40000u, 0x100000u};
  for (uint32_t i = 0u; i < 4u; ++i) {
    if (r_attr_setstacksize(a, reqs[i]) != 0) return 1300 + (int)i;
    rc = stack_probe_with_attr(c, a, &observed);
    if (rc != 0) return 1400 + (int)i * 100 + rc;
    if (observed != expected_stack(reqs[i], default_stack, max_stack)) return 1500 + (int)i;
  }

  /* Defensive min clamp (raw attr below PTHREAD_STACK_MIN). */
  attr.stacksize = 4096u;
  rc = stack_probe_with_attr(c, a, &observed);
  if (rc != 0) return 1600 + rc;
  if (observed != P2W_PTHREAD_STACK_MIN) return 1650 + (int)observed;

  /* Defensive max clamp (requested above host slot capacity). */
  attr.stacksize = max_stack + 0x10000u;
  rc = stack_probe_with_attr(c, a, &observed);
  if (rc != 0) return 1700 + rc;
  if (observed != (max_stack & ~15u)) return 1750 + (int)observed;

  /* Detach state is applied at pthread_create time. */
  if (r_attr_setdetachstate(a, 1u) != 0) return 1800;
  if (r_attr_setstacksize(a, 0x8000u) != 0) return 1801;
  astore(&c->probe_done, 0u);
  c->args[0].ctx = (uint32_t)(uintptr_t)c;
  uint32_t tid = 0u;
  rc = r_pthread_create((uint32_t)(uintptr_t)&tid, a, ENTRY_STACK_PROBE,
                        (uint32_t)(uintptr_t)&c->args[0]);
  if (rc != 0) return 1802;
  if (!wait_count_eq(c, &c->probe_done, 1u, 2000u)) return 1803;
  uint32_t rv = 0u;
  rc = r_pthread_join(tid, (uint32_t)(uintptr_t)&rv);
  if (rc != 3 && rc != 22) return 1804 + rc;
  if (r_attr_destroy(a) != 0) return 1805;
  return 0;
}

__attribute__((export_name("p2w_test_sync_extras"))) int p2w_test_sync_extras(
    uint32_t ctx_addr, uint32_t nthreads, uint32_t iters) {
  P2wTestCtx *c = (P2wTestCtx *)(uintptr_t)ctx_addr;
  zero_ctx(c);
  if (nthreads < 1u || nthreads > 4u) return 1000;
  (void)iters;
  uint32_t m = (uint32_t)(uintptr_t)c->mtx_obj;
  uint32_t cond = (uint32_t)(uintptr_t)c->cond_obj;
  uint32_t sem = (uint32_t)(uintptr_t)c->sem_obj;

  /* mutexattr gettype + errorcheck semantics. */
  uint32_t mattr = 0u;
  uint32_t type = 99u;
  if (r_mutexattr_init((uint32_t)(uintptr_t)&mattr) != 0) return 1100;
  if (r_mutexattr_gettype((uint32_t)(uintptr_t)&mattr, (uint32_t)(uintptr_t)&type) != 0 ||
      type != 0u) return 1101;
  if (r_mutexattr_settype((uint32_t)(uintptr_t)&mattr, 2u) != 0) return 1102;
  if (r_mutexattr_gettype((uint32_t)(uintptr_t)&mattr, (uint32_t)(uintptr_t)&type) != 0 ||
      type != 2u) return 1103;
  if (r_mutex_init(m, (uint32_t)(uintptr_t)&mattr) != 0) return 1104;
  if (r_mutexattr_destroy((uint32_t)(uintptr_t)&mattr) != 0) return 1105;
  if (r_mutex_lock(m) != 0) return 1106;
  if (r_mutex_lock(m) != 35) return 1107;
  if (r_mutex_trylock(m) != 16) return 1108;
  if (r_mutex_unlock(m) != 0) return 1109;
  if (r_mutex_unlock(m) != 1) return 1110;
  if (r_mutex_destroy(m) != 0) return 1111;

  /* condattr setclock/getclock + monotonic absolute timedwait timeout. */
  uint32_t cattr = 0u;
  uint32_t clk = 99u;
  if (r_condattr_init((uint32_t)(uintptr_t)&cattr) != 0) return 1200;
  if (r_condattr_getclock((uint32_t)(uintptr_t)&cattr, (uint32_t)(uintptr_t)&clk) != 0 ||
      clk != 0u) return 1201;
  if (r_condattr_setclock((uint32_t)(uintptr_t)&cattr, 1u) != 0) return 1202;
  if (r_condattr_getclock((uint32_t)(uintptr_t)&cattr, (uint32_t)(uintptr_t)&clk) != 0 ||
      clk != 1u) return 1203;
  if (r_condattr_setclock((uint32_t)(uintptr_t)&cattr, 99u) != 22) return 1204;
  if (r_mutex_init(m, 0u) != 0) return 1205;
  if (r_cond_init_attr(cond, (uint32_t)(uintptr_t)&cattr) != 0) return 1206;
  if (r_condattr_destroy((uint32_t)(uintptr_t)&cattr) != 0) return 1207;
  struct { uint32_t sec; uint32_t nsec; } ts;
  if (r_clock_gettime(1u, (uint32_t)(uintptr_t)&ts) != 0) return 1208;
  ts_add_ms((uint32_t)(uintptr_t)&ts, 20u);
  if (r_mutex_lock(m) != 0) return 1209;
  if (r_cond_timedwait(cond, m, (uint32_t)(uintptr_t)&ts) != 110) return 1210;
  if (r_mutex_unlock(m) != 0) return 1211;
  if (r_cond_destroy(cond) != 0) return 1212;
  if (r_mutex_destroy(m) != 0) return 1213;

  /* pthread_mutex_timedlock timeout + eventual acquisition. */
  if (r_mutex_init(m, 0u) != 0) return 1300;
  c->args[0].ctx = (uint32_t)(uintptr_t)c;
  c->args[0].index = 0u;
  c->args[0].iters = 0u;
  uint32_t tid = 0u;
  int rc = r_pthread_create((uint32_t)(uintptr_t)&tid, 0u, ENTRY_HOLD_MUTEX,
                            (uint32_t)(uintptr_t)&c->args[0]);
  if (rc != 0) return 1301;
  if (!wait_count_eq(c, &c->sync_ready, 1u, 2000u)) return 1302;
  if (r_clock_gettime(0u, (uint32_t)(uintptr_t)&ts) != 0) return 1303;
  ts_add_ms((uint32_t)(uintptr_t)&ts, 5u);
  if (r_mutex_timedlock(m, (uint32_t)(uintptr_t)&ts) != 110) return 1304;
  if (r_clock_gettime(0u, (uint32_t)(uintptr_t)&ts) != 0) return 1305;
  ts_add_ms((uint32_t)(uintptr_t)&ts, 500u);
  if (r_mutex_timedlock(m, (uint32_t)(uintptr_t)&ts) != 0) return 1306;
  if (r_mutex_unlock(m) != 0) return 1307;
  uint32_t rv = 0u;
  rc = r_pthread_join(tid, (uint32_t)(uintptr_t)&rv);
  if (rc != 0 || rv != 0u) return 1308;
  if (aload(&c->sync_done) != 1u) return 1309;
  if (r_mutex_destroy(m) != 0) return 1310;

  /* sem_timedwait timeout/EAGAIN equivalent and success. */
  if (r_sem_init(sem, 0u, 0u) != 0) return 1400;
  if (r_clock_gettime(0u, (uint32_t)(uintptr_t)&ts) != 0) return 1401;
  ts_add_ms((uint32_t)(uintptr_t)&ts, 5u);
  if (r_sem_timedwait(sem, (uint32_t)(uintptr_t)&ts) != -1) return 1402;
  if (*(volatile uint32_t *)(uintptr_t)r_errno_location() != 110u) return 1403;
  if (r_sem_post(sem) != 0) return 1404;
  if (r_clock_gettime(0u, (uint32_t)(uintptr_t)&ts) != 0) return 1405;
  ts_add_ms((uint32_t)(uintptr_t)&ts, 200u);
  if (r_sem_timedwait(sem, (uint32_t)(uintptr_t)&ts) != 0) return 1406;
  if (r_sem_destroy(sem) != 0) return 1407;

  /* tryjoin/timedjoin. */
  astore(&c->sync_done, 0u);
  c->args[0].ctx = (uint32_t)(uintptr_t)c;
  c->args[0].iters = 0u;
  rc = r_pthread_create((uint32_t)(uintptr_t)&tid, 0u, ENTRY_SLEEPY,
                        (uint32_t)(uintptr_t)&c->args[0]);
  if (rc != 0) return 1500;
  if (r_tryjoin_np(tid, (uint32_t)(uintptr_t)&rv) != 16) return 1501;
  if (r_clock_gettime(0u, (uint32_t)(uintptr_t)&ts) != 0) return 1502;
  ts_add_ms((uint32_t)(uintptr_t)&ts, 5u);
  if (r_timedjoin_np(tid, (uint32_t)(uintptr_t)&rv, (uint32_t)(uintptr_t)&ts) != 110) return 1503;
  if (r_clock_gettime(0u, (uint32_t)(uintptr_t)&ts) != 0) return 1504;
  ts_add_ms((uint32_t)(uintptr_t)&ts, 500u);
  if (r_timedjoin_np(tid, (uint32_t)(uintptr_t)&rv, (uint32_t)(uintptr_t)&ts) != 0) return 1505;
  if (rv != 55u || aload(&c->sync_done) != 1u) return 1506;
  /* tryjoin success path */
  astore(&c->sync_done, 0u);
  rc = r_pthread_create((uint32_t)(uintptr_t)&tid, 0u, ENTRY_SLEEPY,
                        (uint32_t)(uintptr_t)&c->args[0]);
  if (rc != 0) return 1510;
  if (!wait_count_eq(c, &c->sync_done, 1u, 2000u)) return 1511;
  for (uint32_t i = 0u; i < 100u; ++i) {
    rc = r_tryjoin_np(tid, (uint32_t)(uintptr_t)&rv);
    if (rc == 0) break;
    if (rc != 16) return 1512;
    sleep_us(c, 1000u);
  }
  if (rc != 0 || rv != 55u) return 1513;

  /* __errno_location + __pthread_key_create alias. */
  uint32_t tp = r_current_tls_tp();
  uint32_t ep = r_errno_location();
  if (tp == 0u || ep != tp + 8u) return 1600;
  *(volatile uint32_t *)(uintptr_t)ep = 77u;
  if (*(volatile uint32_t *)(uintptr_t)(tp + 8u) != 77u) return 1601;
  *(volatile uint32_t *)(uintptr_t)ep = 0u;
  uint32_t ukey = 999u;
  if (r_pthread_key_create_underscore((uint32_t)(uintptr_t)&ukey, 0u) != 0 || ukey >= 64u) {
    return 1602;
  }
  if (r_key_setspecific(ukey, 0xabcd1234u) != 0) return 1603;
  if (r_key_getspecific(ukey) != 0xabcd1234u) return 1604;
  if (r_key_setspecific(ukey, 0u) != 0) return 1605;
  if (r_key_delete(ukey) != 0) return 1606;

  /* time/clock/sleep/sched syscalls. */
  struct { uint32_t sec; uint32_t nsec; } t0, t1;
  if (r_clock_gettime(0u, (uint32_t)(uintptr_t)&t0) != 0 || t0.sec == 0u || t0.nsec >= 1000000000u) {
    return 1700;
  }
  if (r_clock_gettime(1u, (uint32_t)(uintptr_t)&t0) != 0 || t0.nsec >= 1000000000u) return 1701;
  struct { uint32_t sec; uint32_t usec; } tv;
  if (r_gettimeofday((uint32_t)(uintptr_t)&tv, 0u) != 0 || tv.sec == 0u || tv.usec >= 1000000u) {
    return 1702;
  }
  uint32_t now_sec = 0u;
  if (r_time((uint32_t)(uintptr_t)&now_sec) < 0 || now_sec == 0u) return 1703;
  struct { uint32_t sec; uint32_t nsec; } ns = {0u, 1000000u};
  if (r_nanosleep((uint32_t)(uintptr_t)&ns, 0u) != 0) return 1704;
  if (r_clock_gettime(1u, (uint32_t)(uintptr_t)&t1) != 0) return 1705;
  if (t1.sec < t0.sec || (t1.sec == t0.sec && t1.nsec < t0.nsec)) return 1706;
  if (r_usleep(1000u) != 0) return 1707;
  if (r_sleep(0u) != 0) return 1708;
  if (r_alarm(0u) < 0) return 1709;
  if (r_sched_yield() != 0) return 1710;
  if (r_pthread_yield() != 0) return 1711;
  if (r_sched_priority_min(0u) != 0 || r_sched_priority_max(0u) != 0) return 1712;
  if (r_sched_priority_min(99u) != -1) return 1713;
  uint32_t self = (uint32_t)r_pthread_self();
  uint32_t policy = 99u, param = 99u;
  if (r_pthread_getschedparam(self, (uint32_t)(uintptr_t)&policy, (uint32_t)(uintptr_t)&param) != 0) {
    return 1714;
  }
  if (policy != 0u || param != 0u) return 1715;
  if (r_pthread_setschedparam(self, 0u, (uint32_t)(uintptr_t)&param) != 0) return 1716;
  uint32_t mask = 1u;
  if (r_pthread_setaffinity_np(self, 4u, (uint32_t)(uintptr_t)&mask) != 0) return 1717;
  const char label[] = "p2w";
  if (r_pthread_setname_np(self, (uint32_t)(uintptr_t)label) != 0) return 1718;
  if (r_pthread_kill(self, 0u) != 0) return 1719;
  if (r_pthread_cancel(self) != 0) return 1720;

  /* syscall shim: gettid/getcpu/futex wait timeout/futex wake/time. */
  if (r_syscall(224u, 0u, 0u, 0u, 0u, 0u, 0u) != (int)self) return 1800;
  uint32_t cpu = 99u, node = 99u;
  if (r_syscall(318u, (uint32_t)(uintptr_t)&cpu, (uint32_t)(uintptr_t)&node, 0u, 0u, 0u, 0u) != 0) {
    return 1801;
  }
  if (cpu != 0u || node != 0u) return 1802;
  uint32_t word = 0u;
  if (r_syscall(240u, (uint32_t)(uintptr_t)&word, 1u, 1u, 0u, 0u, 0u) != 0) return 1803;
  struct { uint32_t sec; uint32_t nsec; } fts = {0u, 1000000u};
  if (r_syscall(240u, (uint32_t)(uintptr_t)&word, 0u, 0u, (uint32_t)(uintptr_t)&fts, 0u, 0u) != -1) {
    return 1804;
  }
  if (*(volatile uint32_t *)(uintptr_t)r_errno_location() != 110u) return 1805;
  *(volatile uint32_t *)(uintptr_t)r_errno_location() = 0u;
  if (r_syscall(13u, 0u, 0u, 0u, 0u, 0u, 0u) < 0) return 1806;
  if (r_syscall(265u, 1u, (uint32_t)(uintptr_t)&t1, 0u, 0u, 0u, 0u) != 0 || t1.nsec >= 1000000000u) {
    return 1807;
  }

  /* clock() and minimal SysV/process-wait stubs. */
  if (r_clock() < 0) return 1850;
  if (r_semget(0x1234u, 1u, 0u) < 0) return 1851;
  if (r_semctl(0u, 0u, 0u, 0u) != 0) return 1852;
  uint32_t sops[2] = {0u, 0u};
  if (r_semop(0u, (uint32_t)(uintptr_t)sops, 0u) != 0) return 1853;
  uint32_t status = 0u;
  if (r_wait((uint32_t)(uintptr_t)&status) != -1) return 1854;
  if (*(volatile uint32_t *)(uintptr_t)r_errno_location() != 10u) return 1855;
  *(volatile uint32_t *)(uintptr_t)r_errno_location() = 0u;
  if (r_waitpid(0xffffffffu, (uint32_t)(uintptr_t)&status, 0u) != -1) return 1856;
  if (r_kill(0u, 0u) != 0) return 1858;
  if (r_raise(0u) != 0) return 1859;
  if (*(volatile uint32_t *)(uintptr_t)r_errno_location() != 10u) return 1857;
  *(volatile uint32_t *)(uintptr_t)r_errno_location() = 0u;

  /* signal stubs. */
  for (uint32_t i = 0u; i < 32u; ++i) c->sigset_buf[i] = 0xffffffffu;
  uint32_t sset = (uint32_t)(uintptr_t)c->sigset_buf;
  if (r_sigemptyset(sset) != 0) return 1900;
  for (uint32_t i = 0u; i < 32u; ++i) if (c->sigset_buf[i] != 0u) return 1901;
  if (r_sigaddset(sset, 3u) != 0) return 1902;
  if (c->sigset_buf[0] != (1u << 2)) return 1903;
  uint32_t oldset = (uint32_t)(uintptr_t)c->sync_misc;
  for (uint32_t i = 0u; i < 8u; ++i) c->sync_misc[i] = 0xffffffffu;
  if (r_sigprocmask(0u, sset, oldset) != 0) return 1904;
  if (r_sigaction(11u, 0u, 0u) != 0) return 1905;
  if (r_signal(11u, 0u) != 0) return 1906;
  uint32_t jb[8] = {0};
  if (r_sigsetjmp((uint32_t)(uintptr_t)jb, 0u) != 0) return 1907;
  (void)r_siglongjmp((uint32_t)(uintptr_t)jb, 1u);
  return 0;
}

