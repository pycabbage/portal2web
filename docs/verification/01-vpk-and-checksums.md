# 検証レポート 0.1 / 0.8 — VPK v1 パーサ spike と checksums 照合

日時: 2026-12-27。対象は `vendor/` 配下の現物のみ(ベンダー配下は読み取り専用、変更なし)。検証スクリプトは `/tmp/opencode/{vpk_spike.py,vpk_validate.py,all_dirs.py,check_checksums.py}` に置いた Python 製の一時 spiker。

## 0. 結論サマリ

- **VPK パーサ spike (0.1)**: `vendor/Portal 2/portal2/pak01_dir.vpk` は **VPK v1**(12 バイトヘッダ、`tree_size=3,817,833`、ファイル全体 `3,817,845` バイト、ツリー終端後の余剰 0)として全件解析可能。**29,657 エントリすべて**を対象アーカイブから読み出して **CRC32 全件一致(0 失敗)**。プレロード込み合計 6,388,375,557 バイトを検証した。
- **ツリー構造の「非標準の疑い」は解消**: 標準的な `拡張子 → パス → ファイル名` の入れ子。パス文字列は (拡張子, パス) ごとに 1 回だけ出現し、配下の複数ファイルで共有される(通常の VPK v1 の圧縮表記)。**重複グループ 0、連続同一パス文字列の再出現 0**。空文字終端まで含め `tree_size` をちょうど消費する。ツリー順は単純辞書順ではない(子ディレクトリが親より先に並ぶ)ため、生の並び順に依存しない実装が必要。
- **他 *_dir.vpk (0.1 の一部)**: `vendor/` 配下の全 **14 個**の `*_dir.vpk`(base / dlc1 / dlc2 / update + depot 621 の同一コピー 4 個 + 言語パック 6 個)が **すべて v1 同形式**。全エントリ CRC 検証で失敗 0。
- **checksums 照合 (0.8)**: `vendor/checksums.txt` は 3,754 行、すべて `./Portal 2/...` の 64 hex SHA-256。実ファイルも 3,754 件で **欠損 0・余剰 0・不一致 0**(総計 12,826,050,452 バイトをハッシュ)。ただし checksums にサイズ列はなく、照合できるのは存在と SHA-256 のみ。

## 1. 検証方法(再現コマンド)

```text
python3 /tmp/opencode/vpk_spike.py "vendor/Portal 2/portal2/pak01_dir.vpk"
python3 /tmp/opencode/vpk_validate.py "vendor/Portal 2/portal2"
python3 /tmp/opencode/all_dirs.py
python3 /tmp/opencode/check_checksums.py
```

主要な生出力:

```text
# vpk_validate.py
dir vendor/Portal 2/portal2/pak01_dir.vpk entries 29657 tree_size 3817833
checked=29657 bytes=6388375557 preload_entries=3891 preload_bytes=2638027 bad_crc=0 bad_loc=0 missing=0 sec=1.92 MB/s=3328.8

# check_checksums.py
done files 3754 bytes 12826050452 GB 12.826 sec 7.29 MB/s 1760.0
missing 0 []
mismatch 0
```

```text
# vpk_spike.py(先頭出力)
file vendor/Portal 2/portal2/pak01_dir.vpk size 3817845 tree_size 3817833 entries 29657
# ヘッダ先頭 3I = (0x55aa1234, 1, 3817833)。all_dirs.py では 14 dir ファイルすべて
# ver=1, trailing=0, badcrc=0, badloc=0, missing=0 を確認
```

## 2. `vendor/Portal 2/portal2/pak01_dir.vpk` の実体

### 2.1 ヘッダ・全体構成

| 項目 | 実測値 |
|---|---:|
| ファイル先頭 4B | `0x55aa1234` (VPK signature) |
| version (u32 LE) | 1 |
| tree_size (u32 LE) | 3,817,833 |
| ヘッダ長 | 12 バイト(先頭 3 個の u32 のみ。v2 の 28 バイトヘッダや MD5/signature セクションはこの depot には存在しない) |
| `_dir.vpk` 全体サイズ | 3,817,845 (= 12 + tree_size、余剰 0) |
| エントリ数 | 29,657 |
| 拡張子種別数 | 11 |
| ツリー内 NUL 終端文字列数 | 30,813 (= 11 ext + 1,145 パス + 29,657 ファイル名) |
| 全エントリの論理サイズ合計(preload + archive) | 6,388,375,557 バイト |
| うちアーカイブ格納データ合計(`length` 合計) | 6,385,737,530 バイト |
| うち preload 合計 | 2,638,027 バイト |

