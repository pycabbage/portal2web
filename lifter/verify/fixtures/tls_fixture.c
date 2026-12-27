__thread int tls_a = 0x12345678;
__thread int tls_b;
int test_le(void) { return tls_a; }
int test_ie(void) { return tls_b; }
void set_ie(int v) { tls_b = v; }
int test_tcb(void) { int v; __asm__ volatile("movl %%gs:0, %0" : "=r"(v)); return v; }
int test_fs(void) { int v; __asm__ volatile("movl %%fs:0, %0" : "=r"(v)); return v; }
