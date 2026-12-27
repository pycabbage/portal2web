# 検証 11: マルチスレッド実行詳細設計の「要検証」項目 実測検証

- 検証日: 2026-12-27
- 対象設計書: `docs/design/11-multithreaded-runtime.md` (v1、V12 のブラウザ検証反映後)
- 対象バイナリ: `vendor/depots/661/27196539` 配下の Linux ELF32 i386 共有ライブラリ 39 本（40 ファイル。`bin/libMiles.so` と `bin/linux32/libMiles.so` は sha256 重複のため 1 本に正規化）。`vendor/` は読み取り専用（変更なし）。
- 関連文書: `docs/verification/02-binary-census.md` (V02)、`docs/verification/03-lifter-evaluation.md` (V03)、`docs/verification/10-threading-analysis.md` (V10)、`docs/verification/12-browser-wasm-threads-spike.md` (V12)
- 方法: 静的解析。pyelftools 0.33 + capstone 5.0.7（`PYTHONPATH=/tmp/opencode/pylibs`）、`readelf -W`、`objdump -d`、`rg -a`。grep は使わず `rg`、find は使わず `rg --files -u` / Python `os.walk` を使用。一時スクリプトは `/tmp/opencode` に作成（主要部分は付録 A に掲載）。
- 限界: ネイティブ 32-bit 実行環境が無いため、動的トレース・実効アドレスのアラインメント実測・実行時スレッド選択は未実施（§5）。本レポートの「QMS を通る/通らない」は静的 xref に基づく証拠であり、実行時の呼び出し回数・順序は未計測である。

---

## 0. 結論サマリ

1. **TLS リロケーションは設計書の型番号・型一覧・件数が誤り**。全 39 本で TLS リロケーションは **56 件のみ**: `R_386_TLS_DTPMOD32`(type 35) 51 件 + `R_386_TLS_DTPOFF32`(type 36) 5 件。`TPOFF/IE/GOTIE/LE/GD/LDM` 型のリロケーションは **0 件**。設計書の「TPOFF(35)/IE(36)/LE(38)/GD(19)/LDM(20)/DTPMOD(17)/DTPOFF(18)」はすべて番号・意味がずれている（正しい標準番号は TPOFF=14, IE=15, GOTIE=16, LE=17, GD=18, LDM=19, DTPMOD32=35, DTPOFF32=36, TPOFF32=37）。実バイナリは **全モジュールが general-dynamic (GD)** で、30/30 の PT_TLS モジュールが `___tls_get_addr`（先頭 3 アンダースコア、GLIBC_2.3）を参照する。
2. **設計書の「TLS リロケーションは engine 45、client 71、server 37、libtier0 25」は「TLS リロケーション + `___tls_get_addr` 参照」の合算**である。TLS リロケーション単体では各モジュール 1〜5 件。合算は engine 5+40=45、client 5+66=71、server 5+32=37、libtier0 5+19+1=25 で再現できる。
3. **`%fs` 参照は 0 件。segment 参照 415 件はすべて `%gs`**。内訳は libsteam_api 104（すべて `gs:[0x14]`）、puzzlemaker_dll 300（すべて `gs:[0x14]`）、libmimalloc 11（すべて `gs:[0]`）。`gs:[0x14]` は i386 glibc の stack canary（プロローグで保存、エピローグで XOR 比較、`__stack_chk_fail` import）、`gs:[0]` は TCB self pointer / スレッド ID 読み出し（libmimalloc が比較・保存に使用）。TCB は offset 0（self/thread ID 相当の一意値）と offset 0x14（stack canary）を必ず持つ必要がある。
4. **PT_TLS は 30/39 本で正しい**。ただし全 30 本の `p_align` は **4 バイト**（設計書の「16B 以上」は実測要求ではない）。memsz 4〜28、`.tdata` は libmimalloc の 4 バイトのみ（値は `0x00021300`）。
5. **libmimalloc は「pthread_key ベースのスレッド別ヒープ」ではない**。実態は **GD TLS 3 変数（`.tdata` 4B の sentinel 0x21300 + `.tbss` 12B、`___tls_get_addr` 呼び出し 58 PC32 + PLT）** と **pthread_key 1 本（`pthread_key_create` 1 箇所・destructor 0x8e90・`pthread_setspecific` 5 箇所）** の併用。per-thread heap は TLS 側にあり、pthread_key はスレッド終了処理用。
6. **`__tls_init` / `__tls_guard` / `__cxa_thread_atexit` は全 39 本で 0 件**。C++ の初期化ガードは `__cxa_guard_acquire/release/abort`（多数モジュールで import）と `pthread_once` / `__pthread_key_create` で、libsteam_api は静的リンクした独自 `__cxa_guard_*` を **lock cmpxchg + `syscall(SYS_futex=0xf0)`** で実装している（`pthread_once` ではない）。設計書の「`__thread_guard`」は実測名として存在しない。
7. **`lock` プレフィックス命令は 9,391 箇所（設計書の 9,396 は誤り）**。V02 の TSV 合計および本再計測の両方が 9,391。内訳は `lock xadd` 4,349、`lock sub` 1,648、`lock add` 1,297、`lock cmpxchg` 1,201、`lock cmpxchg8b` 889、`lock dec` 5、`lock xchg` 2。幅は 4B が 8,502、8B が 889。`lock` 付き 8/16-bit は 0。`lock or/and/xor/inc/neg/not/bts/btr/btc/adc/sbb` も 0 件。暗黙 lock の mem `xchg` は 1,513 件（4B 1,505、1B 8）、fence は `mfence` 4 件（すべて libdxvk_d3d9、0x626ed/0xc1c17/0xfc99a/0x107ad8）のみで `sfence/lfence` は 0。
8. **静的解析で即座に「非アライン」と断定できる lock サイトは 0**。全 lock メモリオペランドの変位は幅の倍数（絶対アドレス 408 件はすべて幅で割り切れ、レジスタベース 8,845 件も disp%width=0）。ただしレジスタベースの実効アドレスの実アライン（特に `cmpxchg8b` 889 件の 8B アライン）は動的計測が必要。
9. **`mat_queue_mode=2` の main スレッド側 shader API 呼び出しは静的 xref で実在を確認**。materialsystem の main スレッド専用 `CMaterialSystem::EndFrame` (0x4bba0) は `ThreadInMainThread` が偽なら即 return し、真の経路で **`g_pShaderAPI`(0x18f59c) の vtable スロット 0x23c/0x300/0x354/0x350/0x2fc を直接呼び出し**、`g_pShaderDevice`(0x18f594) のスロット 0x84 も直接呼ぶ（QMS キュー経由ではない）。`CMatRenderContext`(即時) と `CMatQueuedRenderContext`(queue) の二重 vtable があり、即時側の多数のサンクは `g_pShaderAPI` へ直接 tail-jmp、queue 側の同名スロットは呼び出しノードを積むだけ。shaderapivk には `ThreadInMainThread` 8 箇所（非 main 時の `g_pShaderUtil` フォールバック付き）、`GetCPUInformation` 2 箇所、`SDL_GL_SwapWindow` 呼び出し（CSDLMgr vtable slot 0x34 の 0x80e50 他）がある。engine は main ループから material system の BeginFrame/EndFrame/SwapBuffers を呼び、`ThreadInMainThread` 8 箇所・`GetCPUInformation` 6 箇所を持つ。`bink_mat_queue_mode` の既定値は **"1"** で、有効時は Bink 更新を mat queue 経由に投入する。**動的 trace は未実施**（§3.6）。
10. **その他の数値主張**: MatQueue の `CreateNewThreadPool` は 1 箇所・nThreads=1・stack=0x40000・呼び出し元 3 箇所（0x49c5f, 0x4c1fa, 0x4cc5f）で設計書どおり。libtier0 `CThread::Start` の最小 0x100000、Blobulator の 0x8000 も一致。ワーカー数上限 12+main=13 は算術上正しいが Debug Input をスタブする前提。メモリ 512MiB=8,192 pages / 2GiB=32,768 pages / wasm32 4GiB=65,536 pages は正しい。`ThreadDesc` は 16 フィールド×4B=64B で、例示の 128B は 64B のパディングを含む（誤りではないが明記が望ましい）。

