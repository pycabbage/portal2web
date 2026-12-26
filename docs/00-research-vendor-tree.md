# Portal 2 ブラウザ移植 — 現状調査(ベンダーツリー編)

対象: `vendor/Portal 2` (約 12GiB、標準的な Portal 2 PC デポ)。日時: 2026-12-26。
本ドキュメントは実測に基づく事実のみ。方針は `01-draft-approach.md`、計画は `02-roadmap.md` を参照。

## 1. 実行可能コードの棚卸し

| 対象 | 形式 | サイズ | 備考 |
|---|---|---|---|
| `bin/*.dll` 約50本 | PE32 (i386) | 合計 〜77MiB | engine 4MiB / vguimatsurface / materialsystem / vphysics / vstdlib / studiorender / datacache / soundemittersystem / shaderapidx9 等 |
| `portal2/bin/{client,server,matchmaking}.dll` | PE32 | client 10MiB / server 8MiB | ゲームロジック本体(ScriptedEntity 導入世代) |
| `bin/linux32/` | ELF | 少量 | ランタイム .so は輸送ライブラリ程度のみ(vbsp/vrad/vvis ツール類) |
| `portal2_linux` / `portal2_osx` / `portal2.exe` | ELF/Mach-O/PE | 小 | ローダ兼ランチャ |
| `platform/shaders/fxc/*.vcs` | コンパイル済みシェーダ(VCS v6, LZMA) | 53MiB / 366本 | **PS20/PS20b/PS30 + VS20/VS30**(ps30 34本・vs30 31本含む)。`psh/`・`vsh/` に VCS v4(SM1.1)5本。詳細は `verification/05` |

要点:

- **実質的なコード一式は Windows 用 PE32 (x86)**。Linux 版は実行モジュール(`engine.so` 等)がデポに同梱されておらず、Linux ビルド単体では完結しない。→ 当面の移植母体は Win32/x86 ビルド。ただし DepotDownloader で mac/linux depot を追加取得し、lift 母体を Gate 0 で対照評価する(**DR-001**)。
- `strings` による確認で、DLL が依存する外部 ABI は典型 Win32 面: `KERNEL32 / USER32 / GDI32 / dsound / winmm / WS2_32 / steam_api / mss32(Miles) / openal言及 / xInput`。
- 標準セクション構成(`.text/.rdata/.data/.reloc`)でパッキング痕跡なし。objdump で正常読み取り可能。
- 同梱ミドルウェア(DLLとしてlift対象に含まれる): Miles Sound System(`mss32.dll` + `.flt/.asi`), Bink Video(`binkw32.dll`), CEF(`libcef.dll` + freetype/harfbuzz/brotlicommon), DXVK→`dxvk_d3d9.dll`(参考)。※ 商用再配布規約の確認要(legal 参照)。
- 空 Rust ワークスペース `lifter/` が存在しており、自前ライフターの置き場所として意図されている。
- ソフト共有メモリ/SEH/フローティングポイント環境(x87, SSE1〜SSE2)等、x86 固有の意味論が lift 後にホスト(wasm ランタイム + 外部API層)で成立する必要がある。

## 2. アセットの棚卸し(全体 〜11GiB 有効)

| カテゴリ | 所在 / 形式 | 規模 |
|---|---|---|
| アーカイブ本体 | `portal2/pak01_000..0NN.vpk` + `pak01_dir.vpk` | 〜6.1GiB / 178 本(VPK v1)。29,657エントリ・CRC全一致(`verification/01`) |
| DLC | `portal2_dlc1`(645MiB), `portal2_dlc2`(746MiB) 同様の VPK | 〜1.4GiB |
| マップ | `portal2/maps/*.bsp` も一部 looser 配置 | 2.5GiB / 151 エントリ(BSP **v21**, `VBSP` シグネチャ、最大ランプ=Pakfile 系で 44MiB/sp_a1_intro1) |
| 動画 | `portal2/media/*.bik` 61本 | 1.2GiB(最大 dlc1_endmovie 234MiB) |
| リソースDB | `resource`(文字列化 .txt/_dir 等), `scripts`, `scenes`(vcd) | 89MiB + 6MiB |
| プラットフォーム共通 | `platform/`(shaders 53MiB ほか) | 61MiB |
| OST | `soundtrack/` | 464MiB |
| 言語パック | `portal2_<lang>` 多数 | 選択配信前提 |

