# 検証 13: CP1 runtime-threads のブラウザ smoke 検証・同期/時間/TLS インポート対応・pthread_attr_t 実装

- 検証日: 2026-12-27
- 対象:
  - CP1 `runtime/threads/`(`runtime_threads.c` / `include/p2w_runtime_abi.h` / `build/runtime-threads.wasm` / `build/p2w-test-module.wasm`)
  - `app/src/runtime/`(`browser-adapter.ts`, `browser-worker.ts`, `runtime-host.ts`, `worker-main.ts`, `wasm-imports.ts`, `shared-memory-layout.ts`, `abi.ts`, `wasm-helpers.ts`, `shared-job-queue.ts`, `thread-table.ts`)
  - Source: `vendor/depots/661/27196539` の Linux ELF32 i386 共有ライブラリ **39 ユニーク**(40 ファイル、`libMiles.so` の 2 コピーは同一 sha256。`vendor/` は読み取り専用)
- 関連: `docs/design/11-multithreaded-runtime.md`、`docs/verification/10-threading-analysis.md` (V10)、`docs/verification/11-mt-design-verification.md` (V11)、`docs/verification/12-browser-wasm-threads-spike.md` (V12)、`dist/verify/13-sync-time-tls-imports.tsv`、Firefox 結果 JSON 2 件、`runtime/threads/README.md`
- 環境: Linux x86_64 (WSL2, 32 logical cores)、Ubuntu clang 18.1.3、Node v26.12.1、Bun 1.5.0、agent-browser 0.36.0、Chrome 148.0.0.0 headless(`HeadlessChrome/148.0.0.0`)。ブラウザ操作は **agent-browser CLI のみ**。

---

## 0. 結論(要約)

1. **ブラウザ smoke は PASS(RuntimeHost を dedicated Worker 内で実行)**。
   - COOP/COEP 配信で `crossOriginIsolated === true`、SAB、shared `WebAssembly.Memory`、同一 `WebAssembly.Module` の clone 共有を確認。
   - `browser-adapter.ts` + `browser-worker.ts` 経由の Worker プール **P=2, 3, 4** で 17 ステップすべて PASS(`workerErrors = []`): create/join、mutex、recursive/errorcheck mutex、**pthread_attr**、**sync_extras**、cond/rwlock/sem/once/futex、TLS、key、exit、detach、unaligned RMW。
   - JS `Atomics.wait/notify` 500 往復: timeout 0、p50 0.08 ms / p95 0.135 ms / avg 0.0875 ms / max 0.755 ms。
2. **同期・時間・TLS・signal 関連 UND シンボル 71 件を全 39 ユニーク .so で網羅集計し、未解決 0 件**。
   - 71 件中 70 件に relocation があり、残り 1 件(`pthread_exit`)は dynsym のみの dead import。
   - **71 件すべてが runtime-threads の export として解決**(実行時の env import 未解決・trap stub 行き 0)。lifter は外部関数を `env.<symbol>` import として emit し、`WasmImportResolver` が runtime export → host shim → SDL/Steam → unresolved(error/stub) の順で解決する。runtime 未登録時に host libc shim fallback があるのは 13 件(__errno_location, alarm, clock_gettime, gettimeofday, nanosleep, pthread_attr_init/destroy/setstacksize, sched_yield, sleep, syscall, time, usleep)。
   - 全 71 行の対応表: `dist/verify/13-sync-time-tls-imports.tsv`(symbol / UND unique .so 数 / relocation ファイル数 / relocation 数 / type / resolution / host_shim_fallback / note)。
3. **`pthread_attr_t` を i386 glibc ABI(36 バイト)で実装し、`pthread_create` がスタックサイズと detachstate を尊重するよう修正**。
   - `P2wPthreadAttr`(36 B、`P2W_PTHREAD_ATTR_SIZE`)、runtime config に `default_stack_size`(76)/`max_stack_size`(80)を追加。
   - `pthread_attr_init/destroy/setstacksize/getstacksize/setdetachstate/getdetachstate/setguardsize/getguardsize/setstack/getstack/setschedparam/getschedparam/setinheritsched/getinheritsched/setscope/getscope` を export。
   - `pthread_create` は attr の stacksize を `[PTHREAD_STACK_MIN=16 KiB, max_stack_size]` に clamp して ThreadDesc の `stack_size/stack_top` に適用し、detachstate(JOINABLE=0 / DETACHED=1)を `ThreadDesc.detach` に反映。attr=NULL は host default。
   - CThread::Start の下限 1 MiB clamp、MatQueue 256 KiB、Blobulator 32 KiB、Miles/Bink 16/32/80 KiB の要求をテストで確認(256/32 KiB は CThread::Start 経由で 1 MiB に clamp されるのが実バイナリの挙動、runtime は直接 attr 値も clamp して尊重)。