---

## 1. TLS の実測

### 1.1 PT_TLS セグメント（全 39 本、重複除去後）

`PT_TLS` を持つのは **30/39 本**。全 30 本で `p_align = 4`、`p_filesz = 0` が 29 本、libmimalloc のみ `p_filesz = 4 / p_memsz = 16`。`.tdata` は libmimalloc の 4 バイト（`00 13 02 00` = 0x00021300、後述の初期化 sentinel）のみ、他は `.tbss` のみ。TLS 無し 9 本は crashhandler, inputsystem, launcher, libMiles, libsteam, libsteam_api_linux, localize, matchmaking, vaudio_speex。

| モジュール | PT_TLS filesz/memsz/align | .tdata / .tbss | DTPMOD32 | DTPOFF32 | `___tls_get_addr` PC32 / PLT |
|---|---|---:|---:|---:|---:|
| bsppack.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| datacache.so | 0 / 12 / 4 | 0 / 12 | 3 | 1 | 67 / 1 |
| dedicated.so | 0 / 4 / 4 | 0 / 4 | 1 | 0 | 2 / 0 |
| engine.so | 0 / 12 / 4 | 0 / 12 | 4 | 1 | 40 / 0 |
| filesystem_stdio.so | 0 / 12 / 4 | 0 / 12 | 2 | 0 | 2 / 1 |
| libdxvk_d3d9.so | 0 / 12 / 4 | 0 / 12 | 2 | 0 | 0 / 1 |
| libmimalloc.so | 4 / 16 / 4 | 4 / 12 | 3 | 0 | 58 / 1 |
| libsteam_api.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| libtier0.so | 0 / 20 / 4 | 0 / 20 | 4 | 1 | 19 / 1 |
| libtogl.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| libvstdlib.so | 0 / 12 / 4 | 0 / 12 | 2 | 0 | 5 / 1 |
| materialsystem.so | 0 / 12 / 4 | 0 / 12 | 2 | 0 | 73 / 1 |
| puzzlemaker_dll.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| scenefilecache.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| shaderapidx9.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| shaderapiempty.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| shaderapivk.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| soundemittersystem.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| stdshader_dx9.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| studiorender.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| valve_avi.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| vaudio_miles.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| vgui2.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| vguimatsurface.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| vphysics.so | 0 / 12 / 4 | 0 / 12 | 2 | 0 | 9 / 1 |
| vrad_dll.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| vscript.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| vvis_dll.so | 0 / 8 / 4 | 0 / 8 | 1 | 0 | 0 / 1 |
| client.so | 0 / 28 / 4 | 0 / 28 | 4 | 1 | 66 / 0 |
| server.so | 0 / 28 / 4 | 0 / 28 | 4 | 1 | 32 / 0 |
| **合計 (30 本)** | filesz 4 / memsz 4〜28 / align 4 | tdata 4 / tbss 4〜28 | **51** | **5** | **373 / 26** |

- TLS リロケーションは 30/30 本すべてが持ち、TLS 無し 9 本は 0 件。
- `___tls_get_addr` は PC32 直接呼び出しリロケーションが 11 本に 373 件、PLT JUMP_SLOT が 26 本に 26 件（うち 7 本は両方）。合計 399 リロケーション。PLT 経由モジュールの call 命令数はこの 373 には含まれない（PLT はリンク時に固定され、動的リロケーションは GOT の JUMP_SLOT のみ）。

### 1.2 TLS リロケーション種別（正確な内訳）

`/usr/include/elf.h` の i386 定義に照らした実測:

| 型番号 | 名前 | 件数 | 備考 |
|---:|---|---:|---|
| 14 | R_386_TLS_TPOFF | 0 | |
| 15 | R_386_TLS_IE | 0 | |
| 16 | R_386_TLS_GOTIE | 0 | |
| 17 | R_386_TLS_LE | 0 | |
| 18 | R_386_TLS_GD | 0 | |
| 19 | R_386_TLS_LDM | 0 | |
| 20-34 | GD_32/GD_PUSH/GD_CALL/GD_POP/LDM_32/.../LE_32 等 | 0 | |
| 35 | R_386_TLS_DTPMOD32 | **51** | すべて addend 0（GOT の第 1 ワード） |
| 36 | R_386_TLS_DTPOFF32 | **5** | すべて `g_nThreadID` (STT_TLS) 対象 |
| 37-43 | TPOFF32/SIZE32/GOTDESC/DESC_CALL/DESC 等 | 0 | |

設計書 §2.3/§3.3 の型番号の誤り:

| 設計書の記述 | 正しい標準定義 | 実測 |
|---|---|---|
| `R_386_TLS_TPOFF (35)` | TPOFF = 14（35 は DTPMOD32） | 14 は 0 件、35 は DTPMOD32 51 件 |
| `R_386_TLS_LE (38)` | LE = 17（38 は SIZE32） | 0 件 |
| `R_386_TLS_IE (36)` | IE = 15（36 は DTPOFF32） | 15 は 0 件、36 は DTPOFF32 5 件 |
| `R_386_TLS_GOTIE (37)` | GOTIE = 16（37 は TPOFF32） | 16/37 とも 0 件 |
| `R_386_TLS_GD (19)` | GD = 18（19 は LDM） | 0 件 |
| `R_386_TLS_LDM (20)` | LDM = 19（20 は LDM_32） | 0 件 |
| `R_386_TLS_DTPMOD32 (17)` | DTPMOD32 = 35 | 51 件 |
| `R_386_TLS_DTPOFF32 (18)` | DTPOFF32 = 36 | 5 件 |
| 「実測された 35〜38 を網羅」 | 実測は 35 と 36 のみ | 37/38 は 0 件 |

### 1.3 DTPMOD32 / DTPOFF32 の実データ構造

- i386 GD の `tls_index` は GOT 上の 8 バイト `{ti_module, ti_offset}`。`R_386_TLS_DTPMOD32` は先頭ワードにモジュール ID、`R_386_TLS_DTPOFF32` は 2 ワード目に TLS シンボルのオフセットを書く。
- 実測 51 件の DTPMOD32 のうち **46 件は DTPOFF32 を伴わない**。その 2 ワード目はファイル上に静的なオフセット値が既に入っており（分布: `0` ×30、`4` ×11、`8` ×2、`12` ×1、`24` ×2）、ローダは DTPMOD32 でモジュール ID だけを埋めればよい（ローカル TLS 変数の GD インデックス）。残り 5 件は外部 TLS シンボル `g_nThreadID` 用に DTPMOD32 と DTPOFF32 が対になっている（対象モジュール: datacache, engine, libtier0, client, server。libtier0 が `g_nThreadID` を TLS offset 8・size 4 で定義し、他は STT_TLS の未定義シンボル）。
- 例: engine の .got 0x9cbfb0 / 0x9cbfc4 / 0x9cbfcc は DTPMOD32 のみで次ワードが 0 / 4 / 8、0x9cbfe0 / 0x9cbfe4 は `g_nThreadID` の DTPMOD32 + DTPOFF32 の対。libtier0 は 0x54ee0 / 0x54f6c が DTPMOD32 のみ（次ワード 0x54ee4=12、0x54f70=4）、0x54f7c/0x54f80 が `g_nThreadID` の対。
- したがって `___tls_get_addr` シムは、引数 EAX が指す `{module_id, offset}` を読み、そのスレッドのモジュール TLS ブロック先頭 + offset を返す必要がある。固定事前ロードなら DTV は不要だが、**DTPMOD32 のみのペアの既存 offset ワードを上書きしない**こと、DTPOFF32 はシンボル解決結果（libtier0 の `g_nThreadID` なら offset 8）を書くことが要件。
- 設計書の 45/71/37/25 は「TLS リロケーション + `___tls_get_addr` リロケーション」の合算値（engine 5+40、client 5+66、server 5+32、libtier0 5+19+1）。TLS リロケーション単体の件数として書くのは誤り。