備考:

- ベンダー配下で >100MiB の単一ファイルは 37 本(R2 オブジェクト上限 5TiB に対して余裕。分割不要ラインは事実上どこにも当たらない)。
- テクスチャ/モデル/サウンドの大半は VPK 内包(loose の materials は 760KiB しかない)。→ VPK 展開器がアセット配管の第一段。
- **VPK v1 ツリー構造に非標準の疑いあり**(後述 §4)。

## 3. 同梱データの形式一覧(変換対象)

- `VTF` テクスチャ / `VMT` マテリアル(VPK 内): DXT1/5 等圧縮 → GPU サイクリック形式(KTX2/Basis 等)へトランスコード想定。
- `MDL/VVD/VTX/VVC/ANIM` スタディオモデル: glTF 或いは独自バイナリへ再パック。
- `BSP v21`: ランプ構造は標準 Source。ブラウザ側レンダラ(BSP 直接描画)を選んでも「オリジナルのまま」として適格。Pakfile ランプ(zip)展開は必須。
- `.bik` 動画: 再生系が無いため WebM(VP9/AV1)等へ事前変換。
- 音声: VPK 内 WAV/MP3(±Miles codec) → Opus/AAC。
- `VCS` コンパイル済みシェーダ(DX9 asm 相当): WGSL/GLSL への事前トランスパイル資産が必要(コミュニティに VCS 逆解析あり。spike 対象)。
- `VCD`(scene)、`KV/KV3`(partiestone)、Font/Localize など: 概ね既知軽量形式。

## 4. 不確定点(open questions / 要検証)

1. ~~VPK v1 ツリーの実装差異~~ → **解決**(`verification/01`: 標準 `ext→dir→filename` 入れ子、グループ毎に1回出力。29,657エントリ全件 CRC32 一致、6,388,375,557B)。
2. ~~D3D9 初期化経路~~ → **解決**(`verification/04`: Linux は `libtogl.so`(GL 194関数ディスパッチ)または `shaderapivk.so`(COM D3D9, DXVK経由)。後者が WebGPU シム最小)。
3. Steam 関係のシンボル断面は `verification/02/06` で確定(必要 shim 25 関数+vtable)。実装評価は継続。
4. ~~checksums 突合~~ → **解決**(3,754件 1:1、SHA-256 全一致、欠損・余剰・不一致 0)。

**全検証結果**: `docs/verification/01`〜`07` を参照(2026-12-27 完了)。

## 4.5 追加取得デポ(`vendor/depots`)の所持状況(2026-12-27)

- **661 = Linux 実行モジュール一式**(92MiB): `bin/linux32/*.so` 39本+`portal2/bin/linux32/{client,server,matchmaking}.so`。総て ELF32 i386 DYN、`.symtab` 未ストリップ、`.eh_frame` あり。`libtogl.so`(DX9→GL)/`shaderapivk.so`+`libdxvk_d3d9.so`(DX9→SPIR-V)/`libSDL2` 依存。
- **623 = macOS x86 実行モジュール一式**(122MiB): `engine/client/server.dylib`、`libbinkmachox86.dylib`、`libcef.dylib` 等。
- **621 = 共有コンテンツ**(12GiB、Windows デポ同相当+補助バイナリ)、624〜627 = 言語/音声パック。
- 詳細と採択理由は `03-decision-records.md` DR-001。

## 5. 開発環境の所持状況

- rustc 1.97.1 / cargo / node 26 / python3 / 7z / unzip / objdump(readelf, nm, strings) 利用可。
- docker/ffmpeg 未確認(必要なら導入判断を Phase 0 で)。
- フロント側は `app/`(React19 + Vite + Cloudflare Workers plugin, `cf dev/build/deploy`)雛形済。
- `docs/` は空、`lifter/` は空ワークスペース。