4. **mutex/condattr/gettype の不足確認と実装**。
   - UND: `pthread_condattr_*` 0 件、`pthread_mutexattr_gettype` 0 件、`pthread_attr_setdetachstate` 0 件、`pthread_attr_init/setstacksize/destroy` はそれぞれ 5 ファイルに relocation(合計 6 ファイル中 crashhandler は dead import)。`pthread_mutexattr_settype` は 27 ファイル・223 call site すべて type=1(RECURSIVE)。
   - 不足分を実装: `pthread_condattr_init/destroy/setclock/getclock/setpshared/getpshared`(clock_id を `P2wCond` に保存し timedwait が REALTIME/MONOTONIC を選択)、`pthread_mutexattr_gettype/setpshared/getpshared`、errorcheck mutex の lock(EDEADLK)/trylock(EBUSY)/unlock(EPERM)、`pthread_mutex_timedlock`、`sem_timedwait`、`pthread_tryjoin_np/timedjoin_np`。
5. **ブラウザ main thread の wait ガードを確認・明示エラー化**。
   - `RuntimeHost.callTarget/callRuntime/initializeTargetOnce` は browser DOM main thread(`window`+`document` 存在)で明示的な Error を投げる(`allowMainThreadAtomicWait: true` でガード解除可)。
   - 低レベル API `SharedJobQueue.waitOnTail` / `ThreadTable.joinWait` も `assertBlockingWaitAllowed` で同様に明示エラー。
   - ブラウザ smoke で、デフォルト時に `callRuntime(__futex_wait32)` がガード Error(「browser main thread」「dedicated Worker」を含む)になり、`allowMainThreadAtomicWait: true` 時は従来どおり wasm `RuntimeError: Atomics.wait cannot be called in this context` で trap することを両方確認。
6. **テスト結果**: Node stress P=2/3/4 PASS、ブラウザ smoke P=2/3/4(17 ステップ)PASS、`pnpm --filter app check` PASS、`pnpm --filter app test --run` 8 files / 38 tests PASS。

7. **Firefox Nightly 139.0a1(Linux x64 headless, CDP 経由 agent-browser)でもブラウザ smoke 全 17 ステップが PASS**。P=2/3/4 すべて `workerErrors=[]`、shared Memory/Module 共有 `combinedAdd=2`。Chrome との主な差は main-thread JS `Atomics.wait` のメッセージ(`TypeError: waiting is not allowed on this thread`)と、ガードをバイパスした wasm `memory.atomic.wait32` も `TypeError: waiting is not allowed on this thread` で trap する点(Chrome は `RuntimeError: Atomics.wait cannot be called in this context`)。JS `Atomics.wait/notify` 500 往復は Firefox p50 0.08ms / p95 0.12ms / avg 0.090ms / max 0.98ms(timeout 0)、Chrome p50 0.08ms / p95 0.13ms / avg 0.085ms / max 0.57ms でほぼ同等。**Firefox 140.0 は wasm main-thread wait が動作し 50ms 待機して `result=2`(timed-out)を返した**(JS `Atomics.wait` は依然 TypeError)。139/140 とも RuntimeHost の明示ガードは同一メッセージで機能。
8. **Soak**: `/tmp/opencode/soak-30min.log` で Node stress を 05:37:11 から連続実行し、5 分以上(記録時点で 628 秒・324 イテレーション)すべて rc=0・`ALL RUNTIME THREADS STRESS TESTS PASSED`。30 分ループはバックグラウンド継続中。
9. **signal/longjmp/SysV sem スタブの実使用**: 実呼び出しは crashhandler と旧 libsteam のみ(crashhandler の sem* は dead import)。通常の PC 単体プレイ経路ではクラッシュ・デッドロックは起きないが、(a) crashhandler のシグナルハンドラ/`__sigsetjmp`+`siglongjmp`/`alarm`(SIGALRM)が機能しない、(b) libtier0 `CThread::Terminate` の `pthread_kill(SIGKILL)` がスレッドを止めない、(c) libtier0 watchdog の `alarm` が発火しない、(d) libvstdlib CProcess の SIGCHLD/wait/kill が機能しない、(e) libsteam の SysV semaphore(`CSemaphore`/`CleanupSemaphores`)が no-op、の機能欠落がある(§3.5)。

---

## 1. 成果物・ビルド

- ブラウザ harness: `runtime/threads/test/browser/`(`main.ts`, `coordinator.ts`, `index.html`, `server.ts`, `run.sh`)。実行時のビルド出力は `/tmp/opencode/runtime-browser-smoke/site`。
- 生のブラウザ結果: `dist/verify/13-runtime-threads-browser-smoke-results.json`(最新 17 ステップ版)。
- シンボル対応表: `dist/verify/13-sync-time-tls-imports.tsv`(71 行)。
- ビルド出力(2026-12-27 最終ビルド、clang 18.1.3):

| ファイル | サイズ | sha256 |
|---|---:|---|
| `runtime/threads/build/runtime-threads.wasm` | 25,566 B | `2af41f8c780b4f8fd91c47526f9a6e111c68f28e3c9cff25a886bd97a1705cbb` |
| `runtime/threads/build/p2w-test-module.wasm` | 35,209 B | `01f34ab1bb797fe91af7c99986bc15faaa9640f4b210c35efd4f1e383ef63dcc` |

---

## 2. ブラウザ smoke 結果(Chrome 148 headless)

### 2.1 ケイパビリティ / shared Memory・Module

`crossOriginIsolated: true`、`hasSharedArrayBuffer: true`、`hasAtomics: true`、共有 Memory の buffer が SAB。共有 `runtimeModule`/`targetModule`/`memory` を 2 本の Blob Worker に postMessage して instantiate し、共有 Memory の probe word に `Atomics.add`: 両 Worker とも `bufIsSab: true`, `moduleIsModule: true`, `targetIsModule: true`, `combinedAdd: 2`。