### 1.4 `%fs` / `%gs` 実命令列と TCB 要件

全 39 本の実行セクション（`SHF_EXECINSTR`）を capstone で線形 disasm した結果:

| モジュール | 命令数 | 命令列 | オペランド |
|---|---:|---|---|
| libmimalloc.so | 11 | `mov reg, gs:[0]` ×11 | すべて disp = 0 |
| libsteam_api.so | 104 | `mov reg, gs:[0x14]` ×52、`xor reg, gs:[0x14]` ×52 | すべて disp = 20 (0x14) |
| puzzlemaker_dll.so | 300 | `mov reg, gs:[0x14]` ×151、`xor reg, gs:[0x14]` ×149 | すべて disp = 20 (0x14) |
| その他 36 本 | 0 | — | — |
| **合計** | **415** | FS 0 / GS 415 | `gs:[0]` 11、`gs:[0x14]` 404 |

- **`%fs` 参照は全 39 本で 0 件**（設計書の「%fs/%gs」のうち %fs は実質未使用）。
- `gs:[0x14]` は i386 glibc の stack canary 読み出し。例: libsteam_api の関数 0x17e90 は 0x17ec3 で `mov %gs:0x14,%eax` を実行しスタックに保存、エピローグで XOR 比較して `__stack_chk_fail`(PLT) を呼ぶ。puzzlemaker_dll も `__stack_chk_fail` を import している。したがって各スレッドの TCB+0x14 に、そのスレッド固有（かつ 0 以外）の canary 値が必要。
- `gs:[0]` は libmimalloc のみ。0x5cb7 で region owner と比較、0x8ef5 で保存済みメインスレッド ID と比較、0x8f41 で heap 構造体 +0x590 に保存、0x8c63 でグローバル 0x31630 に保存、0xd831 で `xchg [ebx+0x34], eax` による owner 更新に使われる。`__builtin_thread_pointer()` 相当の **スレッド一意 ID/TCB self pointer** として扱われており、`gs_base` の値そのものではなく **[gs_base+0] に格納された値** が返る点に注意。TCB+0 に `tp`（または一意な自己ポインタ）を置けば一致する。
- **レイアウト判定**: i386 TLS variant II（TLS ブロックが TCB の負オフセット）で、`tp = gs_base` を TCB 先頭に置き、TCB+0 に self/thread ID、TCB+0x14 に canary を置く構成は成立する。設計書の TCB 説明は canary オフセット 0x14 と self ワードの読み方を明記すべき。TLS ブロックのアラインメント要求は実測 p_align=4（16B 確保は任意の設計判断であり、バイナリ要求ではない）。
- **コードは static TPOFF/IE を使っていない**: モジュール TLS 変数はすべて GD（`___tls_get_addr`）経由。`%gs:disp` の lowering（`gs_base` global + disp）が必要なのは `gs:[0]` と `gs:[0x14]` の 415 命令（および将来の %fs 参照）のみで、TLS 変数アクセスは `___tls_get_addr` で処理する。設計書の「R_386_TLS_TPOFF/IE 系のコードが `%gs:off` を使う」という記述は実バイナリには該当しない。
- **動的 TLS（`dlopen` 等）**: 既存 39 本に GD の DTPMOD32/DTPOFF32 はあるが、固定ロード前提なら起動時テーブルで足りる。ただし実行時 `___tls_get_addr` の戻り値、TLS ブロックのコピー（`.tdata` → per-thread、`.tbss` zero）と 0x14 canary 設定は Phase 1 spike で実測が必要。
- **`ThreadGetCurrentId` / `ThreadInMainThread`**: libtier0 0x16e10 の `ThreadGetCurrentId` は `pthread_self@PLT` への 5 バイト jmp、0x16e70 の `ThreadInMainThread` は `pthread_self()` の戻り値を main thread ID (0x5db00) と比較する。pthread_self シムは各 Worker で一意・安定な値を返し、メインスレッド ID 登録と整合させる必要がある。STT_TLS `g_nThreadID`(offset 8)は libtier0 が定義し、engine/client/server 等の GD `tls_index` から参照される。

### 1.5 libmimalloc の TLS と pthread_key

- `.tdata` 4B の初期値は `0x00021300`。コード 0x8ed3 で TLS 変数（offset 0、GOT 0x30fd4）の値を `0x21300` と比較し、未初期化 sentinel を判定している。0x8fc9 でその TLS 変数に per-thread heap ポインタを格納する。
- TLS 変数は 3 個（`tls_index` GOT 0x30f94/0x30f9c/0x30fd4、対応オフセット 4/8/0。offset 0 は `.tdata` 4B、他は `.tbss`）。`___tls_get_addr` 呼び出しは PC32 58 + JUMP_SLOT 1。
- `pthread_key_create` は relocation r_offset 0x91d8（call 命令 0x91d7）で 1 回（key 変数 0x31088、destructor 0x8e90）。`pthread_setspecific` は relocation r_offset 0x8e66, 0x8fdb, 0x902a, 0x9152, 0x9282 の 5 箇所（call 命令は各 r_offset-1）。`__pthread_key_create` の GLOB_DAT 参照 1。`pthread_getspecific` の import は無く、per-thread heap 自体は TLS（GD）で取得し、key はスレッド終了時のクリーンアップ登録に使われる。
- したがって設計書の「libmimalloc は pthread_key ベースのスレッド別ヒープ」は正確でない。**GD TLS ベースの per-thread heap + pthread_key 1 本（終了処理）**と訂正する。

### 1.6 C++ 初期化ガード・libstdc++/glibc TLS 初期化

全 39 本の dynsym/symtab/文字列を走査:

- `__tls_init` / `__tls_guard` / `__cxa_thread_atexit` / `__cxa_thread_atexit_impl` は **0 件**（シンボル・文字列とも）。設計書の「`__thread_guard`」というシンボルも存在しない。
- 動的初期化ガードは `__cxa_guard_acquire/release/abort` の import が主体。リロケーション件数（主要モジュール）: client 7,918/7,859/1,253、server 7,391/7,334/566、engine 4,017/4,008/279、dedicated 697/695/1、localize 201/201/1、launcher/inputsystem/matchmaking 等も import。`pthread_once` は client/server 各 292 件（PC32 291 + JUMP_SLOT 1）、他モジュールは主に JUMP_SLOT 1 件。`__pthread_key_create` は client 279、server 272、多数モジュール 1 件。
- **libsteam_api.so は `__cxa_guard_acquire/release/abort` を自身の .text に定義**（0x35c00/0x35d90/0x35d30）。実装は `lock cmpxchg` + `__cxa_allocate_exception` + **`syscall`(0xf0 = SYS_futex、op 0x100/0x10100)** で、`pthread_once` は呼ばない。wasm では `syscall` import の futex 互換実装（または `__cxa_guard_*` の差し替え）が必要。
- **libsteam_api_linux.so も `__cxa_guard_*` を独自定義**（0x15860 付近）し、`pthread_mutex_lock/unlock` + `__cxxabiv1::acquire` を使う（本 661 の NEEDED グラフには現れないレガシー）。
- 実 TLS 変数はすべて POD（非自明な `thread_local` デストラクタ用 `__cxa_thread_atexit` なし）。固定事前ロードの TLS テンプレート初期化（`.tdata` コピー/`.tbss` クリア）で初期化は完結する見込みだが、実行時 `___tls_get_addr`・canary・ガード実装の疎通は Phase 1 spike の実測が必要。

### 1.7 設計書 §2.3 / §3.3 の判定

