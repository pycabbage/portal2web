# 検証 10: Portal 2 (Linux ELF depot 661) のスレッド利用実態と Web Worker マルチスレッド化評価

- 検証日: 2026-12-27
- 対象: **vendor/depots/661/27196539** 配下の Linux ELF32 i386 共有ライブラリ **39 本**（bin/linux32 36 本 + portal2/bin/linux32 3 本。bin/libMiles.so と bin/linux32/libMiles.so は sha256 重複のため 1 本として集計）。**vendor/ は読み取り専用**（変更なし）。
- 関連文書: **docs/verification/02-binary-census.md**, **docs/verification/03-lifter-evaluation.md**, **docs/03-decision-records.md**（DR-003/DR-004/DR-007/DR-009/DR-010）, **docs/01-draft-approach.md** §6, **docs/05-build-toolchain-evaluation.md**, **docs/04-app-architecture.md**。
- 方法: 静的解析のみ。pyelftools 0.33 + capstone 5.0.7（/tmp/opencode/pylibs）による Python スクリプト、readelf -W -s/-r/-d、objdump -d、strings -a、rg -a。grep は使わず rg、find は使わず Python os.walk / rg --files を使用。一時スクリプトは /tmp/opencode。
- 限界: 実機/エミュレータでの動的スレッド生成トレースは未実施。**「既定で起動される」は初期化コードの静的到達性と cvar 既定値からの推定**であり、実行時の正確なスレッド数・起床順序は未計測（§6）。

---

## 0. 結論（要旨）

### 0.1 「Portal 2 はシングルスレッド設計か？」への回答

**いいえ。ただし「メインスレッド中心のイベントループ + 補助スレッド/ワーカープール群」というハイブリッド設計である。**

- ゲームのフレーム駆動（エンジンループ、server tick、client tick、レンダ API 発行、コンソール、VProf）は**単一メインスレッド**が担う。**client.so / server.so は pthread_create を直接 1 回も呼ばず**、専用のサーバスレッド/クライアントスレッドも持たない（server は AI ナビグラフ再構築時のみ CreateSimpleThread、client は Blobulator のジョブプールのみ）。
- 一方で **libtier0.so の CThread/CThreadEvent/CWorkerThread**、**libvstdlib.so の CThreadPool/CGlobalThreadPool（g_pThreadPool）** を土台に、**描画キュー（MatQueue 1 本）・汎用ジョブプール（GlobPool、既定で CPU 数-1 を上限 3 に丸め）・非同期ファイルプール・セーブプール（1 本）・デバッグ入力スレッド・音声非同期ミックス（SndMix）・ネット送信（QueuedPacketSender）・Blobulator プール（3〜4 本）・AI グラフビルド・Bink/Miles/DXVK 内部スレッド**が存在する。
- ただし**「ゲームロジックを複数ワーカーで並列に回す設計」ではなく**、遅延隠蔽・I/O・描画コマンドの別スレッド実行・ジョブ並列（Blobulator 等）・ミドルウェア内部処理が目的。同期は CThreadEvent/CThreadMutex/CThreadRWLock と pthread condvar/join、lock 命令（全 .so で **9,396 箇所**、02-binary-census/03-lifter-evaluation §2.2）で行われる。
- したがって、**Web Worker での複数 wasm スレッド並列化は「必須」ではない**。v1 は既に必須の **Game Worker 1 本（単一 wasm インスタンス/単一実行スレッド）**で成立させ、補助スレッドは単一スレッド互換 shim（ジョブのインライン実行/強制シングルスレッド cvar）で吸収するのが妥当。将来、実測で並列効果が確認できた場合に **SharedArrayBuffer + wasm threads（atomics）** へ段階移行できるよう、メモリ/ABI を最初から共有メモリ対応にしておく。

### 0.2 決定的な静的証拠

