# 検証 19: VCS→WGSL ランタイムシェーダレジストリ (M2a)

対象: `graphics/` (VCS pack/index 生成)、`app/src/host/d3d9/shader-registry.ts`、`app/src/game/game-worker.ts`。
関連: `docs/verification/16-vcs2wgsl-status.md`, `docs/verification/18-cp3-d3d9-draw-browser-verification.md`, `docs/03-decision-records.md` DR-006/DR-008, `docs/design/11-multithreaded-runtime.md`。

## 0. 結論サマリ

- 既存 Rust VCS→WGSL 変換器 (`graphics/crates/vcs-core`) にオフライン pack/index 書き出し (`vcs pack`) を追加し、実行時は `D3D9VcsShaderProvider` が AssetFS 互換の同期 reader 経由で hash lookup + LZ4 展開 + 既存 vcs2wgsl binding split を行って `D3D9ShaderLibrary` に解決結果をキャッシュする経路を接続した。
- 形式はバイナリのみ (JSON/CSV/TSV なし)。SHA-256 (32 byte) で全 subblob を重複排除し、エントリは digest 昇順固定長 52 byte。WGSL は LZ4 block + raw length prefix で圧縮し、4 MiB 目標の可変長 pack に格納する。
- 全 371 ファイル (377,144 subblob, v6 366 + v4 5) の生成実測:
  - unique 177,294 / duplicate 199,850 (47.1% 重複排除)
  - 生 WGSL 1,978,947,485 bytes → LZ4 後 pack 711,889,958 bytes (170 packs, 4 MiB 目標)
  - index 9,237,315 bytes (約 8.8 MiB)
  - 生成時間: 合計約 29.4 秒 (release, 1 スレッド; pack 書き出し 4.4 秒)
- 小規模代表 4 ファイル (v6 2 + v4 2, 7 unique, 18,212 WGSL bytes) は 0.00 秒、1 pack (LZ4 後はさらに小) + index。
- `pnpm --filter app test --run`: 23 files / 115 tests passed (新規 real VCS + synthetic provider テストを含む)。`pnpm --filter app check`: pass。Rust `cargo test --release --workspace`: passed (ignored corpus 3 tests も `-- --ignored` で passed)。
- 未検証: 実ブラウザでの Asset Worker オンデマンド R2 fetch を含む実 VCS シェーダ描画、Worker プールからの直接 provider 解決 (下記制限)、実 GPU 画素一致。

## 1. 形式

### 1.1 Index (`index.vcsidx`, logical path 既定 `p2w/shaders/vcs/index.vcsidx`)

リトルエンディアン binary:

| offset | 型 | 内容 |
|---:|---|---|
| 0 | [u8;8] | magic `P2WVCIDX` |
| 8 | u32 | version = 1 |
| 12 | u32 | header_size = 64 |
| 16 | u32 | flags = 0 |
| 20 | u32 | entry_count |
| 24 | u32 | pack_count |
| 28 | u32 | source_count |
| 32 | u32 | sources_offset |
| 36 | u32 | packs_offset |
| 40 | u32 | entries_offset |
| 44 | u32 | total_size |
| 48..64 | bytes | reserved (0) |

- sources section: `[len u16][UTF-8 path]` × source_count (重複しない元 VCS 相対パス)。
- packs section: `[path_len u16][UTF-8 logical path][size u32]` × pack_count。
- entries section: 52 byte fixed record × entry_count (SHA-256 digest 昇順、重複なし):
  - `sha256[32]` (exact D3D9 bytecode token bytes の SHA-256)
  - `offset u32`, `length u32` (pack 内の LZ4 blob 範囲)
  - `pack_id u32`, `source_id u32`
  - `stage u8` (0=vertex, 1=pixel)
  - `profile u8` (0=vs_1_1, 1=ps_1_1, 2=vs_2_0, 3=ps_2_0, 4=ps_2_b, 5=vs_3_0, 6=ps_3_0)
  - `flags u16` (bit0=unsupported opcode あり, bit1=warnings あり)

### 1.2 Pack (`packs/pack-NNNNNN.vcspack`, logical path 既定 `p2w/shaders/vcs/packs/...`)

- digest 昇順に LZ4 圧縮 blob を連結。各 blob は `[raw_wgsl_len u32 LE][LZ4 block]`。
- pack は個別 R2 object key として配置可能。subblob ごとに manifest/R2 entry を増やさず、index + 170 pack (全 corpus) に集約する。オンデマンド同期読み出しは AssetFS が object 全体を fetch してから該当 range を返すため、初回は pack サイズ (既定 4 MiB 上限) の fetch 待ちになる。
- unsupported opcode を含む変換結果は flags bit0 が立ち、index には記録される。runtime provider は既定でそのエントリを null (shim は未解決 stub 記録) として扱い、`allowUnsupported: true` でのみ返す。全 corpus 実測では unsupported/warnings とも 0。
- 決定性: 入力順に依存せず digest 昇順・pack 境界固定・source は辞書順最小を採用、timestamp なし。WGSL の `from` コメントも profile+hash prefix の content-addressed meta のため、同一入力で index/pack バイトは一致する (Rust test で逆順追加でも一致を確認)。
- v4 は slice 生バイトをそのまま SHA-256 key にし、`ps_1_1` / `vs_1_1` エントリとして格納する。

## 2. CLI