| 設計書の主張 | 実測判定 |
|---|---|
| PT_TLS 30/39、memsz 4〜28、.tdata libmimalloc 4B | **正しい**（全 p_align=4、.tdata 値 0x21300 を追記） |
| TLS リロケーション engine45/client71/server37/libtier0 25 | **合算値としては再現可**。TLS reloc 単体は engine 5, client 5, server 5, libtier0 5 |
| TLS_TPOFF(35)/LE(38)/IE(36)/GOTIE(37)/GD(19)/LDM(20)/DTPMOD(17)/DTPOFF(18) | **誤り**。標準番号と実測 56 件（35 DTPMOD32 51、36 DTPOFF32 5、他 0）に全面訂正 |
| 「実測された 35〜38 を網羅」 | **誤り**。実測は 35,36 のみ。37/38 は 0 |
| `%gs` 参照 415（libsteam_api104, puzzlemaker300, libmimalloc11） | **正しい**（%fs 0、内訳と命令列を追記） |
| libmimalloc は pthread_key ベースのスレッド別ヒープ | **不正確**。GD TLS 3 変数 + pthread_key 1 本（終了処理） |
| TLS 初期化ガードに `__thread_guard` | **該当シンボルなし**。`__cxa_guard_*`/`pthread_once`、libsteam_api は syscall futex 実装 |
| TLS アラインメント 16B 以上 | p_align は全 30 本 4B（16B は設計上の選択なら可） |
| i386 variant II + TCB | **TCB offset 0（gs:[0] の self/thread ID）と offset 0x14（gs:[0x14] canary）を明記すれば成立**。ただしモジュール TLS は static TPOFF/IE ではなく全て GD (`___tls_get_addr`) |
| `%gs` lowering で TLS 変数を処理 | **%gs lowering は TCB アクセス 415 件のみ**。モジュール TLS 変数は `___tls_get_addr` 経由。GD の `tls_index` 処理が必須 |

---

## 2. lock / atomic 命令の実測

### 2.1 総数と種別内訳

全 39 本（重複除去）の実行セクションを capstone 線形 disasm し、prefix に 0xf0 (lock) を含む命令を集計:

- **lock プレフィックス命令: 9,391 件**（設計書/V03/V10 の 9,396 は 5 件多い。V02 の `02-binary-census-isa.tsv` 合計も 9,391 で、本再計測と完全一致。モジュール別件数も V02 TSV と全 39 本で一致）。
- モジュール別上位: libdxvk_d3d9 2,847、libsteam 1,980、client 1,462、server 1,129、engine 331、filesystem_stdio 167、datacache 140、libvstdlib 139、dedicated 137、crashhandler 120、puzzlemaker_dll 111、materialsystem 94、libtier0 89、vguimatsurface 87、libmimalloc 81 等（全 39 本合計 9,391）。

| lock 命令 | 4B | 8B | 合計 |
|---|---:|---:|---:|
| `lock xadd` | 4,349 | 0 | 4,349 |
| `lock sub` | 1,648 | 0 | 1,648 |
| `lock add` | 1,297 | 0 | 1,297 |
| `lock cmpxchg` | 1,201 | 0 | 1,201 |
| `lock cmpxchg8b` | 0 | 889 | 889 |
| `lock dec` | 5 | 0 | 5 |
| `lock xchg` (明示 lock) | 2 | 0 | 2 |
| **合計** | **8,502** | **889** | **9,391** |

- 上記以外の lock プレフィックス命令（8/16-bit、`or/and/xor/inc/neg/not/bts/btr/btc/adc/sbb`）は **0 件**。
- **暗黙 lock の mem `xchg`**（prefix なし）: **1,513 件**（4B 1,505、1B 8。1B の 8 件はすべて libdxvk_d3d9: 0xaa769, 0xf5dc0, 0xfc79b, 0x124c4e, 0x12ad42, 0x1310b1, 0x133eae, 0x13fb81）。明示 lock xchg 2 件と合わせた mem xchg は 1,515 件。
- **fence**: `mfence` 4 件（すべて libdxvk_d3d9: 0x626ed, 0xc1c17, 0xfc99a, 0x107ad8）。`sfence` 0、`lfence` 0。

### 2.2 静的アラインメント解析

メモリオペランドの形態別（lock プレフィックス 9,391 件）:

| 形態 | 4B | 8B | disp % width == 0 の件数 |
|---|---:|---:|---:|
| base レジスタ + disp (`reg`) | 8,021 | 805 | すべて 0（全件割り切れ） |
| EBP 相対 | 70 | 68 | すべて 0 |
| 絶対アドレス | 392 | 16 | すべて 0（408 件すべて整列） |
| index のみ | 19 | 0 | すべて 0 |
| **合計** | **8,502** | **889** | **9,391 件で disp%width=0** |

- **静的に非アラインと断定できるサイトは 0 件**（絶対アドレス 408 件はすべて幅で割り切れ、disp の剰余も 0）。
- ただしレジスタベース（8,845 件）は base の実効アドレス次第。特に `cmpxchg8b` 889 件（reg 805 + ebp 68 + abs 16）は wasm の `i64.atomic.rmw.cmpxchg` が 8B 自然アライン必須なので、実データ構造のパッキング/アロケータ整列を実行時または起動時計測で確認する必要がある。設計書の「起動時に主要 lock サイトの実効アドレスを計測」は維持すべき。
- 実装優先度（本バイナリセットの実測に基づく）: `lock xadd`/`sub`/`add`/`cmpxchg` と `cmpxchg8b`・暗黙 xchg（4B/1B）が主要。bit 操作・`adc/sbb`・8/16-bit lock・`or/and/xor/inc/neg/not` は 0 件なので、lifter の完全性のため実装しつつ、Gate の実装優先度は低い。`xadd` は 4B のみ、`cmpxchg8b` は 8B のみ。`mfence` は libdxvk のみなので DXVK を置換する場合はほぼ消えるが、将来のため `memory.atomic.fence` 対応は維持。

---

## 3. `mat_queue_mode=2` の main スレッド側 API 経路（静的 xref）

### 3.1 方法と前提

- ELF の `.eh_frame_hdr` から FDE 開始アドレス一覧を作り、リロケーションの `r_offset` と文字列/即値 xref を関数に対応付けた。命令は capstone で `SHF_EXECINSTR` を線形 disasm。
- `readelf -W -r` の `R_386_PC32` リロケーション `r_offset` は call 命令の変位フィールド（call 命令アドレス + 1）なので、本レポートの「call サイト」は命令アドレス（`r_offset-1`）で表記する。
- 限界: 動的実行トレースなし。静的 xref は「そのコードが存在する」ことを示すが、特定フレームで実際にどの分岐が実行されるかは未確定。

### 3.2 materialsystem.so の QMS 構成（静的確認）

- `mat_queue_mode` ConVar オブジェクト: 0x184c40（コンストラクタ呼び出し 0x2fa50/0x2fa6b）。既定値文字列 `"-1"` (0x1179fb)、説明 `"The queue/thread mode ..."` (0x118e64)。実値は `m_pParent` ポインタ 0x184c5c 経由で +0x30 を読む: `CMaterialSystem::EndFrame` (0x4bba0) の 0x4bc2a-0x4bc37 で読み出し、負値なら 0x4c248 へ分岐。
- `mat_queue_mode_force_allow`: ConVar 0x184be0、説明 0x118ef4、既定 0。0x4a020 の 0x4a0d8 で `m_pParent` 0x184bfc → +0x30 を読み出す。
- キュー有効化判定: 0x4a020 が 0x4a032 で `GetCPUInformation` を呼び、`cmpb $1, 0x6(%eax)`（論理 CPU 数フィールド）が <=1 なら 0x4a0d8 で force_allow を確認、マルチコアなら 0x4a070 で `"Queued Material System: ENABLED!"` (0x118470)、シングルコア/強制無効なら 0x4a0f8 で `"Queued Material System: DISABLED!"` (0x118494) を出し、`[this+0x2a78]` に 2 または 0 を設定。同じ関数は 0x4a091/0x4a15c で `g_pShaderDevice`(0x18f594) をロードし、自身のメソッドと `g_pShaderDevice` の vtable メソッド経由で `"Allow Threading"`/`"Disallow Threading"`(0x11794e/0x11795e) を通知する分岐を持つ。
- `CreateNewThreadPool`: materialsystem の 0x46d49（関数 0x46d00）の 1 箇所のみ。スタック引数は 0x46d20-0x46d40 で `[esp+0xc]=1`（nThreads）、`[esp+0x10]=1`、`[esp+0x14]=0x40000`（stackSize 256 KiB）、`[esp+0x18]=0xffff8000`、`[esp+0x11c]=4`。0x46d58 で名前 `"MatQueue"` (0x117799) を渡して起動。呼び出し元は 0x49c5f, 0x4c1fa, 0x4cc5f の 3 箇所（設計書どおり）。0x499c0 は `"ThreadExecuteQueuedContext"` (0x117919) の vprof 名を持つジョブを構築し、0x49c5f で 0x46d00 を呼ぶ。
- 0x4bba0（EndFrame）内の 0x4bd77 が 0x499c0 を呼び出す。

