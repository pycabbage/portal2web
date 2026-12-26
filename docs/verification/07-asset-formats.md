# 07 アセット形式の変換可能性検証(DR前の事実調査)

日付: 2026-12-27 / 対象: `vendor/Portal 2`(Win32 デポ)を主、必要に応じ `vendor/depots` を参照。ベンダー配下は読み取り専用。
計測は Python による読み取り専用パース(`/tmp/opencode/{bsp_parse,scan_bsps,prps,vtf3,bik_parse,vpkdir}.py`)で実施し、主要数値はファイルサイズ等式・ZIP一覧・VPKヘッダ長でも照合した。

## 0. 結論サマリ

- **BSP**: `sp_a1_intro1.bsp` は VBSP v21 (52,487,160 B)。Pakfile(zip) が 43,649,390 B(ファイルの83.2%)を占め、1,120 エントリは全て **無圧縮(stored)**。内訳は `.vhv` 1,080 が最大数、`.vtf` 30(34.4MB、うち 1024² 無圧縮 BGRA8888 が6枚)、`.vmt` 7、埋め込みモデル1式(`.mdl/.vvd/.vtx`)。**Pakfile 内に `.bsp` は無く、ファイル全体で `VBSP` マジックは先頭のみ → embedded BSP sub-map は無し**。同様に `vendor/Portal 2` 配下 118 BSP 全部で VBSP 出現は1回、Pakfile 内 `.bsp` 0 件。
- **静的プロップ**: Game lump は `prps` v9(Portal 2 固有 StaticPropV9)と `prpd` v4(空)。`sp_a1_intro1` は辞書136モデル・静的プロップ **1,080 個**。Pakfile の `.vhv`(Valve Hardware Vertexes v2)も **1,080 個**で一致(全118マップでも 63,288 プロップ = 63,288 .vhv で完全一致)。
- **VTF/VMT**: loose は `platform/materials` に 135 VMT + 107 VTF、`portal2/materials` に 1 VTF(計 243 ファイル・1,321,440 B、docs/00 の「760KiB」より実測はやや多い)。VTF は v7.1(87)/7.2(9)/7.3(1)/7.4(7)/7.5(4)。実測 highResFormat は **DXT5(15) 80, DXT1(13) 19, BGRA8888(12) 6, BGR888(3) 2, RGBA16161616F(24) 1**。BSP Pakfile 内 VTF(全118マップ 5,200 枚・1,690,571,748 B)も DXT5 / RGBA16161616F(HDRキューブ) / BGRA8888(1024² 無圧縮)が中心。ヘッダ解釈はファイルサイズ等式で検証済み(`flat.vtf` 2,936 B、`underground...vtf` 175,008 B、`cubemap.vtf` 305,992 B、`cubemap.hdr.vtf` 76,520 B)。
- **BIK**: `vendor/Portal 2` 配下 59本(portal2/media 55本 = 1,263,466,419 B + DLC 4本 = 369,412,092 B、合計 1,632,878,511 B)。全て **`BIKi`(Bink 1 rev i)**、Bink2(`KB2`)は無し。音声は全トラック **Bink Audio DCT**(flags 0x7000 stereo / 0x5000 mono、16bit, 44.1/48kHz)。音声トラック数は media 55本で 0本=38、1本=10、2本=1、4本=6(4本は attract01/02, coop_intro/outro, sp_30_a4_finale5, sp_ending_callback)。**WebM 化では無音38本と複数音声6+1本の取り扱いが要注意**。
- **スクリプト/シーン**: `.nut` は `portal2/scripts/vscripts` に 92本(2,671,744 B)、DLC/update 込みで 106本。Squirrel テキストで、変換不要(実行は lift されたエンジンの VScript 側、または Squirrel の wasm/source-build)。`.vcd` は loose 0 本で、`portal2/scenes/scenes.image` のみ(815,576 B, magic `VSIF` v3)。VPK ディレクトリ上には `.vcd` が main 4,662 + dlc1 116 + dlc2 82 = 4,860 本あり、1本展開すると `// Choreo version 1` のテキスト VCD。scenes.image は VCD のバイナリ集約キャッシュ(VCD ファイル名ハッシュ照合)。
- **resource** は 327 ファイル 91,837,884 B(219 .txt / 56 .dat / 47 .cur / 2 .vfont ほか)。`.txt` は **UTF-16LE BOM** の KeyValues(`"lang"` 形式、`[$WIN32]` 等の条件付きトークン)、`.dat` は closecaption/subtitles のバイナリ(`VCCD` マジック)。
- **変換必須は実質 BIK→WebM**(ブラウザ再生のため)と、配信最適化を行う場合の VTF→KTX2(BasisU)。BSP/VMT/VTF/MDL群/NUT/resource/scenes.image は「原形式のまま lifted エンジンに読ませる」が原則可能で、VMT の `include`/`patch`/`GPU>=1` 条件解決と Pakfile/VPK のマウント層が主タスク。詳細は §4 の表。

