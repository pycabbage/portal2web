/* Module B: cross-module function/global/vtable/tls definitions + ctor. */
int b_global = 0x100;
int b_counter;
int b_ctor_ran;
__thread int b_tls_pad = 0x11111111;
__thread int b_tls = 0x12345678;

static void b_ctor(void) __attribute__((constructor));
static void b_ctor(void) {
  b_ctor_ran = 1;
  b_counter += 7;
}

int b_add(int x) { return x + b_global; }
int b_mul(int x) { return x * 3 + 1; }
int b_pure(int x) { return x + 0x1000; }
int (*b_vtable[2])(int) = { b_mul, b_pure };
