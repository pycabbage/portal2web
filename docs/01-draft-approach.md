# Portal 2 ブラウザ移植 — 作業方針 素案 v0.1

ステータス: 草案(レビュー待ち)。根拠は `00-research-vendor-tree.md`。

## 0. 制約(ユーザ指定ルールの定式化)

- **R1**: 全アセットはオリジナルまたは適切変換形式で R2 保存。
- **R2**: 全実行可能コードは適切な lift により wasm 化し R2 保存。
- **R3**: 個別実行ファイル/関数の失敗をコードパッチで解決してはならない。lift された wasm を動かす**外側の API・環境層(shim/runtime host)**で解決する。

→ この 3 条件は、ゲーム本体を**全面的に機械語→wasm リフトするアプローチ**を採用することを意味する(エンジンの JS/TS による再実装は行わない)。Native/Web 向け再実装(engine を TS で書く等)は不採用。これは調査で判明した「ゲームコードが client/server DLL に集中しており再実装コストが桁違いである」こととも整合する。

## 1. アーキテクチャ概観

```
┌─ Browser ────────────────────────────────────────────────┐
│  app/ (React/Vite, Workers assets)                       │
│   ├─ HostAPI 層: Win32/Syscall shims                      │
│   │   kernel32/user32/gdi32/winmm/dsound/ws2_32           │
│   │   ファイル系统→ CacheStorage/R2 proxy                  │
│   │   スレッド→ Worker+SharedArrayBuffer                    │
│   ├─ 描画: shaderapivk(COM D3D9) shim → WebGPU (WGSL変換済VCS) │
│   ├─ 入力: PointerLock/Gamepad → user32/xinput shim       │
│   └─ Audio: dsound/miles shim → WebAudio                 │
│         ▲                                                 │
│   wasm modules (R2 から配信, ESM-import または fetch)       │
│   ├─ launcher.wasm ← portal2.exe                          │
│   ├─ engine.wasm ← engine.dll                             │
│   ├─ client.wasm ← portal2/bin/client.dll                 │
│   ├─ server.wasm ← server.dll (+ matchmaking)             │
│   └─ (各bin/*.dll → 個別 wasm、内部リンクはhost Loader解決)  │
└──────────────────────────────────────────────────────────┘
        ▲ CDN (R2 public bucket / Workers)
   assets: VPK→展開済 or 変換済アセット群
```

- **lift 単位は DLL ごと**。`portal2.exe`(launcher)→ engine.dll → サブシステム DLL → client/server.dll の順。未ロード DLL の解決はホストLoaderが遅延フェッチ(wasm)してリンクする、動的ロード(ECMAScript module 化された wasm + importObject 接続)方式。
- 生成的な呼び出し面は、一般的な手順通り: (a) PE import table の静的解析→シンボル名抽出、(b) エクスポート表生成、(c) ホスト shim 側 importObject 実装。**名前の無い内部呼び出しは lift 時に全域再配置**されるため表は膨らまない。

## 2. ライフター(lifter/)設計方針

- 既存 OSS の選定候補:
  - **比較候補(Binaryen/wabt は IR 整備用の前提ツール)**: 機械語→wasm 変換としては **RetDec / Remill + McSema / llvm-mctoll / unicorn(QEMU-TCG)系の IR 転写** を候補として spike 評価。
  - 判断軸: x86-32 PE 対応、浮動小数点(x87)精度、スレッド意味論、EmitTarget=wasm(+WASI外)柔軟性、保守性。
  - **フォールバック**: 既存 lift 出力品質が足りない場合、`lifter/`(空の Cargo ワークスペース)に自社.lift パスを Rust で構築(IR は cranelift or wasmtime API 経由)。4MiB engine.dll なら手続き間解析も現実的サイズ。
- **出力契約**:
  - `.wasm` + 付随 `.json`(import/export 表、メモリレイアウト、TLS、例外表) を **R2 に commit**。
  - リロケーション/RebaseInfo(.reloc) はリフター消化。DLlexports はエクスポート関数として露出。
- **意味論の維持項目(R3 に関わる最重要)**:
  - x87 80bit → f64 エミュ戦略(あるいは f32/f64 トレランス宣言)
  - 構造化/非構造化 SEH → wasm EH proposal へ変換、catch はホスト提供
  - TLS(declspec(thread))→ linear memory 区画割+Worker局所化
  - self-modifying code があれば write-fault hook を host が提供(patch禁止の路線)