---

## 1. BSP v21 ランプ解析(`vendor/Portal 2/portal2/maps/sp_a1_intro1.bsp`)

### 1.1 基本ヘッダ

- 実サイズ **52,487,160 B**(約50.1MiB)。`ident=VBSP`, `version=21`, 64 ランプヘッダ(8+64×16=1,032 B)、`mapRevision=225`(オフセット 1032)。
- 非空ランプ 59、空ランプ 5(24, 25, 32, 49, 57)。全ランプ `fourCC=0`(LZMA 等の圧縮フラグなし)。HDR ランプが実体(`LIGHTING_HDR` あり、`LIGHTING` は 0 B)→ **HDR マップ**。
- `vendor/Portal 2` 配下の BSP は 118 本(portal2 106 / dlc1 10 / dlc2 2)、全て VBSP v21、合計 2,977,600,300 B。最大は `sp_a2_bts6.bsp`(62.8MiB)。`vendor/depots/621` に同内容の複製があり、vendor 全体で数えると 236 本・同一総バイト数になる。

### 1.2 主要ランプ(非空のうち主要なもの)

| index | 名称(SDK2013 準拠) | サイズ(B) |
|---:|---|---:|
| 0 | ENTITIES | 221,056 |
| 1 | PLANES | 226,480 |
| 2 | TEXDATA | 3,264 |
| 3 | VERTEXES | 142,368 |
| 4 | VISIBILITY | 47,254 |
| 5 | NODES | 62,656 |
| 6 | TEXINFO | 130,608 |
| 7 | FACES | 335,328 |
| 9 | OCCLUSION | 12 |
| 10 | LEAFS(32B×2,038) | 65,216 |
| 11 | FACEIDS | 11,976 |
| 12 | EDGES | 104,788 |
| 13 | SURFEDGES | 166,184 |
| 14 | MODELS | 3,792 |
| 16 | LEAFFACES | 17,154 |
| 17 | LEAFBRUSHES | 6,914 |
| 18 | BRUSHES | 20,172 |
| 19 | BRUSHSIDES | 104,944 |
| 20/21 | AREAS / AREAPORTALS | 96 / 84 |
| 26 | DISPINFO | 1,936 |
| 27 | ORIGINALFACES | 196,952 |
| 28 | PHYSICS_DISPLACEMENT | 3,021 |
| 29 | PHYSICS_COLLIDE | 613,553 |
| 30/31 | VERTNORMALS / VERTNORMALINDICES | 8,784 / 55,162 |
| 33/34 | DISPVERT / DISP_LIGHTMAP_SAMPLE_POSITIONS | 17,820 / 10,448 |
| **35** | **GAME_LUMP** | **100,184** |
| 37/39 | PRIMITIVES / PRIMINDICES | 6,030 / 22,326 |
| **40** | **PAKFILE** | **43,649,390** |
| 41 | CLIPPORTALVERTS | 288 |
| 42 | CUBEMAPS | 176 |
| 43/44 | TEXDATA_STRING_DATA / TABLE | 3,049 / 408 |
| 45 | OVERLAYS | 26,400 |
| 46/47 | LEAFMINDISTTOWATER / FACE_MACRO_TEXTURE_INFO | 4,076 / 11,976 |
| 48 | DISP_TRIS | 2,816 |
| 51/52 | LEAF_AMBIENT_INDEX_HDR / LEAF_AMBIENT_INDEX | 8,152 / 8,152 |
| 53 | LIGHTING_HDR | 5,408,368 |
| 54 | WORLDLIGHTS_HDR | 4,300 |
| 55/56 | LEAF_AMBIENT_LIGHTING_HDR / LEAF_AMBIENT_LIGHTING | 233,100 / 57,064 |
| 58 | FACES_HDR | 335,328 |
| 59/60/61 | MAP_FLAGS / OVERLAY_FADES / OVERLAY_SYSTEM_LEVELS | 4 / 600 / 300 |

補足: ランプ 56 は 57,064 = 28 B × 2,038 leaves で `LEAF_AMBIENT_LIGHTING`。118 BSP 中 117 本で `len(56)/leafCount = 28.0` が成立(例外は `portal2_dlc2/maps/mp_coop_community_hub.bsp` のみ 56.84 で要確認)。

### 1.3 Pakfile ランプ(zip)の中身