### 3.3 main スレッドガードと直接 shader API 呼び出し

materialsystem.so の `ThreadInMainThread` リロケーションは 6 箇所（関数単位）。`GetCPUInformation` は 2 箇所（0x4a020 と 0xeda10。後者は SSE/SSE2 機能チェックで sin テーブル初期化）。

| 関数 (FDE 開始) | ThreadInMainThread site | 静的挙動 |
|---|---:|---|
| 0x45b10 (`CMaterialSystem::BeginFrame`、VPROF 0x117645) | 0x45b1c | `test al; je 0x45b43` で非 main は即 return。main は TLS の現在 render context (null なら this+0x22f0) に対し vtable +0x380 / +0x370 / +0x36c を呼ぶ |
| 0x4bba0 (`CMaterialSystem::EndFrame`、VPROF 0x117971) | 0x4bbac | 非 main は即 return。main は後述の queue 分岐に加え `g_pShaderAPI`/`g_pShaderDevice` を直接呼ぶ |
| 0x46f00 | 0x46f08 | 非 main は即 return。main は `g_pMaterialSystem` 系の処理後、render context メソッド +0x2cc 等を呼ぶ |
| 0x49e40 | 0x49e4a | 非 main なら 0x49f70 で `"Can't force single thread from within thread!"` (0x118440) を出す。main 経路は 0x49ee6 で 0x499c0 を呼び、0x49ef7 で `g_pShaderAPI` の vtable +0x300 を直接呼ぶ。0x49fa0 に `"Forcing queued mode off!"` (0x117934) |
| 0x42a30 | 0x42a60 | モードフィールド [this+0x2a74]==2 なら保存 MatQueue thread ID [this+0x2b74] と `ThreadGetCurrentId` を比較、そうでなければ `ThreadInMainThread` の結果を返すヘルパー |
| 0x44b10 | 0x44b40 | 同様 ([this+0x2a70]==2 なら [this+0x2b70] と比較、他は ThreadInMainThread) |

**EndFrame の直接呼び出し（QMS を通らない main スレッド側 shader API）**:

- 0x4bba0 は `g_pShaderAPI` (0x18f59c) を 8 箇所でロードし、以下の vtable メソッドを直接呼ぶ:
  - 0x4bc48: `[edx+0x23c]`（引数なし、bool 戻り）
  - 0x4bd98: `[edx+0x300]`（bool 引数）
  - 0x4bdaa: `[edx+0x354]`（引数 1）
  - 0x4be4e: `[edx+0x350]`（引数なし）
  - 0x4c2ad / 0x4c339 / 0x4c40d / 0x4c528: `[edx+0x2fc]`（引数 0/1 の分岐。1 箇所は 0x4be3d のロードを再利用）
- さらに 0x4bf60 で `g_pShaderDevice` (0x18f594) をロードし、0x4bf74 で vtable +0x84 を直接呼ぶ。
- これらは EndFrame の main スレッド経路（`ThreadInMainThread` が真）に存在する。0x4bba0 の分岐は mode==2 の場合も 0x4bcd2 以降を通過して 0x4bd7c/0x4bd7f に合流するため、**mode 2 でも main スレッド上の直接 shader API 呼び出しは残る**（静的証拠）。実際に各分岐がいつ実行されるかは動的計測が必要。
- 0x4a020 の queue mode 切替時にも `g_pShaderDevice` の vtable メソッドを直接呼ぶ。
- 全体の xref 数: materialsystem 内で `g_pShaderAPI` 0x18f59c は **457 参照 / 225 FDE 関数**、`g_pShaderDevice` 0x18f594 は **65 参照 / 60 関数**、`g_pShaderDeviceMgr` 0x18f598 は 17 参照 / 14 関数、`g_pShaderShadow` 0x18f590 は 11 参照 / 9 関数（0x42920 の Connect が `ShaderApi029`/`ShaderDevice001` 等を CreateInterface で取得し、それぞれ 0x18f59c/0x18f594 に格納）。

**render context の二重 vtable と SwapBuffers**:

- 初期化関数 0x490f0 は `this+0x22f0` に即時用 `CMatRenderContext` (vtable 0x120dd0 / 0x12119c)、`this+0x2530` と `this+0x27d0`（stride 0x2a0、2 面）に `CMatQueuedRenderContext` (vtable 0x11f3e8 / 0x11f7a8) を構築する。
- `CMatRenderContext` の即時 vtable には `g_pShaderAPI` への tail-jmp サンクが多数ある: 例 0x81240 → `g_pShaderAPI` +0x200、0x81260 → +0x204、0x81280 → +0xac、0x812a0 → +0xb0、0x812c0 → +0xb4。`CMatQueuedRenderContext` の対応スロット（例 0x75fe0 = スロット +0x370）は 0x1c バイトの call ノードを確保し functor 0x11f7e8/0x11f804・opcode 0x371 を積むだけで戻る。
- `CMaterialSystem::SwapBuffers` 0x45d70 (VPROF `"CMaterialSystem::SwapBuffers"` 0x11766e) は、TLS の現在 render context（null なら `this+0x22f0`）の vtable スロット +0x320 を呼ぶ（0x45db0）。即時 `CMatRenderContext` の +0x320 は 0x7b310 で、`CMorphMgr` メソッド +0x34 と `g_pShaderDevice` の vtable +0x28 を直接呼ぶ。queued `CMatQueuedRenderContext` の +0x320 は 0x78530 で call ノード（opcode 0x321）を積むだけ。
- BeginFrame が呼ぶ render context +0x370 は、即時 `CMatRenderContext` では 0x81240（`g_pShaderAPI` +0x200 へ tail-jmp）、queued では 0x75fe0（queue に積む）。
- したがって **QMS の有無で shader API 呼び出しが全て一括して queue されるわけではなく、即時コンテキスト側の多数のメソッドが直接 `g_pShaderAPI` を叩く。mode 2 の実行時は queued コンテキストが選ばれる区間と、BeginFrame/EndFrame 等 main スレッド固定 API が混在する**。どのコンテキストが TLS に載るか、フレーム内でどの程度 main 直呼びが残るかは動的 trace で確定する必要がある。

### 3.4 shaderapivk.so の利用箇所

