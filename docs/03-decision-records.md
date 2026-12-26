# 意思決定記録(素案)— デポ選定 / SDK流用 / 独立wasm分解

親文書: `01-draft-approach.md`。ユーザから提示された 3 論点の扱いを意思決定記録(DR)形式で置く。いずれも Gate 0 で反証があれば改訂。

---

## DR-001: depot 取り込み(Win32 / Linux / macOS) — **解決済: Linux ELF (depot 661) を主母体に採用**

### 解決結果(2026-12-27 実測)
`vendor/depots` に追加取得された均一セットを精査:
- **depot 661 (Linux, 92MiB) が完全な実行モジュール一式**: `bin/linux32/*.so` 39本 + `portal2/bin/linux32/{client,server,matchmaking}.so`。`engine.so` 10.3MiB / `client.so` 26.3MiB / `server.so` 19.1MiB。
- **全 .so が ELF32 i386 (DYN/PIC)** かつ **`.symtab` 残存(未ストリップ)**、`.eh_frame`/`.eh_frame_hdr` あり(SEH 不要で DWARF unwind)。
- **`libtogl.so` 同梱**(DX9風IF→GL 翻訳層)。`shaderapivk.so` + `libdxvk_d3d9.so` も同梱。
- 依存: `libSDL2-2.0.so.0`(window/input)、`libsteam_api.so`、`libuuid`、glibc・libdl・libpthread・libm。`libtogl.so` は libGL を dlopen 想定。
- **depot 623 (mac x86, 122MiB)**: `engine/client/server.dylib` ほか osx32 一式 + `libcef.dylib`/`libbinkmachox86.dylib` を含む(対照用)。
- depot 621 = 共有コンテンツ 12GiB(Windows デポ相当 + `bin/win64`/`bin/linux32` 補助)、624〜627 = 言語/音声パック。

**帰結**: lift 母体は **Linux ELF (661) を第一候補として実証**、Win32/macOS は対照セット扱い。シンボル名が保留されるため lifter の関数名復元が容易で、x87 依存も減る見込み。描画は ToGL(GL) または DXVK(Vulkan/SPIR-V) を、`libGL`/`libSDL2`/`libsteam_api` シム(WebGPU/WebAudio/DOM)で受ける。

### 状況(取得前の記録)
現物 `vendor/Portal 2` は Windows 向け。`bin/linux32` は輸送ライブラリと vbsp/vrad/vvis のみで、`engine/client/server` の実行モジュール一式が無い。DepotDownloader 等(mac/linux depot、およびソースが共有の asset depot)でネイティブビルド一式を追加取得可能。

### 検討
| 観点 | Win32 PE | Linux ELF | macOS Mach-O |
|---|---|---|---|
| lift 難度 | SEH(TableEH)+x87 混在+リロケーション処理が重い | DWARF EH frame、PIC/GOT、SSE数値演算中心で**素直**。シンボルテーブル残存に期待 | 旧 x86。Win32 と Linux の中間 |
| 描画 | shaderapidx9(DX9)直。WebGPU shim は DX9 面を自前翻訳 | ToGL(DX9風IF→GL)。**DX9→GL 変換の実装参照を得られる** | 同 ToGL |
| アセット互換 | 共有(VPK/BSP v21 はプラットフォーム共通) | 同(left4dead2系steampipe通常どおり) | 同 |
| 不確実性 | 既入手済 | bit数(x86/x86_64?)・シンボル stripping 実態は入手後に確認 | 同左 |

### 方針(素案)
1. **三方 Depot を早めに取得する**(コストは低く、後からの方針転換は高くつくため)。
2. lift 母体は **Win32 を当面のbaseline**としつつ、**Gate 0 で Linux ELF 候補と対照評価**し、勝者に乗り換える。評価軸: シンボル有無/EH形態/数値命令ミックス/RE 相当の容易さ。
3. どちらを母体にしても、engine 上位との境界(IF: `IMaterialSystem/IShaderAPI` 等 D3D9 風面)は同等のため、アセットパイプライン・shim設計は **影響を受けない**(持ち替えは安価)。
4. Windows 樹内の `shaderapivk.dll` + `dxvk_d3d9.dll`(DXVK 経由 Vulkan パス)は**参考情報**として確保(→ 事実上もう一つの“DX9→最新 backend 翻訳実装”の供給源。WGSL 変換戦略で役立つ)。
5. GL/Vulkan ルートを採る場合の **WebGPU 注意点**: ToGL 出力は GLSL、DXVK 出力は SPIR-V。SPIR-V→WGSL(naga)は実績ルートで、**DXVK路線が圧倒的に楽**になる可能性。VCS に SPV 系派生が存在するか、dxvk の lift 要否を spike で判定。