- オフセット 8,837,768、長さ **43,649,390 B**(総ファイルの 83.22%)。先頭 `PK\x03\x04` の正常 ZIP、**1,120 エントリ全て compress_type=0 (stored)**。展開後合計 43,529,682 B(うち ZIP オーバーヘッド 119,708 B は 1,120 エントリ分のヘッダ等)。
- 拡張子別集計:

| 拡張子 | 件数 | 非圧縮合計(B) | 内容メモ |
|---|---:|---:|---|
| `.vhv` | 1,080 | 6,968,320 | `sp_hdr_<0..>`.vhv(Valve Hardware Vertexes v2、静的プロップ用 per-vertex lighting) |
| `.vtf` | 30 | 34,444,480 | 1024² BGRA8888 の `simpleworldmodel{,_albedo,_lightmap}{,.pwl}.vtf` 6枚(各5,592,636 B)+32²キューブマップ 24枚(各8,440/65,608/65,616 B) |
| `.vmt` | 7 | 1,306 | 5件の `patch`(外部 VMT include + `$envmap` 差替え)、`simpleworldmodel.vmt`(patch)、`blendwhitefloor_dirt01_wvt_patch.vmt`(`GPU>=1` 条件ブロック付き) |
| `.mdl` | 1 | 2,056 | `models/maps/sp_a1_intro1/simpleworldmodel.mdl` |
| `.vtx` | 1 | 346,032 | `simpleworldmodel.dx90.vtx` |
| `.vvd` | 1 | 1,767,488 | `simpleworldmodel.vvd` |
| **計** | **1,120** | **43,529,682** | `.bsp` エントリは 0 |

### 1.4 embedded BSP sub-map / 静的プロップ(Game lump)

- **embedded BSP sub-map: 無し**。`sp_a1_intro1.bsp` 内で `VBSP` バイト列はオフセット0のみ、Pakfile 内 `.bsp` 0件。v21 の64ランプに `LUMP_MAP` は無く、全 118 BSP でも VBSP 出現は各1回・Pakfile 内 `.bsp` は0件(全 Pakfile の拡張子は `.vhv/.vtf/.vmt/.mdl/.vtx/.vvd` のみ)。※他コンテナ経由のサブマップ機構の有無は未確認。
- **Game lump(ランプ35、8,737,584 B、エントリ数 2)**。VPK と同じく `dgamelump_t = {id[4], flags u16, version u16, fileofs i32(絶対オフセット), filelen i32}` で読める:
  - `prps`(flags 0, **version 9**): fileofs 8,737,620 / len 100,136。中身は ① モデル辞書 136件(128 B 固定長名、例 `models/props_bts/pillar_64_vert_mid_03a.mdl`)、② リーフ配列 2,478×u16、③ 静的プロップ **1,080件 × 72 B**(StaticPropV9: origin/angles/propType/firstLeaf/leafCount/solid/flags/skin/fadeMin/fadeMax/lightingOrigin/forcedFadeScale/min-maxCPU/GPU/diffuseModulation/disableX360 4B パディング)。使用 propType は 0..135 の範囲。
  - `prpd`(flags 0, **version 4**): fileofs 8,837,756 / len 12(辞書0・スプライト0・オブジェクト0の空 detail prop)。
- 全 118 BSP の集計: `prps` v9 と `prpd` v4 が全マップに存在。`tlpd`/`hlpd` v0 は `portal2/maps/e1912.bsp` のみ。静的プロップ総数 **63,288** = Pakfile 内 `.vhv` 総数 **63,288**(1:1 対応の実測証拠)。
- 参考: 全118 BSP の Pakfile 合計 2,248,116,058 B。内訳は `.vtf` 5,200件/1,690,571,748 B(1,612.3MiB)、`.vhv` 63,288件/430,073,856 B、`.vvd` 163件/99,013,184 B、`.vtx` 163件/19,456,072 B、`.vmt` 2,804件/431,306 B、`.mdl` 163件/294,700 B。Pakfile はマップ固有テクスチャの主要な置き場であり、VPK とは別に展開/マウントが必要。

---

## 2. VMT / VTF 実測

### 2.1 loose materials の棚卸し