### 2.2 Worker プール(P=2/3/4)

`RuntimeHost` を coordinator dedicated Worker 内で生成し、`browser-worker.js`(`browser-worker.ts` の実バンドル)を P 本起動。`stackSize: 1 MiB`, `maxThreads: max(16, P+4)`, `tlsModules` 2 モジュール。

| poolSize | startPoolMs | 合計 ms | create_join | mutex | recursive_mutex | pthread_attr | sync_extras | cond | futex | tls | detach | unaligned_rmw | 結果 |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 2 | 17.97 | 300.35 | 1.50 | 4.63 | 5.36 | 1.45 | 160.91 | 51.68 | 23.25 | 1.11 | 13.38 | 1.29 | PASS |
| 3 | 18.94 | 296.36 | 1.17 | 2.77 | 4.72 | 2.36 | 159.07 | 52.73 | 22.70 | 1.20 | 12.96 | 0.48 | PASS |
| 4 | 22.76 | 307.21 | 1.98 | 4.51 | 5.38 | 2.34 | 160.17 | 53.03 | 22.70 | 1.35 | 12.95 | 0.66 | PASS |

(rwlock / sem / once / keys / exit / runtime_version / tls_tpoff も全 P 通過。`sync_extras` は timedlock 50ms・sleepy 30ms 等の実時間待機を含むため約 160ms。タイミング値は実行ごとに変動し、生値は `dist/verify/13-runtime-threads-browser-smoke-results.json` を参照。)

追加テスト内容:
- `p2w_test_attr`: attr API の default/get/set、無効値 EINVAL、raw attr の min clamp(4 KiB → 16 KiB)、max clamp(max_stack 超 → max_stack)、32 KiB / 16 KiB / 256 KiB / 1 MiB の各要求で `p2w_current_stack_size` が clamp 結果と一致、detachstate=1 で作成した thread の join が ESRCH/EINVAL になり slot が解放されること。
- `p2w_test_sync_extras`: `pthread_mutexattr_gettype`、errorcheck mutex(EDEADLK/EBUSY/EPERM)、condattr CLOCK_MONOTONIC の timedwait timeout 110、pthread_mutex_timedlock timeout 110→取得、sem_timedwait timeout errno 110→成功、pthread_tryjoin_np/timedjoin_np、`__errno_location`、`__pthread_key_create` alias、clock/time/gettimeofday/nanosleep/usleep/sleep/alarm/clock、sched_yield/priority min/max、pthread_getschedparam/setschedparam/setaffinity_np/setname_np/kill/cancel、syscall(gettid/getcpu/futex wait timeout+futex wake/time/clock_gettime)、signal/__sigsetjmp 系スタブ。
- JS `Atomics.wait/notify`: 2 Worker 500 往復 timeouts 0(p50 0.08 ms, p95 0.135 ms, avg 0.0875 ms, max 0.755 ms)。
- wasm `memory.atomic.wait32/notify` は futex/mutex/cond/tls テスト経由で確認。

### 2.3 main thread の制約と API ガード

| 操作 | 結果 |
|---|---|
| main thread JS `Atomics.wait` | `TypeError: Atomics.wait cannot be called in this context` |
| main thread の `RuntimeHost.callRuntime(...)`(デフォルト) | 明示 Error: `callRuntime(__futex_wait32): blocking wasm Atomics.wait is unavailable on the browser main thread; instantiate RuntimeHost inside a dedicated Worker (Game/Logic Worker)` |
| 同上で `allowMainThreadAtomicWait: true` | ガードをバイパスし wasm が `RuntimeError: Atomics.wait cannot be called in this context` で trap(Chrome 148 では未だ wait 不可) |
| dedicated Worker(coordinator)上の RuntimeHost | 全 17 ステップ PASS(P=2,3,4) |

実装: `RuntimeHost.assertWaitContext`(`callTarget`/`callRuntime`/`initializeTargetOnce`)、`wasm-helpers.ts` の `isBrowserMainThread`/`assertBlockingWaitAllowed`(`SharedJobQueue.waitOnTail`/`ThreadTable.joinWait` 用)。Node main thread は `window`/`document` がないため許可される。

### 2.4 Firefox Nightly 139.0a1 / Firefox 140.0 との差分

V12 手順に従い、Firefox は agent-browser 組み込み engine ではなく CDP 残存ビルドを別途 headless 起動し、`agent-browser --cdp <port> eval` で回収した(ページは Firefox 起動 URL で直接ロード。`agent-browser open` は V12 同様ロード待ちタイムアウトするため使わない)。

- 使用バイナリ: `/tmp/opencode/ffn/firefox/firefox` = **Mozilla Firefox 139.0a1**(Linux x64 headless)、`/tmp/opencode/firefox140/firefox/firefox` = **Mozilla Firefox 140.0**。
- profile の `user.js`: `user_pref("remote.active-protocols", 3);`(139/140 共通)、fission 無効化等。CDP ポート 9226(139)/9228(140)。
- サーバ: `runtime/threads/test/browser/server.ts` を 127.0.0.1:8792 で起動(COOP/COEP あり)。
- 生結果: `dist/verify/13-firefox-runtime-threads-browser-smoke-results.json`(139)、`dist/verify/13-firefox140-runtime-threads-browser-smoke-results.json`(140)。