- `ThreadInMainThread` は **8 箇所**: 0x2c050 (関数 0x2bed0)、0x2f270 (0x2f110)、0x2f758 (0x2f650)、0x37c30 (0x37c00)、0x55558 (0x554f0)、0x55f80 (0x55f30)、0x561c0 (0x56180)、0x563bc (0x56380)。
  - 0x37c00 は `"mat_debugalttab: CShaderAPIDx8::EvictManagedResourcesInternal"` (0xcc4f0) を持ち、オブジェクト所有者スレッド判定 0x51bb0 または `ThreadInMainThread` が偽なら `g_pShaderUtil` (グローバル 0x11ac88、0x50c42 で `VShaderUtil001` を取得) の vtable +0x90 を code 4 で呼ぶ。main なら `IShaderDevice` 系オブジェクト `[0x11aff8]` の vtable +0x14 へ tail-jmp。
  - 0x554f0 / 0x55f30 / 0x56180 も同様に、非 main または所有者でない場合に `g_pShaderUtil` +0x90 を code 1〜7 で呼んで戻る（main 経路は resource release / `ReleaseResources` 等の実処理）。0x56180 の main 経路は 0x561e0 で `[0x11ac94]`（CShaderAPIDx8 の secondary サブオブジェクト）の vtable +0x2e0/+0x2e4 を呼び、`"ReleaseResources"` (0xcf28b) を渡す。
  - 0x2bed0 / 0x2f110 / 0x2f650 は main なら 0x2a260 を呼び、非 main なら `g_pMemAlloc` ベースの別経路へ進む。0x56380 は `g_pShaderDevice` (CShaderAPIDx8 オブジェクト primary vtable 0xcd52c) の slot 0x28 に相当する主要メソッドで、非 main 時は 0x55b80/0x61ea0/0x562c0/0x2aab0 のフォールバック、main 時は直接経路（`g_pShaderAPI` が指す secondary vtable 0xcda4c の同じ slot 0x28 は別関数 0x38680）。
  - 0x51bb0 はオブジェクトの +0x20 に保存された生成時 thread ID (0x51b48/0x51b80 で `ThreadGetCurrentId` を保存) と現在 ID を比較する。
- `GetCPUInformation` は **2 箇所**: 0xa8b5d (関数 0xa8b20、`GetCPUInformation` の +4 byte の SSE(bit3)/SSE2(bit4) フラグを検査し、無ければ `"SSE and SSE2 are required."` で Error、あれば 256 エントリの sin テーブルを構築)、0xb1f08 (関数 0xb1f00、+6 byte の論理 CPU 数を読み、`min_processor_count`/`max_processor_count` を評価)。queue mode 判定ではない。
- **Present / swapchain**:
  - `CSDLMgr` の vtable 0xd346c のスロット +0x34 が関数 0x80e50。0x80e50 は swap interval 系 cvar (0x11dcdc/0x11dc1c/0x11dc7c/0x11dafc) を読み、0x80e96 で `SDL_GL_SetSwapInterval`、0x80ee3 で `SDL_GL_SwapWindow` を呼び、rdtsc で swap 時間を計測してオブジェクト +0x168 に保存する。
  - 追加の `SDL_GL_SwapWindow` 呼び出しは初期化関数 0x81640 内の 0x81a1c / 0x81a34 / 0x81a4c（3 回）。`Direct3DCreate9` は 0x56957（関数 0x56920）で呼ばれる（DXVK ルート）。`CSDLMgr` は 0x828f0 で構築され、シングルトンポインタ 0x11da18 を持つ。
  - `setting.mat_queue_mode` の xref は shaderapivk では **0xb2577 の 1 箇所のみ**（設定オブジェクトへ既定 -1 を書き込む初期化処理。実行時の queue 分岐ではない）。`mat_queue_mode` の実判定は materialsystem 側。
  - 設計書の懸念「Present/swapchain が main に残るか」は、**SDL present の実体が CSDLMgr の 0x80e50 にあり、`CMaterialSystem::SwapBuffers` が即時 render context なら `g_pShaderDevice` +0x28 (shaderapivk 0x56380) を直呼び、queued ならスロット +0x320 で queue に積む**という二経路まで静的確定。CSDLMgr の present 呼び出し元が最終的に main か MatQueue か、フレーム毎の呼び出し頻度は dynamic trace (Web trace フック) 必要。
- **同期ロック（shaderapivk）**: 再配置参照数（直接/PLT 含む）で `ThreadGetCurrentId` 78、`pthread_mutex_lock` 7 / `unlock` 8 / `destroy` 3 / `init` 2、`CThreadFastMutex::Lock` 4、`CThreadEvent::Set` 4、`CThreadEvent` ctor 2、`CThreadSpinRWLock::SpinLockForRead` 4 / `Write` 2、`CThreadRWLock::WaitForRead` 2 / `LockForWrite` 1 / `UnlockWrite` 1、`g_pThreadPool` 7。これらはシェーダデバイス/リソース管理の同期に使われ、main と MatQueue の両スレッドが同じロックに触れ得る。

### 3.5 engine.so の利用箇所

- engine は `VMaterialSystem080` を CreateInterface 経由で取得する箇所 (0x6294fc 付近、0xc67f34 へ保存) を持ち、別の material system ポインタ 0xc41d04 は 311 参照される（`0x38a3d0` で設定）。`IMaterialSystem` vtable のスロットは materialsystem の vtable 対応 (BeginFrame=+0xa4 → 0x45b10、EndFrame=+0xa8 → 0x4bba0、SwapBuffers=+0xb4 → 0x45d70) で確認できる。
- main フレーム経路: `_Host_RunFrame_Render` 相当の関数 0x480ce0 が 0x470430 を呼び、0x470430 は 0x4704b3 で `IMaterialSystem::BeginFrame` (+0xa4)、0x4707be で `EndFrame` (+0xa8) を直接呼ぶ。`SwapBuffers` (+0xb4) は 0x470ebb（関数 0x470eb0、7 箇所から呼ばれる）、0x382e0a、0x3833a8、0x57d51f などから呼ばれる。いずれも engine メインスレッド側。
- `ThreadInMainThread` は **8 箇所**: 0x3db67a (コンソールコマンド実行 0x3db660。非 main で `"Executing command outside main loop thread"` 0x77e4a0 を Warning)、0x4901e1、0x491d41 (`"FinishAsyncSave() (%d/%d)"` のデバッグ出力)、0x493ae5 (`"Start save..."`)、0x4a4219 / 0x4a430b / 0x4a444f (loadscreenupdate の 3 関数、`"Assertion Failed: ThreadInMainThread()"` 0x7a1cf8 を LogAssert/DoNewAssertDialog)、0x58bf81 (`ThreadInMainThread` が真のときだけ UI/HUD 系更新を行う分岐)。
- `GetCPUInformation` は **6 箇所**: 0x37e133、0x47d482、0x481b40、0x4bc960 (ベンチマーク/システム情報の `cpu_speed` 計測)、0x61f01d、0x636348。CPU 数・機能問い合わせであり、materialsystem の queue mode 判定とは別。
- `bink_mat_queue_mode`: engine の ConVar 登録 0x2521d0 で既定値 **"1"**（文字列 0x739968 の "1"）、説明は 0x72e0f8 `"Update bink on mat queue thread if mat_queue_mode is on (if turned off, always update bink on main thread; may cause stalls!)"`。ConVar オブジェクトは 0x9da7a0（m_pParent ポインタ 0x9da7bc 経由で +0x30 の値を読む）。Bink 更新関数 0x26cd20 の 0x26cdc0 と 0x26cf00 の 0x26cf71 が値を読み、非 0 かつ queue 可能なら `g_pMaterialSystem` の render context 経由で functor を投入し (0x26ce78 / 0x26cfcb)、0 なら同期経路 0x26ba10/0x26b8b0 を main で実行する。**mode 2 既定では bink_mat_queue_mode=1 により Bink 更新は MatQueue 側へ行く**が、mat_queue_mode 無効時は main 側で走る（説明文字列どおり）。
- engine 自身の同期プリミティブ参照数（再配置参照）: `ThreadGetCurrentId` 904、`CThreadFastMutex::Lock` 151、`pthread_mutex_lock/unlock` 33/55、`CThreadSpinRWLock` read/write 15/8、`CThreadEvent::Set` 12、`g_pThreadPool` 24 等。

### 3.6 §1.3 「要検証」への現時点の静的証拠（動的 trace 未完）

