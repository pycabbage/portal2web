# runtime-threads (CP1)

CP1 of `docs/design/11-multithreaded-runtime.md §2`: a wasm pthread/TLS/futex
runtime plus a TypeScript shared-memory Worker pool. It is intentionally
separate from `lifter/` (CP0): no lifter files are modified here.

## What is implemented

- `src/runtime_threads.c` — freestanding C compiled to
  `build/runtime-threads.wasm` with clang + wasm-ld (no Emscripten).
  Imports shared linear memory and exports the cdecl `(esp) -> eax` stub ABI:
  - threads: `pthread_create`, `pthread_join`, `pthread_detach`,
    `pthread_self`, `pthread_equal`, `pthread_exit`
  - TLS: `__tls_get_addr`, plus helpers `p2w_current_tls_tp`,
    `p2w_tls_tpoff`, `p2w_current_tid`
  - futex: `__futex_wait32`, `__futex_wait64`, `__futex_wake`
    (aliases: `futex_wait`, `futex_wake`, `p2w_futex_*`)
  - unaligned atomic helper: `__atomic_unaligned_rmw`
  - mutex: `pthread_mutex_init/destroy/lock/trylock/timedlock/unlock`,
    `pthread_mutexattr_init/destroy/settype/gettype/setpshared/getpshared`
    (normal / recursive / errorcheck types; see limitations)
  - attr: `pthread_attr_init/destroy/setstacksize/getstacksize/setdetachstate/getdetachstate/setguardsize/getguardsize/setstack/getstack/setschedparam/getschedparam/setinheritsched/getinheritsched/setscope/getscope`
  - condvar: `pthread_cond_init/destroy/wait/timedwait/signal/broadcast`,
    `pthread_condattr_init/destroy/setclock/getclock/setpshared/getpshared`
  - rwlock: `pthread_rwlock_init/destroy/rdlock/tryrdlock/wrlock/trywrlock/unlock`
  - semaphore: `sem_init/destroy/wait/trywait/timedwait/post` (plus SysV
    `semget/semctl/semop` link stubs)
  - once/keys: `pthread_once`, `pthread_key_create/__pthread_key_create`,
    `pthread_key_delete/getspecific/setspecific`
  - thread/join extensions: `pthread_tryjoin_np`, `pthread_timedjoin_np`,
    `pthread_yield`, `pthread_cancel/kill` (stubs), `pthread_getschedparam/setschedparam`,
    `pthread_setaffinity_np`, `pthread_setname_np`
  - time: `pthread_cond_timedwait` clock selection, `clock_gettime`,
    `gettimeofday`, `time`, `clock`, `nanosleep`, `usleep`, `sleep`, `alarm` (stub),
    `sched_yield`, `sched_get_priority_min/max`, `syscall`
  - TLS/errno: `___tls_get_addr` / `__tls_get_addr`, `__errno_location`;
    `p2w_current_stack_size`, `p2w_current_stack_base`
  - signals: `sigemptyset`, `sigaddset`, `sigprocmask`, `sigaction`, `signal`,
    `__sigsetjmp`, `siglongjmp`, `kill`, `raise` (minimal stubs; see limitations)
  - host control: `p2w_runtime_init`, `p2w_runtime_attach`,
    `p2w_runtime_version`, `p2w_thread_begin`, `p2w_thread_finish`,
    `p2w_clock_sec`, `p2w_clock_nsec`
- `test/test_module.c` — test target wasm module that imports the runtime
  exports and exposes the stress workloads used by the Node test suite.
- `build.sh` — reproducible clang + wasm-ld build.
- `test/worker.mts`, `test/stress.mts` — Node `worker_threads` stress tests.
- `test/browser/` — browser smoke harness (COOP/COEP server, `main.ts`,
  `coordinator.ts`, `run.sh`) using the real `app/src/runtime/browser-adapter.ts`
  and `browser-worker.ts`.