## 3. ホスト API 層(WASM外側 = R3 の受け皿)

| shim 名 | 置き換え先 | 実装場所 |
|---|---|---|
| kernel32/filesystem | 仮想 FS → OPFS/Cache Storage、変更書込みは一時。永続はR2(読取特化) | app/src/host/fs |
| user32/window/msg | window メッセージ泵 → DOMイベント変換 | app/src/host/win32 |
| gdi32/d3d9 | shaderapidx9 → WebGPU backend(後述) | app/src/host/gfx |
| dsound/winmm | WebAudio バッファリング | app/src/host/audio |
| ws2_32 | WebRTC/WebSocket(協力プロトコル) | app/src/host/net |
| steam_api | 疑似SteamContext(実績/接続断を選択的に沈黙させる) | app/src/host/steam |
| Miles(mss32) | デコーダのみWebAudioへ直接、あるいは bik/audio 事前変換回避 | host/audio |
| CRT(msvcr71等) | libc shim(wasi-libc相当を lift 前提に合成) | lifter 内共通 |
| libGL(GLX/WGL)(ToGL路線時) | WebGPU backend(DR-001 §5)。DX9面→WGSL 変換は togl/dxvk を動作リファレンスに | app/src/host/gl |

設計原則: **wasm 側は変更不可**。仕掛けが足りなければホスト側 API を追加する。失敗事例(未実装 import)は トレースで集約し、不足 shim の backlog 化。
第三者ライブラリ(zlib/freetype 等、source が upstream で公開されているもの)に限り、source-build による wasm 置換を許容する(**DR-003** の置換規律に従う)。engine/game コードは常に lift。

## 4. 描画パイプライン(D3D9 → WebGPU)

- **ゼロコピー原則(DR-004)**: OffscreenCanvas は Worker が所有し、shaderapi shim は wasm linear memory から直接 GPU バッファ/テクスチャへ翻訳。フレームのピクセルは main thread/JS を経由しない。
- 対象シェーダ資源: `platform/shaders/fxc/*.vcs` 366本(VCS v6, LZMA, SM2.0/2.b/3.0 混在)+ `psh/`・`vsh/` 5本(VCS v4, SM1.1)。**事前パイプライン**: Rust 製 VCS/DX9 デコーダ→自前 WGSL 変換器(概算 4.5〜8k 行, `verification/05`)、**R2 に“変換済みWGSL”として保存**。挙動参照 oracle には libtogl / DXVK を使える。
- 定数バッファ/頂点宣言は engine の呼び出し契約に従い shaderapidx9 shim が翻訳。
- BSP レンダリングは engine.dll 自身が行う(liftされたもの)ため、我々は頂点フォーマット互換と texture bind を正しく供給するだけ、となる(ここがこの計画の核心的魅力)。
- ステージング: VTF → KTX2(BasisU) 変換で R2 配信。

## 5. アセットパイプライン(概算処理量 〜11GiB → R2)

1. **VPK 展開器**(Phase 0 spike 先頭): VPK v1 parser(§4 不確定点のCRC機械検証付き)。
2. カテゴリ別変換マトリクス:
   | 元 | 先 | 保持ポリシー |
   |---|---|---|
   | BSP v21 | オリジナルBSP(推奨) or 独自pack | オリジナル尊重 |
   | VTF | KTX2(BasisU) | 圧縮トランスコード |
   | MDL/ANIM群 | glTF2(+独自骨格json) | 可逆寄せ |
   | WAV/MP3 | Opus | 不可逆だが音質慎重 |
   | BIK | WebM(VP9) | 1.2GiB→数 GiB 覚悟( movie only) |
   | VCSシェーダ | WGSL | 事前変換 |
   | KV/VCD/localize | オリジナル or 軽量bundle | 基本オリジナル |
3. **チャンク&プッシュ型マニフェスト**: カテゴリ別 tar-object を避け、R2 keys を flat `assets/<hash>` にし、JSON manifest で論理パス→R2キー解決。Range GET で stream。
4. 重複排除(CRC/ハッシュ)と総容量見積りを出した上で、**BDX(対応 Bucket domain)及び Cache-Control の決定**は Phase 1 で。

## 6. 実行面・スレッド・ネット