| 項目 | Chrome 148.0.0.0 | Firefox Nightly 139.0a1 | Firefox 140.0 |
|---|---|---|---|
| crossOriginIsolated / SAB / shared Wasm Memory | true / true / true | true / true / true | true / true / true |
| main thread JS `Atomics.wait(T=0)` | `TypeError: Atomics.wait cannot be called in this context` | `TypeError: waiting is not allowed on this thread` | 同左(139 と同じ) |
| guard なし/通常 `RuntimeHost.callRuntime` | 明示 Error(browser main thread / dedicated Worker) | 同左 | 同左 |
| `allowMainThreadAtomicWait: true` で wasm `memory.atomic.wait32` | `RuntimeError: Atomics.wait cannot be called in this context` | `TypeError: waiting is not allowed on this thread`(約 0.08ms で即エラー) | **`result=2`(timed-out、50.22ms 実待機)** = wasm main-thread wait が動作 |
| Worker プール P=2 / 3 / 4 | 17 ステップ全 PASS、`workerErrors=[]`、`combinedAdd=2` | 17 ステップ全 PASS(P=2/3/4)、`workerErrors=[]`、`combinedAdd=2` | 17 ステップ全 PASS(P=2/3/4)、`workerErrors=[]`、`combinedAdd=2` |
| P=2 startPool / 合計 ms | 18.21 / 309.07 | 26.28 / 322.06 | 31.96 / 326.50 |
| P=3 startPool / 合計 ms | 21.37 / 300.16 | 23.46 / 340.70 | 54.00 / 391.54 |
| P=4 startPool / 合計 ms | 21.01 / 309.25 | 26.98 / 347.82 | 31.68 / 372.64 |
| JS Atomics.wait/notify 500 往復 p50 / p95 / avg / max (ms) | 0.085 / 0.135 / 0.089 / 0.515 | 0.080 / 0.120 / 0.090 / 0.980 | 0.100 / 0.160 / 0.100 / 0.520 |
| 往復 timeouts | 0 | 0 | 0 |

- Firefox 139 の `mainThreadWasmWait` は `TypeError`(`waiting is not allowed on this thread`)、Firefox 140 は wasm `memory.atomic.wait32` が main thread で 50ms ブロックして timed-out を返した。**Chrome 148 と Firefox 139 は wasm main-thread wait 不可、Firefox 140 は許可**という差があるが、JS `Atomics.wait` は Firefox 140 でも不可、かつ RuntimeHost の明示ガードはデフォルトで全ブラウザ main thread に適用されるため、dedicated Worker 配置を維持する方針は変わらない(設計 §1.2/§2.6)。
- Firefox は `sync_extras`(実時間待機)が 159〜161ms、`mutex`/`recursive_mutex` が Chrome よりやや重い傾向(1.2〜2.6 倍)だが、17 ステップ・P=2/3/4 のデータ整合性はすべて一致。Firefox 側の `workerSlotCount`・TLS/atomic 分離にエラーなし。
- CDP の制限(V12 同様): Firefox は `agent-browser open` の load 待ちと screenshot が CDP 制約で使えないため、起動 URL ロード + `--cdp eval` 回収で検証した。

---

## 3. Source .so の同期・時間・TLS UND シンボル対応

方法: 39 ユニーク .so の `readelf -Ws --dyn-syms` の UND 集合と `readelf -rW` の relocation(pyelftools で symbol 別に集計)を突合。`vendor/` は読み取り専用。主な対象パターン: `pthread_*`, `sem_*`, `semget/semctl/semop`, `sched_*`, `clock*`, `nanosleep/usleep/sleep/alarm/syscall`, `futex*`, `*tls_get_addr`, `__pthread_key_create`, `__errno_location`, `sig*`, `kill/raise`, `wait/waitpid`, `time/gettimeofday`。

### 3.1 集計結果

- ユニーク UND シンボル: **71**
- relocation あり: **70**(relocation 合計は TSV の `relocs` 列)
- relocation なし(dead import): 1(`pthread_exit`, crashhandler のみ)
- 個別ファイルで dead import の例: crashhandler の `pthread_attr_init/setstacksize`(`pthread_create` も)、`pthread_cond_timedwait`、`pthread_cond_init/signal`、`pthread_mutexattr_destroy`、`pthread_getschedparam`、crashhandler/libsteam の `semget/semctl/semop` 等。lifter は relocation ベースで import を作るため、dynsym のみの dead import は `env.<symbol>` にならない。
- **runtime-threads の function export は 124 個**。上記 71 シンボルはすべて export 済みで、`WebAssembly.Module.imports` に対する `runtimeExportNameSet(runtimeModule)` で不足 0。
- **未解決(実行時に trap stub に行く)シンボル: 0**。

グループ別内訳(詳細は `dist/verify/13-sync-time-tls-imports.tsv`):