- `app/src/runtime/` — TypeScript host runtime:
  - `runtime-host.ts`: one shared `WebAssembly.Memory({shared:true})`,
    one compiled `WebAssembly.Module` set distributed by `postMessage` to all
    workers, pre-warmed Worker pool, host instance (thread 0). In browsers the
    host instance must itself run inside a dedicated Worker; see limitations.
  - `shared-job-queue.ts`: Vyukov bounded SAB MPMC job queue; producers are
    wasm `pthread_create` and consumers are Workers using `Atomics.wait/notify`.
  - `thread-table.ts`: TypeScript view/mirror of the shared ThreadDesc table
    and join/detach state transitions.
  - `worker-main.ts`: portable idle loop (works with browser Worker and Node
    `worker_threads` via `worker-adapter.ts`).
  - `shared-memory-layout.ts`, `tls-layout.ts`, `abi.ts`: shared layout,
    stack/TLS assignment, i386 variant II TPOFF calculation, ABI constants.
  - `browser-adapter.ts`, `browser-worker.ts`: browser `new Worker` adapter
    and worker entry.
  - `node-adapter.ts`: `node:worker_threads` adapter (dynamic import).

## Reproduce

Toolchain: clang 18 + wasm-ld 18 (or zig cc), Node >= 23 (tested on Node 26
with native TypeScript type stripping). No Emscripten.

```sh
# 1. Build runtime-threads.wasm and the test target module
./runtime/threads/build.sh

# 2. Run the Node stress suite (P=2,3,4 workers, same shared Memory/Module)
node runtime/threads/test/stress.mts

# 3. Existing app checks/tests
pnpm --filter app check
pnpm --filter app test --run

# 4. Browser smoke harness (COOP/COEP; see docs/verification/13-...)
SITE=/tmp/opencode/runtime-browser-smoke/site runtime/threads/test/browser/run.sh
bun runtime/threads/test/browser/server.ts 8791 /tmp/opencode/runtime-browser-smoke/site &
agent-browser --session p2wrt open http://127.0.0.1:8791/
# poll window.__state.done, then read JSON.stringify(window.__results)
```

Zig alternative:

```sh
CC="zig cc -target wasm32-freestanding" ./runtime/threads/build.sh
```

Build outputs go to `runtime/threads/build/` (overridable with `OUT_DIR`).

## Shared memory ABI

All offsets are defined in `include/p2w_runtime_abi.h` and mirrored in
`app/src/runtime/abi.ts`. The host layout starts at 8 MiB
(`DEFAULT_LAYOUT_BASE`), leaving the low address space for module static/BSS
windows. `runtime-threads.wasm` is linked at `0x7F0000` (just below 8 MiB)
so its static/start data does not overlap a lifted module image at base 0;
the CP1 test module remains at 128 KiB.

Runtime imports (`env`):

| import | signature | purpose |
|---|---|---|
| `memory` | shared memory, min/max declared | single shared linear memory |
| `p2w_clock_ns` | `(clock_id: i32) -> i64` | realtime (0) / monotonic (1) ns clock for timedwait |
| `p2w_call_x86` | `(entry_addr: i32, arg: i32) -> i32` | dispatch callback used by `pthread_once` and TLS key destructors; bound by the host to the target module's `p2w_invoke` (or a lifted x86 dispatcher in CP2) |

Runtime export control helpers (not part of libc ABI but used by host):

- `p2w_runtime_init(cfg_ptr)` — called once on the main instance; validates
  magic/version/TPOFF table, initializes job queue, key table and ThreadDescs.
- `p2w_runtime_attach(cfg_ptr)` — called by every Worker instance after
  instantiation; validates config and installs the shared config pointer
  without resetting shared state.
- `p2w_thread_begin(slot)` / `p2w_thread_finish(result)` — called by a Worker
  before/after running a target entry. The cdecl frame must be inside the
  active ThreadDesc stack so the runtime can resolve the current slot from
  the caller's x86 ESP (no per-instance mutable C globals).
- `p2w_current_tid`, `p2w_current_tls_tp`, `p2w_tls_tpoff`,
  `p2w_clock_sec`, `p2w_clock_nsec`, `p2w_runtime_version`.

Each wasm module exports a mutable `__stack_pointer` global; the Worker/main
host sets it to the slot's stack top before every call (separate service stack
for runtime-threads C code, and CPU/test stack for the target module).

### RuntimeConfig / pthread_attr_t ABI