- **確認できたこと**:
  1. mode 2 でも MatQueue は 1 本 (materialsystem 0x46d49 のみ、nThreads=1、stack=0x40000)。`mat_queue_mode` は既定 -1、マルチコア判定は `GetCPUInformation` の論理 CPU 数 ([eax+6])。
  2. materialsystem の main スレッド専用 EndFrame 0x4bba0 が `g_pShaderAPI` の 5 種類のスロット (+0x23c/0x300/0x354/0x350/0x2fc) を直接呼び、`g_pShaderDevice` +0x84 も直接呼ぶ。**QMS は EndFrame の全 shader API 呼び出しを覆っていない**。
  3. 即時 `CMatRenderContext` vtable の多数のサンクは `g_pShaderAPI` へ直接 tail-jmp し、queued `CMatQueuedRenderContext` の対応スロットは queue に積む。`CMaterialSystem::SwapBuffers` は現在の render context の +0x320 を呼ぶため、どちらのコンテキストが TLS に載るかで経路が分かれる。
  4. shaderapivk は `ThreadInMainThread` 8 箇所で main と非 main を分岐し、非 main 時は `g_pShaderUtil` +0x90 に code 1〜7 を渡すフォールバック、main 時は直接デバイス処理/ReleaseResources 等を実行する。Present/swapchain の SDL 実体は `CSDLMgr` vtable +0x34 (0x80e50) にあり `SDL_GL_SwapWindow`/`SDL_GL_SetSwapInterval` を呼ぶ。`setting.mat_queue_mode` は shaderapivk では設定初期化の 1 xref のみ。
  5. engine は main フレームループから material system の BeginFrame/EndFrame/SwapBuffers を呼び、`ThreadInMainThread` 8 箇所・`GetCPUInformation` 6 箇所を持つ。Bink は既定 `bink_mat_queue_mode=1` で mode 2 時は queue 側へ行き、off 時は main 同期実行。
  6. 同期ロックは shaderapivk / materialsystem の両方に CThreadFastMutex / CThreadRWLock / CThreadSpinRWLock / pthread_mutex / CThreadEvent が存在し、main と MatQueue の双方から触れ得る。
- **未検証（動的 trace 待ち）**: mode 2 実行時に実際に到達する分岐（EndFrame のどのスロットが毎フレーム呼ばれるか、TLS に即時/queued のどちらの render context が載るか、Bink の queue 切替頻度）、Present/swapchain の最終呼び出しスレッドとデッドロック有無、`ThreadInMainThread` が偽になる shaderapivk 関数の実呼び出し頻度、`mat_queue_mode` の動的解決結果。ネイティブ 32-bit 実行環境が無いため、Web 上の trace フック（または lifted wasm 実行後の計測）で確認する。

---

## 4. その他の数値主張の検証

| 設計書の記述 | 実測/算出 | 判定 |
|---|---|---|
| 全 39 .so の `lock` 9,396 箇所 | **9,391**（V02 TSV 合計・本再計測一致） | **誤り→9,391 に訂正** |
| TLS リロケーション engine 45 / client 71 / server 37 / libtier0 25 | TLS reloc 単体は各 5。`___tls_get_addr` 参照を加えると 45/71/37/25 | **表現の誤り→合算値と明記、内訳も訂正** |
| PT_TLS 30/39、memsz 4〜28、.tdata libmimalloc 4B | 30/39、memsz 4〜28、.tdata 4B（値 0x21300）。全 p_align=4 | **正しい**（align 4、値追記） |
| TLS リロケーション種別 8 種、35〜38 を網羅 | 実測 2 種（35 DTPMOD32 51、36 DTPOFF32 5）、他 0 | **誤り→全面的に訂正** |
| `%fs/%gs` 参照 415（104/300/11） | 415 すべて `%gs`（%fs 0）。内訳一致 | **正しい**（%fs 0、命令列追記） |
| libmimalloc は pthread_key ベース | GD TLS 3 変数 + pthread_key 1 本（setspecific 5） | **不正確→訂正** |
| ThreadDesc 128B（例） | i32/u32 フィールド 16 個 = 64B、残り 64B が padding | **例示として成立**（64B フィールドと明記推奨） |
| libtier0 CThread::Start 最小 0x100000 (1 MiB) | libtier0 0x171ed-0x17200: `mov $0x100000,%eax; cmpl $0x100000,0xc(%ebp); cmovae` | **正しい** |
| MatQueue stack 0x40000 (256 KiB)、nThreads=1、CreateNewThreadPool 1 箇所 | materialsystem 0x46d00/0x46d49: params +0xc=1, +0x14=0x40000、0x46d58 で "MatQueue" | **正しい** |
| MatQueue CreateNewThreadPool 呼び出し元 3 箇所 (0x49c5f,0x4c1fa,0x4cc5f) | 直接 call 0x46d00 の 3 箇所と一致 | **正しい** |
| Blobulator stack 0x8000 (32 KiB)、3 または 4 本 | V10 実測、client 0x1044088 で nThreads=3・stack 0x8000 を確認 | **正しい**（V10 の他 2 経路は未再計測） |
| worker プール最大 12 本 + main = 13 | 3(GlobPool)+1(MatQueue)+4(Blobulator)+1(SaveJob)+3(AsyncFS)=12、+main=13 | **算術正しい**（Debug Input スタブ、SndMix/Bink/Miles/DXVK 置換の前提。Debug Input を実スレッド化すると 14） |
| memory 初期 512 MiB、最大 2 GiB、wasm32 4 GiB | 512MiB=8192 pages、2GiB=32768 pages、4GiB=65536 pages（64KiB/page）。V12 で Chrome 148 Linux の shared max 65536 pages と initial 512MiB/1GiB 生成成功 | **算術正しい**（V12 の実測範囲は §5.3 参照） |
| `mat_queue_mode` 既定 -1、force_allow 既定 0、`mat_queue_priority` 既定 1 | 文字列 0x1179fb/0x118e64、ConVar 0x184c40/0x184be0、priority 0x184b80（既定 "1" 0x1179fc） | **正しい**（priority は実値参照箇所は今回未追跡） |
| `bink_mat_queue_mode` | 既定 "1"、説明 0x72e0f8、engine 0x26cdc0/0x26cf71 で読む | **既定値・挙動を追記** |
| `__thread_guard` / libstdc++ TLS 初期化ガード | 該当シンボルなし。`__cxa_guard_*`/pthread_once。libsteam_api は syscall futex | **訂正** |

---

## 5. 設計書に反映した訂正と残課題

### 5.1 設計書の訂正箇所（実ファイルに直接反映）

- `docs/design/11-multithreaded-runtime.md` §1.3: 「要検証」注意書きを静的検証結果（EndFrame 直接呼び出し、render context 二重 vtable、shaderapivk の ThreadInMainThread/IShaderUtil fallback、Present/SwapBuffers、engine の main ループ、Bink 既定 1）に更新。`ThreadInMainThread` の利用箇所と残る動的 trace を明記。
- 同 §2.2: ThreadDesc の 64B フィールド+64B padding を注記。
- 同 §2.3: TLS 実測（30/39、align=4、.tdata 値、56 件の DTPMOD32/DTPOFF32、`___tls_get_addr`、DTPMOD のみ 46 件の既存 offset 保持、%gs:0/%gs:0x14、libmimalloc の TLS+pthread_key、guard 実装、`__tls_init` 等 0 件）を反映。
- 同 §2.3/§3.3: TLS リロケーション型一覧・番号・件数を実測 2 種（35 DTPMOD32 51、36 DTPOFF32 5）と GD 前提に置換。`__thread_guard` を削除。TCB の offset 0/0x14 要件を追記。
- 同 §2.4/§3.1/§3.6/§4.7/§5.2/§6: lock 9,396→9,391、lock 種別/幅の実測内訳（xadd/sub/add/cmpxchg/cmpxchg8b/dec/xchg、8B 889、MFENCE 4、bit/adc/sbb 0）、静的アライン結果を追記。
- 同 §3.5/§3.6/§5.3: TLS reloc を「TLS_* 8 種」から「GD の DTPMOD32/DTPOFF32 実測 2 種 + 将来の TPOFF/IE 等」へ修正。§5.3 未確定 4 を今回の実測結果で更新し、残る runtime spike を明示。
- 同 §3.2: TLS 実シンボル名 `___tls_get_addr`（3 アンダースコア）と、`ThreadGetCurrentId` が `pthread_self@PLT`、`ThreadInMainThread` が `pthread_self()` と main thread ID を比較することを追記。