`_dir.vpk` 自身はツリーのみで、データは入っていない。データ部は `pak01_000.vpk`〜`pak01_176.vpk` に外部格納されている。

### 2.2 ツリーのパス省略・重複挙動(§4.1 の確定)

実バイナリのツリーは次の入れ子(すべて NUL 終端 ASCII 文字列、すべての文字列が UTF-8/ASCII 妥当):

```text
while (ext = cstr()) != "":
  while (path = cstr()) != "":
    while (filename = cstr()) != "":
      18B entry header (crc u32, preload_len u16, archive u16, offset u32, length u32, 0xffff u16)
      preload[preload_len]
```

- 文字列順は **`ext → dir(path) → filename`**。先頭は `vcd / scenes/npc/announcer / a4_recapture01`。
- パス文字列は **同一 (ext, dir) グループ内の全ファイルで 1 回だけ格納**され、ファイル名ごとに再出現しない。ファイルごとにフルパスを書く形式ではないため、一見「省略」に見えるが VPK v1 の標準構造。
- グループの重複なし: `(ext, dir)` は 1,145 グループ、`(ext, dir, filename)` の重複 0。同一パスが複数拡張子に跨るのは 355 パス(最大 5 拡張子)、ext を無視したユニーク dir は 537。
- 連続する同一パス文字列の再出現は 0。空の dir / filename、`..`・`.` セグメント、先頭 `/`、バックスラッシュ、制御文字は 0。ディレクトリ大小文字を無視したフルパス衝突も 0。
- **ファイル名にドットを含むものが 2,034 件**(vtx 2,033、vtf 1)。例: `models/br_camera/br_player_view_end.dx90` + `vtx`。したがって正しい論理パスは `dir + "/" + filename + "." + ext` であり、filename 内のドットを拡張子区切りにしない。
- ツリーの並びは単純ソートではない。例: vcd で `scenes/npc/glados/coop` が `scenes/npc/glados` より先、`scenes/templates` が `scenes` より先に出る。また 1,145 グループ中 407 グループはファイル名も辞書順でない。順序に依存せずマップ化する。

### 2.3 拡張子別カタログ(全 29,657 件、サイズは論理サイズ=preload+archive)

| ext | 件数 | 論理合計 (bytes) | archive 合計 | preload 合計 | preload のみ | preload+archive | 構成比 |
|---|---:|---:|---:|---:|---:|---:|---:|
| wav | 8,306 | 3,460,344,679 | 3,460,344,679 | 0 | 0 | 0 | 54.17% |
| vtf | 3,456 | 1,753,148,005 | 1,753,148,005 | 0 | 0 | 0 | 27.44% |
| vvd | 2,033 | 531,244,656 | 531,244,656 | 0 | 0 | 0 | 8.32% |
| ani | 68 | 274,513,836 | 274,513,836 | 0 | 0 | 0 | 4.30% |
| vtx | 4,066 | 266,953,662 | 266,953,662 | 0 | 0 | 0 | 4.18% |
| mdl | 2,041 | 89,257,224 | 89,257,224 | 0 | 0 | 0 | 1.40% |
| vcd | 4,662 | 4,509,593 | 4,509,593 | 0 | 0 | 0 | 0.07% |
| phy | 1,056 | 3,583,016 | 3,583,016 | 0 | 0 | 0 | 0.06% |
| pcf | 78 | 2,072,062 | 2,072,062 | 0 | 0 | 0 | 0.03% |
| res | 460 | 2,071,465 | 100,893 | 1,970,572 | 450 | 10 | 0.03% |
| vmt | 3,431 | 677,359 | 9,904 | 667,455 | 3,400 | 31 | 0.01% |
| **合計** | **29,657** | **6,388,375,557** | **6,385,737,530** | **2,638,027** | **3,850** | **41** | 100% |

最大ファイルは `sound/music/sp_a2_pit_flings.wav`(31,263,624 バイト、archive=18、offset=128,663,166)。