| グループ | シンボル数 | 例 | 解決層 |
|---|---:|---|---|
| pthread sync(mutex/cond/rwlock/once/attr 含む) | 16 | pthread_mutex_lock, pthread_cond_timedwait, pthread_once, pthread_mutexattr_settype | runtime export |
| pthread その他(thread/TLS key/sched/kill 等) | 21 | pthread_create, pthread_join, pthread_attr_init/setstacksize/destroy, pthread_key_create, pthread_tryjoin_np, pthread_mutex_timedlock | runtime export |
| sem / SysV sem | 9 | sem_wait, sem_timedwait, semget, semctl, semop | runtime export(SysV は stub) |
| sched_* | 3 | sched_yield, sched_get_priority_min/max | runtime export |
| clock* | 2 | clock_gettime, clock | runtime export |
| time / sleep / syscall | 7 | time, gettimeofday, nanosleep, usleep, sleep, alarm, syscall | runtime export(alarm は stub) |
| TLS / errno / key alias | 3 | ___tls_get_addr, __errno_location, __pthread_key_create | runtime export |
| signal | 7 | signal, sigaction, sigemptyset, sigaddset, sigprocmask, __sigsetjmp, siglongjmp | runtime export(stub) |
| process wait / kill | 3 | wait, waitpid, kill | runtime export(stub, ECHILD/0) |

### 3.2 lifter / ホスト shim との解決経路

1. **lifter**: `reloc.rs` が未定義関数シンボル(relocation シンボル)に合成 stub アドレスを割り当て、`wasm.rs` が `import "env" "<symbol>" (func (param i32 esp) (result i32 eax))` を生成する。TLS は `R_386_TLS_DTPMOD32/DTPOFF32` 等を lift 時に適用し、`___tls_get_addr` 自体は `env.___tls_get_addr` import のまま。`__atomic_unaligned_rmw` は atomics emitter が `env.__atomic_unaligned_rmw` として要求(runtime export 済み)。
2. **WasmImportResolver(`app/src/runtime/wasm-imports.ts`)**: `runtimeExportNames` → host libc shims → SDL/Steam → `hostFunctions` → unresolved の順で解決。既定 `unresolvedPolicy="error"` は `UnresolvedWasmImportsError`(boot 時)、`"stub"` は `env.<symbol>` 呼び出し時に Error(trap 相当)。`createHostLibcShims` の fallback は上記 13 シンボル(`__errno_location`, `alarm`, `clock_gettime`, `gettimeofday`, `nanosleep`, `pthread_attr_init/destroy/setstacksize`, `sched_yield`, `sleep`, `syscall`, `time`, `usleep`)。runtime export が常に優先される。
3. **runtime-threads**: 上記 71 シンボルすべてを export。time/syscall 系は host import `p2w_clock_ns`(realtime/monotonic)を使い、syscall は i386 番号 13(time)/78(gettimeofday)/158(sched_yield)/224(gettid)/240(futex)/242(sched_getaffinity)/265(clock_gettime)/318(getcpu)を処理し、未知番号は -1/ENOSYS(38)。TLS は `__tls_get_addr`/`___tls_get_addr`、`__errno_location`(TCB+8)、`__pthread_key_create`(alias)を export。
4. **スタブ扱い(リンクは通るが意味論限定)**: `signal/sigaction/sigemptyset/sigaddset/sigprocmask`(非同期配送なし)、`__sigsetjmp`(`return 0`)/`siglongjmp`(no-op)、`alarm`(`SIGALRM` なし)、`semget/semctl/semop`(SysV sem スタブ)、`wait/waitpid`(-1/ECHILD)、`pthread_cancel`(0)、`pthread_kill`(0)、`pthread_setname_np/setaffinity_np/setschedparam/getschedparam`(0/固定値)。
5. **対象外(CP2 host-libc shim 側)**: カレンダー/フォーマット系 libc 時間関数(`localtime` 14 ファイル、`gmtime` 7、`strftime` 4、`__strftime_l` 3、`ctime` 3、`mktime` 3、`asctime` 5、`localtime_r`/`gmtime_r`/`strptime`/`timegm` 等)は runtime-threads のスレッドプリミティブ外。これらは `wasm-imports.ts` の host libc shim 側で解決する(現在の実装にも `localtime/gmtime/asctime/ctime_r/timegm` 等の一部が追加済みだが、CP2 側の継続整備対象)。`__timezone`/`timezone` は data import。

### 3.3 pthread_attr_t(i386 glibc ABI)

- i386 glibc `pthread_attr_t` は `__SIZEOF_PTHREAD_ATTR_T = 36`(union、alignment 4)。`include/p2w_runtime_abi.h` に `P2wPthreadAttr`(36 B: stacksize/detachstate/guardsize/stackaddr/sched_priority/inheritsched/scope/cpuset_size/reserved)を定義し、`_Static_assert(sizeof == 36)`。
- runtime config に `default_stack_size`(76)と `max_stack_size`(80)を追加(`shared-memory-layout.ts` が host `stackSize` を書き込む; validate_config は `default >= 16 KiB` かつ `max >= default` を要求)。
- `pthread_create`: attr の `detachstate` を検証(0/1 以外 EINVAL)、`stacksize` を `[16384, max_stack_size]` に clamp、16B に切り下げて `ThreadDesc.stack_size` と `stack_top = stack_base + effective` に反映、`detach = (detachstate == DETACHED)`。attr=NULL は `default_stack_size`。`pthread_attr_setstacksize` は `< 16 KiB` を EINVAL、`pthread_attr_getstacksize` は未設定時に host default を返す。
- 確認した要求サイズ(V13):
  - CThread::Start(libtier0 0x171ed-0x17201 / libsteam 0x25a760): `max(arg, 0x100000)` = 最小 1 MiB。engine の CThread::Start 呼び出しは 0 を渡すため 1 MiB。
  - MatQueue: materialsystem の params stackSize 0x40000(256 KiB)だが CThread::Start 経由で 1 MiB に clamp。
  - Blobulator: client の params stackSize 0x8000(32 KiB)だが同じく CThread::Start 経由で 1 MiB に clamp。
  - 直接 `pthread_create` に attr を渡すもの: engine/valve_avi Bink/RAD(0x8000 / 0x14000)、libMiles rrThreadCreate(0x4000 / 0x14000)、libtier0/libsteam(clamp 後 >=1 MiB)。crashhandler は UND のみで relocation なし。