- **pthread_create を参照する .so は 7 本、そのうち PC32 の直接 call リロケーションを持つのは 4 本・計 6 箇所**: libtier0.so（3 箇所: 0x16d1d, 0x16db5, 0x17245）、engine.so（1 箇所: 0x706293 = Bink/RAD 静的コード内）、libMiles.so（1 箇所: 0x64dbd）、valve_avi.so（1 箇所: 0x2c293）。残り 3 本は libdxvk_d3d9.so（R_386_GLOB_DAT 1 = std::thread 実装の間接呼び出し用 GOT）、libsteam.so（R_386_JUMP_SLOT 1 = PLT）、libsteam_api_linux.so（R_386_32 2 = .data.rel.ro の関数ポインタ表、R_386_GLOB_DAT 1 = GOT）で、直接 call リロケーションではない。crashhandler.so は pthread_create を dynsym に持つが、本ビルドの .rel.plt/.rel.dyn には pthread_create のリロケーションが見当たらず、cond_wait/join/mutex のみ参照。
- **SDL_CreateThread / SDL_CreateThreadWithStackSize / SDL_WaitThread は全 39 本で 0 件**（未定義シンボル・文字列とも）。clone の直接 import も 0 件。std::thread 由来の処理は libdxvk_d3d9.so のみ（"Enable multithreading to use std::thread"、"NSt6thread..." 型名、pthread_create インポート）。
- **client.so / server.so / materialsystem.so / filesystem_stdio.so / dedicated.so は直接 pthread_create を持たず**、CThread::Start / CreateSimpleThread / CreateNewThreadPool / g_pThreadPool 経由でスレッドを生成する。
- **スレッド名文字列の実測**: "GameThread" / "SoundThread" / "AsyncFileThread" は 661 に存在しない。"MaterialSystem" はクラス/IF 名でありスレッド名ではない。実際の内部ラベルは **GlobPool**（libvstdlib 0x45e0c）、**MatQueue**（materialsystem 0x117799）、**Debug Input**（engine 0x79cdb7）、**SndMix**（engine 0x73a124）、**QueuedPacketSender**（engine 0x7a9f00）、**BugUpload**（engine 0x7480f6）、**SaveJob**（engine 0x79fb4f）、**BlobulatorJobs**（client 0x149baa1）、**CIODelayAlarmThread**（filesystem/dedicated の型名 0x98032）。"Server"/"Client" は IF/UI/サービス名として多数出現するが OS スレッド名ではない。
- **ThreadSetDebugName は Linux 版 libtier0 では単なる ret（0x16ee0）**であり OS の thread name を設定しない（pthread_setname_np を import するのは libdxvk のみ）。CThread::SetName はオブジェクト内文字列フィールドへの保存にとどまる。ゆえに Linux の /proc/<pid>/task/*/comm には上記名は現れない。

### 0.3 推奨（要旨）

- **v1**: **Game Worker 1 本 + 単一 wasm スレッド + 単一 SAB 共有アドレス空間**（既存 DR-003/DR-004 の第一段）。補助スレッドは「単一スレッド互換バックエンド」（後述 §5.1）で実行し、既定 cvar を互換モードへ寄せる（例: mat_queue_mode=0、r_threaded_blobulator=0、net_queued_packet_thread=0、cl_threaded_bone_setup=0、g_ai_threadedgraphbuild=0、sv_threaded_init=0、host_thread_mode=0、host_threaded_sound=0、snd_mix_async=0）。
- **将来の並列化候補**（費用対効果順）: ① BlobulatorJobs（CPU ジョブ、3〜4 本、SAB 共有データで並列化しやすい）、② 汎用 GlobPool の純 CPU ジョブ（パーティクル/ディテールプロップ/ボーンセットアップ）、③ 非同期ファイル/音声は既存の Asset Worker / AudioWorklet にホスト側で寄せる。**MatQueue は GPU/WebGPU 所有権の制約**から、レンダ所有者を移す大改造をしない限り v1〜中期はメイン Worker 内のインライン実行（キューを EndFrame で drain）が安全。
- **Emscripten 非依存**: 共有メモリ化は WebAssembly 標準の shared memory + atomics + JS Worker + Atomics.wait/notify で実現でき、lifted wasm の importObject に自前 shim を置けば足りる。Emscripten の pthread runtime/PROXY_TO_PTHREAD は必須ではなく、むしろ DR-004/DR-010（Worker が OffscreenCanvas/WebGPU を所有、main は制御プレーンのみ）と相性が悪い。

---

## 1. 調査方法と再現コマンド

### 1.1 全 .so の列挙・重複除去

~~~bash
python3 - <<'PY'
import os, hashlib
root = "vendor/depots/661/27196539"
files = []
for d, _, ns in os.walk(root):
    for n in ns:
        if n.endswith(".so"):
            files.append(os.path.join(d, n))
for p in sorted(files):
    print(hashlib.sha256(open(p, "rb").read()).hexdigest()[:16], p)
PY
# -> .so 40 ファイル（libMiles.so の 2 コピーは同一 sha256）=> 重複除去 39 本
~~~

### 1.2 未定義シンボル（pthread/sem/SDL/std::thread/clone 等）の棚卸し

~~~bash
# 例: libtier0 の未定義スレッド系シンボル
readelf -W -s vendor/depots/661/27196539/bin/linux32/libtier0.so | rg ' UND .*(pthread|sem_|Thread|SDL_.*Thread|clone)'
# 全 .so の SDL_CreateThread / clone 検査
for f in vendor/depots/661/27196539/bin/linux32/*.so vendor/depots/661/27196539/portal2/bin/linux32/*.so; do
  readelf -W -s "$f" | rg -q ' UND .* SDL_.*Thread' && echo "$f SDLthread"
  readelf -W -s "$f" | rg -q ' UND .* clone@' && echo "$f clone"
done
~~~

### 1.3 再配置（呼び出しサイト）のカウント

i386 ELF は外部関数呼び出しが **R_386_PC32 テキストリロケーション**、PLT/GOT 経由が R_386_JUMP_SLOT として現れる。pyelftools で全 .so の SHT_REL/SHT_RELA を走査し、シンボル別に r_offset を集計（付録 A）。特定シンボルの呼び出し元関数の特定には objdump -d と .symtab（libtier0/libvstdlib は公開名あり、engine 等は FDE 範囲 + 文字列参照で同定）を使用。

~~~bash
# 例: libtier0 の pthread_create/join 呼び出しサイト
readelf -W -r vendor/depots/661/27196539/bin/linux32/libtier0.so | rg 'pthread_create|pthread_join|_ZN7CThread5Start|CreateSimpleThread'
objdump -d vendor/depots/661/27196539/bin/linux32/libtier0.so --start-address=0x16cc0 --stop-address=0x16de0
objdump -d vendor/depots/661/27196539/bin/linux32/libtier0.so --start-address=0x17150 --stop-address=0x17260
# 例: materialsystem の CreateNewThreadPool と MatQueue
objdump -d vendor/depots/661/27196539/bin/linux32/materialsystem.so --start-address=0x46d00 --stop-address=0x46d80
PYTHONPATH=/tmp/opencode/pylibs python3 /tmp/opencode/xref.py vendor/depots/661/27196539/bin/linux32/materialsystem.so addr 0x117799 0x1179fb 0x118e64
# 例: engine の Host_Init / CThreadPool 起動
objdump -d vendor/depots/661/27196539/bin/linux32/engine.so --start-address=0x4849e0 --stop-address=0x484b40
~~~

### 1.4 文字列・cvar 既定値の確認

~~~bash
rg -a -o 'GameThread|MaterialSystem|MatQueue|SndMix|Debug Input|SaveJob|BlobulatorJobs|QueuedPacketSender|BugUpload|GlobPool|SoundThread|AsyncFile' vendor/depots/661/27196539 | sort -u
strings -a vendor/depots/661/27196539/bin/linux32/engine.so | rg -i 'thread|mat_queue|snd_mix|threaded'
# cvar 名文字列の xref 周辺を objdump で読み、ConVar コンストラクタ引数（name, default, flags, help）を確認
PYTHONPATH=/tmp/opencode/pylibs python3 /tmp/opencode/xref.py vendor/depots/661/27196539/bin/linux32/engine.so str 'host_thread_mode' 'host_threaded_sound' 'snd_mix_async' 'net_queued_packet_thread'
~~~

---

## 2. 全 39 本のスレッドプリミティブ棚卸し

### 2.1 スレッド生成プリミティブを持つモジュール（直接呼び出しリロケーションあり）

| モジュール | pthread_create 参照※ | CThread::Start※ | CreateSimpleThread | CreateNewThreadPool | 備考（主な用途・スレッド名） |
|---|---:|---:|---:|---:|---|
| bin/linux32/libtier0.so | 3（0x16d1d, 0x16db5, 0x17245） | 2（データ参照含む） | 6（テスト含む） | 0 | CThread::Start / CreateSimpleThread の実体。pthread_join 4（0x16d5e, 0x16ec4, 0x1808a, 0x1825b）、cond_init 6、cond_signal 9、mutex init 8/lock 30/unlock 33 |
| bin/linux32/libvstdlib.so | 0 | 2（0x46168, 0x4628c） | 0 | 0（export 定義側） | CThreadPool/CGlobalThreadPool 実体。CreateNewThreadPool(0x1f430) は CThreadPool(0x1f330) を malloc して返す。既定 auto スレッド数=CPU数-1、上限3（"Defaulting to limit of 3 worker threads..." 0x45d48）。既定グローバル名 "GlobPool" |
| bin/linux32/engine.so | 1（0x706293 = 静的 Bink/RAD コード） | 5（呼び出し 3: 0x4f8a39/0x4f8b5f/0x4f8bc5、データ/ vtable 2） | 3（0x2d4be0 SndMix, 0x37c8a3 BugUpload, 0x426af5 download） | 1（0x48f5ca SaveJob） | Host_Init で GlobPool 起動（g_pThreadPool->vtable+0x10 呼び出し 0x484b19）、Debug Input スレッド常時生成（0x484acf）。g_pThreadPool 参照 24 |
| bin/linux32/materialsystem.so | 0 | 0 | 0 | 1（0x46d49） | MatQueue 1 本（0x46d00、名前 0x117799）。3 箇所のキューコンテキストから呼ばれる（0x49c5f, 0x4c1fa, 0x4cc5f）。g_pThreadPool 参照 13 |
| bin/linux32/filesystem_stdio.so | 0 | 2（呼び出し 1: 0x30b49 = CIODelayAlarmThread、データ 1） | 0 | 1（0x4638b） | -noasync 未指定時に非同期 FS プール生成。VNewAsyncFileSystem001、CAsyncFileSystem、CFileAsyncFileSizeJob。g_pThreadPool 参照 11 |
| bin/linux32/dedicated.so | 0 | 2（0x277c9, データ） | 0 | 1（0x3d07b） | filesystem_stdio と同系の非同期 FS プール。単体専用サーバ用（SP では通常未使用） |
| portal2/bin/linux32/client.so | 0 | 0 | 0 | 3（0x104407c, 0x104a87e, 0x104fe84） | 3 経路ともプール名 "BlobulatorJobs"（0x149baa1）。スレッド数 3 または 4（params nThreads=3/4）。DestroyThreadPool 5。g_pThreadPool 12。C_BaseAnimating::InitBoneSetupThreadPool / ThreadedBoneSetup 文字列あり |
| portal2/bin/linux32/server.so | 0 | 0 | 1（0x6da9bb） | 0 | AI ナビグラフのバックグラウンド再構築（entry 0x6e0760、失敗時 "FAILED to initiate threaded node graph build due to already locked mutex!"）。g_pThreadPool 5 |
| bin/linux32/valve_avi.so | 1（0x2c293） | 0 | 0 | 0 | Bink async thread（RAD_start_thread/stop/wait、BinkStartAsyncThread/BinkDoFrameAsync、sem_init 2、sem_post 19、pthread_join 0x2cd0e） |
| bin/libMiles.so（= bin/linux32/libMiles.so） | 1（0x64dbd） | 0 | 0 | 0 | Miles 音声の IO/タイマ/非同期ファイル系（AIL_IO_thread_handle, AIL_timer_thread_handle, MilesAsyncFile*、sem_init 2、sem_post 18、pthread_join 0x650d1、pthread_timedjoin_np/tryjoin_np） |
| bin/linux32/libdxvk_d3d9.so | 1（R_386_GLOB_DAT 0x350e30 = GOT、間接呼び出し） | 0 | 0 | 0 | DXVK の std::thread 実装経由。CS thread / pipeline workers / state cache worker-writer / submission queue / fence（RTTI 名・"dxvk.numCompilerThreads"・"Enable multithreading to use std::thread"）。pthread_cond_wait/signal/broadcast、pthread_setname_np |
| bin/linux32/libsteam.so | 1（R_386_JUMP_SLOT 0x353930 = PLT） | 0 | 0 | 0 | 旧 Steam2/Gazelle。AsyncIOWorker / Recv Worker / CellIDManagerThread / ReconnectThread / Preloader Thread / EventLoopThread 等の文字列。661 の NEEDED グラフには現れない旧ライブラリ |
| bin/linux32/libsteam_api_linux.so | 3（R_386_32 0x25984/0x25988 = .data.rel.ro 関数ポインタ、R_386_GLOB_DAT 0x25ad0 = GOT） | 0 | 0 | 0 | 旧 Steamworks API。pthread_cancel 多数、pthread_key/once。661 の NEEDED グラフには現れない |
| bin/linux32/vrad_dll.so | 0 | 0 | 1（0x79f58） | 0 | ツール（vrad）の -threads 並列。ThreadJoin 2 |
| bin/linux32/vvis_dll.so | 0 | 0 | 1（0x4ce98） | 0 | ツール（vvis）の -threads 並列。ThreadJoin 2 |
| bin/linux32/crashhandler.so | 0（dynsym import はあるが r_offset なし） | 0 | 0 | 0 | Breakpad。pthread_cond_wait 1/join 1/mutex lock/unlock/trylock、m_pthreadWatcher 文字列。クラッシュ処理系でゲーム本体のループ外 |

※ CThread::Start と g_pThreadPool の列は再配置件数。CThread::Start の engine/filesystem/dedicated には .rodata/.data 上の vtable/func ポインタ参照（R_386_32）が混在するため、実際の call サイトは engine 3、filesystem 1、dedicated 1。全モジュールの数値は付録 A。

### 2.2 直接スレッド生成を持たないが同期プリミティブを使うモジュール

- **bsppack / datacache / inputsystem / localize / vgui2 / vguimatsurface / vphysics / soundemittersystem / stdshader_dx9 / studiorender / scenefilecache / shaderapidx9 / shaderapivk / shaderapiempty / libtogl / matchmaking / launcher / puzzlemaker_dll / vaudio_miles / vaudio_speex / libmimalloc / libsteam_api** などは、pthread_once / pthread_mutex / CThreadFastMutex / CThreadSpinRWLock / ThreadGetCurrentId / ThreadSleep を主に使い、スレッドを新規作成しない（付録 A）。
- **libsteam_api.so**: pthread_mutex_lock/unlock 1 ずつ、pthread_once、__pthread_key_create のみ。pthread_create なし。エンジンは SteamAPI_RunCallbacks / SteamAPI_RegisterCallback を import しており、コールバック処理は呼び出し側スレッド（メインループ）で回す構造（Steam クライアント本体は別プロセス）。
- **libmimalloc.so**: TLS ベースのスレッド別ヒープ（pthread_key_create/setspecific、sched_yield 2）。スレッド生成なし。
- **client.so / server.so**: pthread_mutex_init/lock/unlock は 11/56/62（client）、6/20/23（server）。pthread_once 292、__pthread_key_create 279/272 は静的にリンクされた protobuf / C++ 初期化ガードの多さを反映しており、スレッド生成とは無関係。ThreadGetCurrentId は client 1266・server 648 と非常に多い（スレッドIDによるキャッシュ/アサート/ロックのため）。
- **engine.so**: ThreadGetCurrentId 904。pthread_mutex_lock/unlock 33/55、sem_init/wait/post 2/2/19 は主に静的 Bink/RAD コード。ThreadInMainThread 8、"Assertion Failed: ThreadInMainThread()" 6 箇所、"Executing command outside main loop thread" 1 箇所。

### 2.3 SDL / clone / std::thread の確認

| 項目 | 結果 | 根拠 |
|---|---|---|
| SDL_CreateThread / SDL_CreateThreadWithStackSize / SDL_WaitThread | **全 39 本で 0 件**（未定義シンボル・文字列とも） | readelf -W -s 全 .so の UND SDL_.*Thread、rg -a |
| clone の直接 import | **0 件** | readelf -W -s / -r 全 .so |
| std::thread | **libdxvk_d3d9.so のみ**（型名 NSt6thread...、"Enable multithreading to use std::thread"、pthread_create 0x350e30）。C++ 標準ライブラリ実装経由で pthread_create に集約 | strings / nm -D / readelf -r |
| SDL2 利用 | 8 本が libSDL2-2.0.so.0 を NEEDED（engine, inputsystem, launcher, shaderapidx9, shaderapivk, vgui2, vguimatsurface, libdxvk_d3d9）。すべて Window/GL/Vulkan/Event/Audio 系で、スレッド API は未使用 | 02-binary-census §1.1、readelf -W -d、verification/09 |

### 2.4 スレッド名・関連文字列の照合

要求された代表名と実測の対応:

| 期待/質問の名前 | 661 での実測 | 所在・アドレス |
|---|---|---|
| "GameThread" | 文字列なし。メインスレッドは名前を持たず、ThreadInMainThread / g_nThreadID / DeclareCurrentThreadIsMainThread で扱う | engine の ThreadInMainThread 8 参照、libtier0 の DeclareCurrentThreadIsMainThread export |
| "MaterialSystem"（スレッド名として） | クラス/IF 名のみ。スレッド/プール名は **"MatQueue"** | materialsystem 0x117799、0x46d58 で pool->SetThreadName 相当の vtable+0x5c 呼び出し |
| "SoundThread" | 文字列なし。非同期音声スレッド名は **"SndMix"** | engine 0x73a124、0x2d4be9 で ThreadSetDebugName |
| "AsyncFile..." | API/IF 名 **VNewAsyncFileSystem001 / CAsyncFileSystem / CAsyncFileRequest / CFileAsyncFileSizeJob**、libMiles の **MilesAsyncFile*** は存在。専用スレッド名 "AsyncFileThread" は無し（非同期 FS は CThreadPool と g_pThreadPool のジョブ） | filesystem_stdio 0x98a60 他、dedicated 同様、libMiles export |
| "Server" / "Client" | IF/UI/サービス名として多数出現。OS スレッド名ではない（client/server 専用スレッドなし） | engine/client/server strings |
| "GlobPool" | 実在（CGlobalThreadPool のスレッド名、-threads で上書き可） | libvstdlib 0x45e0c（0x22921 で push）、0x45e03 "-threads"（0x228fc） |
| "Debug Input" | 実在（CDebugInputThread、Host_Init で SetName） | engine 0x79cdb7（0x484ab6 push） |
| "QueuedPacketSender" | 実在（CQueuedPacketSender、CThread::SetName） | engine 0x7a9f00（0x4f8c88 push） |
| "SaveJob" | 実在（SaveJob IThreadPool 名） | engine 0x79fb4f（0x48f5d9 push） |
| "BugUpload" | 実在（ThreadSetDebugName） | engine 0x7480f6（0x37c8aa push） |
| "BlobulatorJobs" | 実在（client の Blobulator 用 IThreadPool 名、3 経路） | client 0x149baa1（0x10440bd, 0x104a8c0, 0x104fec6） |
| "CIODelayAlarmThread" | 型名/文字列として存在（filesystem/dedicated）。CThread::Start で遅延 I/O 警告用スレッドを生成 | filesystem 0x98032、CThread::Start 0x30b49 |
| 旧 Steam 系 | "AsyncIOWorker", "Recv Worker", "CellIDManagerThread", "ReconnectThread", "Preloader Thread - App", "client callback thread error" 等 | libsteam strings |
| Bink/RAD | "RAD_start_thread"/"RAD_stop_thread"/"RAD_wait_stop_thread"、"BinkStartAsyncThread"/"BinkDoFrameAsyncWait" 等 | engine 0x718de8 他、valve_avi 0x46148 他 |
| DXVK | "DxvkCsThread", "DxvkPipelineWorkers", "DxvkStateCache", "DxvkSubmissionQueue", "DxvkFence", "dxvk.numCompilerThreads", "compiler threads" | libdxvk strings |

---

## 3. コンポーネント別詳細とスレッド役割

### 3.1 libtier0.so — CThread 抽象の実装

- **役割**: 全モジュールが使う CThread/CThreadEvent/CThreadMutex/CThreadRWLock/CThreadSpinRWLock/CWorkerThread/CreateSimpleThread/ThreadJoin/ThreadSleep/ThreadGetCurrentId/ThreadInMainThread/ThreadSetDebugName の実体を提供。02-binary-census の通り .dynsym にこれらを export、.symtab は公開シンボル中心。
- **生成経路**:
  - CThread::Start（0x17150）: pthread_attr_init/setstacksize（最小 0x100000 = 1 MiB、0x171ed-0x17200 で cmovae）→ pthread_cond_init → pthread_create（0x17245）→ WaitForCreateComplete（cond_timedwait）。CThread::Join は pthread_join（0x1825b）、CThread::~CThread も pthread_join（0x1808a）。
  - CreateSimpleThread（0x16d90）: 8 バイトの trampoline 引数（関数ポインタ+引数）を malloc し、attr=NULL で pthread_create を直接呼ぶ（0x16db4）。返るハンドルはポインタ。ThreadJoin（0x16eb0）→ pthread_join（0x16ec4）。
  - 0x16cc0-0x16d3e: テスト用の一括 pthread_create（0x16d1d）と teardown pthread_join（0x16d5e）。ThreadPoolTest 用の補助で本体スレッドではない。
- **同期**: CThreadEvent は pthread_cond_init/timedwait/signal と mutex をラップ（CThreadSyncObject::Wait 0x16f70 他）。CWorkerThread は CThreadEvent 2 本 + mutex で Call/Reply プロトコルを実装（0x18522/0x18575 で mutex init、0x1882a/0x189f5 で cond_signal）。
- **Linux 特有の注意**: **ThreadSetDebugName（0x16ee0）は ret**。CThread::SetName（0x181d0）は名前文字列を CThread オブジェクトに保存するだけ。このため "SndMix"/"BugUpload" のように ThreadSetDebugName に渡された名前は事実上破棄され、pthread_setname_np も呼ばない。
- **メインスレッド**: ThreadInMainThread/DeclareCurrentThreadIsMainThread はここで提供。engine/datacache/client/server は ThreadInMainThread や g_nThreadID を多用する（engine 8、datacache 3、client 21、server 多数）。

### 3.2 libvstdlib.so — CThreadPool / CGlobalThreadPool

- **CreateNewThreadPool（0x1f430）** は 0x2180 バイトの CThreadPool を malloc し、コンストラクタ（0x1f330）で vtable（0x462ac）と内部 CThreadEvent/CThreadMutex を初期化して返す。**呼び出し側は返った IThreadPool の vtable+0x5c（CThreadPool::Start = 0x1fed0）を params 構造体とスレッド名で呼んで起動する**（materialsystem 0x46d5d、engine 0x48f5d9、client 0x10440bd 等）。
- **ThreadPoolStartParams_t の実測（0x1fed0 の解釈）**:
  - +0x00: nThreads。nThreads < 0 で auto。auto は GetCPUInformation の論理 CPU 数から 1 を引き（物理コア情報があれば半減も）、**上限 3** に丸める。上限超過時は警告文字列 "Defaulting to limit of 3 worker threads, use -threads on command line if want more"（0x45d48、xref 0x2028e）を出す。
  - +0x04: 優先度/モード（1 or 2）。+0x08: スタックサイズ（-1 で既定）。+0x0c: 優先度値（-32768 = 既定）。+0x110: フラグ。
  - CThreadPool::Start は nThreads 分の CJobThread を生成（0x1fff2 で 0x320 バイト malloc、vtable 0x46284、CThread::Start は 0x46168/0x4628c の 2 リロケーション、CThread::SetName で "%s%d" 名（0x451c2）を設定、ThreadSetDebugName）。
- **CGlobalThreadPool と g_pThreadPool**:
  - libvstdlib は .init_array（0xe3b0）で 0x62420 に CGlobalThreadPool オブジェクトを構築し、g_pThreadPool（0x61084）は RELATIVE リロケーションで 0x62420 を指す。
  - g_pThreadPool->vtable[0x10] = 0x228e0。これは -threads（"-threads" 0x45e03、xref 0x228fc）を CommandLine から読み、指定がなければ params の nThreads（通常 -1 = auto、上限 3）をそのまま使う。スレッド名は **"GlobPool"**（0x45e0c、xref 0x22921）。
  - 多数のモジュールが g_pThreadPool を直接参照（engine 24、materialsystem 13、client 12、filesystem_stdio 11、shaderapidx9 7、shaderapivk 7、vguimatsurface 7、puzzlemaker_dll 1、server 5 等）。呼び出しは vtable 経由: +0x1c (NumThreads 系の問い合わせ、engine 0x47d71b 等)、+0x30 (QueueJob 系、engine 0x481798/0x48359f 等)、+0x14 (Suspend/ Resume 系、0x4845aa)、+0x24/+0x28/+0x78 (0x55cb34 他)。
- **Default thread cap の意味**: 単一プレイヤーの既定でもグローバルプールは「CPU 数 - 1（最大 3）」のワーカーを起動し得る。-threads N または threadpool_reserve 等で調整可能（engine の threadpool_reserve は ConVar、既定 "0"、説明 "Consume the specified number of threads in the thread pool" 0x79dc90；threadpool_cycle_reserve 0x79dccc；threadpool_affinity 既定 "1" 0x79c935）。テスト用 RunThreadPoolTests は launcher/engine/vstdlib に import 参照あり（通常 cvar threadpool_run_tests=0）。

### 3.3 engine.so — Host_Init と補助スレッド群

- **Host_Init（FDE 0x4849e0-0x485498）** の文字列群から、bDedicated を引数に Con_Init, V_Init, NET_Init( bDedicated ), sv.Init( bDedicated ), CL_Init, InitMaterialSystem, saverestore->Init() 等を順に初期化するメイン初期化関数と同定できる。
  - 0x484a24 で 0x13c バイト確保し、vtable 0x79e39c を設定（0x484a66）、CThread::SetName を "Debug Input"（0x79cdb7、0x484ab6）で呼び、vtable+0x8（Start）を 0x484acf で呼ぶ → **Debug Input スレッドは Host_Init で常時生成**。-fork チェック（0x484a03）、-tslist チェック（0x484adf）もこの直後。
  - 0x484a20-0x484a4e で params を初期化: [ebp-0x12c]=nThreads=-1、+4=2、+8=-1、+0xc=-32768、フラグ byte=0。引数 esi が false のとき +4 を 1 に変更（0x484af9）。0x484b19 で g_pThreadPool->vtable[0x10]（CGlobalThreadPool::Start）を呼ぶ → **GlobPool を Host_Init で起動**（既定 auto、上限 3）。
- **SaveJob プール**: FDE 0x48f4f0-0x48f602 は文字列 "CSaveRestore::DirectoryCopy"、"autosave"、"-noclearsave"、vtable 参照 0x7a0f90 を持ち、0x48f5ca で CreateNewThreadPool を呼び、params [nThreads=1, priority=0, stackSize=-1, -32768, flag=0]、名前 **"SaveJob"**（0x79fb4f、0x48f5d9）で Start。Host_Init が saverestore->Init() を呼ぶ経路で生成されると推定。
- **SndMix（非同期サウンド）**: FDE 0x2d4b30-0x2d4c01 がサウンド更新から呼ばれ（call 0x2d4cee, 0x2dcf8a）、サウンドバッファ（0x9f049c+0x30）が非 NULL かつ thread handle（0x9e6b20）が NULL のとき 0x2d4ba8 で CreateSimpleThread（0x2d4be0、entry 0x2dd9d0）を呼び、ThreadSetDebugName に **"SndMix"**（0x73a124、0x2d4be9）を渡す。停止は ThreadJoin（0x2d4b07/0x2d4b70）+ ThreadRelease。関連文字列 "S_Update_Thread: frameTime: %d ms\n"（0x73afd8）。関連 cvar: **host_threaded_sound 既定 "0"**（desc 0x79dc60 "Run the sound on a thread (independent of mix)"）、**snd_mix_async 既定 "0"**（0x73a5d7）。コードは実行時状態でスレッドを起動/停止するため、既定設定での起動可否は音声初期化状態に依存（動的確認必要）。
- **QueuedPacketSender**: FDE 0x4f8a20/0x4f8b30/0x4f8ba0（CQueuedPacketSender のメソッド群）が CThread::Start（0x4f8a38/0x4f8b5e/0x4f8bc4）を呼び、FDE 0x4f8bf0-0x4f8cb3 で CThread::SetName("QueuedPacketSender")（0x4f8c88、名前 0x7a9f00）を呼ぶ。コンストラクタ 0x4f8bf0 は 0x26293f から呼ばれる（cvar 登録関数内）。関連 cvar **net_queued_packet_thread 既定 "0"**（0x7a9f30、desc 0x7a9fd8 "Use a high priority thread to send queued packets out instead of sending them each frame."）、コマンドライン **-NoQueuedPacketThread**（0x7a89a3）。
- **BugUpload**: FDE 0x37c4b0-0x37d014 内 0x37c8a3 で CreateSimpleThread（entry 0x381f80）を呼び、ThreadSetDebugName 0x37c8b0 に "BugUpload"（0x7480f6）を渡す。オンデマンド（バグレポート送信）系。
- **HTTP download worker**: FDE 0x426a00-0x426c89 は "Downloading %s%s."（0x795a8c）、"Downloading %s."（0x795a9f）、"Skipping existing file %s%s."（0x795a6e）を参照し、0x426af5 で CreateSimpleThread（entry 0x4285d0）を呼ぶ。オンデマンドのダウンロード処理系。
- **静的 Bink/RAD async thread（engine 内蔵）**: engine.so の直接 pthread_create は 1 箇所（0x706293、Bink/RAD 静的コード領域）。sem_init（0x705f26, 0x70625e）、sem_wait（0x705e97, 0x7064ee）、sem_post 19 箇所、pthread_join（0x706d0e）、pthread_getspecific 12 箇所、pthread_setschedparam 2 箇所、RAD_start_thread/stop_thread/wait_stop_thread（0x718de8/0x718e05/0x718e15）、"BinkStartAsyncThread"/"BinkDoFrameAsync"/"BinkWaitStopAsyncThread" 等。Bink ビデオ再生時のみ使用。
- **engine cvar 既定値（実測）**:
  - host_thread_mode = "0"（desc "Run the host in threaded mode, (0 == off, 1 == if multicore, 2 == force)"、0x74816d/0x79dc14、ConVar 0x25c95f-0x25c9a2）
  - host_threaded_sound = "0"（desc 0x79dc60、0x25c9be-0x25c9d6）
  - snd_mix_async = "0"（0x2539c2-0x2539d3）
  - net_queued_packet_thread = "0"（desc 0x7a9fd8、0x2628d3-0x2628e9）
  - vprof_server_thread = "0"（0x79c8f5、0x25c91d-0x25c92e）
  - threadpool_affinity = "1"（desc 0x79c91d、0x25c9f4-0x25ca17）
  - threadpool_reserve = "0"（desc 0x79dc90 "Consume the specified number of threads in the thread pool"、0x25ca64-0x25ca87）
  - threadpool_cycle_reserve（desc 0x79dccc "Cycles threadpool reservation by powers of 2"、0x25caa5-0x25cabd）
- **engine の MATERIAL_* 列挙名**: engine.rodata 0x7492d0 付近に MATERIAL_SINGLE_THREADED / MATERIAL_QUEUED_SINGLE_THREADED / MATERIAL_QUEUED_THREADED の文字列テーブル、0x748e2d に "Material system thread mode: %s" がある（materialsystem の mode をログ/表示する側）。

### 3.4 materialsystem.so — MatQueue（1 本）と mat_queue_mode

- **CreateNewThreadPool は 1 箇所のみ（0x46d49、関数 0x46d00）**。0x46d00 は CMaterialSystem の lazy 初期化で、返った IThreadPool を this+0x2ba4 に保存し、0x46d58 で vtable+0x5c に名前 **"MatQueue"**（0x117799）を渡して起動する。
  - params は nThreads=1（base+0 = 1、0x46d20）、+4=1、+8=0x40000（256 KiB stack）、+0xc=-32768、フラグ byte +0x110=4（0x46d40）。
  - **mode 2 でも MatQueue のワーカーは 1 本**である点が重要（"queued multithreaded" は複数 MatQueue ワーカーではなく、キュー投入側（メイン）と実行側の並行性・キュー API のスレッド安全性を指す実装）。
  - 呼び出し元は 3 箇所: 0x49c5f、0x4c1fa、0x4cc5f。うち 0x49c5f/0x4cc5f は同じ関数内で vprof スコープ文字列 "ThreadExecuteQueuedContext"（0x117919、xref 0x49c4d/0x4cc4d）を参照する CCallQueueExternal 系。0x4c1fa は別のキューコンテキスト初期化。
- **mat_queue_mode**: ConVar 名 0x117a3a、既定値 **"-1"**（0x1179fb）、説明 **"The queue/thread mode the material system should use: -1=default, 0=synchronous single thread, 1=queued single thread, 2=queued multithreaded"**（0x118e64）、xref 0x2fa62/0x2fa66/0x2fa6b。
  - mat_queue_mode_force_allow: 既定 **"0"**（0x117a2c）、説明 "Whether QMS can be enabled on single threaded CPU"（0x118ef4）、0x2fa8a/0x2fa95。
  - mat_queue_priority: 既定 **"1"**（0x1179fc）、0x117a64、flags 0x80000、0x2fac3/0x2fac8。
  - 実行時ロジック: 0x4a020 付近で GetCPUInformation（PLT/PC32 リロケーション 0x4a033）を使い、論理 CPU が 1 以下で mat_queue_mode_force_allow が 0 なら強制オフ（"Queued Material System: DISABLED!" 0x118494、0x4a0fc）。マルチコアでは "Queued Material System: ENABLED!"（0x118470、0x4a074）側と "Allow Threading"/"Disallow Threading"（0x11794e/0x11795e、0x4a1ac 他）、"Forcing queued mode off!"（0x117934、0x49fa4）、"Can't force single thread from within thread!"（0x118440、0x49f74）の分岐がある。既定 -1 は「マルチコアなら queued 有効（通常 2、または 1）」、シングルコアなら無効と読める。
- **エンジン側の観測**: engine が DEFAULT の QMS 状態/モード名テーブルと "mat_queue_mode %i"/"mat_queue_mode: %i"/"setting.mat_queue_mode"/"bink_mat_queue_mode" を持ち、シェーダ API 側（shaderapidx9/shaderapivk）も setting.mat_queue_mode を参照する（shaderapidx9/shaderapivk の strings）。Bink は "Update bink on mat queue thread if mat_queue_mode is on..." の注記有り。
- **結論**: MatQueue は「MatQueue という名前の 1 本のワーカープール」で、mat_queue_mode=0 なら不要。v1 では 0 に固定するのが最も単純で、1 にしたい場合は EndFrame で同期的に queue を drain する互換実装、2 の並行パイプラインは後回しが妥当。

### 3.5 filesystem_stdio.so / dedicated.so — 非同期 FS プールと IODelay

- **AsyncFileSystem**: VNewAsyncFileSystem001 export、CAsyncFileSystem/CAsyncFileRequest/CFileAsyncFileSizeJob の型名、g_pThreadPool 参照 11 箇所。
  - FDE 0x46370 付近で -noasync（0x98464、xref 0x4637b）を CommandLine で確認。**既定（-noasync なし）で CreateNewThreadPool（0x4638b）と vtable+0x10（0x463c8）によるプール起動**。params は [nThreads=-1, +4=2, stack=-1, +c=0, flag byte=1] → auto（上限 3）。
  - 実際の非同期 I/O は CThreadPool の CFileAsyncFileSizeJob 等と g_pThreadPool のジョブ、または各 CAsyncFileRequest の状態機械で処理される。専用 pthread_create は 0。
- **CIODelayAlarmThread**: CIODelayAlarmThread（0x98032 の型名）を vtable 0x98414 で持ち、FDE 0x30ab0 から CThread::Start（0x30b49）で生成する。閾値（0x98434）を超える I/O 遅延の警告用。しきい値設定時のみ。
- dedicated.so も同系実装（CThread::Start 0x277c9、CreateNewThreadPool 0x3d07b）。単一プレイヤーでは engine が filesystem_stdio.so をロードする。

### 3.6 client.so / server.so — ゲーム側の補助スレッド

- **client.so**:
  - pthread_create 直接呼び出し 0。pthread mutex init/lock/unlock = 11/56/62、pthread_once 292、__pthread_key_create 279。ThreadGetCurrentId 1266、ThreadInMainThread 21、ThreadInterlockedAssignIf64 706、CThreadFastMutex 67、CThreadSpinRWLock 多数。
  - CreateNewThreadPool 3 箇所（0x104407c, 0x104a87e, 0x104fe84）はすべてプール名 **"BlobulatorJobs"**（0x149baa1、0x10440bd/0x104a8c0/0x104fec6）。構造体 params の nThreads は 3（0x1044088）または 4（0x104a88b, 0x104fe91）、stack=0x8000、priority=1、-32768 等。DestroyThreadPool 5 箇所（0xb7bb08 他）。
  - 関連 cvar（ConVar ctor 実測）: **r_threaded_blobulator 既定 "1"**（desc "If enabled, blobulator will use material thread." 0x1499d8c、0x6ffb8c-0x6ffba4）、**r_paintblob_max_number_of_threads 既定 "4"**（desc 0x149be00、0x700054-0x70006a）、**r_threaded_particles 既定 "1"**（0x12c8a53、0x6eda65-0x6eda76）、**r_threadeddetailprops 既定 "1"**（desc "enable threading of detail prop drawing" 0x1256c1c、0x6e5cf8-0x6e5d0d）、**cl_threaded_bone_setup 既定 "0"**（desc 0x121f030 "Enable parallel processing of C_BaseAnimating::SetupBones()"、0x6dcd71-0x6dcd89）、**cl_threaded_init 既定 "0"**（0x6db838-0x6db849）。
  - C_BaseAnimating::InitBoneSetupThreadPool / ThreadedBoneSetup 文字列（"Client_Animation_Threaded" 等）と g_pThreadPool 12 参照あり。ボーンセットアップ/パーティクル/ディテールプロップは **g_pThreadPool のジョブ**、Blobulator は専用 BlobulatorJobs プール。サーバ/クライアントの tick はメインスレッド。
  - **Portal 2 のペンキ（Blobulator）は既定で 3〜4 スレッドを要求**する点が、単一プレイヤーで最も重い並列負荷候補。
- **server.so**:
  - pthread_create 直接 0。pthread mutex init/lock/unlock = 6/20/23、pthread_once 292、__pthread_key_create 272、ThreadGetCurrentId 648。
  - CreateSimpleThread 1 箇所（0x6da9bb、entry 0x6e0760）。AI ナビゲーショングラフのバックグラウンド再構築用: "Node Graph out of Date. Rebuilding in background."（0xd50fe4、0x6da943）、"FAILED to initiate threaded node graph build due to already locked mutex!"（0xd50f98、0x6da80a）、"m_bDontSaveGraph set, using synchronous map rebuild"（0xd50f60、0x6da842）、mutex 0x384(%ebx) ロック試行（0x6da7f0）。
  - cvar: **g_ai_threadedgraphbuild 既定 "0"**（desc "If true, use experimental threaded node graph building." 0xd51508、0x3b3735-0x3b380f）、**sv_threaded_init 既定 "0"**（0xd8b5ca、0x3bdb8f-0x3bdba0）。g_pThreadPool 参照 5 箇所。
  - sv_threaded_init/g_ai_threadedgraphbuild いずれも既定 0 なので、単一プレイヤーの既定では server 側追加スレッドは原則オフ（グラフ再構築条件が整った場合のみ一時 CreateSimpleThread）。

### 3.7 ミドルウェア・周辺モジュール

- **libMiles.so**（bin/libMiles と bin/linux32/libMiles は同一 sha256）: pthread_create 1（0x64dbd）、pthread_join 1、pthread_timedjoin_np/tryjoin_np 各 1、sem_init 2、sem_wait 2、sem_post 18、pthread_setschedparam/getschedparam 5 等、TLS（pthread_key_create/getspecific/setspecific）。export に AIL_IO_thread_handle / AIL_timer_thread_handle / MilesAsyncFileRead/Cancel/Status/Startup/Shutdown/SetPaused/RequeueAsyncs。**音声ミキサ・IO・タイマ・非同期ファイルの内部スレッド**。Web では DR-003 の通り Miles を source-build 置換/ホスト WebAudio シム対象とし、wasm 内部スレッドを残す必要は薄い。
- **valve_avi.so**: Bink SDL ラッパ。pthread_create 1（0x2c293）、pthread_join 1（0x2cd0e）、sem_init 2、sem_wait 2、sem_post 19。RAD_start_thread/stop_thread/wait_stop_thread（0x46148/0x46165/0x46175）、BinkStartAsyncThread 等。**動画再生時のみ**の async decode/IO スレッド。DR-008 で BIK→WebM へ事前変換するため、Web では Bink のスレッドはホスト動画プレイヤーに置換可能。
- **libdxvk_d3d9.so**: NEEDED に libSDL2、libm、libpthread、libc、libdl、ld-linux（libstdc++ は静的リンク/同梱相当の C++ ランタイム）。pthread_create の GOT 参照 1（0x350e30, R_386_GLOB_DAT、std::thread 実装の間接呼び出し）、pthread_join 1（0x351048）、pthread_cond_wait/signal/broadcast（0x351220/0x351074/0x351280）、pthread_setname_np（0x3510d0）、pthread_mutex_lock/unlock、pthread_key_*、sched_yield。RTTI/文字列に DxvkCsThread / DxvkPipelineWorkers / DxvkStateCache(worker,writer) / DxvkSubmissionQueue / DxvkFence / "dxvk.numCompilerThreads" / "compiler threads" / "Enable multithreading to use std::thread"。**shaderapivk.so が NEEDED に libdxvk_d3d9.so を持つ**ため、Vulkan/DXVK ルートを残すなら DXVK のスレッド群（CS/コンパイラ/サブミッション）が載る。ホスト D3D9→WebGPU シムで DXVK を迂回/置換するならこれらは消える。
- **Steam 系**:
  - **libsteam_api.so**（engine/client/server/dedicated/inputsystem/launcher/localize/matchmaking の 8 本が NEEDED）: pthread_create 0。pthread_mutex_lock/unlock 1 ずつ、pthread_once、__pthread_key_create のみ。export に SteamAPI_ReleaseCurrentThreadMemory 等。engine が SteamAPI_RunCallbacks / SteamAPI_RegisterCallback を import → コールバックはエンジンのメインループから駆動（別スレッド不要）。実際の Steam クライアントは別プロセス。
  - **libsteam_api_linux.so**: 旧 API。pthread_create 参照 3（R_386_32 0x25984/0x25988 = .data.rel.ro 関数ポインタ表、R_386_GLOB_DAT 0x25ad0 = GOT）、pthread_cancel 45、pthread_key/once。661 のどの .so からも NEEDED されない（レガシー同梱）。
  - **libsteam.so**: 旧 Steam2/Gazelle クライアント。pthread_create 1（0x353930）、pthread_cond 各 1、pthread_attr_setstacksize 等。文字列に AsyncIOWorker / Recv Worker / CellIDManagerThread / ReconnectThread / Preloader Thread - App / client callback thread error / "CAsyncIOManager: creating I/O worker thread" / "async i/o manager using %d threads" / STEAM_ASYNCIO_THREADS。661 の NEEDED グラフには現れない。
- **crashhandler.so**: Breakpad。UND に pthread_create/attr_init/attr_setstacksize/cond_init/signal/timedwait/join/mutex 等を持つが、本ビルドの再配置では cond_wait（0x64a7c）、join（0x648ac）、mutex（0x64a60 等）が見え、pthread_create の r_offset は見当たらない（死活監視 m_pthreadWatcher 用コードの一部が未使用/別経路の可能性）。クラッシュ時のみ。
- **libmimalloc.so**: スレッド生成なし。TLS ベースの排他制御（pthread_key_create/setspecific、sched_yield 2）。wasm 化時は TLS/スレッド局所確保の考慮対象（既に 02/03 の TLS 議論と同じ）。
- **vrad_dll / vvis_dll / vbsp（exe）**: ツール系。-threads で CreateSimpleThread、ThreadJoin/ThreadPriority 使用。ゲーム実行時ではない。
- **soundemittersystem / inputsystem / vgui2 / vguimatsurface / stdshader / studiorender / vphysics / scenefilecache / libtogl / shaderapidx9 / shaderapivk / shaderapiempty / vaudio_speex / vaudio_miles / bsppack / datacache / localize / launcher / matchmaking / puzzlemaker_dll / vscript**: 直接のスレッド生成なし。mutex/once/atomic/TLS/ThreadGetCurrentId のみ（付録 A）。vscript は "cannot wakeup a idle thread" 等の VM 風文字列や THREAD 文字列を持つが、pthread_create なし。

### 3.8 単一プレイヤー既定での推定スレッド在庫

「既定起動（特別なコマンドラインなし）」での静的推定。**A=Host_Init 等の初期化コードから常時到達、B=既定 cvar 有効/条件付き、C=オンデマンド/ミドルウェア**。

| スレッド/プール | 推定 | 本数 | 根拠・既定 |
|---|---|---:|---|
| メインスレッド（engine loop） | A | 1 | Host_Init 0x4849e0。server/client tick、render API、console、VProf を実行。DeclareCurrentThreadIsMainThread/ThreadInMainThread で識別 |
| Debug Input（CThread） | A | 1 | engine Host_Init 0x484a66/0x484ab6/0x484acf。SetName "Debug Input"。常時生成に見える |
| GlobPool（CGlobalThreadPool） | A | CPU数-1、上限 3 | engine 0x484b19 が g_pThreadPool->Start（params nThreads=-1）を呼ぶ。libvstdlib 0x1fed0 で上限 3、-threads で上書き可。worker は待機状態で常駐 |
| SaveJob（IThreadPool） | A（初期化経路推定） | 1 | engine 0x48f5ca/0x48f5d9、nThreads=1、"SaveJob"。saverestore->Init() 経由（Host_Init の文字列列） |
| AsyncFileSystem pool | A（-noasync なし時） | CPU数-1、上限 3 | filesystem_stdio 0x4638b、-noasync チェック 0x4637b、params nThreads=-1、上限 3 |
| MatQueue（IThreadPool） | B（マルチコア既定） | 1 | materialsystem 0x46d00/0x46d49、nThreads=1、mat_queue_mode 既定 -1（マルチコアで QMS 有効、シングルコア/force_allow=0 で無効） |
| BlobulatorJobs（IThreadPool） | B（Portal 2 ペンキ有効時） | 3 or 4 | client 0x104407c/0x104a87e/0x104fe84、nThreads=3/4、r_threaded_blobulator 既定 1、r_paintblob_max_number_of_threads 既定 4。3 経路は別クラス/実装で、同時に 1 経路が使われる想定 |
| SndMix（CreateSimpleThread） | B/C（音声状態依存） | 1 | engine 0x2d4be0/0x2d4be9。host_threaded_sound/snd_mix_async は既定 0。サウンドバッファ生成時のみ起動する分岐（0x2d4b30） |
| QueuedPacketSender（CThread） | C（net キュー有効時） | 1 | engine 0x4f8bf0/0x4f8c88、net_queued_packet_thread 既定 0、-NoQueuedPacketThread あり |
| AI nav graph build（CreateSimpleThread） | C（cvar 有効かつグラフ再構築時） | 1（一時） | server 0x6da9bb、g_ai_threadedgraphbuild 既定 0、Node Graph out of Date 時のみ |
| BugUpload / download worker | C | 各 1（一時） | engine 0x37c8a3 / 0x426af5。ネットワークイベント時のみ |
| CIODelayAlarmThread | C | 1（I/O 遅延閾値設定時のみ） | filesystem 0x30b49、0x98032 |
| Bink/RAD async（engine 内蔵/valve_avi） | C | 1〜 | 動画/Bink 再生時のみ。engine 0x706293、valve_avi 0x2c293 |
| Miles audio | C | 1〜 | vaudio_miles + libMiles。libMiles 0x64dbd 他。DR-003 では置換対象 |
| DXVK threads | C（shaderapivk 経路） | 1〜CPU 数 | libdxvk 0x350e30 他。dxvk.numCompilerThreads 等 |
| crashhandler watcher | C | 1? | crashhandler の cond/join/mutex。クラッシュハンドラ初期化時のみ |

**含意**: 単一プレイヤーの既定でも、マルチコア環境では「メイン + Debug Input + GlobPool 最大 3 + SaveJob 1 + AsyncFS 最大 3 + MatQueue 1（+ Blobulator 3〜4、SndMix 等）」となり、**アイドル待機中の OS スレッドが 8〜12 本程度**存在し得る。ただし実際に CPU を回すのはメイン、Blobulator、MatQueue、GlobPool の一部、AsyncFS の一部、音声/動画であり、大半は condvar/イベント待ちで常駐する。

---

## 4. スレッドごとのブロッキング性質・共有状態・SAB 必要性

### 4.1 ブロッキングの実体

- **libtier0 の CThreadSyncObject::Wait（0x16f70）** は pthread_cond_timedwait（0x17097）で待機。CThreadEvent::Set は pthread_cond_signal（0x17571、0x1762f 等）、CThreadRWLock は pthread_cond_wait/signal（0x17c57 等）。CThread::Start は WaitForCreateComplete で pthread_cond_timedwait（0x171cf で cond_init、0x17150-0x172f0）。
- **CThreadPool（libvstdlib）** は CThreadEvent/CThreadMutex + CJobThread の待機ループで、WaitForJob/Execute/Resume/Suspend を CThreadEvent::Wait/Set で調停。待機は condvar によるブロッキング。
- **エンジン/クライアント/サーバ** は ThreadSleep（busy/ナノ秒待機系）、CThreadEvent::Wait、ThreadJoin、CThreadMutex/CThreadRWLock を使用。ThreadGetCurrentId 904/1266/648 呼び出し、ThreadInMainThread 8/21/0 呼び出しから、スレッドID前提のアサーション/キャッシュが随所にある。
- **Bink/Miles/DXVK** は sem_wait / pthread_cond_wait / pthread_join / pthread_timedjoin_np でブロック。DXVK は pthread_cond_broadcast も使用。
- **Web での含意**: これらは全て「Worker 内でブロック待機してよい」API（Atomics.wait / futex / condvar エミュレーション）に写せる。ただし **main thread（ページのメインスレッド）では Atomics.wait できない**ため、既存 DR-004 の通り **Game Worker 内で実行する**前提が維持される。

### 4.2 スレッド別の共有状態と SAB 必要性（wasm マルチスレッド化する場合）

| スレッド | ブロッキング性質 | 共有する状態（wasm 線形メモリ） | 実 wasm threads 化した場合の SAB 必要性 | v1 単一スレッド時の扱い |
|---|---|---|---|---|
| メイン | フレームループ、FS/Asset 同期 read で Atomics.wait、イベント待機なし | 全ゲーム状態、ヒープ、vtable、GL/WebGPU 所有 | **必須**（全モジュール共有の単一 SharedArrayBuffer メモリ） | Game Worker の唯一の wasm 実行スレッド。既存 SAB 制御/Asset Worker を使う |
| GlobPool (1〜3) | CThreadEvent/condvar 待ち、WaitForJob/Resume | エンジン/クライアント/サーバのグローバル、ヒープ、CThreadPool キュー | 必須（共有メモリ + キュー/イベントの atomic/futex） | QueueJob を呼び出しスレッドで同期実行/ポンプ実行。プールは論理 ID のみ |
| Debug Input | 待機ループ（入力/イベント待ち） | デバッグ入力状態、コンソール/コマンド系 | 低（独立寄り） | スタブ/no-op（デバッグ用途のみ） |
| SaveJob (1) | ジョブ待ち、ファイル I/O | セーブデータ、ファイルシステム、CUtlBuffer 等 | 必須（セーブバッファ共有） | セーブジョブをメインで同期実行 or OPFS/SAB 経由でホスト実行 |
| AsyncFileSystem (1〜3) | I/O 待ち、ジョブ待ち | ファイルキャッシュ、バッファ、CAsyncFileRequest | 必須（読み出しバッファを共有メモリに書く） | 既存 Asset Worker の SAB 同期 read プロトコルへ統合。Addon プールは無効化/同期化 |
| MatQueue (1) | コマンドキュー待ち、EndFrame で同期/待機 | マテリアルシステム状態、シェーダ API 状態、メッシュ/テクスチャデータ、GPU ハンドル | 必須（キュー/リソース）+ **GPU 所有者問題**（WebGPU オブジェクトは別 Worker と直接共有不可） | mat_queue_mode 0 固定、または EndFrame でキューを drain。GPU は Game Worker が所有 |
| SndMix (1) | 音声バッファ/ロック待ち | サウンドシステム、ミックスバッファ、DSP 状態 | PCM 出力は SAB リング（AudioWorklet へ）。ゲーム状態共有は限定的 | WebAudio/AudioWorklet シムで置換。ミックスはメイン tick か AudioWorklet。wasm スレッド不要 |
| BlobulatorJobs (3〜4) | ジョブキュー、WaitForJob | ペンキのセクション/ジョブデータ、マテリアル/描画データ | 必須（共有バッファ・ロック）。純 CPU ジョブは並列化向き | r_threaded_blobulator=0 にして同期実行、またはプールをインライン drain。将来の本命並列化 |
| Server AI graph (1) | 計算後 join、mutex ロック | AI ノードグラフ、server ワールド | 必須（server データ共有） | g_ai_threadedgraphbuild=0 で同期再構築 |
| QueuedPacketSender (1) | キュー/ソケット待ち | ネットチャネル、送信キュー | 必須（キュー共有） | メインのネットワークポンプで同期送信。上位で WebRTC/Asset Worker |
| BugUpload / download | ネットワーク待ち | バグデータ/ファイルバッファ | 限定的（バッファ共有） | ホスト fetch/OPFS に委譲、またはインライン |
| Bink/RAD (1〜) | sem_wait/join | 動画フレーム/音声バッファ、ファイル | SAB（フレーム/音声リング） | DR-008 で WebM 置換。ホスト動画に委譲 |
| Miles (1〜) | sem_wait/cond/join | 音声バッファ/ミキサ状態 | PCM SAB リング | DR-003 で置換。WebAudio/AudioWorklet へ |
| DXVK (1〜) | cond_wait/join | Vulkan/コマンドバッファ/シェーダキャッシュ | 共有メモリ + GPU 所有 Worker 設計が必要 | shaderapivk でホスト D3D9→WebGPU シムを使う場合は置換/バイパス。残すなら後述の別 Worker 化 |
| old Steam libs | cond/join/セマフォ | Steam 状態、IPC バッファ | 共有メモリ不要（ホストシム/別プロセス相当） | libsteam_api.so はスレッドなし。SteamAPI_RunCallbacks をメイン tick で呼ぶ。旧ライブラリは使わない |

### 4.3 メモリモデル・アトミック・TLS の含意（wasm threads 化する場合）

- **単一アドレス空間が必須**: CreateInterface で返る vtable/オブジェクトポインタは複数 .so 間で相互参照される。全 .so のコード/データを **1 つの wasm 線形メモリ（SAB）** に配置し、関数テーブルも共有する。既に 03-lifter-evaluation / ドラフトは「第一段は単一大アドレス空間（SAB 1 本）」としており整合。
- **atomic 化**: x86 の lock プレフィックス命令は全 .so 合計 **9,396 命令**（02-binary-census / 03-lifter-evaluation §2.2）。xchg mem, reg（暗黙 lock）や cmpxchg、lock xadd（libvstdlib 0x20809/0x20829 等）を含む。wasm threads では共有メモリ上のデータ競合を避けるため、lifter は lock 系命令・アトミック RMW を wasm atomic 命令（i32.atomic.rmw.add/cmpxchg 等）に写し、必要なら memory.atomic.fence を挿入する。x86 TSO は wasm より強いので、同期に使うフラグ/ロック変数は atomic アクセス、非同期共有データはロックで保護する設計にする。
- **TLS**: 03-lifter-evaluation §2.2 の通り %gs 参照は libsteam_api(104)、puzzlemaker_dll(300)、libmimalloc(11) の 415 のみで、engine/client/server は 0。一方 TLS セグメント/TLS リロケーションは engine 45、client 71、server 37、libtier0 25 件あり、libtier0 の ThreadGetCurrentId / CThread::GetCurrentCThread 等は TLS 相当。wasm threads では **スレッドごとに TLS ブロック（__tls_get_addr 相当）を共有メモリ内で切替**し、pthread_key / __pthread_key_create を自前 shim で実装する。libmimalloc が pthread_key ベースのスレッド別ヒープを使う点も考慮。
- **共有メモリの成長**: WebAssembly.Memory を shared にする場合、max を宣言した SAB が必要。複数 .so イメージ（88 MiB の ELF + lifted code/data、03-lifter-evaluation で .so 合計 .text 48.6 MB）を格納するため、初期サイズ/reserve と memory.grow の扱い（SAB の成長はエージェント間で可視性の制約あり）を設計する。
- **futex/待機**: pthread_cond_wait / sem_wait / CThreadEvent::Wait / ThreadJoin は共有メモリ上の futex 語 + JS の Atomics.wait/notify（Worker 側）で実装。sleep 系は Atomics.wait のタイムアウト付き。メインスレッドで待たない。

---

## 5. Web Worker へのマッピング設計

### 5.1 v1: シングル Game Worker + 単一 wasm スレッド（推奨）

#### 構成

~~~
Main thread (React/Tailwind デバッグ overlays, canvas transfer, 入力/制御メッセージのみ)
   │  postMessage / SAB 制御
   ├─ Asset Worker（既存: manifest, OPFS, Effect-TS 優先度DL, SAB 同期 read 応答）
   └─ Game Worker（1 本）
        - OffscreenCanvas + WebGPU/WebGL コンテキスト所有（DR-004）
        - 単一 wasm インスタンス（engine + client + server + materialsystem + ... を 1 共有メモリにロード、単一実行スレッド）
        - 自前ホスト shim: libtier0 CThread/CThreadPool/pthread 互換、SDL2 83 シンボル、Steam、D3D9→WebGPU、
          WebAudio/AudioWorklet ブリッジ、OPFS SAB FS
~~~

- Game Worker は既に DR-004/04-app-architecture で必須。**wasm スレッドは追加しない**（Worker 内で 1 wasm 実行スレッド）。
- 既存の SAB 制御ブロック（04-app-architecture §8: boot 状態、64 スロット、1 MiB 転送領域）はそのまま利用。Asset Worker との同期 read は既に Atomics.wait を使う設計で、OS スレッド互換のための追加 Worker は不要。

#### 単一スレッド互換バックエンド（CThread / pthread / CThreadPool / CreateSimpleThread）

lifted wasm の importObject（および必要なら libtier0/libvstdlib の関数フック）で以下を提供する:

1. **pthread_create / CThread::Start / CreateSimpleThread**:
   - 実 OS スレッドを生成せず、**論理スレッド記述子（id, start_routine, arg, 名前）** を登録して偽の pthread_t を返す。単純な fire-and-forget デーモン（Debug Input 等）は起動関数を呼ばずスタブ化するか、1 回だけ初期化処理を同期実行して待機ループは省略する。
   - 無限待機ループを持つ既知スレッド（CThreadPool ワーカー、MatQueue、SndMix、QueuedPacketSender、AsyncFS ワーカー）は **下位のプール/キュー実装側で扱う**（下記 2〜5）。CThread の Join/WaitForCreateComplete は即時成功、ThreadJoin は no-op。ThreadInMainThread は現在の論理スレッド ID が 0 のとき true（ジョブ実行中は論理 ID をスタックで切替え、必要なら false を返す）。ThreadGetCurrentId/GetCurrentCThread/pthread_self は論理 ID を返す。
   - TLS/pthread_key/getspecific/setspecific は論理スレッドごとの配列でエミュレート（単一 wasm でも TLS スロットを分離）。
2. **IThreadPool（CreateNewThreadPool / CThreadPool::Start / QueueJob / WaitForJob / Execute / Resume）**:
   - プールは「0 本の実スレッド + 論理名 + 論理スレッド数」として登録（NumThreads は設定値を返し、アサーションやログの互換を維持）。
   - QueueJob はジョブを FIFO/優先度キューに積む。**同期完了を前提とする呼び出し（WaitForJob / Execute / Resume / フレーム境界）で呼び出しスレッド上で順に実行**する。非同期 fire-and-forget ジョブは次のポンプ点（フレーム末など）で drain する。実行中は論理 thread id = pool の worker id に切替。
   - 優先度・flags・スレッド名（GlobPool/SaveJob/MatQueue/BlobulatorJobs）は保持し、後で実 threads に移行する際の設定値をそのまま使えるようにする。
3. **MatQueue**:
   - v1 は起動時に **mat_queue_mode=0** を強制（または mode 1 相当で EndFrame に queue を drain）。materialsystem の CreateNewThreadPool/vtable+0x5c は上記 IThreadPool shim が受けるため、実スレッドは生成されない。MATERIAL_QUEUED_* の分岐で assert が出ないよう、mode 0 を ConVar 経由で設定し、mat_queue_mode_force_allow は無関係。
4. **デーモン系スレッドの扱い（v1 固定方針）**:
   - **Debug Input**: スタブ（/proc/デバッグ入力を使わない）。必要なら -tslist 非対応のまま。
   - **SndMix**: ホスト WebAudio/AudioWorklet シムで置換。PCM は既存の SAB リング方針（DR-010）。snd_mix_async=0/host_threaded_sound=0。
   - **QueuedPacketSender**: メインループ/ネットワークポンプで同期送信（net_queued_packet_thread=0、-NoQueuedPacketThread 相当）。coop は WebRTC DataChannel をホスト/別ワーカーで扱う。
   - **AsyncFileSystem / SaveJob**: 既存 Asset Worker の SAB 同期 read/write プロトコルへルーティング。-noasync を渡すか、IThreadPool shim でインライン完結。Save は OPFS/SyncAccessHandle を Worker 側で扱う。
   - **CIODelayAlarmThread**: 遅延警告のみなので無効化。
   - **BlobulatorJobs**: r_threaded_blobulator=0、r_paintblob_max_number_of_threads=1 相当で全ジョブをインライン実行（または IThreadPool shim の同期 drain）。見た目/挙動はシングルスレッド Blobulator と同等になるため差分検証。
   - **AI nav graph**: g_ai_threadedgraphbuild=0（既定で 0）。グラフ再構築はマップロード時に同期実行。
   - **サーバ/クライアント**: tick はメインどおり。client/server の sv_threaded_init=0、cl_threaded_init=0、cl_threaded_bone_setup=0、r_threaded_particles=0/r_threadeddetailprops=0 にしても良いが、g_pThreadPool をインライン shim 化するなら既定のままでも順次実行される（互換性検証を優先し、v1 は安全側で 0 を推奨）。
   - **旧 Steam / crashhandler / Bink / Miles / DXVK**: ホストシムで置換/スタブ。Steam は SteamAPI_RunCallbacks をメインループから呼ぶ（libsteam_api.so 自体スレッドなし）。
5. **ロック/イベント**:
   - CThreadMutex/CThreadRWLock/CThreadSpinRWLock/CThreadFastMutex は単一スレッドでは再帰/所有権検証付きの単純ロック（または wasm atomic を使わない通常変数）として実装可能。ただし将来の threads 化に備え、最初から **wasm atomic 互換のユーザ空間ロック（SAB 上の i32）** として実装しておくと移行が楽。pthread_cond は待機対象スレッドがいない間は即時返却/イベント記録。
   - 注意: 単一スレッドでジョブをインライン実行すると、ネイティブでは別スレッドだった処理が再入可能になる。CThreadMutex の非再帰ロックや ThreadInMainThread() アサート、ThreadGetCurrentId ベースのキャッシュに依存する箇所は、**論理スレッド文脈（ID/TLS）を正しく切り替える**ことで同等の振る舞いを保つ。デッドロックし得る Wait/Join は同期実行で解消されるが、順序依存（例: メインがジョブ完了を待つ前にジョブがメイン API を呼ぶ）がないかは差分テストで確認する。

#### 互換性方針（v1 の約束）

- **機能互換**: 既定の native マルチコア動作とはスレッド数/並行度が異なるが、**ゲームプレイ上の結果（マップ進行、物理、ペンキ、セーブ）が同等**であることを優先。並行度の差で変わり得るのはフレーム内タイミング/遅延であり、cvar 強制値とシムの同期 drain により決定性を高める。
- v1 の強制設定を一覧化し、manifest/起動オプションとして明示（例: mat_queue_mode=0, r_threaded_blobulator=0, r_threaded_particles=0, r_threadeddetailprops=0, cl_threaded_bone_setup=0, cl_threaded_init=0, g_ai_threadedgraphbuild=0, sv_threaded_init=0, host_thread_mode=0, host_threaded_sound=0, snd_mix_async=0, net_queued_packet_thread=0）。-noasync 相当は shim 側で制御。
- **移行容易性**: これら cvar は既に native に存在するので、将来 threads 化を有効にする際は shim のバックエンドを切り替え、cvar を native 既定に戻すだけで制御できる（lifted コード側の再リフトを最小化）。ABI は env.memory を shared 可能な形（import/export memory）で固定し、ホスト shim は Worker 間で共有できる純粋関数/import 群にする。

### 5.2 将来: SharedArrayBuffer + wasm threads マルチ Worker

実 wasm スレッドを使う場合の構成案:

~~~
Game Worker (owner: OffscreenCanvas/WebGPU/Audio ring; wasm thread 0 = main)
  └─ 共有 WebAssembly.Memory (shared:true, SAB) を全 Worker が import
       ├─ Worker A/B/C: GlobPool / ジョブ worker（pthread スタック + TLS を SAB 内に割当）
       ├─ Worker D..: BlobulatorJobs（3〜4）※純 CPU ジョブを共有バッファで並列実行
       └─ （必要なら）専用 Worker: MatQueue / Render（ただし GPU owner を移す設計が必要）
Asset Worker（ホスト JS/TS; wasm 外。既存）
AudioWorklet（ホスト; PCM は SAB リング）
~~~

- **pthread シム**: pthread_create は Worker プールへ「wasm インスタンス + エントリ + 引数」を送り、Worker 側で同一 wasm モジュールをインスタンス化してエントリを実行。pthread_join/pthread_cond_wait/sem_wait/CThreadEvent::Wait は SAB futex（i32 語 + Atomics.wait/notify）。ThreadSleep は Atomics.wait(timeout)。pthread_key/TLS は SAB 内の per-thread TLS 領域 + __tls_get_addr フック。CThread::SetName 名称は Worker のデバッグラベルへ写す。
- **lifter 側の必要機能**:
  - lock/xchg/cmpxchg を wasm atomic RMW へ、fence の挿入、共有メモリ用 atomic 命令のサポート。
  - TLS リロケーション（engine/client/server/libtier0）と __tls_get_addr/%gs（libmimalloc/libsteam_api/puzzlemaker）の per-thread 解決。
  - 単一アドレス空間への複数 .so ロード（既存の 1.9M リロケーション/TEXTREL 対応の延長）。関数テーブル/間接 call の共有。
  - 例外（wasm EH）とスタック unwinding のスレッド対応。
- **マッピング方針**:
  - 最初に並列化するのは **BlobulatorJobs（CPU ジョブ、3〜4 Worker）** と **GlobPool の純 CPU ジョブ**。SAB 共有データのロックは既存の CThreadMutex/CThreadFastMutex/CThreadSpinRWLock を wasm atomic ロックへ置換。
  - **MatQueue** は「1 本の別スレッドで render コマンドを実行」だが、ホストシムが WebGPU を触る場合、WebGPU オブジェクトは原則としてそれを所有する Worker の realm に紐づく。よって (a) Game Worker が GPU を所有したまま MatQueue をインライン実行（v1〜中期）、(b) レンダ Worker が OffscreenCanvas/WebGPU を所有し、Game Worker は SAB 共有コマンド/データのみで render Worker に依頼（ネイティブのメイン/MatQueue 分離に近い）、のどちらかを選ぶ。v1 の ABI を (b) に拡張可能なよう、render コマンドをシリアライズ可能なバッファへ渡すインターフェースを意識しておく。
  - **SndMix / audio は wasm スレッドにせず AudioWorklet**（DR-010 の SAB PCM リング）へ寄せるのが最小コスト。
  - **AsyncFS** は既に Asset Worker + SAB で実現済みのため、wasm 内スレッド化せずホスト側で完結させるのが自然。
  - **Bink/Miles/DXVK** は置換方針（DR-003/DR-008/DR-004）を優先。DXVK を残す場合のみ std::thread/pthread 互換が必要。
- **性能期待値（定性＋初期見積り）**:
  - native でもメインスレッドのゲーム tick/GPU 発行が支配的で、補助スレッドは遅延隠蔽とジョブ並列。Web では lifter のコード品質・WebGPU シムのオーバーヘッド・OPFS/ネットワーク待ちが支配的になりやすく、wasm threads の追加で得られる全体高速化は **典型的には 1.1〜1.5 倍程度、ペンキ多用/パーティクル多用シーンでより大きい可能性**（未計測のため Gate 3 のプロファイルで判断）。
  - コスト: Worker 1 本あたり JS 分離・wasm インスタンス・スタック（CThread 既定 1 MiB、MatQueue 0x40000、Blobulator 0x8000）分のメモリ。futex/Atomics.wait の起床レイテンシ、atomic 命令のオーバーヘッド、SAB メモリページの物理メモリ消費、起動時 Worker spawn 時間。粒度の細かい同期が多いと単一スレッドの方が速い。
  - 判断トリガー: プロファイルで Blobulator/GlobPool ジョブ待ち・MatQueue 待ち・AsyncFS 待ちがフレーム時間の有意な割合（例 10% 以上）を占め、かつ Game Worker のメインスレッドが CPU バウンドである場合に限り、Blobulator 3 Worker から段階導入。DR-003 の「序盤の細粒度分割は同期順序問題を量産する」原則に従う。

### 5.3 Emscripten 等特定ツールチェーンに依存しない結論

- **lifted wasm 本体**: 03-lifter-evaluation の通り Rust 製 lifter（iced-x86 + 自前 IR + wasm-encoder）が直接 wasm32 を生成。スレッド化に必要なのは WebAssembly 標準の **shared memory + atomic 命令 + JS Worker/Atomics** のみで、Emscripten ランタイム/glue は不要。lifter が必要機能（atomics/fence/TLS/例外）を出力できればよい。
- **ホスト shim**: Game Worker 側の JS/TS または Rust→wasm の小モジュールで、pthread/CThread/CThreadPool/Steam/SDL/D3D9 シムを importObject に並べる。Emscripten の pthread runtime を使わないため、PROXY_TO_PTHREAD や Emscripten FS（MEMFS）の都合に縛られず、DR-004/DR-007/DR-010 の Worker + OffscreenCanvas/WebGPU + OPFS 優先度 FS + 自前 SDL2 シムと整合する。
- **第三者ライブラリ（将来 source-build する場合）**: zlib 等は clang --target=wasm32 + wasm-ld（--shared-memory --no-entry --import-memory --export-memory, target-features=+atomics,+bulk-memory,+mutable-globals）または zig cc で wasm threads 対応ビルド可能。Emscripten の pthread 実装を流用する選択肢はあるが必須ではなく、pthread ABI シムを自前で薄く実装できる。Emscripten を採用する場合も SDL2 自前 shim 方針（DR-010）と verification/05 の評価範囲に留まる。
- **結論**: **「wasm threads + SAB」はツールチェーン非依存の WebAssembly 標準機能として設計可能**。Emscripten は選択肢の一つであり、本プロジェクトの既定路線（直接 LLVM / zig cc / 自前 lifter）を変更する理由にはならない。

---

## 6. 未検証事項・リスク・次のアクション

1. **動的確認**: 今回は静的解析のみ。ネイティブ Linux 実行が可能な環境で、起動フック/strace -f -e clone,pthread_create、/proc/<pid>/task、VProf 等によるスレッド生成順・既定起動数・SndMix/Blobulator の実際の常駐を計測すること（本リポジトリ環境には 32-bit native 実行環境が無いため未実施）。
2. **cvar 既定の読み違い注意**: ConVar コンストラクタの引数順（desc, flags, default, name, this）で読んだ既定値を本文に記載した。Miles/Bink/DXVK はネイティブ実行時のみ。単一プレイヤーの Blobulator プールは 3 経路のうち実際にどの 1 経路が使われるかを、クライアントのペンキ実装パス（C_PaintBlob 等）で追加確認する。
3. **ThreadSetDebugName が no-op** であるため、ThreadSetDebugName 経由の "SndMix"/"BugUpload" は実行時にオブジェクトへ保存されない。将来デバッグ用にスレッド名をワーカーへ反映する場合、自前 shim で CreateSimpleThread の引数/呼び出し元から名前を復元する必要がある（CThread::SetName 経由の "Debug Input"/"QueuedPacketSender" は保存される）。
4. **wasm 化リスク**: lock 9,396 命令の atomic 変換漏れ、x86 TSO と wasm メモリモデルの差、TLS/例外のスレッド対応、共有メモリの max/成長、WebGPU オブジェクトの Worker realm 制約、Atomics.wait のブラウザ実装差（AudioWorklet では Atomics.wait 不可なので注意）。Gate 3 の 30fps 判定と Gate 5 の server/client 分離判断（02-roadmap）に、本レポートの「v1 単一 Worker 互換 / 将来 Blobulator から」の判断を反映する。
5. **推奨アクション**: (a) v1 の単一 Worker シム仕様（CThread/pthread/IThreadPool の単一スレッド実装、強制 cvar 表、論理 TLS/ID 仕様）を実装設計に落とす。(b) 並列化判断用に wasm 実行プロファイル（フレーム時間の内訳）を早期に取得する。(c) 必要になった時点で lifter に atomic/fence/TLS 対応と shared memory ABI を追加し、BlobulatorJobs 3〜4 Worker の spike を行う。

---

## 付録 A: 全 ELF（重複除く 39 本）のリロケーション実測

注: 値は SHT_REL/SHT_RELA の r_offset 件数（.rel.dyn のデータ参照・GOT/JUMP_SLOT/データポインタを含む。純粋な call 数は本文の注記を参照）。pthread_create の列は R_386_PC32 直接 call が libtier0=3, engine=1, libMiles=1, valve_avi=1、その他は GOT/PLT/関数ポインタ参照。CThread::Start と g_pThreadPool は vtable/func ポインタ参照を含む。cond 列は wait/timedwait/signal/broadcast、mutex 列は lock/unlock/init/trylock、sem 列は init/wait/post の順。SDL_.*Thread と clone 直接 import は全 39 本で 0 件。

| モジュール | pthread_create | join | cond(w/tw/s/b) | mutex(lock/unlock/init/try) | sem_init/wait/post | CThread::Start※ | CreateSimpleThread | CreateNewThreadPool | DestroyThreadPool | ThreadJoin | ThreadSetDebugName | g_pThreadPool※ |
|---|---:|---:|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| `bin/libMiles.so` | 1 | 1 | 0/0/0/0 | 2/1/1/1 | 2/2/18 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/bsppack.so` | 0 | 0 | 0/0/0/0 | 5/6/1/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/crashhandler.so` | 0 | 1 | 1/0/0/0 | 1/1/1/1 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/datacache.so` | 0 | 0 | 0/0/0/0 | 6/7/2/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/dedicated.so` | 0 | 0 | 0/0/0/0 | 110/140/6/0 | 0/0/0 | 2 | 0 | 1 | 0 | 0 | 0 | 0 |
| `bin/linux32/engine.so` | 1 | 1 | 0/0/0/0 | 33/55/5/1 | 2/2/19 | 5 | 3 | 1 | 0 | 3 | 2 | 24 |
| `bin/linux32/filesystem_stdio.so` | 0 | 0 | 0/0/0/0 | 108/138/6/0 | 0/0/0 | 2 | 0 | 1 | 0 | 0 | 0 | 11 |
| `bin/linux32/inputsystem.so` | 0 | 0 | 0/0/0/0 | 5/6/1/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/launcher.so` | 0 | 0 | 0/0/0/0 | 7/8/2/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/libdxvk_d3d9.so` | 1 | 1 | 1/0/1/1 | 1/1/0/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/libmimalloc.so` | 0 | 0 | 0/0/0/0 | 1/1/0/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/libsteam.so` | 1 | 0 | 1/1/1/1 | 1/1/1/1 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/libsteam_api.so` | 0 | 0 | 0/0/0/0 | 1/1/0/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/libsteam_api_linux.so` | 3 | 0 | 0/0/0/0 | 1/1/0/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/libtier0.so` | 3 | 4 | 0/1/9/0 | 30/33/8/1 | 0/0/0 | 2 | 6 | 0 | 0 | 2 | 1 | 0 |
| `bin/linux32/libtogl.so` | 0 | 0 | 0/0/0/0 | 1/1/0/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/libvstdlib.so` | 0 | 0 | 0/0/0/0 | 9/13/3/0 | 0/0/0 | 2 | 0 | 0 | 0 | 1 | 1 | 0 |
| `bin/linux32/localize.so` | 0 | 0 | 0/0/0/0 | 5/6/1/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/materialsystem.so` | 0 | 0 | 0/0/0/0 | 9/10/2/0 | 0/0/0 | 0 | 0 | 1 | 0 | 0 | 0 | 13 |
| `bin/linux32/puzzlemaker_dll.so` | 0 | 0 | 0/0/0/0 | 1/1/1/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 1 |
| `bin/linux32/scenefilecache.so` | 0 | 0 | 0/0/0/0 | 1/1/0/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/shaderapidx9.so` | 0 | 0 | 0/0/0/0 | 7/8/2/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 7 |
| `bin/linux32/shaderapiempty.so` | 0 | 0 | 0/0/0/0 | 1/1/0/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/shaderapivk.so` | 0 | 0 | 0/0/0/0 | 7/8/2/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 7 |
| `bin/linux32/soundemittersystem.so` | 0 | 0 | 0/0/0/0 | 5/6/1/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/stdshader_dx9.so` | 0 | 0 | 0/0/0/0 | 1/1/0/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/studiorender.so` | 0 | 0 | 0/0/0/0 | 1/1/0/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/valve_avi.so` | 1 | 1 | 0/0/0/0 | 3/2/1/1 | 2/2/19 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/vaudio_miles.so` | 0 | 0 | 0/0/0/0 | 1/1/0/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/vaudio_speex.so` | 0 | 0 | 0/0/0/0 | 1/1/0/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/vgui2.so` | 0 | 0 | 0/0/0/0 | 5/6/1/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/vguimatsurface.so` | 0 | 0 | 0/0/0/0 | 5/6/1/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 7 |
| `bin/linux32/vphysics.so` | 0 | 0 | 0/0/0/0 | 15/16/2/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/vrad_dll.so` | 0 | 0 | 0/0/0/0 | 9/11/3/0 | 0/0/0 | 0 | 1 | 0 | 0 | 2 | 0 | 7 |
| `bin/linux32/vscript.so` | 0 | 0 | 0/0/0/0 | 1/1/0/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bin/linux32/vvis_dll.so` | 0 | 0 | 0/0/0/0 | 7/9/2/0 | 0/0/0 | 0 | 1 | 0 | 0 | 2 | 0 | 0 |
| `portal2/bin/linux32/client.so` | 0 | 0 | 0/0/0/0 | 56/62/11/0 | 0/0/0 | 0 | 0 | 3 | 5 | 0 | 0 | 12 |
| `portal2/bin/linux32/matchmaking.so` | 0 | 0 | 0/0/0/0 | 5/6/1/0 | 0/0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `portal2/bin/linux32/server.so` | 0 | 0 | 0/0/0/0 | 20/23/6/0 | 0/0/0 | 0 | 1 | 0 | 0 | 0 | 0 | 5 |


---

## 付録 B: 再現用の中間情報（主要アドレス一覧）

- **スレッド名/プール名**: libvstdlib "GlobPool" 0x45e0c / "%s%d" 0x451c2 / "-threads" 0x45e03 / 警告 0x45d48。materialsystem "MatQueue" 0x117799 / "The queue/thread mode..." 0x118e64 / "Queued Material System: ENABLED!" 0x118470 / "DISABLED!" 0x118494。engine "Debug Input" 0x79cdb7 / "QueuedPacketSender" 0x7a9f00 / "SndMix" 0x73a124 / "BugUpload" 0x7480f6 / "SaveJob" 0x79fb4f / "BinkStartAsyncThread" 他。client "BlobulatorJobs" 0x149baa1 / "C_BaseAnimating::InitBoneSetupThreadPool" / "ThreadedBoneSetup" / "cl_threaded_bone_setup" 0x121e5f5 / "r_threaded_blobulator" 0x1499ad2 / "r_paintblob_max_number_of_threads" 0x148692c / "r_threaded_particles" 0x12c8a53 / "r_threadeddetailprops" 0x1256951。server "Node Graph out of Date. Rebuilding in background." 0xd50fe4 / "FAILED to initiate threaded node graph build due to already locked mutex!" 0xd50f98 / "sv_threaded_init" 0xd8b5ca / "g_ai_threadedgraphbuild" 0xd50e7f。filesystem "CIODelayAlarmThread" 0x98032 / "-noasync" 0x98464 / "VNewAsyncFileSystem001" 0x98a60。libMiles "AIL_IO_thread_handle" / "AIL_timer_thread_handle" / "MilesAsyncFileRead" 他。libdxvk "DxvkCsThread" / "DxvkPipelineWorkers" / "dxvk.numCompilerThreads" / "Enable multithreading to use std::thread"。
- **主要な ConVar 既定値**: mat_queue_mode="-1"（desc 0x118e64、0x2fa6b）、mat_queue_mode_force_allow="0"（desc 0x118ef4、0x2fa9f）、mat_queue_priority="1"（0x1179fc、0x2fad2）、host_thread_mode="0"（desc 0x79dc14、0x25c9a2）、host_threaded_sound="0"（desc 0x79dc60、0x25c9d6）、snd_mix_async="0"（0x2539d3）、net_queued_packet_thread="0"（desc 0x7a9fd8、0x2628e9）、cl_threaded_bone_setup="0"（desc 0x121f030、0x6dcd89）、cl_threaded_init="0"（0x6db849）、r_threaded_blobulator="1"（desc 0x1499d8c、0x6ffba4）、r_paintblob_max_number_of_threads="4"（desc 0x149be00、0x70006a）、r_threaded_particles="1"（0x6eda76）、r_threadeddetailprops="1"（desc 0x1256c1c、0x6e5d0d）、g_ai_threadedgraphbuild="0"（desc 0xd51508、0x3b380f）、sv_threaded_init="0"（0x3bdba0）、threadpool_affinity="1"（0x25ca17）、threadpool_reserve="0"（desc 0x79dc90、0x25ca87）。
- **命令数など**: 全 .so 合計の lock 命令 9,396、x87 0.22%、SSE 約 9%（docs/verification/03-lifter-evaluation.md §2.2）。ELF 39 本合計 88.21 MiB、.text 合計 48.58 MB、TLS 30/39（docs/verification/02-binary-census.md §0, §1.1）。