`P2wRuntimeConfig` carries `default_stack_size` (offset 76) and
`max_stack_size` (offset 80), both written from the host `stackSize` option,
plus `unaligned_lock` (72). `pthread_attr_t` is the i386 glibc 36-byte union
(`P2wPthreadAttr` in `include/p2w_runtime_abi.h`): `stacksize`, `detachstate`,
`guardsize`, `stackaddr`, sched/scope fields. `pthread_create` reads the attr:
requested stack is clamped to `[PTHREAD_STACK_MIN=16 KiB, max_stack_size]` and
applied to the ThreadDesc `stack_size/stack_top`; `detachstate` is applied to
`ThreadDesc.detach` (joinable/detached); attr=NULL uses `default_stack_size`.

### ThreadDesc (128 B, 128 B aligned)

`tid`, `state` (0 FREE, 1 RESERVED, 2 STARTING, 3 RUNNING, 4 EXITED),
`entry_addr`, `arg`, `stack_base`, `stack_size`, `stack_top`,
`tls_block`, `tls_size`, `fs_base`, `gs_base`, `detach`, `exited`,
`result`, `join_futex`, `name_ptr`, `service_stack_top`, `tls_tp`.
Slot 0 is reserved for the main thread (tid=1). `pthread_create` allocates a
FREE slot with atomic CAS, fills TLS from the templates, publishes
`STARTING` and enqueues the slot into the SAB job queue. `pthread_join`
waits on `join_futex` via `memory.atomic.wait32`; exit/reap uses atomic state
transitions. Detached threads reclaim their slot on exit.

### Job queue

`P2wJobQueue` header: `tail`, `head`, `capacity`, `mask`, `stop`
followed by `capacity` cells of `{u32 seq; u32 payload}`. Wasm producers and
the TS `SharedJobQueue` consumer use the same Vyukov protocol. The Worker
idle loop waits on the `tail` word (`Atomics.wait`) and is notified by
`memory.atomic.notify`; only worker-pool startup uses `postMessage`.

### TLS (i386 variant II, fixed static layout)

One thread TLS allocation:

```
[ module N ... module 1 (tdata/tbss, TPOFF negative from tp) ][ TCB (64B) ][ key values (64 * 4B) ]
                                                                ^ tp (= gs_base = fs_base)
```

TPOFF calculation (both `tls-layout.ts` and the runtime validation agree):

```
cursor = 0
for module i = N-1 .. 0:
  align = clamp(module.align, 16, 64) (power of two)
  cursor = alignUp(cursor + tdata_size + tbss_size, align)
  tpoff[i] = -cursor
tls_total = alignUp(cursor, 64)
```

On thread creation the full TLS slot is zeroed, each module's `.tdata` is
copied from its shared read-only template, `.tbss` stays zero and the TCB is
initialized: `tp+0 = self (=tp)`, `tp+4 = tid`, `tp+8 = errno`,
`tp+12 = flags`, `tp+16 = dtv (0)`, `tp+0x14 = stack_canary` (per-thread,
non-zero, distinct per tid/tp). `__tls_get_addr(Ti*)` returns
`tp + tpoff[module_id] + offset`; both `__tls_get_addr` and the ELF import name
`___tls_get_addr` are exported. `__atomic_unaligned_rmw` implements the
misaligned lock RMW fallback `(op,width,addr,src_lo,src_hi,exp_lo,exp_hi)->i64`
using the shared `unaligned_lock` (or a BSS fallback lock) and byte-wise
read/write, including 8-byte CAS.

### Sync object layouts (shared memory, 4-byte aligned)

- mutex (16 B): `state` (0 unlocked, 1 locked, 2 contended), `owner`,
  `recursion`, `type` (`0` normal, `1` recursive, `2` errorcheck, `3` adaptive;
  from `pthread_mutex_init` attr). Fast path is `i32.atomic.rmw.cmpxchg`;
  contention waits on the futex word. Recursive mutexes track owner/recursion
  and restore recursion across `pthread_cond_wait/timedwait`.
- cond (16 B): `seq` (futex word), `waiters`, `clock_id` (0 realtime, 1 monotonic), reserved.
- rwlock (32 B): `state` (bits 0..29 readers, bit 30 writer, bit 31 writer
  waiting), `seq` (futex word).
