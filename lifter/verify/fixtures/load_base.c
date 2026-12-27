int g_value = 0x11223344;
int lb_add(int x) { return x + 7; }
int lb_pic_get(void) { return g_value; }
int (*g_fn)(int) = lb_add;
int lb_ptr_call(int x) { int z = lb_add(0) - 7; return g_fn(x) + z; }