- `platform/materials`: 242 ファイル / 1,146,432 B(うち **135 .vmt + 107 .vtf**)。`portal2/materials`: 18 ファイル / 656,591 B(うち `.vtf` 1 = `metal/underground_metal_corrugated001..vtf` 175,008 B、`.swatch` 7、`.vbf` 4、`.raw` 4、`.txt` 1、`.vcc` 1)。VMT+VTF のみでは **243 ファイル / 1,321,440 B**。
- 大半のテクスチャ/マテリアルは VPK 内: `portal2/pak01_dir.vpk`(178ファイル・6.08GiB)のディレクトリ上 `.vtf` 3,456件(論理 1,671.9MiB)、`.vmt` 3,431件。VPK の内容そのものは未展開(形式分布は未計測)。BSP Pakfile 内 VTF は前記の通り 5,200件/1.69GB。
- loose VMT のシェーダ種別(135件): `Sprite` 70、`UnlitGeneric` 34(大小文字混在)、`Wireframe` 9、`VertexLitGeneric` 10(大小混在)、`screenspace_general` 6、`DebugLuxels` 2、`Occlusion`/`WriteZ`/`LightmappedGeneric`/`TranslucentLightmap` 各1。
  - 例: `platform/materials/editor/flat.vmt` = `"UnlitGeneric" { "%tooltexture" "editor/flat" "$vertexcolor" 1 "$flat" 1 }`(対応 VTF: `editor/flat.vtf`)。
  - 例: `platform/materials/vgui/white.vmt` = `"UnlitGeneric" { "$vertexcolor" 1 "$vertexalpha" 1 "$ignorez" 1 ... }`。
  - BSP Pakfile の VMT は `"patch" { "include" "materials/.../X.vmt" "replace" { "$envmap" "maps/..." } }` や `"LightmappedGeneric"` に `"GPU>=1" { ... }` 条件ブロックを含む。VMT はテキスト KeyValues で、パースには `include`/`patch` 解決と条件ブロック(`GPU>=1`, `%noportal` 等の `%` 付きキー)の扱いが必要。

### 2.2 VTF ヘッダ実測(loose 108 + BSPパック代表)

ヘッダは `signature "VTF\0"`, `version major/minor`, `headerSize`, `width/height`(u16), `flags`, `numFrames`, `startFrame`, reflectivity, bumpScale, `highResImageFormat`(i32 @52), `numMipLevels`(u8 @56), `lowResImageFormat`(i32 @57), `lowResW/H`(@61/62)。v7.2 以降 `depth`(@63 u16)、v7.3 以降 `numResources`(@68 i32)とリソース辞書(`headerSize = 80 + 8*numResources`; 各エントリ 3byte type + 1byte flag + u32 offset、例 `0x01`=lowres, `0x30`=image, `CRC` は flag 0x02=データ無し)。

- loose 108本のバージョン分布: 7.1 = 87、7.2 = 9、7.3 = 1、7.4 = 7、7.5 = 4。
- 実測サンプル:

| ファイル(相対: `vendor/Portal 2/`) | VTF ver | サイズ W×H | highResFormat | mips | frames | flags | ファイル長 |
|---|---|---|---:|---:|---:|---|---:|
| `platform/materials/editor/flat.vtf` | 7.1 | 64×64 | DXT1(13) | 7 | 1 | 0x0 | 2,936 |
| `platform/materials/vgui/white.vtf` | 7.1 | 1×1 | BGR888(3) | 1 | 1 | 0x100030d | 75 |
| `platform/materials/editor/cubemap.vtf` | 7.1 | 256×256 | DXT1(13) | 9 | 1 | 0x400c(ENVMAP) | 305,992 |
| `platform/materials/editor/cubemap.hdr.vtf` | 7.2 | 32×32 | RGBA16161616F(24) | 6 | 1 | 0x4000(ENVMAP) | 76,520 |
| `platform/materials/debug/defaultlightmap.vtf` | 7.2 | 128×32 | BGRA8888(12) | 8 | 1 | 0x1002040 | 21,964 |
| `platform/materials/engine/box.vtf` | 7.3 | 64×64 | DXT5(15) | 7 | **15** | 0x2340 | 82,552 |
| `portal2/materials/metal/underground_metal_corrugated001..vtf` | 7.5 | 512×512 | DXT1(13) | 10 | 1 | 0x0 | 175,008 |
| `sp_a1_intro1.bsp!` の `.pwl/.hdr/.simpleworldmodel` 群 | 7.5 | 32×32 / 1024×1024 | DXT5(15) / RGBA16161616F(24) / BGRA8888(12) | 6 / 11 | 1 | ENVMAP等 | 8,440 / 65,608〜65,616 / 5,592,636 |