### 2.4 エントリ配置と CRC32 機械検証

- エントリヘッダ 18 バイト: `<IHHIIH` = `crc32 u32, preload_len u16, archive_index u16, offset u32, length u32, terminator u16(必ず 0xffff)`。全 29,657 件で terminator 一致。
- **archive_index は 0〜176 で、`pak01_%03d.vpk` に直接対応**。`archive_index=0` は特別な「dir 内データ」ではなく通常の `pak01_000.vpk`(838 件のデータエントリを実際に読み出し CRC 一致)。`0x7fff`(dir 内データ用の慣例値)は 14 ファイルすべてで 0 件。
- `length>0` の 25,807 件はすべて対象 `pak01_NNN.vpk` の `[offset, offset+length)` から読め、範囲外・短読み・アーカイブ欠損は 0。
- **preload の確認**:
  - preload なし+archive データ: 25,766 件
  - preload のみ(`length==0`): 3,850 件。全件で `CRC32(preload)` がヘッダ CRC と一致。
  - preload+archive データ: 41 件。**`CRC32(preload || archive_data)` が 41/41 一致、archive_data 単体では 0/41 一致**。例: `res / resource/ui/econ / storepage_new`(preload 20,000 + archive 38,731 = 58,731、CRC 3,909,489,800)は preload 連結時のみ一致。preload は単なる重複コピーではなくファイル先頭部であり、必ず `preload + archive[offset..offset+length]` を連結して扱う。
  - **注意**: `length==0` の preload-only 3,850 件のうち、3,843 件は `offset!=0`、3,489 件は `archive_index!=0` の「残存値」を持つ。しかし `length==0` なので archive を読んではならない(preload のみで CRC 一致済み)。同梱の全 14 dir ファイルでも同じ傾向(dlc1: 55 件中 52 件 offset 非 0、dlc2: 161 件中 157 件、update: 15 件中 14 件)。
- 全件検証コマンド結果: **checked=29,657 / bad_crc=0 / bad_loc=0 / missing=0**(プレロード込み累計 6,388,375,557 バイト)。

### 2.5 アーカイブ側の副次観測(展開の正しさには影響なし)

- `vendor/Portal 2/portal2/` にあるデータアーカイブは 177 本(`pak01_000`〜`pak01_176`)、合計 6,520,369,115 バイト。うち `length>0` エントリが参照するのは 63 インデックス、preload-only の残存値も含めた参照は 71。
- `length>0` のどのエントリからも参照されないファイルが 114 本、どのエントリからも参照されないファイルが 106 本(18,871,264 バイト)ある。106 本中 **89 本は同一内容の 81,472 バイト VTF**(sha256 同一)。Depot 上の重複/旧版残骸と推測されるが、由来は**未確定**。
- 参照されるアーカイブの一部には末尾に 76,520 バイト等の未使用領域がある(例: `pak01_027.vpk` は最大エントリ終端 203,251,405 に対しファイルサイズ 203,327,925)。抽出はファイルサイズではなくエントリの offset/length を基準にすべき。
- 同 `portal2` の `pak01_dir.vpk` sha256 = `eea1be1a4efe67ff9ac3f1543195dcc1a9ac92f799b2bf1ab629616f111c3d24`。

## 3. 他の *_dir.vpk の同形式確認(全 14 ファイル)

`vendor/` 配下を `os.walk` で列挙した `*_dir.vpk` は 14 個(注: 依頼文の `portal2/portal2_dlc2` は実在せず、正しくは `vendor/Portal 2/portal2_dlc2/`)。**全 14 個が同形式の v1**で、`trailing=0`(サイズ = 12 + tree_size)、terminator 異常 0、CRC 不一致 0、範囲外/欠損 0、`0x7fff` 0、全文字列 ASCII。`depot/621` の 4 dir ファイルは `vendor/Portal 2` 側と sha256 が完全一致(同一コピー)。