- **v1 からマルチスレッド実行**(DR-011): 共有 wasm メモリ(SAB)上の wasm threads で複数 Worker を走らせ、engine の CThread/CThreadPool/pthread を Worker プールへマップ。レンダ所有 Worker が OffscreenCanvas/WebGPU を所有(DR-004)。main スレッドは制御プレーン/UI のみでピクセル不通過。crossOriginIsolated 前提。
- サブシステムの Worker 分解は段階的: 第一段は単一大アドレス空間、自然に疎結合な要素(音声/映像デコード、ネットIO)から小分けにする(**DR-003**)。
- coop モード: P2P(WebRTC DataChannel)選択。server.dll を両端で lift 実行する形を理想とし、relay 最小化。
- CEF(libcef.dll)系 UI は Menu UI ではなく GameUI(client.dll内)を使う為、第一弾スコープ外(§8 参照)。

## 7. トップダウンの進行(マクロ)

1. **Phase 0: 精密 spike(読解+最小リンク)** — VPK/BSP/PE解析の自動化、インポートグラフの生成、1 DLL(tier0 または vstdlib)を lift して wasm で helloworld 相当。
2. **Phase 1: パイプライン確立** — lifter CI、アセット ETL、R2 デポ整備、manifest。
3. **Phase 2: 起動到達** — launcher→engine 初期化ログ、コンソールドローまで(ソフト描画)。
4. **Phase 3: 映像** — shaderapidx9→WebGPU shim 完成度を上げ map 1 つを in-engine 描画。
5. **Phase 4: 操作&音声** — 入力シャム/物理/インタラクトまで。
6. **Phase 5: 通信 coop** — server/client 分離、WebRTC。
7. **Phase 6: 品質** — セーブ(OPFS)、字幕、素材リフト率ダッシュボード、公開。

数字的な完了条件(Definition of Done)は `02-roadmap.md` に展開。

## 8. スコープ分段(何を最初に“動く”と言えるか)

- **MVP**: sp_a1_intro1 单图、单人、60fps 目標、日本語UI。
- **Step2**: 全シングルマップ、セーブ。
- **Step3**: coop 2人。
- **Non-goal(初版)**: Perpetual Testing Initiative(ユーザーマップ投稿/IP)、コメンタリー、CEFl系追加UI、Rosetta的 old OS compat。

## 9. 法務(要確認事項として明記)

- Steam ディポ由来資産の**自家用途/一般公開**の線引き(Valve のガイドライン文献参照)。
- 同梱ミドルウェア(Miles/Bink/CEF)は **wasm に lift せず代替 shim で置換**する方向が本来態勢(R1 の‘適切変換’解釈の一環)。張り付け分布を Phase 1 で法務確認。
- portal2.ico 等のパッケージ商標扱い。

## 10. リスク

| リスク | 影響 | 軽減 |
|---|---|---|
| x87/精度問題で物理が破綻 | 中 | 差分テスト(Windows実機 vs wasm の dump 比較 harness) |
| VCSシェーダ逆生成の壁 | 高 | 代替: 一部固定パイプライン材質の WGSL 手書き(ただし ‘置換’は lift外資産として R1 上は可。判定は Phase 3) |
| 例外/TLS周りの意味論漏れ | 中 | lift契約に例外テーブルを義務化 |
| 12GiB資産のR2転送料 | 低 | 参照地域キャッシュ、内容識符号 |
| ライセンス整備 | 中 | 公開範囲を「プレイヤ所有者アクセス」儀に限定する設計も選択肢 |
| 自前 lifter の道程 | 高 | OSS 併用→漸進自社化、Unicode crash 台帳管理 |

## 11. 意思決定記録(追補)

- **DR-001**: lift 母体のデポは Win32 baseline + Gate 0 で Linux/macOS と対照評価。ToGL/DXVK ルートは WGSL 変換の実装リファレンスとして確保。
- **DR-002**: `source-sdk-2013` は「インターフェイス/データ構造の情報源」「VTF/BSPリーダ参考」「togl 動作リファレンス」「差分テスト oracle」として流用。engine 実装のコピー置換はしない。
- **DR-003**: 第三者ライブラリ(upstream source 揃っているもの)は source-build wasm 置換を許容、provenance manifest 管理下。worker 分解は段階的。

詳細: `03-decision-records.md`。