- 検証: DXT1 は 4×4ブロック 8B(小さい mip も 8B ブロック)、DXT5 は 16B ブロック、BGRA8888/RGBA16161616F は非圧縮という前提で、上記ファイル長がヘッダ+全mip+lowres とバイト単位で一致(`flat` 2,936、`box` 82,552、`underground` 175,008、`cubemap` 305,992 = 43,704×7面+64、`cubemap.hdr` 76,520 = 10,920×7面+80)。ENVMAP キューブは **7面**(6面+レガシー spheremap 面)としてサイズが合う。
- loose 108本の highResFormat 分布(修正後の正しい enum): DXT5(15) 80、DXT1(13) 19、BGRA8888(12) 6、BGR888(3) 2、RGBA16161616F(24) 1。BSP Pakfile 30本: DXT5 12(32²キューブ)、RGBA16161616F 12(32² HDRキューブ、v7.5 nres 2/1)、BGRA8888 6(1024² simpleworldmodel、nres 3)。DXT3(14)は今回のloose/Pak標本では未出現。
- Source の VTEX `ImageFormat` 全種(VTF highRes/lowRes が取り得る enum): 0 RGBA8888, 1 ABGR8888, 2 RGB888, 3 BGR888, 4 RGB565, 5 I8, 6 IA88, 7 P8, 8 A8, 9 RGB888_BLUESCREEN, 10 BGR888_BLUESCREEN, 11 ARGB8888, 12 BGRA8888, 13 DXT1, 14 DXT3, 15 DXT5, 16 BGRX8888, 17 BGR565, 18 BGRX5551, 19 BGRA4444, 20 DXT1_ONEBITALPHA, 21 BGRA5551, 22 UV88, 23 UVWQ8888, 24 RGBA16161616F, 25 RGBA16161616, 26 UVLX8888, 27 R32F, 28 RGB323232F, 29 RGBA32323232F, 30〜36 NV/ATI 深度系, 37 ATI2N, 38 ATI1N(ほか X360/linear/runtime 変種)。今回実測は 3/12/13/15/24 のみ。VPK 内部の分布は未計測。

---

## 3. BIK ヘッダ解析と WebM 変換上の注意

- 実在: `vendor/Portal 2` 配下 **59本 / 1,632,878,511 B**(`portal2/media` 55本 1,263,466,419 B、`portal2_dlc1` 1本 245,488,852 B、`portal2_dlc2` 3本 123,923,240 B)。`vendor/depots/625〜627` に仏/独/西のローカライズ動画コピーが別途あり、vendor 全体では 127本。docs/00 の「media 61本」は `.bik` 以外の `.txt`(6本)込みの61エントリを数えた値と整合。
- 全ファイル署名 **`BIKi`**(Bink 1 revision `i`)、Bink2 `KB2*` は0本。
- ヘッダ検証(FFmpeg `libavformat/bink.c` の読み方と一致): @4 `fileSize-8`, @8 frames, @12 largestFrame, @20 width, @24 height, @28 fpsNum, @32 fpsDen, @36 extradata(4B), @40 numAudioTracks。続く `4*N`(max decoded size)、`4*N`(track: u16 sampleRate + u16 flags; 0x1000=DCT, 0x2000=stereo, 0x4000=16bit)、`4*N`(track id)の後にフレームインデックス。例: `aperture_appear_horiz.bik` は N=1 で index 開始 56、予想 56+169×4=732、実測先頭フレームオフセット 736(4B パディング)。`attract01.bik` は N=4 で index 開始 92、92+2788×4=11,244、実測 11,248。
- 代表サンプル:

| ファイル | サイズ(B) | 解像度 | frames | fps | 音声トラック |
|---|---:|---|---:|---:|---|
| `portal2/media/aperture_logo.bik` | 352,880 | 512×256 | 65 | 24.000 | 0 |
| `portal2/media/aperture_appear_horiz.bik` | 711,224 | 640×400 | 169 | 24.000 | 1: 48000Hz, 0x7000(stereo,DCT,16bit) |
| `portal2/media/animalking.bik` | 3,251,428 | 640×400 | 280 | 24.000 | 0 |
| `portal2/media/attract01.bik` | 210,898,280 | 1280×720 | 2,788 | 23.980(1199/50) | 4: 44100 0x7000 / 44100 0x5000 / 44100 0x5000 / 44100 0x7000 |
| `portal2/media/coop_intro.bik` | 114,355,048 | 1280×720 | 1,486 | 23.980 | 4(上と同パターン) |
| `portal2/media/sp_30_a4_finale5.bik` | 223,040,292 | 1280×720 | 3,056 | 23.980 | 4(同上) |
| `portal2_dlc1/media/dlc1_endmovie.bik` | 245,488,852 | 1280×720 | 3,450 | 23.980 | 4: 44100 0x7000/0x5000/0x5000/0x7000, track id 0..3 |
| `portal2_dlc2/media/intro_movie.bik` | 79,273,508 | 1280×720 | 2,043 | 23.976 | 1: 48000Hz, 0x7000 |