| パス | entries | 拡張子数 | 論理合計 bytes | preload 件数 / bytes | CRC 失敗 |
|---|---:|---:|---:|---:|---:|
| `Portal 2/portal2/pak01_dir.vpk` | 29,657 | 11 | 6,388,375,557 | 3,891 / 2,638,027 | 0 |
| `Portal 2/portal2_dlc1/pak01_dir.vpk` | 449 | 9 | 78,920,166 | 61 / 67,806 | 0 |
| `Portal 2/portal2_dlc2/pak01_dir.vpk` | 1,206 | 10 | 498,664,282 | 161 / 122,627 | 0 |
| `Portal 2/update/pak01_dir.vpk` | 18 | 1 (res) | 235,487 | 18 / 157,529 | 0 |
| `depots/621/27196539/` の上記 4 ファイル | 同一 | 同一 | 同一 | 同一 | 0 |
| `depots/625/27196539/portal2_dlc1_french/pak01_dir.vpk` | 147 | 1 (wav) | 65,606,828 | 0 / 0 | 0 |
| `depots/625/27196539/portal2_french/pak01_dir.vpk` | 2,713 | 1 (wav) | 169,032,837 | 0 / 0 | 0 |
| `depots/626/27196539/portal2_dlc1_german/pak01_dir.vpk` | 147 | 1 (wav) | 65,605,270 | 0 / 0 | 0 |
| `depots/626/27196539/portal2_german/pak01_dir.vpk` | 2,702 | 1 (wav) | 166,098,761 | 0 / 0 | 0 |
| `depots/627/27196539/portal2_dlc1_spanish/pak01_dir.vpk` | 147 | 1 (wav) | 65,484,138 | 0 / 0 | 0 |
| `depots/627/27196539/portal2_spanish/pak01_dir.vpk` | 2,713 | 1 (wav) | 171,926,667 | 0 / 0 | 0 |

- dlc1 / dlc2 / update もツリー構造・preload 連結規則・archive 0 = `pak01_000.vpk` の対応は base と同一。
- 言語パックは wav のみだが同形式(tree_size あり、archive 参照あり、CRC 全一致)。
- VPK v2 や dir 内データ(`0x7fff`)を使う実例は今回の 14 ファイルには存在しない(未検証領域)。

## 4. `vendor/checksums.txt` 照合(0.8)

- 形式: 1 行 = `<64 hex SHA-256>  ./Portal 2/<相対パス>`(LF、CRLF なし)。全 3,754 行がこの形式、パス重複 0、すべて `./Portal 2/` 配下。**サイズ列は無い**ため、サイズは照合ではなく実測のみ。
- 実ファイルとの 1:1 対応: `vendor/Portal 2` 配下の実ファイル 3,754 件 = 記載 3,754 件。**記載漏れ 0、余剰ファイル 0、不在 0**。
- SHA-256 照合: **3,754 件すべて一致(不一致 0)**。合計 12,826,050,452 バイトを `hashlib.sha256` で読み切って照合(所要 7.29 秒、約 1,760 MB/s)。
- `vendor/checksums.txt` 自身の sha256 = `a4cd03c9f3f36c29c8d77030b155db7347983bebba175dee0fff5df0f8c1babc`。
- 範囲外: `vendor/depots/621` 等の追加デポは checksums.txt の対象外(別途の照合は未実施)。`vendor/checksums.txt` には VPK ファイル 361 本も含まれ、その内容もすべて一致している。

## 5. Rust 抽出ツール設計(最終実装前提)と仕様上の注意点

### 5.1 推奨構成

- 配置: `tools/vpk/` の独立 Rust crate(バイナリ `vpk` + ライブラリ)。Python スクリプトは検証用のみ。将来の `lifter/` とは分離し、ワークフローから CLI として呼ぶ。
- 最小クレート候補:
  - CLI: `clap`(derive)
  - エラー: `thiserror`(ライブラリ) / `anyhow`(CLI)
  - バイト列: std の `u32::from_le_bytes` 等で十分(`byteorder` 不要)。境界チェックを明示。
  - ランダムリード/大容量アーカイブ: `memmap2`(読み取り専用 mmap)または `std::fs::File` + `read_exact_at` 系。dir ファイルは最大 3.8MiB なので `read_to_end` でも可。
  - CRC32: `crc32fast`(zlib/ISO-HDLC 互換。本 spike の `zlib.crc32` と同一多項式か単体テストで確認必須)
  - SHA-256: `sha2`(checksums 照合および R2 配信用 manifest 用)
  - 並列化: `rayon`(エントリ単位の CRC 検証・書き出し。任意)
  - カタログ/ manifest: `serde` + `serde_json`
  - 安全な書き出し: `tempfile`(一時ファイルへ書いて CRC 検証後に rename)
  - テスト: `assert_cmd`/`predicates`(任意)、`proptest`(任意)