---

## DR-002: `valvesoftware/source-sdk-2013` 流用可否

### 結論: **流用する(条件付き)**
Source SDK License の範囲内で流用可。分配/改変は許諾済み Valve SDK コードの慣行に従い、帰属表示とライセンス文書を同梱。

### 具体的な流用ポイント
| 用途 | 内容 | 位置づけ |
|---|---|---|
| **IF アビリティ辞書** | `public/` 一式(engine/cl_dll/game_shared インターフェイスヘッダ)。 lift コードが export/import する `CreateInterface` 系IFの**署名と構造体レイアウト一次資料** | リファレンス(コードではなく情報源として参照) |
| **構造体レイアウト検証** | `mathlib`,`tier0/tier1`(CUtlBuffer/CUtlVector/UtlHash等) | host 側メモリレイアウト assertion の対照表 |
| **VTF/BSP/MDL リーダ** | SDK 含有ユーティリティ(tools/ 系列, `vtfexp` 等) | アセットETLの参考 or 部分組込み(該当コンポーネントは lift せず source build する法的裏付け) |
| **Shader変換支援** | `togl`(dxabstract) — DX9 IF→GL 翻訳の**公式実装** | WGSL 変換器を設計するさいの動作リファレンス(DR-001 §5 と接続) |
| **差分テスト oracle** | 同系統コードのネイティブ挙動(整数幅/丸め)確認 | QA ハーネスの expected 値生成に活用 |

### 明確にしない/しないもの
- engine/client の**実実装**を SDK からコピーして置換する行為は行わない(= 全面lift の原則を壊す、かつ Portal 2 branch ≠ 2013 branch で齟齬が出る)。
- SDK 側コードと lift コードが**両方ある状態**で意志決定が曖昧にならないよう、“SDKから借用したのはインターフェイス/データ構造の情報のみ”を明文化。

---

## DR-003: 第三者ライブラリの source-build wasm 化 + Worker/SAB 分解

### 結論: **選定的に採用、但し「置換慎重規律」を課す**

### 何が該当するか(source があり、かつ engine/game コードではない)
- 標準第三者: zlib/minizip(Pakfileランプ), jpeg/png(VTF内包載), freetype/harfbuzz/brotlicommon(輸送実績あり), speex(voip lua? 後調整), Bink/Miles(→ **lift せず置換前提**: 既にDR決定済の商用置換方針と整合)。
- ※ ilegacy: `luajit? scripted_entities` Portal2 はLua不使用。確認対象は bin 輸送性リストから確定済(00研究 §1)。

### 置換規律(ガードレール)
1. **同一バージョンの upstream source があること**(revision を pin する)。
2. **Valve 製 engine/game コードを含まないこと**(それらは常に lift)。
3. **provenance manifest へ記録**(upstream rev, ビルド設定, テスト差分)。R2 側 `libs/<name>/<ver>/…` キーに隔離。
4. 挙動差は差分テスト(oracle=ネイティブ実行)で検出・管理。

### Worker/SAB 分解の設計判断
- **段階的分解**: 第一段は **単一大アドレス空間(SAB 1本)**。粒度の粗い単位(= engine Worker)で集約し、必要になってから小分け。序盤の細粒度分割は同期順序問題(特に filesystem 読み込みの implicit sync)を量産するだけ。
- 適切な分割の**最初の候補**(自然に疎結合): ① 音声/映像デコーダ(worker変換 → main結果転送), ② ネット入出力(Server tick 用途と分離可能), ③ 大容量画像トランスコード(tools側)。
- `Atomics.wait` が使用できるのは Worker スレッドのみ → **engine 本体も Worker 内で動かし、main 側はブローカー**という上位構成は確定(01-draft §6 の具体化)。

---

---

## DR-004: ゼロコピー描画と Worker 実行態勢