- `portal2/media` 55本の集計: 解像度 1280×720=27、640×400=13、960×540=7、480×640=4、640×360=3、512×256=1。fps 24.0=25、23.98=14、23.976=10、18.0=4、29.97=2。総フレーム 26,051(合計約18.2分)。音声トラック数 0=38、1=10、2=1(`valve_xbox_legals.bik`)、4=6。全音声トラックの flags は 0x7000(24本)または 0x5000(12本)で、**全て Bink Audio DCT**。MP3/IMA ADPCM/RDFT は無し。
- BIK→WebM の注意点:
  1. **音声同梱**: 音声は Bink Audio DCT(Bink 固有)。オフラインでデコードして Opus(WebM)等へエンコードする必要がある。現環境に `ffmpeg`/`ffprobe` は未導入(`command -v ffmpeg ffprobe` が空)なので Phase 0 で導入判断が必要。FFmpeg の bink デマルチプレクサは複数音声ストリームを個別に出力する。
  2. **無音38本/複数音声7本**: 38本は音声トラック無し(無音)。4トラック6本は 2ch/1ch/1ch/2ch(44.1kHz DCT)で track id 0..3。各トラックの意味(言語違いか、VO/音楽/環境の分離か)は未確定。WebM(VP9/AV1+Opus)はコンテナ上複数音声トラックを持てるが、ブラウザの `<video>` 再生は一般にデフォルト1トラックのみ。**トラック選択(例: `-map 0:v -map 0:a:0`)または必要に応じトラック別ファイル化**、あるいはローカライズ版 DLC(.bik)の様に言語別差し替えを検討。4本のうち `attract01/02`, `coop_intro/outro`, `sp_30_a4_finale5`, `sp_ending_callback` は長尺の本編/メニュー動画なので優先確認。
  3. 字幕: `coop_outro_captions.txt`, `sp_ending_callback_captions.txt`, `attractvids.txt`, `startupvids*.txt` 等のサイドカーあり。字幕表示は closecaption/subtitles(.dat)側と合わせて WebVTT 化可否を別途検討。
  4. 解像度/fps が非一様(4:3縦 480×640、18/29.97fps 等)。再エンコード時は元の SAR/解像度/フレームタイミングを保持し、23.98=23.976 近似の違いに注意。

---

## 4. スクリプト・リソース・シーンの実体と、カテゴリ別変換要否

### 4.1 実体確認

- **`.nut` (Squirrel)**: `portal2/scripts/vscripts` に 92本/2,671,744 B(+同ディレクトリに .txt 3本で計95ファイル)。DLC/update 側の上書き分を含めると `vendor/Portal 2` 配下に 106本(portal2 92, dlc1 1, dlc2 2, update 11)。中身はテキストの Squirrel スクリプト(`function`, `local`, `foreach`, `::`, `EntFire(`, `SendToConsole(`, `IncludeScript(`/`DoIncludeScript(`)。主な include 先は `choreo/glados_scenetable_include*` / `choreo/sphere_choreo_include` 等のシーンテーブル。`.lua` は `portal2/scripts/vguiedit/` に14ファイル(VGUI メニューエディタ用 Lua。Squirrel とは別系統・実行時必須かは未確定)。
- **`resource/*`**: 327 ファイル / 91,837,884 B(トップレベル 323ファイル 91,833,446 B + サブディレクトリ4ファイル)。拡張子は `.txt` 219(約72.6MB)+`.dat` 56(18,734,592 B)+`.cur` 47+`.vfont` 2+`.bmp` 1+`.icns` 1+`.ico` 1。`.txt` は先頭 `FF FE` の **UTF-16LE** KeyValues(`"lang" { "Language" "English" "Tokens" { "TOKEN" "Text" [$WIN32] ... } }`; 例 `basemodui_english.txt`, `gameui_english.txt`, `subtitles_english.txt`)。`.dat` は closecaption/subtitles のコンパイル済みバイナリ(`closecaption_english.dat` 先頭 `56 43 43 44 01 00 00 00 03 00 00 00...` = ASCII `VCCD`、28,160 B 等)。
- **scenes**: loose `.vcd` は **0本**。`portal2/scenes/scenes.image` のみ(815,576 B、先頭 `VSIF`, バージョン 3; 10,252 個の ASCII ランに `announcer.a4_recapture01` 等のシーン名・コマンド文字列)。VPK ディレクトリ上には `.vcd` が main 4,662 / dlc1 116 / dlc2 82 = 4,860 本(論理 main 4.3MiB + dlc 0.2MiB)。`portal2/pak01_042.vpk` 0x145a287 から `scenes/npc/announcer/a4_recapture01.vcd`(604 B)を読むと `// Choreo version 1\r\nactor "@glados"...` のテキスト VCD。`scenes.image` は VCD をまとめたバイナリのシーンキャッシュで、srctools 等の既知情報では VCD ファイル名のハッシュ照合で引く(内部フィールドは未完全解析)。

### 4.2 カテゴリ別 変換要否・推奨先形式