- テスト `p2w_test_attr` で、デフォルト、set/get、無効値 EINVAL、1 MiB / 256 KiB / 32 KiB / 16 KiB 要求、raw attr の 4 KiB min clamp→16 KiB、max_stack 超要求→max_stack clamp、detachstate=1 の slot 再利用を検証。

### 3.4 mutex 種別・condattr・gettype

- `pthread_mutexattr_settype`: 27 ユニーク .so・全 223 call site が type=1(`PTHREAD_MUTEX_RECURSIVE`)。recursive は前回実装済み。今回は errorcheck(type=2)の EDEADLK/EBUSY/EPERM を実装(`mutex_lock_obj`/`mutex_unlock_obj`/`trylock`)。adaptive(type=3)は通常扱い、robust/priority-inheritance は未実装。
- `pthread_mutexattr_gettype` / `setpshared/getpshared`: UND 0 件だが export。mutexattr は 4 B、type を下位 2 bit、pshared を 0x100 に保存。
- `pthread_condattr_*`: UND 0 件だが export。attr は 4 B、clock_id(0 realtime/1 monotonic)と pshared を保存。`pthread_cond_init` が `P2wCond.clock_id` に設定し、`pthread_cond_timedwait` はその clock で絶対時刻を比較(Source は全て既定 realtime)。テストで monotonic condattr + 20ms timeout を確認。
- `pthread_mutex_timedlock` / `sem_timedwait` / `pthread_tryjoin_np` / `pthread_timedjoin_np`: 前回未 export だった UND を runtime に実装(realtime abstime、ETIMEDOUT=110、tryjoin は EBUSY=16)。

### 3.5 signal / longjmp / SysV sem スタブの実使用と実害判定

全 39 ユニーク .so の UND と relocation サイトを確認(TSV の該当行参照):

| シンボル | UND ファイル数 / reloc ファイル数 | 実使用箇所 |
|---|---:|---|
| `signal` | 2 / 2 | crashhandler(0xc474 等、Breakpad のハンドラ設定)、libsteam(0x25b777: `signal(SIGPIPE, SIG_IGN)` の static ctor) |
| `sigaction` | 2 / 2 | crashhandler(0xc1c8 等、SIGSEGV/ABRT/FPE/ILL/BUS と SIGALRM を設定)、libvstdlib(0x255c5: SIGCHLD=17) |
| `sigemptyset/sigaddset/sigprocmask` | 3/3, 3/3, 2/2 | crashhandler(sigset 構築)、libvstdlib(0x255d0-0x255e7: SIGCHLD 解除)、dedicated(0x5e125 等 7 箇所: SIGTTOU=22 関連のマスク) |
| `__sigsetjmp` / `siglongjmp` | 1 / 1(両方 crashhandler のみ) | crashhandler 0x23da4 / 0x2380b(Breakpad の SIGALRM タイムアウト用 setjmp/longjmp) |
| `semget/semctl/semop` | 2 / 1(実 relocation は **libsteam のみ**; crashhandler は UND のみで reloc 0 の dead import) | libsteam 0x253654/0x25367f/0x25384b 等(`CleanupSemaphores`, `common::CSemaphore` 多数) |
| `alarm` | 2 / 2 | libtier0 `BeginWatchdogTimer` 0x1622f / `EndWatchdogTimer` 0x16246(engine 0x49b27d, 0x4cad89 が呼ぶ)、crashhandler 0x23e2f/0x23ed6 等 |
| `pthread_kill` | 2 / 1 | libtier0 `CThread::Terminate` 0x18460 → `pthread_kill(thread, 9)` |
| `kill` | 5 / 4 | libvstdlib 8 箇所(CProcess 系)、dedicated 2 箇所、libsteam 0x1e329a 等(CPipeComm の存在確認)、libsteam_api 1 箇所; crashhandler は dead import |
| `pthread_cancel` | 6 / 6 | 実 PLT call は libsteam 0x25a2b5/0x25a3fa の 2 箇所のみ。client/server の 270 箇所ずつと libsteam_api_linux の 45 箇所は `mov edx, pthread_cancel; test edx,edx` の weak シンボル存在チェック(R_386_32。呼び出しではない)。crashhandler/vaudio_speex は GLOB_DAT |
| `raise` | 0 / 0 | UND なし(export は追加済み) |

実害判定:

