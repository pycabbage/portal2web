/* Module A (primary): root reaches B and C plus host/SDK extern pointers. */
extern int b_add(int);
extern int b_global;
extern int b_counter;
extern int (*b_vtable[2])(int);
extern int c_bonus(int);
extern int host_add(int);
extern __thread int b_tls;

int (*a_ext_fn)(int);

int run(int x) {
  int r = b_add(x);
  r += b_vtable[0](x + 1);
  r += b_vtable[1](x + 2);
  r += c_bonus(x);
  r += b_counter;
  r += host_add(x);
  b_global += r;
  return r;
}

int run_ext(int x) {
  if (!a_ext_fn) return x;
  return a_ext_fn(x);
}

int tls_probe(void) { return b_tls; }