| カテゴリ | 実測規模(根拠) | 変換要否 / 推奨 | 備考 |
|---|---|---|---|
| VPK(`pak01*.vpk`) | portal2 178本/6.08GiB、dlc1 85/0.1GiB、dlc2 86/0.5GiB、update 12/0.0GiB。main 論理エントリ 29,657件/6,089.9MiB(`.wav` 8,306件/3,300.0MiB, `.vcd` 4,662, `.vtx` 4,066, `.vtf` 3,456/1,671.9MiB, `.vmt` 3,431, `.mdl` 2,041, `.vvd` 2,033, `.phy` 1,056, `.ani` 68/261.8MiB, `.pcf` 78, `.res` 460) | **展開または VFS マウントが必須**(VPK v1)。R2 保存時はカテゴリ別に展開 or 原VPK+manifest | 再帰ツリー(`ext→path→filename+entry`)でパース可。4つの dir VPK 全てで `12+treeSize == 読了位置` を確認。docs/00 の「ツリー非標準の疑い」はこの再帰構造の見落としで説明可能(CRC照合は未実施) |
| BSP v21 | 118本/2,977,600,300 B(`portal2/maps` 106 + dlc1 10 + dlc2 2)。Pakfile 2,248,116,058 B | **原BSP維持**(lifted エンジンの BSP ローダに読ませる)。Pakfile(zip) は VFS でマウント/展開 | embedded BSP sub-map なし。HDR専用ランプ多数。Pakfile zip は stored |
| Pakfile 内アセット | `.vtf` 5,200/1.69GB、`.vhv` 63,288/430MB、`.vvd`/`.vtx`/`.mdl` 各163、`.vmt` 2,804 | 原形式維持 or 下記 VTF/VMT 方針に従う。`.vhv` は静的プロップ照明(Engineが読む) | `.vhv` は v2。プロップ数と完全一致 |
| VMT | VPK 3,431 + loose 135 + BSP Pak 2,804 | 原VMT維持が基本。解析する場合は KeyValues パース→JSON 化、`include`/`patch`/`replace` と `GPU>=1` 条件の解決が必要 | テキスト、軽量 |
| VTF | loose 107+1、VPK 3,456(論理1.67GiB)、BSP Pak 5,200(1.61GiB) | **原VTF維持**(lifted エンジン)可。Web 配信/GPU 都合で **KTX2(BasisU/BC)** へ事前トランスコード推奨 | HDR `RGBA16161616F`、ENVMAP 7面→6面化、`box.vtf` の15フレーム配列、無圧縮 1024² BGRA8888 の圧縮化が変換時の論点。WebGPU は BC を feature 次第で扱えるがモバイル向けに BasisU が無難 |
| MDL/VVD/VTX/PHY/ANI | VPK main: mdl 2,041/85.1MiB, vvd 2,033/506.6MiB, vtx 4,066/254.6MiB, phy 1,056/3.4MiB, ani 68/261.8MiB | 原形式維持(lifted エンジンがスタジオモデルローダで読む)が第一。ツール/検査用に **glTF2** 化は任意(MDL+VTX+VVD+ANIM の再構成が必要) | 変換難度は VTF より高い。BR 配信ではバイト範囲取得の対象 |
| BIK | 59本/1.633GB(media 55 = 1.263GB + DLC 4 = 0.369GB) | **WebM(VP9+Opus または AV1+Opus)へ事前変換必須** | 無音38本、4音声トラック6本。FFmpeg の bink/binkaudio デコーダでオフライン変換。字幕・解像度混在に注意 |
| WAV / MP3 / sound | VPK `.wav` 8,306件/3,300.0MiB、loose `.mp3` 64件/485.8MB、`.snd` 311、`soundtrack/` 464MiB | WAV/MP3 → **Opus(WebM/OGG)またはAAC** 推奨。原形式維持も可 | 3.3GB が VPK 内 WAV。Miles/Sound シム(WebAudio)経由なら事前変換でデコード不要化 |
| NUT(Squirrel) | 106本(portal2 92 + dlc 1 + dlc2 2 + update 11) | **変換不要**(テキスト維持)。実行は lifted エンジンの VScript/Squirrel VM、または Squirrel を source-build wasm 化 | VScript API(`EntFire` 等)はエンジン側バインディング。Lua 14本は vguiedit 用で別扱い |
| resource .txt | 219本 | **テキスト維持**が基本(エンジンが読む)。ブラウザ UI 用に UTF-16LE→UTF-8/JSON 変換は任意 | `$WIN32` 等プラットフォーム条件の評価が必要 |
| resource .dat (closecaption/subtitles) | 56本/18.7MB | 原形式維持(エンジンが読む)。`<track>` 用 WebVTT 化は任意 | バイナリ(`VCCD`)。字幕 UI を Web 側で出すなら変換余地 |
| resource その他 | `.cur` 47, `.vfont` 2, `.bmp/`.icns/`.ico` 各1 | `.cur`→PNG/CSS cursor、アイコン→PNG/ICO 等は任意。エンジンが読むならそのまま | サイズ微小 |
| scenes.image / VCD | scenes.image 815,576 B(VSIF v3)、VPK .vcd 4,860本 | **原scenes.image維持**(lifted エンジンのシーンキャッシュが読む)。デバッグ/移植用に VCD テキスト展開(`vsif2vcd` 相当)は任意 | VCD はテキスト、scenes.image はバイナリ。シーン実行にはアクター/音声/フレックス/字幕データが必要 |
| VCS シェーダ | 371本/54.2MB(`platform/shaders`) | **WGSL/SPIR-V等へ事前変換必須**(別調査担当領域) | DX9 SM2 バイトコード |
| `.vmf`/`.3ds`/`.vfont`/`.pcf` 等 | .vmf 114/5.6MB、.3ds 188/17.8MB、.pcf(VPK 78) | 実行時必須ではないものが多い。原形式維持/作者ツール用 | — |