1. **crashhandler(Breakpad)**: `sigaction`/`signal` はハンドラを実際には登録せず(常に 0 を返す)、`alarm` は SIGALRM を発火せず、`__sigsetjmp` は常に 0 を返し `siglongjmp` は no-op。そのため wasm 内でネイティブシグナル相当が発生しても Breakpad のシグナルハンドラ/タイムアウト保護は動かない。通常実行の機能には影響せず、クラッシュレポート機能の制約。
2. **libtier0 `CThread::Terminate`**: `pthread_kill(thread, 9=SIGKILL)` が no-op のため、対象スレッドは終了しない(`pthread_kill` スタブは 0 を返す)。エンジン/ミドルウェアが `Terminate` を呼ぶ経路では注意が必要。
3. **libtier0 Watchdog**: `BeginWatchdogTimer`/`EndWatchdogTimer` は `alarm` を使う(engine の 2 箇所から呼ばれる)。`alarm` スタブは秒数を保存するだけで SIGALRM を配送しないため、ハング時の強制終了/タイムアウトは発生しない(通常プレイは継続)。
4. **libvstdlib CProcess/CProcessUtils と dedicated**: `signal/sigaction(SIGCHLD)`、`wait/waitpid`(-1/ECHILD)、`kill`(0)の組み合わせは、子プロセスの生成・待機・kill を行う `IProcessUtils/CProcessPipeRead` 系で実動作しない。dedicated の SIGTTOU マスクは no-op だが、シグナル配送自体がない現状では通常起動への影響は小さい。
5. **libsteam(旧 Steam2/Gazelle)**: `common::CSemaphore`/`CleanupSemaphores` が SysV `semget/semctl/semop` を多用。スタブは `semget=0`(全 semid が 0)、`semctl/semop=0`(no-op)なので相互排他/待機が無効。`signal(SIGPIPE, SIG_IGN)` は no-op で実害なし。V10 の通り libsteam は 661 の NEEDED グラフに現れない旧ライブラリなので、現在の Portal 2 実行への影響は低い。
6. **client/server の `pthread_cancel` 参照**: すべて weak シンボルアドレス判定であり、実キャンセル呼び出しではない。スタブ関数のアドレスが非0なので判定は成立する。

結論: 通常の Portal 2 単体プレイのスレッド/同期経路では、これらのスタブが原因のクラッシュ・デッドロックは確認されない。一方、クラッシュレポート、CThread::Terminate、ウォッチドッグ、子プロセス管理、旧 libsteam の SysV semaphore は**機能欠落**として残る(CP2 の host shim/シグナル配送設計で解消が必要)。

---

## 4. テスト結果

- `./runtime/threads/build.sh`: 成功(warnings なし)。
- `node runtime/threads/test/stress.mts`: P=2, 3, 4 すべて PASS(attr/sync_extras/recursive/unaligned を含む)。
- Firefox Nightly 139.0a1(headless, `agent-browser --cdp`): P=2, 3, 4 すべて 17 ステップ PASS、`workerErrors=[]`。Firefox 140.0 も同様に全 PASS。
- Soak(`/tmp/opencode/soak-30min.log`): 05:37:11 開始、05:47 時点で **324 イテレーション / 628 秒連続、rc=0 全件、失敗 0**。30 分ループは継続実行中。
- ブラウザ smoke(`agent-browser`, Chrome 148 headless): P=2, 3, 4 すべて 17 ステップ PASS、`workerErrors=[]`、main-thread ガード Error 確認、`allowMainThreadAtomicWait` 時の raw wasm trap 確認。
- `pnpm --filter app check`: 75 files formatted、64 files lint/type pass。
- `pnpm --filter app test --run`: 9 test files / 44 tests PASS(既存 app テスト + CP2 loader テスト + 追加した main-thread guard 単体テスト)。

---

## 5. 制約・未検証事項

- **ブラウザ main thread wait**: Chrome 148 / Firefox Nightly 139 で JS `Atomics.wait` は TypeError、wasm `memory.atomic.wait32` は Chrome が `RuntimeError`、Firefox 139 が `TypeError: waiting is not allowed on this thread`。Firefox 140 は wasm wait が main thread でブロックし timed-out を返す(JS `Atomics.wait` は不可)。RuntimeHost/低レベル wait API はデフォルトで明示 Error を投げ、`allowMainThreadAtomicWait: true` は実験的なオプトアウト。Safari は未検証。
- **環境**: Chrome 148.0.0.0 と Firefox Nightly 139.0a1 / Firefox 140.0(Linux x86_64 headless, CDP 経由)、WSL2。物理 GPU・モバイル・Windows/macOS・Safari は未検証。
- **スタック**: per-thread stacksize/detachstate は反映されるが、`guardsize` は記録のみ(物理 guard はレイアウト固定の 4 KiB)、`stackaddr` は記録のみ(create は slot stack region を使用)。max clamp は host `stackSize`(既定 1 MiB)で、上限を超える要求は silently clamp される。実 lifted code のスタック high-water は未計測。`CreateSimpleThread`(attr=NULL)は host default 1 MiB を使う。
- **時間/信号/SysV スタブ**: `signal`/`sigaction`/`sigprocmask` は非同期配送なし、`__sigsetjmp`/`siglongjmp` は保存/復帰を実装せず(crashhandler 専用)、`alarm` は SIGALRM を発火しない、`semget/semctl/semop` は SysV セマンティクスなし、`wait/waitpid` は ECHILD を返す、`pthread_cancel` はキャンセルを行わない。`syscall` は上記番号以外 ENOSYS。
- **mutex**: errorcheck/recursive は実装、adaptive は normal 扱い、robust/priority inheritance/cancel cleanup は未実装。`pthread_mutex_timedlock` のタイムアウト時の状態語は contended のまま残るが unlock で notify される(テスト済み)。
- **calendar/format libc**: `localtime/gmtime/strftime/mktime/...` は CP2 host libc shim の責務(一部は `wasm-imports.ts` に実装済み)。TSV の 71 シンボルには含めていない。
- **ブラウザ harness**: Bun 1.5.0 で `app/src/runtime` の TS を直接バンドル。Cloudflare/Vite 本番配信の COOP/COEP 設定は未変更・未検証。
- **長時間安定性**: 30 分 soak をバックグラウンド実行中(`/tmp/opencode/soak-30min.log`)。本文執筆時点で 5 分超(628 秒 / 324 iter)すべて PASS。30 分満了時点の最終確認はログ参照。
- **signal/longjmp/SysV sem スタブ**: §3.5 の通り通常プレイは成立するが、Breakpad のシグナル/タイムアウト、CThread::Terminate、watchdog、CProcess の child 管理、libsteam の SysV semaphore は機能欠落。libsteam は 661 の NEEDED 外。