```bash
cd graphics
cargo build --release
# 単一ファイル / 複数 / ディレクトリ (再帰). 出力は /tmp など repo 外へ
./target/release/vcs pack <file-or-dir>... --out <dir> \
  [--logical-prefix p2w/shaders/vcs] [--pack-size bytes] [--max-files N] [--strict]
```

- 既定 index 名は `--out` 直下の `index.vcsidx`、pack は `packs/pack-NNNNNN.vcspack`。
- 出力 summary は files/subblobs/unique/duplicates/WGSL bytes/packs/pack bytes/index bytes/flags/time。`--strict` は unsupported があれば exit 1。
- 全 corpus 実行例: `./target/release/vcs pack "../vendor/Portal 2/platform/shaders" --out /tmp/opencode/vcs-pack-full` → 約 29 秒。

## 3. ランタイム provider と接続

- `app/src/host/d3d9/shader-registry.ts`:
  - `D3D9VcsShaderProvider` は `SyncAssetReader` (`readFileSync(logicalPath, offset?, length?)`: `WorkerAssetFS` と互換) を受け取り、初回 lookup 時に index を同期 readして検証・キャッシュする (遅延ロード)。
  - key は SHA-256 hex (`shaderKeyOf`)。index を binary search し、pack の `(offset, length)` を range read、LZ4 展開、`rewriteVcsStageBindings` (VS group0 / PS group2 + `ps_cbuf/ps_bbuf/ps_ibuf`、sampler group1 binding 16+s) を適用して `D3D9ShaderStageSource` を返す。成功結果は stage 別 Map にキャッシュ。
  - 欠落 key / stage 不一致 / unsupported / 壊れた index / pack read 失敗は例外を投げず null を返し、`diagnostics` の各カウンタ (missing/stageMismatch/unsupported/packErrors/invalidIndex/lastError 等) に記録。shim の既存未解決 stub 経路に乗る。
  - テスト用に `indexBytes` 注入と `D3D9VcsShaderProvider.fromBytes` を用意。`createShaderLibrary()` は resolver callback を設定した `D3D9ShaderLibrary` を返し、`resolveProgram` は追加要件なしで VS+PS ペアを解決できる。
- manifest 接続: schema は変更せず logical path 規約 `p2w/shaders/vcs/index.vcsidx` の asset が存在する場合のみ opt-in。`game-worker.ts` は `assetFS.has(...)` で provider を作成し、`cp3-d3d9-draw` fixture 時は同じ library に fixture shader を register して優先させる (登録済みエントリは callback より先に引かれる)。
- index/pack は manifest の通常 asset として載せる。index は critical、pack は background 推奨 (初回利用時に Asset Worker が R2 からオンデマンド fetch、同期 read は SAB futex で待機)。
- 制限: Worker プールの `D3D9Shim` は WorkerAssetFS を持たないため provider を直接構築していない。共有 `D3D9SharedState` の shader registry 経由で Game Worker が解決済みの source は利用できるが、プール Worker が先に Create/Draw した場合は未解決になり得る (別配線が必要)。fixture 既存挙動と既存テストは非回帰。

## 4. テスト

- Rust (`graphics/crates/vcs-core/tests/pack.rs`): 実 vendor VCS 小集合 (v6 black/bloom VS/PS + v4 psh/vsh shadowmodel) で pack→index parse→LZ4 展開→naga validation、digest と元 bytecode 一致、stage/profile、v4 slice key、dedup、逆順入力での決定性、小 pack 分割、破損 index 拒否。unit test で SHA-256 既知ベクタ・LZ4 roundtrip・flag を検証。
- app (`app/src/host/d3d9/shader-registry.test.ts`):
  - synthetic in-memory index/pack: PS group2 書換、constants group2、sampler stage0 binding16、cache、stage mismatch、unsupported flag、invalid index、fixture 優先。
  - 実 vendor VCS: prebuilt `graphics/target/release/vcs` がある場合のみ実行 (なければ skip)。`/tmp/opencode` に pack 生成し、v6/v4 の key 解決、range read 引数、cache、`buildPipelineDescriptor`、v4 slice bytecode を `D3D9Shim` に渡して Node command ring で `CREATE_SHADER_MODULE`×2 / `CREATE_RENDER_PIPELINE` / `DRAW_PRIMITIVES` が出て stubs=0 を確認。
- 実行結果: `cargo test --release --workspace` = 15 passed, 3 ignored (lib 4, pack 3, representative 4, smoke 4; ignored は corpus 3); `cargo test --release -p vcs-core --test corpus -- --ignored` = 3 passed (28.8s); `pnpm --filter app check` = pass; `pnpm --filter app test --run` = 23 files / 115 tests passed。

## 5. 残課題

- 実ブラウザでの Asset Worker/R2 オンデマンド fetch と実 VCS シェーダ描画 (画素一致) は未実施。今回は Node の shim command ring まで。
- pack 初回 fetch は object 全体 (LZ4 後 4 MiB 目標) の同期待ち。起動時プリフェッチや pack サイズ調整は manifest/lifter ETL 側課題。
- Worker プールでの直接 provider 解決は未接続 (共有 registry 依存)。実シェーダ用の SAB 共有 index キャッシュ等は次段。
- 未対応 opcode フラグは記録・拒否のみ (変換器自体の拡張は V16 の残課題)。