- sem (16 B): `count` (futex word).
- once (16 B): `state` 0/1/2 (futex word).
- key table: process-wide futex lock + 64 entries `{in_use, destructor}`;
  values are per-thread in the TLS key-value array.

## Host runtime API (app/src/runtime)

```ts
const host = await RuntimeHost.create({
  runtimeWasm: bytesRuntime,       // Uint8Array or compiled WebAssembly.Module
  targetWasm: bytesTarget,
  workerAdapter: browserWorkerAdapter, // or await createNodeWorkerAdapter()
  workerScript: new URL("./browser-worker.ts", import.meta.url),
  poolSize: 4,
  tlsModules: [{ tdata, tbssSize, align: 16 }],
})
await host.startPool()             // pre-warms P Workers (shared Memory + Module)
host.callTarget("p2w_test_mutex", ctx, 4, 10000)
await host.shutdown()
```

The host keeps `WebAssembly.Memory({shared:true})` and the compiled
`WebAssembly.Module` objects, sends them once in each Worker's init message,
and keeps hot-path coordination entirely in shared memory. Browser builds need
crossOriginIsolated (COOP/COEP) as noted in design §2.6.

## Test coverage

`node runtime/threads/test/stress.mts` runs the suite for P=2, 3 and 4
workers, all importing the same shared memory and module, covering:

- module/memory sharing and ABI/TLS layout agreement between TS and wasm
- pthread_create/join (including more threads than workers) and pthread_exit
  return values/destructors
- mutex stress, trylock (normal EBUSY + recursive nested lock/trylock),
  errorcheck EDEADLK/EBUSY/EPERM + `pthread_mutexattr_gettype`,
  condvar signal/broadcast/timedwait timeout+signal + condattr CLOCK_MONOTONIC
- `pthread_attr_*` API + stack size requests (1 MiB CThread clamp result,
  256 KiB MatQueue, 32 KiB Blobulator, 16 KiB min), defensive min/max clamp,
  detachstate at pthread_create, default/guardsize
- `pthread_mutex_timedlock`, `sem_timedwait`, `pthread_tryjoin_np`,
  `pthread_timedjoin_np`, `__errno_location`, `__pthread_key_create` alias,
  clock/time/sleep/sched/syscall(gettid/futex/getcpu)/signal stubs
- rwlock reader/writer invariant stress and try-lock errors
- counting semaphore producer/consumer stress and trywait/EAGAIN errno
- pthread_once exactly-once stress with concurrent waiters
- futex wait32/wait64 timeout/not-equal, cross-worker wait/wake
- TLS isolation via `__tls_get_addr`, TPOFF, tdata/tbss initialization,
  TCB self/tid/errno/0x14 canary checks (per-thread distinct canary), across rounds
- pthread_key create/get/set isolation and destructor execution
- pthread_detach slot reclamation and join-after-detach behavior
- unaligned atomic RMW helper (`__atomic_unaligned_rmw`) widths/ops stress
- browser smoke (Chrome 148 headless): real `browser-adapter.ts` /
  `browser-worker.ts` Worker pool P=2/3/4, shared Memory/Module, JS/wasm
  Atomics.wait/notify, module sharing probe, main-thread guard, 17 target
  steps including attr/sync_extras (see docs/verification/13)

## Known CP1 limitations / to verify later

- `lifter/` is untouched (CP0 owns atomic/TLS lowering and shared memory
  import emission). CP2 must bind lifted imports to runtime-threads exports and
  provide the lifted x86 entry call convention behind `p2w_call_x86` /
  the Worker entry dispatcher; CP1's target module uses a simple numeric entry
  dispatch (`p2w_invoke(addr, arg)`).
- `pthread_attr_t` (i386 glibc 36 B) is implemented: stacksize requests are
  clamped to `[16 KiB, max_stack_size]` (host `stackSize`; default 1 MiB) and
  applied per ThreadDesc; detachstate is honored at `pthread_create`. V13
  source check: CThread::Start clamps to >=1 MiB (MatQueue 256 KiB / Blobulator
  32 KiB pass through CThread::Start and are clamped there); direct calls in
  libMiles (16/80 KiB), Bink/RAD (32/80 KiB), libtier0/libsteam (>=1 MiB) are
  all covered. `guardsize` is recorded only (physical guard remains fixed
  4 KiB), `stackaddr` is recorded only (create still uses the slot stack
  region), attr=NULL uses the host default. Keep `stackSize >= 1 MiB` for real
  Source modules and measure high-water stack use. Errorcheck mutex is
  implemented; adaptive is treated as normal; robust/priority-inheritance and
  cooperative cancellation are not implemented (`pthread_cancel` is a stub).