---

## 6. 再現手順

```sh
cd /home/ubuntu/portal2web

# 1) runtime/test wasm をビルド
./runtime/threads/build.sh

# 2) Node stress(P=2/3/4、attr/sync_extras/recursive/unaligned 含む)
node runtime/threads/test/stress.mts

# 3) app check / test
pnpm --filter app check
pnpm --filter app test --run

# 4) ブラウザ smoke(COOP/COEP、Chrome 148 headless、agent-browser CLI)
SITE=/tmp/opencode/runtime-browser-smoke/site runtime/threads/test/browser/run.sh
bun runtime/threads/test/browser/server.ts 8791 /tmp/opencode/runtime-browser-smoke/site >/tmp/opencode/runtime-browser-smoke/server.log 2>&1 &
agent-browser --session p2wrt open http://127.0.0.1:8791/
# window.__state.done === true を待つ
agent-browser --session p2wrt eval 'JSON.stringify({done:window.__state.done,phase:window.__state.phase,error:window.__state.error})'
agent-browser --session p2wrt eval 'JSON.stringify(window.__results)'
```

Firefox 追加検証(139.0a1 / 140.0 は CDP が残る別バイナリを headless 起動):

```sh
mkdir -p /tmp/opencode/ffnprofile-runtime
printf 'user_pref("remote.active-protocols", 3);\n' > /tmp/opencode/ffnprofile-runtime/user.js
MOZ_HEADLESS=1 /tmp/opencode/ffn/firefox/firefox --headless --no-remote \
  --profile /tmp/opencode/ffnprofile-runtime --remote-debugging-port=9226 \
  http://127.0.0.1:8792/ &
agent-browser --session ffr --cdp 9226 eval 'JSON.stringify(window.__results)'
# Firefox 140.0 は /tmp/opencode/firefox140/firefox/firefox + ポート 9228
```

Soak(5 分以上、30 分ループはバックグラウンド):

```sh
# 1 イテレーション約 2 秒。ログ: /tmp/opencode/soak-30min.log
while :; do node runtime/threads/test/stress.mts; sleep 1; done
```

期待値: `capabilities.crossOriginIsolated === true`、`mainThreadGuard.error` に「browser main thread」と「dedicated Worker」、`mainThreadWasmWait.error` に `RuntimeError: Atomics.wait cannot be called in this context`(Chrome)/`TypeError: waiting is not allowed on this thread`(Firefox 139。140 は `result=2`)、`pools` が P=2,3,4 の 3 要素で各 `workerErrors === []`・17 ステップ全部通過・`moduleSharing.combinedAdd === 2`。

シンボル対応表は `vendor/depots/661/27196539` の 39 ユニーク .so に対する `readelf -Ws --dyn-syms` / `readelf -rW` / pyelftools 集計から生成し、`runtime/threads/build/runtime-threads.wasm` の function exports と突合して未解決 0 を確認した。

---

## 7. 参照

- 設計書: `docs/design/11-multithreaded-runtime.md` §1.2 / §1.4 / §2.3 / §2.4 / §2.6 / §5.3
- CP1: `runtime/threads/README.md`、`runtime/threads/include/p2w_runtime_abi.h`、`runtime/threads/src/runtime_threads.c`、`runtime/threads/test/stress.mts`、`runtime/threads/test/browser/`
- 検証データ: `dist/verify/13-runtime-threads-browser-smoke-results.json`、`dist/verify/13-firefox-runtime-threads-browser-smoke-results.json`、`dist/verify/13-firefox140-runtime-threads-browser-smoke-results.json`、`dist/verify/13-sync-time-tls-imports.tsv`
- 関連検証: `docs/verification/10-threading-analysis.md` (V10)、`docs/verification/11-mt-design-verification.md` (V11)、`docs/verification/12-browser-wasm-threads-spike.md` (V12)