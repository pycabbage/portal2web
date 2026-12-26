# 検証項目 08 — vendor/demo/steam_api.dll / steam_api64.dll の素性と既存 Steam ライブラリ比較

- 実施日: 2026-12-27
- 対象: `vendor/demo/steam_api.dll` (9,175,464 B), `vendor/demo/steam_api64.dll` (11,411,880 B)
- 比較対象: `vendor/Portal 2/bin/steam_api.dll` (263,080 B), `vendor/depots/661/27196539/bin/linux32/libsteam_api.so` (420,954 B), 同 `libsteam_api_linux.so` (595,711 B)
- 前提: `vendor/` は読み取り専用。解析は `python3` (pefile 2024.8.26), `objdump`, `readelf`, `nm`, `strings`, `openssl` による静的解析。一時ファイルは `/tmp/opencode` のみ。外部照合のため GitHub の該当リリースを `/tmp/opencode/gbe` に取得した(ベンダー配下へは未追加)。
- 関連: `docs/verification/06-middleware-and-platform-libs.md` §1.2 / §2.1 / §7、`docs/03-decision-records.md` DR-001 (Linux ELF 661 母体)。

## 0. 結論サマリ

| 項目 | vendor/demo 32-bit | vendor/demo 64-bit |
|---|---|---|
| 実体 | **Goldberg Steam Emulator 系フォーク `Detanup01/gbe_fork` の release-2026_05_19 regular x86 ビルド** | 同 regular x64 ビルド |
| 確度 | **非常に高い(実質確定)**。GitHub 配布物と SHA-256 が完全一致 | 同左 |
| 形式 | PE32 DLL (i386), 6 sections | PE32+ DLL (x86-64), 7 sections |
| サイズ | 9,175,464 B | 11,411,880 B |
| SHA-256 | `40a46cabc871696cc052ccbb018235a6f7900699745ecdae64f7a6ab30339b41` | `42b8d7211866d060f342e382168f7a7bf660c9e8a294bc5028b15372a3161431` |
| PE TimeDateStamp | 2026-05-19 15:32:30 UTC | 2026-05-19 15:29:50 UTC |
| 署名 | 自己署名証明書 `C=UK, O=GSE, OU=GSE, CN=GSE` (PKCS#7, 2,472 B) | 同左(別発行・別 fingerprint) |
| バージョンリソース | CompanyName `GSE` / ProductName `GSE Client API` / FileVersion `08.33.09.23` / Source Control ID `8330923` | 同左 (InternalName が win64) |
| エクスポート | **1,265** (うち `SteamAPI_ISteam*` フラット API 1,023、トップレベル `SteamAPI_*` 182、その他 60) | 32-bit と**同一の 1,265 シンボル集合** |
| インポート | 13 DLL / 261 関数 | 13 DLL / 266 関数 |
| PDB | なし (CodeView なし、`.pdb` 文字列なし、Debug type 13 のみ) | 同左 |

**判定**: ユーザ説明の「別経路から入手したサードパーティー実装」は、**Valve 公式 Steamworks SDK の再配布物ではなく、Goldberg Steam Emulator のフォーク `gbe_fork` のエミュレータ DLL**(2026-05-19 リリース)である。Valve 公式の `steam_api.dll` とは別物で、Steam クライアントを必要とせず単体で Steam API をローカル実装する。エクスポート集合は Valve 公式 2021 年版 (1,059) の**厳密な上位集合**で、新しい Steamworks API (SDK v1.60 以降の `ISteamTimeline` など) を 206 シンボル追加している。

---

## 1. PE 情報の実測

### 1.1 ヘッダ・セクション

証拠コマンド: `file vendor/demo/steam_api*.dll`, `python3` + `pefile` (セクション一覧・エントロピー・リソース・署名ディレクトリ抽出), `objdump -p`。

| 項目 | `vendor/demo/steam_api.dll` | `vendor/demo/steam_api64.dll` |
|---|---|---|
| Machine | 0x14c (i386) | 0x8664 (x86-64) |
| Characteristics | 0x2102 (DLL, 32bit, EXECUTABLE_IMAGE) | 0x2022 (DLL, LARGE_ADDRESS_AWARE, EXECUTABLE_IMAGE) |
| Linker | MSVC 14.50 | MSVC 14.50 |
| EntryPoint | 0x5e765b | 0x766cec |
| ImageBase | 0x10000000 | 0x180000000 |
| CheckSum | 0x8c7091 | 0xaebba9 |
| DllCharacteristics | 0x0140 (DYNAMIC_BASE, NX_COMPAT) | 0x0160 (HIGH_ENTROPY_VA, DYNAMIC_BASE, NX_COMPAT) |
| TLS / LoadConfig | あり (TLS callbacks 0x1065ad28 ほか、GuardFlags 0x100) | あり (TLS callbacks 0x1807deaa0 ほか、GuardFlags 0x100) |
| Debug Directory | type 13 (POGO) のみ 1,020 B | type 13 (POGO) のみ 1,088 B |
| Security Directory | file offset 0x8bf800, 2,472 B | file offset 0xae1800, 2,472 B |

セクション (エントロピーは `section.get_entropy()`):

| セクション | 32-bit VA / Raw / サイズ / エントロピー | 64-bit VA / Raw / サイズ / エントロピー |
|---|---|---|
| `.text` | 0x1000 / 0x400 / 0x658600 / 6.381 | 0x1000 / 0x400 / 0x7dbc00 / 5.920 |
| `.rdata` | 0x65a000 / 0x658a00 / 0x1be000 / 5.392 | 0x7dd000 / 0x7dc000 / 0x216800 / 5.344 |
| `.data` | 0x818000 / 0x816a00 / 0x71400 / 5.373 | 0x9f4000 / 0x9f2800 / 0x7f800 / 5.071 |
| `.pdata` | — | 0xa82000 / 0xa72000 / 0x61c00 / 6.394 |
| `.fptable` | 0x896000 / 0x887e00 / 0x200 / 0.0 (全ゼロ) | 0xae4000 / 0xad3c00 / 0x200 / 0.0 (全ゼロ) |
| `.rsrc` | 0x897000 / 0x888000 / 0xa00 / 3.554 | 0xae5000 / 0xad3e00 / 0xa00 / 3.558 |
| `.reloc` | 0x898000 / 0x888a00 / 0x36e00 / 6.611 | 0xae6000 / 0xad4800 / 0xd000 / 5.461 |

- パッキング痕跡なし。標準的 MSVC ビルド。
- `.fptable` は 512 B 全ゼロの新しめの MSVC リンカ生成セクション(機能上は未使用)。
- 32-bit は C++ 例外/SEH + TLS あり、64-bit は `.pdata` あり。

### 1.2 署名

証拠: Security Directory をファイルオフセットから抽出し、`openssl pkcs7 -inform DER -in ... -print_certs -noout` および `openssl x509 -subject -issuer -dates -fingerprint -sha256` で確認(`/tmp/opencode/demo32_sig.p7`, `demo64_sig.p7`, `valve32_sig.p7`)。

- demo 32/64 とも `WIN_CERTIFICATE`: wRevision 0x0200, wCertificateType 2 (PKCS_SIGNED_DATA), 長さ 2,472 B。
- 署名者証明書: `subject=CN=GSE, OU=GSE, O=GSE, C=UK`, **issuer 同一(自己署名)**。
  - 32-bit: notBefore 2026-05-19 15:32:30 GMT (= PE TimeDateStamp と秒まで一致), notAfter 2041-07-04 15:32:30 GMT, SHA-256 fingerprint `AD:94:A2:67:...:74:AA`。
  - 64-bit: notBefore 2026-05-19 15:29:51 GMT (= PE TimeDateStamp +1 秒), notAfter 2041-07-04 15:29:51 GMT, SHA-256 fingerprint `40:2B:EA:48:...:A7:A8`。
- 公的 CA チェーンなし(自己署名)。ファイル毎に別証明書を生成して署名している形跡。gbe_fork の CREDITS に `third-party/build/win/cert/openssl` と `signtool` が列挙されており、プロジェクトのビルド工程で自己署名していることと整合する(ただし署名スクリプト本文は未確認 → §5)。
- **Authenticode ダイジェストの暗号検証**は `osslsigncode` 未導入のため未実施。ここでは証明書・署名ブロックの存在と subject/issuer を確認した。

### 1.3 バージョンリソース

証拠: `pefile` の `FileInfo` 走査、および GitHub `Detanup01/gbe_fork` の `resources/win/api/32/resources.rc` / `64/resources.rc`(release-2026_05_19 タグ)との文字列一致。

| キー | 値 (32-bit / 64-bit 共通、InternalName のみ差) |
|---|---|
| CompanyName | `GSE` |
| ProductName | `GSE Client API` |
| FileDescription | `GSE Client API` |
| InternalName | `GSE Client API (win32)` / `GSE Client API (win64)` |
| FileVersion | `08.33.09.23` |
| ProductVersion | `01.00.00.01` |
| LegalCopyright | `Copyright (C) 2007` |
| Source Control ID | `8330923` |
| OriginalFilename | `steam_api.dll` |

マニフェストは `asInvoker` の最小構成。バージョンリソースは `gbe_fork` の `resources.rc` と完全一致(例: `https://github.com/Detanup01/gbe_fork/blob/release-2026_05_19/resources/win/api/32/resources.rc`)。

### 1.4 デバッグ情報・PDB パス

- demo 32/64: Debug Directory は type 13 (POGO) のみ。CodeView(RSDS)なし。`strings -a vendor/demo/steam_api.dll | rg -i '\.pdb|RSDS'` も 0 件。**ビルドパスや PDB パスは残っていない**。
- 比較: `vendor/Portal 2/bin/steam_api.dll` は type 2 の CodeView を持ち、`c:\buildslave\steam_rel_client_win32\build\src\steam_api\Release\steam_api.pdb` を保持。
- `libsteam_api.so` は `.gnu_debuglink` に `libsteam_api.so.dbg`(実体は未同梱)、`.note.gnu.build-id` は `0d18f257d51538a7b34c594a31e042b04001fb1c`。

### 1.5 エクスポート構成 (API 面)

証拠: `pefile.PE(...).DIRECTORY_ENTRY_EXPORT`、`objdump -p vendor/demo/steam_api.dll`、`nm -D --defined-only` (ELF 側)。

- **1,265 エクスポート**(ordinal 1..1265、base 1)。32-bit と 64-bit は**名前集合が完全一致**。
- 内訳:
  - フラット C API `SteamAPI_ISteam<Interface>_<Method>`: **1,023** 関数 (39 インターフェースクラス)
  - トップレベル `SteamAPI_*`: **182** 関数(例: `SteamAPI_Init`, `SteamAPI_InitFlat`, `SteamAPI_InitSafe`, `SteamAPI_Shutdown`, `SteamAPI_RunCallbacks`, `SteamAPI_RestartApp`, `SteamAPI_RestartAppIfNecessary`, `SteamAPI_RegisterCallback/CallResult`, `SteamAPI_SteamUser_v023`, `SteamAPI_SteamUGC_v021`, `SteamAPI_SteamTimeline_v004`, `SteamAPI_SteamNetworkingSockets_SteamAPI_v012`, `SteamAPI_SteamNetworkingIPAddr_*` など)
  - その他 **60** シンボル: 旧式トップレベル API 群(`SteamClient`, `SteamApps`, `SteamFriends`, `SteamGameServer_Init`, `SteamInternal_*`、`g_pSteamClientGameServer`)、VR 5 関数(`VR_Init`/`VR_Shutdown`/`VR_IsHmdPresent`/`VR_GetGenericInterface`/`VR_GetStringForHmdError`)、など。
- 主要インターフェース(メソッド数): `ISteamClient` 37, `ISteamUser` 33, `ISteamFriends` 80, `ISteamUserStats` 55, `ISteamUGC` 102, `ISteamNetworkingSockets` 48, `ISteamInventory` 42, `ISteamMatchmaking` 38, `ISteamUtils` 39, `ISteamRemoteStorage` 59, `ISteamGameServer` 45 ほか。`ISteamTimeline`(21), `ISteamTV`(7), `ISteamNetworkingConnectionCustomSignaling`, `ISteamNetworkingCustomSignalingRecvContext` が公式 2021 年版には無い新規インターフェース。
- 文字列・RTTI: `.?AVISteamClient001@@` 〜 `.?AVISteamClient023@@` などインターフェース各バージョンの RTTI があり、複数バージョンの vtable 実装を持つ。`SteamClient001`〜`SteamClient023` の文字列も存在。
- 主要トップレベル: `SteamAPI_GetHSteamPipe`, `SteamAPI_GetHSteamUser`, `SteamAPI_GetSteamInstallPath`, `SteamAPI_Init`, `SteamAPI_InitSafe`, `SteamAPI_InitAnonymousUser`, `SteamAPI_IsSteamRunning`, `SteamAPI_RestartAppIfNecessary`, `SteamAPI_RunCallbacks`, `SteamAPI_Shutdown`, `SteamAPI_RegisterCallback`, `SteamAPI_RegisterCallResult`, `SteamAPI_UnregisterCallback`, `SteamAPI_UnregisterCallResult`, `SteamAPI_SetMiniDumpComment`, `SteamAPI_SetTryCatchCallbacks`, `SteamAPI_UseBreakpadCrashHandler`, `SteamAPI_WriteMiniDump`, `SteamInternal_ContextInit`, `SteamInternal_CreateInterface`, `SteamInternal_FindOrCreateUserInterface`, `SteamInternal_FindOrCreateGameServerInterface`, `SteamInternal_GameServer_Init`, `SteamGameServer_*` など。

### 1.6 インポート DLL 一覧と規模

証拠: `objdump -p vendor/demo/steam_api.dll | rg 'DLL Name:'`、`pefile` の `DIRECTORY_ENTRY_IMPORT`。

| DLL | 32-bit 関数数 | 主な用途 |
|---|---:|---|
| `KERNEL32.dll` | 158 | ファイル/スレッド/ヒープ/ローダ/同期/レジストリ補助 |
| `WS2_32.dll` | 38 | ソケット、select、getaddrinfo 等(ローカルネット/サーバブラウザ実装) |
| `WINMM.dll` | 28 | waveOut/waveIn、timeGetTime(音声再生/タイマ) |
| `dbghelp.dll` | 8 | スタックウォーク/シンボル(クラッシュ処理) |
| `ole32.dll` | 8 | COM 初期化 |
| `SETUPAPI.dll` | 7 | デバイス列挙(XInput/コントローラ) |
| `ADVAPI32.dll` | 4 | レジストリ読み取り |
| `IPHLPAPI.DLL` | 2 | GetAdaptersAddresses, if_nametoindex |
| `USER32.dll` | 2 | GetDesktopWindow, MessageBoxA |
| `SHELL32.dll` | 2 | SHGetKnownFolderPath 等 |
| `XINPUT1_4.dll` | 2 | ordinal 2/3 (XInputGetState等) |
| `bcrypt.dll` | 1 | BCryptGenRandom |
| `ntdll.dll` | 1 (64-bit は 6) | RtlUnwind (64-bit は RtlCaptureContext 等) |
| **合計** | **261** (64-bit 266) | 13 DLL |

- CRT は静的リンク(`msvcr*.dll` / `vcruntime*.dll` を import しない)。C++ 標準ライブラリ、protobuf、libcurl、mbedTLS 等も静的取り込みと推定(`strings` に `google::protobuf`, `libcurl` の文面、`CSimpleIniTempl`, `mbedtls` 系)。
- `steamclient.dll` / `steamclient.so` への依存文字列はなし。文字列からは `LoadLibraryA/ExW` 等は import するが、通常の steam_api のような外部 Steam クライアント必須ではない。
- **Steam クライアント不要のローカル実装**であることを裏付ける文字列(抜粋):
  - `steam_settings`, `steam_appid.txt`, `EMU_MISSING_INTERFACE.txt`
  - `configs.main.ini`, `configs.user.ini`, `configs.app.ini`, `configs.overlay.ini`
  - `achievements.json`, `stats.json`, `leaderboards.txt`, `items.json`, `default_items.json`, `installed_app_ids.txt`, `purchased_keys.txt`, `subscribed_groups.txt`, `supported_languages.txt`, `branches.json`, `depots.txt`, `mods.json`, `gc.json`, `playtime.txt`, `favorites.txt`, `serverbrowser.txt`, `auto_accept_invite.txt`, `custom_broadcasts.txt`, `steam_interfaces.txt`
  - `GSE Saves`, `GseAppPath`, `GseSavePath`, `HEMU`, `local_save_path`, `disable_warning_local_save`
  - `NET - Could not listen on the socket` など LAN ソケット実装のログ

---

## 2. 由来・素性の特定と確度

### 2.1 同定結果

**Goldberg Steam Emulator のフォーク `Detanup01/gbe_fork`、リリース `release-2026_05_19` の `emu-win-release.7z` 内 `release/regular/x86/steam_api.dll` および `release/regular/x64/steam_api64.dll` とビット一致。**

検証手順(実行済み):

```bash
mkdir -p /tmp/opencode/gbe && cd /tmp/opencode/gbe
curl -sL -o r0519.7z 'https://github.com/Detanup01/gbe_fork/releases/download/release-2026_05_19/emu-win-release.7z'
7z x -y -o/tmp/opencode/gbe/r0519 r0519.7z
sha256sum vendor/demo/steam_api.dll \
  /tmp/opencode/gbe/r0519/release/regular/x86/steam_api.dll
sha256sum vendor/demo/steam_api64.dll \
  /tmp/opencode/gbe/r0519/release/regular/x64/steam_api64.dll
```

結果:

| ファイル | vendor/demo | gbe_fork release-2026_05_19 regular | 判定 |
|---|---|---|---|
| steam_api.dll | `40a46cabc871...30339b41` | `40a46cabc871...30339b41` | 完全一致 |
| steam_api64.dll | `42b8d7211866...3161431` | `42b8d7211866...3161431` | 完全一致 |

補強根拠:

1. バージョンリソース `GSE Client API` / `08.33.09.23` / `Source Control ID 8330923` が `gbe_fork` の `resources/win/api/{32,64}/resources.rc` と一致。
2. 文字列中の設定群(`steam_settings`, `configs.*.ini`, `achievements.json`, `EMU_MISSING_INTERFACE.txt`, `GSE Saves` など)が `gbe_fork` の `README.release.md` の設定・保存先仕様と一致。
3. 自己署名証明書 `CN=GSE, O=GSE, C=UK` がプロジェクトの GSE ブランドと一致。notBefore が PE TimeDateStamp と同じ秒。
4. GitHub リリース公開時刻(2026-05-19 15:20:48Z)の直後を PE TimeDateStamp(15:29:50 / 15:32:30)が指しており、ビルド/署名時刻と整合。
5. 上流は `Mr_Goldberg/goldberg_emulator` (GitLab) のフォーク。`gbe_fork` リポジトリ説明は `Fork of https://gitlab.com/Mr_Goldberg/goldberg_emulator`、ライセンスは LGPL-3.0(GitHub API / `LICENSE` で確認)。
6. 公式 Valve の `steam_api.dll` ではない根拠: CompanyName が `GSE`、自己署名、サイズ 9〜11 MB(公式は 263 KB)、Import が 13 DLL/261 関数(公式は 3 DLL/88 関数)、`steamclient` を外部ロードせず `steam_settings` 等で動作する設計。

**確度: 非常に高い(実質確定)** — SHA-256 が公式配布アーカイブ内のファイルと完全一致しており、同一バイト列であることは事実。ただし「ユーザがどの経路で入手したか」は不明(§5)。

### 2.2 公式 Steamworks SDK との関係

- Valve 公式 `vendor/Portal 2/bin/steam_api.dll` は Valve Corp. の DigiCert 署名付き、CompanyName `Valve Corporation`、FileVersion `06.87.05.49`、Source Control ID `6870549`、PE TimeDateStamp 2021-11-02 20:49:41 UTC、PDB は `c:\buildslave\steam_rel_client_win32\...\steam_api.pdb`。署名チェーンは leaf `Valve Corp.` → `DigiCert Trusted G4 Code Signing RSA4096 SHA384 2021 CA1` → DigiCert Root、DigiCert Timestamp 2021 のタイムスタンプ証明書を含む(証明書チェーンは埋め込み確認、暗号検証は未実施)。
- `gbe_fork` は Steamworks SDK のヘッダ/インターフェース定義を参照して API を再実装しており、CREDITS に `sdk` として `https://partner.steamgames.com/doc/sdk` を記載。実装本体は Valve のバイナリの再配布ではなく、独自実装(プロトコルバッファ、SimpleIni、curl、mbedTLS 等を静的リンクした 9〜11 MB のモノリシック DLL)。

---

## 3. 既存の Steam ライブラリとの比較

証拠: `nm -D --defined-only`、`pefile` Export 表、`readelf -d/-p/-n/-s`、`objdump -p`、`strings -a`。既存 3 本の概要は `docs/verification/06-middleware-and-platform-libs.md` §1.2 と一致(再計測値も同じ)。

### 3.1 基本情報

| ファイル | 形式 / サイズ | SHA-256 | SONAME / 署名 | 生成元・バージョン |
|---|---|---|---|---|
| `vendor/demo/steam_api.dll` | PE32 i386 / 9,175,464 B | `40a46cab...` | 自己署名 GSE | gbe_fork release-2026_05_19 regular; API 1,265 |
| `vendor/demo/steam_api64.dll` | PE32+ x86-64 / 11,411,880 B | `42b8d721...` | 自己署名 GSE | 同左 x64; API 1,265 (32-bit と同名集合) |
| `vendor/Portal 2/bin/steam_api.dll` | PE32 i386 / 263,080 B | `25a19753...` | Valve Corp. (DigiCert) | Valve official, 2021-11-02, FileVersion 06.87.05.49; API 1,059 |
| `vendor/depots/661/.../libsteam_api.so` | ELF32 i386 DYN / 420,954 B | `43fc556d...` | SONAME `libsteam_api.so`; `.valvesig` あり | Valve official, SteamRT GCC 4.8.4/4.6.3, gold 1.15; Steam API 名 1,059 (Win 版と完全一致) + ツールチェーン/ラッパ 90 |
| `vendor/depots/661/.../libsteam_api_linux.so` | ELF32 i386 DYN / 595,711 B | `ed620ace...` | SONAME なし; debug_info 付き | Valve 旧世代 (GCC 4.2.2 等、`SteamClient007`、`steamclient_linux.so`); Steam 系 export 45、全 dynsym 536 |

### 3.2 エクスポート API 差

実測(名前集合の差分):

- **demo 32-bit/64-bit**: 1,265 名。内訳 = フラット `SteamAPI_ISteam*` 1,023 (39 クラス) + トップ `SteamAPI_*` 182 + その他 60。
- **Valve Win 2021**: 1,059 名。内訳 = フラット 915 (35 クラス) + トップ `SteamAPI_*` 127 + その他 17。`demo - ValveWin = 206`、`ValveWin - demo = 0` → **demo は Valve Win の厳密な上位集合**。
- **661 `libsteam_api.so`**: Steam API 名は **Valve Win と完全一致**(915 + 127 + 17 = 1,059、差分 0)。加えて `SteamRealPath`、`__cxa_*`、`__wrap_*`、`_init/_fini` 等のツールチェーン/ラッパ 90 シンボルを含む 1,149 定義。
- **661 `libsteam_api_linux.so`** (旧 Steamworks API): 536 dynsym 中 `Steam*` は 45 名のみ(`SteamAPI_Init`, `SteamAPI_InitSafe`, `SteamAPI_Shutdown`, `SteamAPI_RunCallbacks`, `SteamAPI_RegisterCallback`, `SteamAPI_UnregisterCallback`, `SteamClient`, `SteamApps`, `SteamFriends`, `SteamGameServer_*`, `Steam_*RunCallbacks` 等)。`SteamClient007` / `SteamMatchMakingServers001` の旧バージョン。
- **Portal 2 が直接要求する 25 シンボル**(`docs/verification/06` §2.1 記載)の充足:
  - demo 32/64: **25/25**
  - Valve Win 2021: 25/25
  - 661 `libsteam_api.so`: 25/25
  - 661 `libsteam_api_linux.so`: **15/25**。欠落 10 = `SteamAPI_RegisterCallResult`, `SteamAPI_RestartAppIfNecessary`, `SteamAPI_SetTryCatchCallbacks`, `SteamAPI_UnregisterCallResult`, `SteamAPI_UseBreakpadCrashHandler`, `SteamInternal_ContextInit`, `SteamInternal_CreateInterface`, `SteamInternal_FindOrCreateGameServerInterface`, `SteamInternal_FindOrCreateUserInterface`, `SteamInternal_GameServer_Init`。どのゲームモジュールからも DT_NEEDED されていない旧ビルド(`docs/verification/06` §1.2 の記載どおり)。

**demo が Valve 2021 に追加している API の内容**(206 シンボル):

- 新トップレベル: `SteamAPI_InitFlat`, `SteamAPI_RestartApp`、新しいインターフェース取得関数(`SteamAPI_SteamUser_v020/v022/v023`, `SteamAPI_SteamUGC_v014..v021`, `SteamAPI_SteamTimeline_v001/v004`, `SteamAPI_SteamTV_v001`, `SteamAPI_SteamRemotePlay_v002..v004`, `SteamAPI_SteamInput_v001/v002/v006`, `SteamAPI_SteamNetworkingSockets_*_v008..v012` 等)、ヘルパー(`SteamNetworkingIPAddrRender_c_str` 等)。
- 新規インターフェース: `ISteamTimeline` (21 メソッド), `ISteamTV` (7), `ISteamNetworkingConnectionCustomSignaling` (2), `ISteamNetworkingCustomSignalingRecvContext` (2)。
- 既存インターフェースへの追加メソッド(108 フラット関数): `ISteamApps` (GetBetaInfo/GetNumBetas/SetActiveBeta/SetDlcContext), `ISteamFriends` (装備プロフィール), `ISteamUser` (`GetAuthTicketForWebApi`, `InitiateGameConnection`/`TerminateGameConnection`), `ISteamUserStats` (int64/double 統計, `GetStat0`/`SetStat0` 等), `ISteamUGC` (新 query/content descriptor 系), `ISteamRemotePlay` (v2〜v4 系), `ISteamInput` (DualSense ハプティクス等), `ISteamGameServer`/`ISteamGameServerStats` 追加分, `ISteamHTMLSurface_DestructISteamHTMLSurface`, `ISteamInventory_SetProperty*` など。
- 旧互換の追加名: 旧トップレベル `SteamApps`, `SteamFriends`, `SteamGameServer`, `SteamInternal_GameServer_Init_V2`, `SteamInternal_SteamAPI_Init`, `VR_*` など。

**バージョン差の要約**: demo は 2026 年の `gbe_fork` が **SDK v1.60 以降(ISteamTimeline/TV を含む)の幅広いフラット API を実装**しつつ旧バージョンも含む上位互換構成。Valve Win 2021 と Linux `libsteam_api.so` は同一 API 集合(1,059)で Portal 2 同梱版の世代。`libsteam_api_linux.so` はさらに古い SteamClient007 世代(45 名)で、補助/旧版。

### 3.3 依存関係 (steamclient 等) の差

| ライブラリ | 外部依存 | Steam クライアントとの関係 |
|---|---|---|
| demo 32/64 | 13 system DLL / 261〜266 import。静的 CRT・protobuf・curl・mbedTLS・SimpleIni 等 | **steamclient.dll/so 不要**。in-process で Steam API をエミュレートし、`steam_settings` と `steam_appid.txt` を読む。LAN 用に Winsock、音声用に WINMM、コントローラ用に XInput/SetupAPI を使用 |
| Valve Win 2021 | 3 DLL / 88 import (KERNEL32 84, ADVAPI32 3, SHELL32 1) | `steamclient.dll`/`steamclient64.dll` を文字列に持ち、`LoadLibraryExA/W` 等で動的にロード。`steam_appid.txt`、Breakpad 連携 |
| 661 `libsteam_api.so` | NEEDED: libdl, libpthread, ld-linux, libc。`SONAME libsteam_api.so`。`steamclient.so` を dlopen 想定 | 外部 Steam クライアント必須。`.valvesig` の先頭は `VLV\0`, version 1, size 420954 (ファイルサイズ), timestamp 2021-11-02 20:17:13 UTC — Valve Win DLL の TimeDateStamp 2021-11-02 20:49:41 UTC と同日(約32分前)で同一ビルド世代と推定。`.gnu_debuglink=libsteam_api.so.dbg`(本体未同梱) |
| 661 `libsteam_api_linux.so` | NEEDED: libm, libdl, libpthread, libc。SONAME なし | 文字列 `steamclient_linux.so`、`SteamClient007`、`[S_API FAIL] ... local steamclient.dll`。埋め込み debug_info に旧ビルドパス(`/home/dussault/gcc-unpack/objdir/i686-pc-linux-gnu/...`)あり |

- どの 661 モジュールも `libsteam_api_linux.so` を DT_NEEDED にしていない点は `docs/verification/06` の記載どおり。
- 参照用として同じ `gbe_fork` リリースには Linux 版も存在する(未取得ではなく、`/tmp/opencode/gbe/linux0519.tar.bz2` から確認のみ):
  - `release/regular/x86/libsteam_api.so` = ELF32 i386, 10,140,432 B, stripped, BuildID `feb94350...`, NEEDED libstdc++.so.6 / libm / libgcc_s / libc / ld-linux.so.2, SHA-256 `2703ef19...`。
  - 64-bit 版 = 9,462,400 B, SHA-256 `457e1089...`。
  - ただしベンダー配下には未配置(§5)。

---

## 4. Web 移植 (Linux ELF lift + ホスト shim) での有用性

前提: 移植母体は 661 Linux ELF(`docs/03-decision-records.md` DR-001)、ホスト shim は `docs/01-draft-approach.md` §3 の pseudo SteamContext。Portal 2 が直接要求する Steam シンボルは 25 個 + `ISteam*` vtable 呼び出し(`docs/verification/06` §2.1)。

### 4.1 ① API/ABI リファレンスとして — **有用(補助)・ただし公式 661/Valve 版を主、demo を副**

- **有用な点**:
  - demo は 1,265 のフラット API 名と 39 インターフェースクラスの網羅リストを持つ。将来 Portal 2 が参照し得る Steam API の名前・新旧バージョンの対応表、および SDK v1.60 以降の追加 API(`ISteamTimeline` 等)の確認に使える。
  - MSVC RTTI (`ISteamClient001`〜`023` 等)と vtable 実体を持つため、`SteamAPI_ISteam<X>_<Method>` フラット関数が実装内でどの `ISteam*` vtable メソッドにどう転送されるかを逆アセンブルで確認でき、**ABI(vtable のメソッド順・thiscall 引数配置)の検証材料**になる。特に 661 `libsteam_api.so` はシンボル名があるが vtable 構造体定義は ELF に無いため、ヘッダ(Steamworks SDK / source-sdk-2013)と突き合わせる際の実物照合に使える。
  - 公式 Valve Win 2021 と 661 `libsteam_api.so` の API 集合が同一(1,059)であることを確認済みなので、**Portal 2 の ABI 基準は公式 661 `libsteam_api.so`(または Valve Win 2021 DLL)を第一とし、demo は「上位互換の現行 SDK 名の参照」に留める**のが安全。demo の追加 206 名は Portal 2 の直接要求 25 名には不要。
- **限界**:
  - demo は 2026 年 SDK 相当の上位集合であり、Portal 2 がコンパイルされた当時の API と完全同一ではない(vtable 配置・古いフラット関数名の一部が異なる)。ABI の正本にはしない。
  - 構造体レイアウト/列挙値の定義はバイナリからは完全には復元できない(Steamworks SDK ヘッダ参照が必要。source-sdk-2013 の公開ヘッダは古いため、v1.60 以降の新規 API は Steamworks SDK のヘッダ確認が必要)。
  - MSVC x86 thiscall と GCC/Linux の呼び出し規約差は demo 側では吸収できない。

### 4.2 ② lift 対象として — **可能だが優先度低。既存の公式 661 `libsteam_api.so` の方が軽量**

- **現状の母体との比較**:
  - 661 母体で実際にリンクされている `libsteam_api.so` は **420,954 B / Steam API 1,059 名**、しかも Portal 2 が必要とする 25 名をすべて含む。一方 demo は 9.2 MB(32-bit)/11.4 MB(64-bit)で、API 1,265 名と、本来不要な protobuf/libcurl/mbedTLS/静的 C++ CRT/オーバーレイ等を抱える。lift 後の wasm サイズ・解析コストは demo の方が 20 倍以上大きい。
  - demo 32-bit は PE32 i386 で、Windows API import が 13 DLL / 261 関数と広い(WS2_32, WINMM, ole32, dbghelp, SETUPAPI, ADVAPI32, bcrypt 等)。これらすべてを lift 側またはホスト shim に用意する必要があり、単に Steam API を差し替えたいだけならオーバーキル。TLS ディレクトリ・C++ 例外(SEH)・静的 CRT も lift 対象に含まれる。
  - 661 母体のゲーム全体は Steam を「外部クライアントに投げるだけ」の 420 KB ライブラリ経由で呼ぶ。移植先のホストは結局 `SteamInternal_CreateInterface` 等の 25 関数 + 偽 vtable を shim で実装する計画(`docs/01-draft-approach.md` §3, `docs/verification/06` §2.2)なので、**demo DLL を lifted wasm として使う必然性は薄い**。
- **判断**:
  - 第一候補: demo は lift せず、既存の公式 661 `libsteam_api.so` を lift するか、25 関数 + vtable のホスト shim で置換(現行計画どおり)。公式 `libsteam_api.so` は 421 KB で Steam クライアント探索(dlopen/steam_appid.txt)もシンプル。
  - 将来「ローカル実績/統計/セーブ互換/LAN エミュレーションを wasm 内でそのまま動かしたい」という要件が出た場合のみ、demo の lift を検討する価値がある。その場合も 32-bit PE を持ち込むより、同リリースの **Linux 32-bit ELF 版 `libsteam_api.so`(10.1 MB, stripped)** を ELF lift 母体に合わせて使う方が import 面で楽(libstdc++/libgcc_s 依存はホストの libc/libstdc++ shim で受けられる)。ただしこれはベンダー未配置・実行未検証。
  - demo の中身を lift する場合、静的リンクされた protobuf/libcurl/mbedTLS 由来のコードまで wasm に含まれるため、サイズと生成コード量が増える。また LGPL-3.0 のソース提供/再リンク義務の確認が必要(§4.3)。

### 4.3 ③ shim 実装の参照・挙動オラクルとして — **最も有用**

- **具体的用途**:
  1. **オフライン/no-Steam 時の期待値オラクル**: demo は Steam クライアント無しで `SteamAPI_Init` が成功する実装。`BLoggedOn`、`SteamAPI_IsSteamRunning`、`SteamAPI_RestartAppIfNecessary`、`GetCurrentGameLanguage`、成就/統計/クラウド保存の戻り値、コールバック発火順(`SteamAPICallCompleted_t`, `UserStatsStored_t` 等)を、Windows 実機/Wine または Linux 版で観測できる。ホスト shim の「とりあえず動く」既定値を設計する際の参照になる。
  2. **Portal 2 が要求するインターフェースの自動棚卸し**: `steam_interfaces.txt` 生成機能(`generate_interfaces`)と `EMU_MISSING_INTERFACE.txt` 出力により、Portal 2 の実行時にどの `ISteam*` バージョン(`SteamClient020`, `SteamUser*`, `SteamUtils*` 等)が要求されるかを、実 Steam クライアント無しでログから確認できる。`docs/verification/06` §7-2 の未確定点(実利用 vtable メソッドの確定)を埋めるための調査ツールとして有用。
  3. **設定・保存レイアウトの仕様参考**: `steam_settings/configs.*.ini`, `achievements.json`, `stats.json`, `depots.txt`, `supported_languages.txt`, `purchased_keys.txt` などの解釈は、Web 移植で実績/統計/言語設定をローカル保存(OPFS/R2)へマップする際のデータモデル例になる。保存先を `local_save_path` / `GSE Saves` で切り替えられる設計も、ブラウザでは仮想 FS/OPFS に置き換える際の参考。
  4. **API 実装の挙動差の確認**: 公式 Valve DLL(263 KB)は `steamclient.dll` に実処理を委譲するため、ローカルだけで「Steam が無い時にどう振る舞うか」の完全な挙動は見えにくい。demo は全部を内蔵しており、スタブ shim 実装の比較対象になる。
- **限界**:
  - 実装は C++ で 9〜11 MB、protobuf/curl 等を含み、文字列や RTTI は多いがコメントやソースは無い。挙動参照はブラックボックス実行/デバッグが基本で、逆コンパイルして写すには工数がかかる。
  - demo の挙動はあくまで「エミュレータの解釈」であり、Valve 公式 Steam クライアントの厳密な挙動(実績、クラウド同期、認証、VAC 等)とは異なる。Portal 2 の単独プレイ MVP では十分参考になるが、公式準拠が必要な機能は別途仕様確認。
  - Web 移植の shim は「ローカルで成立させる」目的なら demo の挙動をそのまま真似るのが実用的だが、実 Steam 準拠が必要な箇所(セーブのクラウド扱い、実績解除条件等)は Valve 公式挙動との差分を確認する必要がある。

### 4.4 ライセンス・法的注意

- **gbe_fork 本体**: GitHub リポジトリのライセンスメタデータおよび `LICENSE` は **LGPL-3.0**。README/CREDITS で upstream は `Mr_Goldberg/goldberg_emulator`(GitLab)。
  - バイナリをそのまま再配布する場合: LGPL-3.0 のライセンス文書同梱、著作権表示、改変時のソース提供/再リンク可能性の担保が必要。
  - **lift して wasm に変換し配布する場合**: LGPL 上は「改変/翻訳物」に当たり得るため、対応ソースの提供(または書面のオファー)とライセンス表示の管理を法務確認。ソースから独立に再実装する場合は別だが、挙動をそのまま模倣する場合も含め DR-003 の provenance manifest に記録するのが安全。
  - 逆アセンブル/リバースエンジニアリングは LGPL の相互運用目的で一般に許容されるが、最終的な配布形態は法務確認事項。
- **同梱第三者コード**: CREDITS に protobuf (BSD-3-Clause)、libcurl (curl license)、mbedTLS (Apache-2.0)、SimpleIni (MIT)、zlib、imgui (MIT)、Detours (MIT) 等が列挙され、各ライセンス文が同梱されている。demo DLL を配布物に含める場合はこれらの notice も必要。静的リンクされているため string からも protobuf/libcurl の痕跡を確認できる。
- **Steamworks SDK / Valve 公式 DLL の再配布**: Valve 公式 `steam_api.dll` / `libsteam_api.so` は Steamworks SDK 契約および Portal 2 デポの利用条件に従う(Valve の再配布規約確認は既存の `docs/verification/06` §6 や `docs/01-draft-approach.md` §9 の法務確認項目と統合)。demo は Valve SDK のバイナリ再配布ではなく独自実装だが、`SteamAPI_*` の API 名・インターフェース名を使用しているため、Valve の Steamworks SDK 利用規約(ヘッダ/API の扱い)との関係は法務確認が望ましい。
- **自己署名証明書**: GSE 名義の自己署名なので OS の信頼チェーン検証は通らない。コード署名の真正性担保ではなく、gbe_fork のビルド工程による付加物と扱う。
- **R1〜R3 との関係**: demo は第三者実装なので、そのままリフトして `vendor` 由来コードと混合するより、ホスト shim の外部依存として扱う方が DR-003(第三者 source-build 置換規律)と整合しやすい。ただし本プロジェクトではデポ外バイナリを追加する場合は provenance manifest(出所 URL・SHA-256・ライセンス)へ記録する必要がある。

---

## 5. 未確定点

1. **動的挙動は未検証**: demo DLL を実際に Portal 2 Windows 実行体へ差し替えての起動/クラッシュ/ログ確認、Wine/実機での `steam_settings` 生成・`steam_interfaces.txt` 出力・`EMU_MISSING_INTERFACE.txt` の実測は行っていない(静的解析のみ)。
2. **Portal 2 の実利用 vtable メソッド**: demo は 1,023 フラット関数と多数 vtable を実装するが、Portal 2 が実際に呼ぶ `ISteam*` メソッドの全数は未確定(`docs/verification/06` §7-2 の継続課題)。demo を実行して `steam_interfaces.txt` を取る検証が有効。
3. **Authenticode の暗号検証**: demo 2 本と Valve Win DLL の署名ブロックについて、PKCS#7 証明書の subject/issuer/期間は確認したが、`osslsigncode` 等による PE ダイジェストの完全検証は未実施。demo 2 本は自己署名であり信頼チェーンは通らない。Valve 版は埋め込みチェーンに DigiCert ルート/タイムスタンプを含むことを確認したが、失効確認は未実施。
4. **署名生成手順の詳細**: `CN=GSE` 自己署名証明書が `gbe_fork` のどのビルドスクリプト/証明書生成手順で付与されたかは、リリースの CREDITS に openssl/signtool の記載があるのみで、スクリプト本文までは特定していない。ただし SHA-256 一致により配布バイナリそのものであることは確定。
5. **SDK バージョンの厳密な pin**: `gbe_fork` release-2026_05_19 の CHANGELOG に SDK v1.60 実装の記載があるが、API 追加名(`ISteamTimeline`, `SteamAPI_SteamUser_v023`, `ISteamUGC_v021` 等)から v1.60 以降の更新を含むことは分かるものの、正確な SDK バージョン番号はリリースノート/ソースの生成ヘッダから要確認。
6. **Linux 版 demo の実行可否**: 同リリースの `release/regular/x86/libsteam_api.so`(10.1 MB, stripped)は存在と hash/依存を確認したのみで、ベンダー 661 への配置や 661 実行体での動作は未検証。libstdc++.so.6 / libgcc_s.so.1 を要求する。
7. **入手経路**: バイト列は GitHub `Detanup01/gbe_fork` の release-2026_05_19 regular ビルドと完全一致するが、ユーザが「別経路」でどこから取得したか(フォーク配布元かミラーか)はログ上不明。再配布時は上流の正確な出所(URL/タグ)を provenance manifest に記録すべき。
8. **ライセンス最終判断**: LGPL-3.0 の wasm lift/配布時のソース提供義務、同梱 protobuf/libcurl/mbedTLS 等の notice 義務、Steamworks SDK 利用規約との関係は法務確認待ち。

---

## 付録: 再現コマンド(主なもの)

```bash
# 基本情報・ハッシュ
file vendor/demo/steam_api.dll vendor/demo/steam_api64.dll
sha256sum vendor/demo/steam_api.dll vendor/demo/steam_api64.dll \
  'vendor/Portal 2/bin/steam_api.dll' \
  vendor/depots/661/27196539/bin/linux32/libsteam_api.so \
  vendor/depots/661/27196539/bin/linux32/libsteam_api_linux.so

# PE ヘッダ・インポート・エクスポート一覧
objdump -p vendor/demo/steam_api.dll

# 文字列(エミュレータ特徴・PDB 有無・設定ファイル)
strings -a vendor/demo/steam_api.dll | rg -i 'steam_settings|EMU_MISSING_INTERFACE|GSE Saves|\.pdb|steamclient\.(dll|so)|configs\.'
strings -a vendor/demo/steam_api.dll | rg -i 'SteamAPI_|SteamInternal_' | sort -u | wc -l

# SHA-256 照合(上流リリース)
curl -sL -o /tmp/opencode/gbe/r0519.7z \
  'https://github.com/Detanup01/gbe_fork/releases/download/release-2026_05_19/emu-win-release.7z'
7z x -y -o/tmp/opencode/gbe/r0519 /tmp/opencode/gbe/r0519.7z
sha256sum /tmp/opencode/gbe/r0519/release/regular/x86/steam_api.dll
sha256sum /tmp/opencode/gbe/r0519/release/regular/x64/steam_api64.dll

# 証明書(セキュリティディレクトリをファイルオフセットから抽出後)
openssl pkcs7 -inform DER -in /tmp/opencode/demo32_sig.p7 -print_certs -noout
openssl pkcs7 -inform DER -in /tmp/opencode/demo32_sig.p7 -print_certs \
  | openssl x509 -noout -subject -issuer -dates -fingerprint -sha256

# ELF 側との比較
B=vendor/depots/661/27196539/bin/linux32
nm -D --defined-only $B/libsteam_api.so | wc -l
nm -D --defined-only $B/libsteam_api_linux.so | wc -l
readelf -d $B/libsteam_api.so | rg 'NEEDED|SONAME'
readelf -p .gnu_debuglink $B/libsteam_api.so
readelf -p .comment $B/libsteam_api.so
readelf -n $B/libsteam_api.so | head -20
objcopy --dump-section .valvesig=/tmp/opencode/valvesig.bin $B/libsteam_api.so
```

(注: 上記のうち `/tmp/opencode/*_sig.p7`, `valvesig.bin`, `gbe/r0519`, `gbe/linux0519` は作業用一時物。ベンダー配下は未変更。)