- Scope of the new time/TLS/sync shims: 71 UND symbols across all 39
  Source .so (70 with relocations; `pthread_exit` is a dead import) are all
  exported by runtime-threads (0 unresolved imports; table in
  `dist/verify/13-sync-time-tls-imports.tsv`). `syscall` implements
  time/gettimeofday/gettid/futex/getcpu/clock_gettime/sched_getaffinity;
  unknown syscalls return -1/ENOSYS(38). `signal`/`sigaction`/`sigemptyset`/
  `sigaddset`/`sigprocmask` are stubs (no async delivery); `__sigsetjmp`
  returns 0 and `siglongjmp` is a no-op (crashhandler only); SysV `semget`/
  `semctl`/`semop`, `wait`/`waitpid`, `kill`/`raise` are link stubs; `alarm` stores the
  timer but does not raise SIGALRM. Impact (V13 §3.5): crashhandler Breakpad
  signals/timeouts, `CThread::Terminate` (pthread_kill), libtier0 watchdog
  (alarm), libvstdlib CProcess child wait/kill, and legacy libsteam SysV
  semaphores are functionally degraded; normal single-player execution is
  unaffected in static reachability. Calendar/format libc functions
  (`localtime`, `gmtime`, `strftime`, ...) remain CP2 host-libc shim scope.
- The runtime uses one fixed shared memory size (no `memory.grow` handling
  yet); max 2 GiB declared. Module static/BSS windows must be assigned distinct
  `--global-base` values (host layout starts at 8 MiB).
- `pthread_cond_timedwait` needs the host `p2w_clock_ns` import; a target
  using only `env.memory` must still provide the two host imports documented
  above. Source .so import no `pthread_condattr_setclock/init/destroy`
  (UND 0 across all 39); CP1 still implements condattr (clock_id 0 realtime /
  1 monotonic stored in `P2wCond`) and defaults to CLOCK_REALTIME matching
  libtier0/libsteam timedwait callers. `clock_gettime` is now exported by
  runtime-threads (id 0/1/2/3 mapped realtime/monotonic) and still has a host
  shim fallback in `wasm-imports.ts`; `p2w_clock_sec/nsec` remain realtime only.
- rwlock uses a simple wait-bit writer preference; fairness/starvation under
  heavy mixed traffic should be measured in a later gate.
- Browser Worker path is verified in Chrome 148 headless (V13, P=2/3/4) and Firefox Nightly 139.0a1 / Firefox 140.0 headless (CDP via agent-browser --cdp, 17 steps incl. attr/sync_extras). Chrome/Firefox 139 trap wasm main-thread wait; Firefox 140 allows wasm memory.atomic.wait32 on main thread (50ms block/timeout) while JS Atomics.wait still throws. The host must run inside a dedicated Worker: on the browser DOM main thread,
  wasm `memory.atomic.wait32` (pthread_join/futex/mutex/cond) traps with
  `RuntimeError: Atomics.wait cannot be called in this context` (JS
  `Atomics.wait` throws `TypeError`). `RuntimeHost.callTarget/callRuntime/
  initializeTargetOnce` now check `isBrowserMainThread()` and throw an
  explicit error naming the dedicated-Worker requirement unless
  `allowMainThreadAtomicWait` is explicitly set (which bypasses the guard and
  still hits the wasm trap in current Chrome); low-level
  `SharedJobQueue.waitOnTail` / `ThreadTable.joinWait` have the same guard.
  Node main thread allows waits. Safari is still unverified for this CP1 smoke.
- x86 `%gs:%fs` segment lowering is expected from the lifter (CP0) using
  ThreadDesc `gs_base/fs_base`; runtime-threads exposes the computed values
  and `__tls_get_addr` but does not itself patch lifted code.