### 決定
1. **ゲーム本体は1つ以上の独立した Web Worker で実行**する。main thread は制御プレーン(入力転送・メッセージ・サイズ変更)のみで、**ピクセルバッファを扱わない**。
2. 描画ターゲットは Worker 内で **OffscreenCanvas** を一度だけ取得(transferControlToOffscreen / 生成時の transfer)し、WebGPU/WebGL コンテキストも Worker 側で生成。**フレームは worker の GPU バッファ/テクスチャに留まり**、下記のいずれでも main thread/JS を経由しない:
   - GPU ポスト: lifted shaderapi shim が **wasm linear memory のビューを直接** `GPUQueue.writeBuffer/writeTexture` に渡す(JS サンドボックス境界で ArrayBufferView 参照渡し、コピーなし)。テクスチャは wasm メモリ→GPU テクスチャへ直接転送。
   - ソフトウェア描画(Phase 2 段階): wasm フレームバッファのビューから Worker 内で直接表示(2D コンテキストへ transfer/描画)。main thread にはピクセルを送らない。
3. main↔worker 間は**制御メッセージと SAB 上の共有制御ブロックのみ**。ピクセルの worker↔worker 移動は禁止。スクリーンショット等のエクスポートは例外経路として Phase 6 以降。
4. SharedArrayBuffer は crossOriginIsolated を前提に最初から確保し、将来の並列分割の余地を残す。
5. **v1 から複数 Web Worker + wasm threads + SharedArrayBuffer によるマルチスレッド実行を前提とする**(パフォーマンス最優先。シングルスレッド版を v1 とは呼ばない)。詳細は DR-011。

### アーキテクチャ上の帰結
- 典型的構成: **Game Worker(engine+client+server wasm、OffscreenCanvas 保持、WebGPU/WebAudio)** を基本1本とし、必要時のみ補助 Worker を追加。
- 描画を別 Worker に分ける場合も、OffscreenCanvas を描画 Worker が所有し、engine Worker とは SAB 経由のコマンド/データ参照のみ。フレームの移動は発生しない。

---

## DR-005: lifter 実装アーキテクチャ(検証 0.3 の結果)

### 決定
- **最終 lifter は Rust で全面実装**: `iced-x86`(x86-32 デコード)+ 自前 IR + `wasm-encoder`(wasm32 出力)。Cranelift は補助、RetDec / Remill+McSema / llvm-mctoll / QEMU は参照・検証 oracle 用。
- 関数境界の主情報源は `.eh_frame` FDE(全 ELF で 202,514 件)。ゲーム本体の `.symtab` は公開シンボルのみのため過信しない。
- 数値 oracle: Unicorn 2.1.4 による差分テスト(ネイティブ x86 実行由来)。
- PoC 済み: `lifter/crates/lifter-core` + `lifter/crates/lifter-cli`(libtier0.so の 1 関数を wasm 化、330 ケース全一致、`WebAssembly.validate=true`)。記録は `docs/verification/03-poc-*.json`。
- 前提条件(Gate 0 残課題): 1.9M リロケーション/TEXTREL 35本への対応、欠落ライブラリ(SDL2 等)のシム、フラグ・分岐・call/ret・SSE2・x87・TLS・例外・jump table の実装。
- **第1段拡張済(2026-12-27)**: `.eh_frame` FDE 抽出(libtier0 1361件)、flags/Jcc/jmp/call/ret、整数/SSE2、reloc/GOT/PLT/TEXTREL、外部importスタブ。差分テスト 42関数/484ケース全一致、SSE 64/64、import 24/24。Rust 実装 3,821行(初回目安1,500行は超過、表駆動で抑制中)。残: x87/TLS/例外/LSDA/jump table/未知間接分岐、string ops 等 trap 命令。

## DR-006: 描画バックエンド境界とシェーダ変換(検証 0.4/0.5 の結果)

### 決定(暫定)
- ホスト境界は **`shaderapivk.so` の COM D3D9 vtable + ホスト側 D3D9→WebGPU シム**を第一候補とする(libtogl の GL 194関数+GLSL1.20 ルート、DXVK ごと lift の Vulkan 255関数ルートは代替)。
- シェーダは **Rust 製 VCS デコーダ(v6: fxc 366本 / v4: psh+vsh 5本)+ DX9→WGSL 変換器**(概算 4.5〜8k 行)で事前変換し R2 保存。PS20/PS20b は制御フロー 0 で直線的。制御フロー保有は 377,128 サブブロブ中 4,493 のみ。
- 参考: `glbaseshaders.cfg` は Linux/GL(ToGL) 系 `shaderapidx9.so` 用。DXVK 利用時は `shaderapivk.so`。
- ゼロコピー補足: WebGPU に wasm linear memory 直結 API はなく、`writeBuffer/writeTexture` の JS 境界参照渡し+ブラウザ内部コピーが最小。Lock/Unlock ダーティ追跡・同期読み戻しと `mapAsync` の橋渡しが主要課題。

