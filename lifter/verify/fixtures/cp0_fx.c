#include <stdint.h>
typedef void (*dtor_t)(void *);
#define KCTOR ((dtor_t)0x1234)
#define AT(p) ((int *)((char *)(p) + 1))
#define GS(o) int v; \
  __asm__ volatile("movl %%gs:" o ",%0":"=r"(v)); return v
__thread int tls_v = 0x00021300;
__thread int tls_bss[3];
int g_magic = 0x51a7c0de;
int gd_get(void) { return tls_v; }
void gd_set(int v) { tls_v = v; }
int gd_get_bss(int i) { return tls_bss[i & 1]; }
void gd_set_bss(int i, int v) { tls_bss[i & 1] = v; }
int gs0(void) { GS("0"); }
int gs14(void) { GS("0x14"); }
int read_magic(void) { return g_magic; }
int ua_add4(int *p) {
  return __atomic_fetch_add(AT(p), 1, __ATOMIC_SEQ_CST);
}
extern int pthread_key_create(unsigned int *, void (*)(void *));
extern int pthread_setspecific(unsigned int, const void *);
int key_create(unsigned int *k) { return pthread_key_create(k, KCTOR); }
int key_set(unsigned int k, unsigned int v) {
  return pthread_setspecific(k, (const void *)(uintptr_t)v);
}