- モジュール分割案:
  - `format.rs`: 12B ヘッダとツリーの厳密パーサ(純粋関数、I/O なし)。`checked_add`、NUL 終端探索の上限、`tree_size` 境界チェック、terminator `0xffff` 検証、残りバイト数の報告。
  - `archive.rs`: `archive_index → pak01_{:03}.vpk` の解決、事前の存在・サイズ確認、`offset+length` の境界チェック、preload 連結。
  - `verify.rs`: 全エントリ CRC32 検証(および必要なら manifest SHA-256 検証)。
  - `extract.rs`: 論理パスの安全化・衝突検出・一時ファイル経由の原子的書き出し。
  - `catalog.rs`: 拡張子別集計・エントリ一覧 JSON 出力(決定的なソート、source sha256 記録)。
  - `main.rs`: サブコマンド `list` / `catalog` / `verify` / `extract`; 失敗時は非ゼロ終了。
- 内部データモデル案: `VpkEntry { ext, dir, name, crc32: u32, preload: Box<[u8]>, archive_index: u16, offset: u32, length: u32 }`。`EntrySource` を `PreloadOnly` / `Archive` / `PreloadPlusArchive` に明示し、`length==0` 時に archive を開かないことを型で強制する。論理パスは `dir + "/" + name + "." + ext`(dir が空なら root 扱い)で生成し、`..`・先頭 `/`・バックスラッシュ・NUL を拒否。書き出し時に大文字小文字衝突・既存ファイル上書きをチェックする。
- フロー: `parse_dir` → `verify`(全件 CRC) → `catalog`(JSON: スキーマ版、dir ファイルの sha256、entry 数、ext 別件数/バイト数、各 entry の path/crc/preload_len/archive/offset/length)→ `extract`(staging へ原子的書き出し、書き出し前に CRC 再確認、manifest に SHA-256 を記録して R2 配信用 `assets/<hash>` と紐付け)。

### 5.2 実測から判明した仕様上の注意点

1. **バージョン/ヘッダ**: 対象 14 ファイルはすべて v1 の 12 バイトヘッダ。v2 の 28 バイトヘッダ/セクションは未出現。パーサは version を検査し、未知版を黙って v1 解釈しない。`tree_size` を超える読み取りを禁止する。
2. **archive_index の意味**: 0 は通常の `pak01_000.vpk`。`0x7fff` はこれらのデータに存在しないが、将来互換のため「dir ファイル内データ」として明示的に扱う分岐を用意し、実データでは未通過であることをテストで明記する。
3. **preload は必ず先頭に連結**: `preload_len>0` の 41 件は `preload + archive_data` で CRC 一致し、アーカイブデータ単体では一致しない。`length==0` でも `preload_len>0` なら空ファイルではない(3,850 件)。逆に preload-only の `archive/offset` は残存値なので参照しない。
4. **パス表現**: グループ化された `ext → dir → filename` であり、フルパスをファイルごとに保存していない。ファイル名内のドット(`.dx90` 等)を保ち、`ext` を最後に付加する。ツリー順はソートされていないため、検索はハッシュマップ/双方向マップで行う。
5. **アーカイブの余剰・未参照**: アーカイブファイルには未参照ファイルや末尾の未使用領域があるため、アーカイブファイル全体のサイズやハッシュをエントリ境界の根拠にしない。列挙は必ず dir ツリーから行う。
6. **CRC32 は一意キーではない**: 同一 CRC32 を持つエントリが複数存在する(2,579 種の CRC 値が複数エントリに出現、最大 64 エントリ)。重複排除・R2 キーは CRC ではなく SHA-256 等で行う。
7. **未確定事項**: (a) 未参照アーカイブ 106 本(特に同一 81,472B の 89 本)の生成由来、(b) dir 内データ(`0x7fff`)や VPK v2 の実データでの挙動、(c) base/dlc/update 間で同名論理パスがある場合の優先順位(今回の範囲では未検証)。(a) は展開結果に影響しない。