## DR-007: app/ 責務境界・OPFS「遅いHDD」FS・ダウンロード管理(2026-12-27 ユーザ指示)

- ファイルシステム基盤は **OPFS のみ**(memfs 等は不使用)。ゲームには「遅いハードディスク」として見える: 起動に必要な最小集合のみ先に fetch して起動開始、残りは背景 DL 継続、ゲームの要求時にダウンロードキューへ割り込み優先 fetch。
- ダウンロード管理に Effect-TS (`npm: effect`) を使用可。wasm側同期 read との橋渡しは Worker 内 SAB/Atomics で行う(ゼロコピー原則 DR-004 と整合)。
- ゲーム本体と `app/` は独立管理。`app/` は Workers、wasm/ゲーム本体/アセットは専用ドメインの R2。**lifter は `dist/` へ出力するのみでアップロードしない**。app は指定ドメインから manifest に従い読み込む。
- React+Tailwind は維持するが、React はデバッグオーバーレイ/性能モニター等の副次用途のみ。ゲーム実行は Worker + OffscreenCanvas + wasm。
- 詳細: `04-app-architecture.md`。

## DR-008: 配信形式/事前変換の結論(アップデート)

- 必須変換は **BIK→WebM のみ**(verification/07)。VCS は事前 WGSL 変換(verification/05)。
- **VPK は事前展開して個別ファイルを R2 キーにする**(オンデマンド優先 fetch の粒度確保のため追加確定。CRC 検証済み verification/01)。manifest で起動クリティカル集合と背景集合を区別。
- VTF→KTX2(BasisU) は任意・後回し。その他は原形式+マウント。

## DR-009: ソースビルド用 wasm ツールチェーン — **解決済: Emscripten 不採用 / zig cc 既定、clang+wasm-ld 随時**

- **Emscripten は採用しない**(オプションの挙動参照 oracle に限定)。理由: ①SDL2 は自前 83 シンボル shim 採用が確定し Emscripten ports の旨みが消えた、②Emscripten SDL2 ポート自体が WebGL のみ・Vulkan 未対応・Audio がメインスレッド前提・OffscreenCanvas+Worker に既知問題、③OPFS-only FS とゼロコピー要件で結局 glue/syscall を自前化する必要があり、Emscripten runtime のメモリ/ライフサイクル管理が lifted wasm 共存の制約になる。
- **採用: zig cc (0.17.1) を既定** — 単一ツールチェーン同梱・libc 付き C/C++ ビルドが低摩擦・再現性良好。`zig cc -target wasm32-wasi` のコンパイル成功を確認。
- **直接 LLVM (clang 18.1.3 + wasm-ld/LLD 18.1.3)** は ABI/インポート/メモリを完全制御したい場合に併用。`--target=wasm32 -nostdlib` のコンパイル成功を確認。
- 環境整備済: clang/wasm-ld/zig はシステム導入済、Emscripten は `~/.local/emsdk`(使用時は設定生成が必要: `.emscripten`/BINARYEN_ROOT)。
- 注意: lifted Valve C++ が要求する GCC libstdc++ ABI(162 シンボル)と zig の libc++ は ABI 非互換の可能性が高く、C++ ランタイム shim の供給方式は別途検証(DR-003 の source-build 置換規律に従う)。
- 詳細: `05-build-toolchain-evaluation.md`。

## DR-010: SDL2/Steam shim 方針(検証 0.6/08/09 の結果)