---

## 5. Rust 実装前提でのクレートと実装難度(一言)

| 対象 | Rust クレート候補(crates.io 実在確認) | 難度・注意 |
|---|---|---|
| VPK | `source-vpk` 0.7.0 / `vpk` 0.3.1、または `binrw`/`byteorder` で自前(数十行) | **低**。今回の再帰ツリー形式と CRC 照合は自前実装が早期確実 |
| BSP v21 | `vbsp` 0.9.2、`zip`(Pakfile)。Portal 2 固有 `prps` v9 対応は要検証 | **低〜中**。自前ヘッダ/ランプ解析は容易。`prps`/`prpd` は Portal 2 版を明示実装 |
| VMT/KV | `valve-keyvalue` 1.1.0 または `keyvalues-parser` 0.2.4 | **低**。`include`/`patch` 展開は自前ロジック |
| VTF | `source-vtf` 0.7.0、`vformats` 0.1.0、`vtf` 0.4.1 | **低〜中**(ヘッダ解析は低、KTX2 変換は中) |
| VTF→KTX2 | `ktx2` 0.5.0 / `ktx2-rw` 0.2.4 / `ktx2_writer` 0.3.0、`basis-universal` 0.3.1(C++バインディング)、`intel_tex_2`/`image` | **中**。BC1/BC3 はネイティブ対応、HDR/7面キューブ/アニメのマッピングは自前 |
| BIK→WebM | Bink1 デコーダは `mercs2_bink` 0.1.2、`infinitier_bik_decoder` 0.1.0 等の純Rust候補があるが Portal 2 実データ未検証。実用は FFmpeg(`bink` demuxer + `binkvideo`/`binkaudio` デコーダ)をバッチETLで呼ぶのが安全。エンコードは `libvpx`系 / `rav1e`、音声 `opus`/`audiopus`、mux は `webm-muxer` 0.1.0/`ebml-webm` 0.2.1 | **中〜高**。Bink Audio DCT の純Rust移植と4トラック選択・字幕が主工数 |
| Squirrel | 変換不要。実行を外部化するなら `squirrel-sys` 0.2.1/`squirrel` 0.1.0(Squirrel 3 bindings; Portal 2 VScript の版は要確認) | **低〜中**(API バインディング次第) |
| scenes.image(VSIF) | 既成クレートは未確認。`vsif2vcd`/srctools を参考に自前パーサ | **中**。lifted エンジンが読むなら必須変換ではない |
| resource txt/dat | テキストは `encoding_rs`/`serde_json`、`.dat` は自前 | **低** |

**未確定事項**:
1. VPK 内部の全 VTF の ImageFormat 分布(VPK はディレクトリのみ解析、データ未展開)。VTEX enum 全種のうち実測は DXT1/DXT5/BGR888/BGRA8888/RGBA16161616F の5種のみ。
2. 4音声トラック BIK の各トラックの用途(言語か、VO/音楽/効果の分離か)と、ブラウザでどのトラックを既定にすべきか。
3. `mp_coop_community_hub.bsp` の lump 56 比率 56.84 の原因、`e1912.bsp` の `tlpd`/`hlpd` の中身。
4. `scenes.image`(VSIF v3)の全フィールド仕様と、エンジンが scenes.image と VPK .vcd のどちらを優先ロードするか。
5. Rust の `vbsp`/`mercs2_bink` 等が Portal 2 v21 / BIKi rev i の全機能(音声含む)を扱えるか(いずれも実データ未検証)。
6. `box.vtf` の `numFrames=15` を含むアニメーションテクスチャの意図(エンジン内用途)は未確認。
