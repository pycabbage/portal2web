int g; int tso_store_load(int *p, int v) { *p = v; g = v; return g + *p; }
float gs; float tso_sse(float v) { gs = v; return gs; }