- **SDL2 は音声専用ではない**(8モジュール・83シンボル・432 呼び出しサイト: ウィンドウ/GL・Vulkan/イベント/入力/カーソル/ディスプレイ/音声/クリップボード/画像)。**独自ホスト shim(83シンボル)を Game Worker 内に実装**する。main thread は OffscreenCanvas transfer・PointerLock・Fullscreen・クリップボード・AudioWorklet・Gamepad ポーリングのブローカー。ゼロコピー: 音声 PCM リングは SAB、イベントは SAB キュー。
- Emscripten 公式 SDL2 ポート(2.32.10)は WebGL のみ・Vulkan 未実装・異なるメインスレッド前提で不採用確認(DR-009 の暫定を補強)。
- **Steam**: ABI 基準は公式 661 `libsteam_api.so`(25シンボル+vtable)。`vendor/demo` の steam_api DLL は **gbe_fork release-2026_05_19**(LGPL-3.0)。**オフライン挙動の参照 oracle・インターフェース棚卸し・データモデル参考**として使う。lift 対象にはしない(大重量)。LGPL 配慮を法務確認。
- 詳細: `verification/08`, `verification/09`。

## DR-011: v1 マルチスレッド実行アーキテクチャ(2026-12-27 決定)

- **v1 の定義にマルチスレッド実行を含める**。単一 Worker/単一 wasm スレッドは内部ブリングアップの通過点に過ぎず、v1 は wasm threads(sharded memory + atomics)による複数 Worker 実行とレンダリング/ジョブ/FS/音声の並列化を前提とする。
- **根拠**: Portal 2 は実測でハイブリッド並列構成(MatQueue / GlobPool / SaveJob / AsyncFS / SndMix / QueuedPacketSender / BlobulatorJobs 等、検証10)。これらをインライン化すると性能・応答性を大きく損なう。
- **構成方針**:
  - WebAssembly.Memory({shared:true})+ SAB を単一の線形メモリとして共有し、周辺プロトコル(イベント/入力/音声PCM/FS制御)も SAB 経由(DR-004 ゼロコピー維持)。
  - **Render Worker 1 本**が OffscreenCanvas と WebGPU デバイス/キューを所有し、**GPU コマンドの発行もこの Worker に固定**する(2026 年時点で GPUDevice/GPUQueue は Worker 間転送不可のため)。Source の MatQueue 1 本は Worker Pool の専用スロットで wasm 実行し、D3D9 Recorder として SAB 描画コマンドリングへ記録、Render Worker の JS エグゼキュータが消費・submit・present する。既定は `mat_queue_mode=2`(-1 は起動時に 2 へ解決)。
  - lifted wasm の CThread/CThreadPool/pthread_create シムは Worker プール(事前ウォーム済み ESM Worker)へディスパッチし、同一 wasm モジュールを共有メモリで instantiate。futex(Atomics.wait/notify)、pthread_mutex/cond/rwlock/sem、TLS を実装。
  - lifter 要件に追加: `lock` 接頭辞→wasm atomic RMW、memory shared 宣言、TLS(%fs/%gs, TLS relocs)、atomic.fence、wait/notify プリミティブの import を必須化。
  - 補助並列: AssetFS Worker(既存)、AudioWorklet、将来の画像/映像デコードは別 Worker。
- **v1 完了条件(Gate)**: G-MT1(shared Memory/Worker プール/pthread/TLS/futex の stress 完走、lifter atomic/TLS 全一致・9,396 lock 未対応0)、G-MT2(Render Worker 所有の WebGPU + MatQueue/Game/Pool の並行実行)、G-MT3(60fps 目標/最低30fps、CPU バウンド job speedup ≥2.0×)、G-MT4(ゼロコピー検証・30分 soak・ブラウザマトリクス)。単一 Worker や全補助スレッドをインライン化した状態は CP(内部チェックポイント)であり v1 ではない。
- 詳細設計(初版 2026-12-27、約486行、URL/実測付き): `docs/design/11-multithreaded-runtime.md`。内部 CP は CP0(lifter atomic/TLS)→CP1(runtime-threads/Worker プール)→CP2(共有メモリレイアウト/ローダー)→CP3(Render Worker 分離/mode2 描画)→CP4(GlobPool/Blobulator 等並列有効化)→CP5(周辺並列)→CP6(v1 Gate)。

---

## Roadmap への反映
- Phase 0 に `0.9 三方Depot取得(baseline 対照評価)` を追加。
- Gate 0 の判定軸に「Linux ELF 側 spike と Win32 側 spike の比較で lift 母体を確定」を追加。
- Phase 1 に provenance manifest と third-party-source-build の CI 組込みを追加。