### 5.2 未検証のまま残る点

1. **動的 trace**: mode 2 でのフレーム実行時の分岐到達、`mat_queue_mode`/QMS の起動時解決、EndFrame 以降の shader API 呼び出し回数、Present/swapchain の実行スレッド、Bink queue 切替、`ThreadInMainThread` 偽経路の頻度。ネイティブ 32-bit 実行環境が無いため、Web 上の trace フック（または lifted wasm 実行後の計測）が必要。
2. **実行時 TLS/TCB spike**: `___tls_get_addr` の固定レイアウト実装（DTPMOD32 のみ 46 ペアの既存 offset 保持、DTPOFF32 の `g_nThreadID` 解決）、`gs:[0]` self/ID と `gs:[0x14]` canary 設定、2 スレッド以上の TLS 分離、libmimalloc の per-thread heap 解放、`__cxa_guard_*`/pthread_once/syscall futex の疎通。Phase 1 spike で検証。
3. **実行時アラインメント**: レジスタベース `lock`（特に `cmpxchg8b` 889 件）の実効アドレスが 8B 整列か。パッキング/アロケータの実測が必要。非アライン時フォールバックは維持。
4. **libtier0/glibc static TLS 前提**: 静的リンクされた libstdc++/libsupc++ の `__cxa_guard_*` 実装（libsteam_api は syscall 0xf0 futex）が wasm ランタイムの futex/syscall シムで完結するか。`libsteam_api_linux` も同様の独自実装を持つ（本 661 の NEEDED には現れない）。
5. **その他 V12 に委ねるもの**: Worker 内 WebGPU/OffscreenCanvas の Firefox/Safari、SAB view の内部コピー性能、共有メモリ実コミット量、例外/LSDA の Source 使用頻度（本検証の範囲外、V12/設計書 §5.3 参照）。

---

## 付録 A: 再現コマンド例

作業ディレクトリ: `/home/ubuntu/portal2web`。`PYTHONPATH=/tmp/opencode/pylibs` に pyelftools 0.33 と capstone 5.0.7 がある環境。

```bash
# 1) PT_TLS / TLS リロケーション種別の確認（readelf で名前を直接確認）
PYTHONPATH=/tmp/opencode/pylibs python3 - <<'PY'
import os, hashlib, sys
from elftools.elf.elffile import ELFFile
root='vendor/depots/661/27196539'
files=[]
for d,_,ns in os.walk(root):
    for n in ns:
        if n.endswith('.so'): files.append(os.path.join(d,n))
by={}
for p in sorted(files): by.setdefault(hashlib.sha256(open(p,'rb').read()).hexdigest(),[]).append(p)
for p in sorted(by.values()):
    with open(p[0],'rb') as f:
        ef=ELFFile(f)
        pt=[(s.header.p_filesz,s.header.p_memsz,s.header.p_align) for s in ef.iter_segments() if s.header.p_type=='PT_TLS']
        cnt={}
        for sec in ef.iter_sections():
            if sec['sh_type'] in ('SHT_REL','SHT_RELA'):
                for r in sec.iter_relocations():
                    t=r['r_info_type']
                    if 14<=t<=43: cnt[t]=cnt.get(t,0)+1
        if pt or cnt: print(os.path.relpath(p[0],root), pt, cnt)
PY

# 2) リロケーション名の目視確認（例: engine / libmimalloc）
readelf -W -r vendor/depots/661/27196539/bin/linux32/engine.so | rg 'R_386_TLS_|___tls_get_addr'
readelf -W -r vendor/depots/661/27196539/bin/linux32/libmimalloc.so | rg 'pthread_key|pthread_setspecific|R_386_TLS_|___tls_get_addr'

# 3) %gs/%gs:0/%gs:0x14 と lock 内訳の再計測（capstone）
python3 - <<'PY'
import os, hashlib, collections, sys
sys.path.insert(0,'/tmp/opencode/pylibs')
from elftools.elf.elffile import ELFFile
from capstone import *
from capstone.x86 import *
root='vendor/depots/661/27196539'
files=[]
for d,_,ns in os.walk(root):
    for n in ns:
        if n.endswith('.so'): files.append(os.path.join(d,n))
by={}
for p in sorted(files): by.setdefault(hashlib.sha256(open(p,'rb').read()).hexdigest(),[]).append(p)
md=Cs(CS_ARCH_X86,CS_MODE_32); md.detail=True; md.skipdata=True
tot_lock=0; locks=collections.Counter(); width=collections.Counter(); xchg=collections.Counter(); fences=collections.Counter(); seg=collections.Counter()
for ps in by.values():
    with open(ps[0],'rb') as f:
        ef=ELFFile(f)
        for sec in ef.iter_sections():
            if not(sec['sh_flags']&4) or sec['sh_type']=='SHT_NOBITS': continue
            for ins in md.disasm(sec.data(), sec['sh_addr']):
                if not ins.id: continue
                mn=ins.mnemonic
                if ins.prefix and 0xf0 in ins.prefix:
                    tot_lock+=1; locks[mn]+=1
                    w=next((o.size for o in ins.operands if o.type==X86_OP_MEM),0); width[w]+=1
                elif mn=='xchg' and any(o.type==X86_OP_MEM for o in ins.operands):
                    xchg[next(o.size for o in ins.operands if o.type==X86_OP_MEM)]+=1
                if mn in ('mfence','sfence','lfence'): fences[mn]+=1
                for op in ins.operands:
                    if op.type==X86_OP_MEM and op.mem.segment in (X86_REG_FS,X86_REG_GS):
                        seg[('FS' if op.mem.segment==X86_REG_FS else 'GS', op.mem.disp)]+=1
print('lock_total',tot_lock,'by_mnem',dict(locks),'width',dict(width))
print('implicit_xchg_mem',dict(xchg),'fences',dict(fences),'segments',dict(seg))
PY

# 4) 主要な xref / 関数の目視確認（例）
objdump -d --start-address=0x4bba0 --stop-address=0x4c880 vendor/depots/661/27196539/bin/linux32/materialsystem.so
objdump -d --start-address=0x45b10 --stop-address=0x45e20 vendor/depots/661/27196539/bin/linux32/materialsystem.so
objdump -d --start-address=0x80e50 --stop-address=0x80f50 vendor/depots/661/27196539/bin/linux32/shaderapivk.so
objdump -d --start-address=0x470430 --stop-address=0x470840 vendor/depots/661/27196539/bin/linux32/engine.so
objdump -d --start-address=0x2521d0 --stop-address=0x252230 vendor/depots/661/27196539/bin/linux32/engine.so
objdump -d --start-address=0x26cd20 --stop-address=0x26d040 vendor/depots/661/27196539/bin/linux32/engine.so
readelf -W -r vendor/depots/661/27196539/bin/linux32/materialsystem.so | rg '00045b1d|0004bbb1|0004bc48|0004bd98|0004bdaa|0004be4e|0004bf74|0004c2ad|0004c339|0004c40d'
```

- 関数の FDE 開始アドレスは `.eh_frame_hdr` のソート済み FDE テーブルから二分探索で求めた。`objdump -d --start-address` は関数先頭から指定範囲を逆アセンブルする用途で使用。
- TLS リロケーションの r_offset は GOT 上の 8B `tls_index` のワード位置、`___tls_get_addr` の PC32 は call 命令の変位位置（本レポートの call アドレスは +1 補正前の命令アドレス）。`readelf -r` の表示と `objdump -d` を併用して確認できる。