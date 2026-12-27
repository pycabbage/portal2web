/* Module C: chain A -> C -> B and duplicate host_add import reference. */
extern int b_add(int);
extern int host_add(int);

int c_bonus(int x) { return host_add(x + 1) + b_add(x + 2); }
