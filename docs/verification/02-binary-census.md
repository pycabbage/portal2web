# 02 バイナリ棚卸し検証 — 実行モジュールの import/export と lift 適性 (検証 0.2 / 0.9補強)

- 検証日: 2026-12-27
- 対象: `vendor/depots/661/27196539` (Linux ELF), `vendor/depots/623/27196539` (macOS Mach-O), `vendor/Portal 2` (Win32 PE)。ベンダー配下は読取専用。
- 方法: `readelf -W -h -S -l -d -s -r -V` / `objdump -d` / `nm -D` / `strings -a`、Python 3 + capstone 5.0.7（命令分類） / pefile（PE） / 自前 Mach-O パーサ。一時スクリプトは `/tmp/opencode`。grep は使わず `rg` を使用。
- 付随データ（全シンボル一覧・全数値の機械可読版）: `docs/verification/02-binary-census-elf-modules.tsv`, `02-binary-census-abi-{elf,pe,macho}.tsv`, `02-binary-census-isa.tsv`。

## 0. 結論（要旨）

- **661 の実構成（実測で訂正）**: `.so` は合計 **39 本**（`bin/linux32` に **36 本** + `portal2/bin/linux32` に 3 本）。`bin/linux32` の残り 3 ファイルは実行ファイル `vbsp_linux`/`vrad_linux`/`vvis_linux`、ルートに `portal2_linux`（PIE、DWARF `.debug_info` 付き）がある。`bin/libMiles.so` は `bin/linux32/libMiles.so` と sha256 完全一致の重複（`f68d1ce0…a507e8`）。
- **ELF 39 本合計 88.21 MiB**（すべて ELF32 i386 ET_DYN）。`.eh_frame` は **39/39**、`.eh_frame_hdr` 39/39、TLS セグメント **30/39**（memsz 4〜28 バイト、ファイル実体 `.tdata` は libmimalloc の 4 バイトのみ）、`.init_array` 35/39（合計 2,276 エントリ）、TEXTREL **35/39**、リロケーション合計 1,925,200（うち R_386_RELATIVE 1,673,874）。
- **`.symtab` の実態（DR-001 の「未ストリップ」に注意）**: セクション自体は **38/39** に存在（libdxvk_d3d9 は無し）だが、非空の LOCAL シンボルを持つのは **libsteam.so (11,301) / libMiles.so (683) / libsteam_api_linux.so (496)** の 3 本のみ。ゲーム本体を含む他 36 本は `.symtab` の定義 FUNC 集合が `.dynsym` と完全一致（例: client.so は defined FUNC 1,720 本、dynsym と差分 0、非空 LOCAL 0）。したがって内部関数名の復元は限定的で、名前が得られるのは主に公開シンボル。
- **未定義シンボル（ELF 39 本の union）は 1,113 名（延べ 7,292 回）**: 内訳は Valve 内部で解決可能（tier0/vstdlib 等の別 wasm export 候補）**308 名**、ホスト ABI 側 **805 名**（glibc 497、libstdc++/C++ABI 162、SDL2 83、OpenAL 22、Fontconfig 15、FreeType 15、CRT/weak-linker 10、libuuid 1）。
- **CreateInterface**: 33/39 の .so が関数 `CreateInterface` をエクスポートし、`SteamInternal_CreateInterface` は libsteam_api.so のみが定義。登録インターフェース名は 30 本の .so から合計 **142 名**を検出（下表）。crashhandler.so と libsteam.so は比較ループ／文字列比較の独自実装、puzzlemaker_dll.so は登録ゼロで `g_pPuzzleMaker` をエクスポート。
- **依存グラフ**: 内部 NEEDED エッジは 73 本。`client.so` / `server.so` は `libtier0, libvstdlib, libsteam_api` のみを内部依存し、`engine.so` を NEEDED に持たない（engine 側から `dlopen` される）。`engine.so` は `tier0,vstdlib,steam_api,libSDL2-2.0.so.0` を NEEDED に持つ。**`libSDL2-2.0.so.0` は 661 に同梱されていない**（8 本が NEEDED）。
- **lift 適性（0.9 補強）**: Win32 PE は主要 3 モジュールの x87 比率が **0.73〜2.15%**、Linux ELF は **0.14%**、macOS Mach-O は **0.11〜0.14%**。Win32 は COFF シンボル 0、import 依存 1,736 名（Win32 API 1,141 名）。macOS は Apple フレームワーク 848 名と依存面が広く TLS 0/47 だが、ローカルシンボル 796,824 個と名前情報が最も豊富。Linux ELF は `.eh_frame` 皆備・x87 低比率・inline atomics 多・依存最小で **lift 母体として妥当**。ただしローカルシンボル欠如、1.9M リロケーション / TEXTREL 35 本、libSDL2 欠落を Gate 0 の前提条件とする。

## 1. ELF 全 .so の棚卸し（検証 0.2-1）

### 1.1 全 39 本の一覧

NEEDED の略号: tier0=libtier0.so, vstdlib=libvstdlib.so, steam_api=libsteam_api.so, SDL2=libSDL2-2.0.so.0, m=libm.so.6, dl=libdl.so.2, pthread=libpthread.so.0, uuid=libuuid.so.1, ld=ld-linux.so.2, c=libc.so.6, togl=libtogl.so, dxvk=libdxvk_d3d9.so, Miles=libMiles.so, openal=libopenal.so.1, fontconfig=libfontconfig.so.1, freetype=libfreetype.so.6, stdc++=libstdc++.so.6, rt=librt.so.1。`symtab` は「エントリ数/非空LOCAL数」。`TLS` は `filesz/memsz`（`-` は PT_TLS 無し）。`key` は未定義シンボル数（SDL=SDL_*, Steam=Steam*/SteamAPI*/SteamInternal*/SteamGameServer*, dl=dlopen/dlsym/dlclose/dlerror/dl_iterate_phdr/dlmopen 系）。GL 直接 import（gl*/glX*）は全 39 本で **0**。

| .so | KiB | NEEDED | UND | .symtab | .eh_frame KiB | TLS | init | reloc (RELATIVE) | TEXTREL | key UND | CI登録数 |
|---|---:|---|---:|---|---:|---|---:|---:|---|---|---:|
| `bsppack.so` | 916.3 | tier0 vstdlib m dl pthread ld c | 197 | 250/29 | 172 | 0/8 | 16 | 12741 (10395) | 1 | dl5 | 1 |
| `crashhandler.so` | 416.2 | rt dl stdc++ pthread ld c | 276 | 313/29 | 25 | - | 0 | 533 (319) | 0 | dl5 | 2 |
| `datacache.so` | 834.5 | tier0 vstdlib m dl pthread ld c | 159 | 212/29 | 160 | 0/12 | 14 | 11579 (9054) | 1 | dl5 | 5 |
| `dedicated.so` | 888.5 | tier0 vstdlib steam_api m dl pthread ld c | 268 | 309/29 | 162 | 0/4 | 17 | 16564 (11405) | 1 | Steam1,dl5 | 2 |
| `engine.so` | 10112.6 | tier0 vstdlib steam_api SDL2 m dl pthread uuid ld c | 432 | 709/42 | 1419 | 0/12 | 257 | 290424 (254392) | 1 | SDL17,Steam19,dl5 | 40 |
| `filesystem_stdio.so` | 817.4 | tier0 vstdlib m dl pthread ld c | 190 | 236/29 | 147 | 0/12 | 12 | 13966 (10714) | 1 | dl5 | 4 |
| `inputsystem.so` | 329.3 | tier0 vstdlib steam_api SDL2 m dl pthread ld c | 164 | 203/28 | 65 | - | 11 | 5423 (4058) | 1 | SDL22,Steam5,dl5 | 2 |
| `launcher.so` | 402.2 | tier0 vstdlib steam_api togl SDL2 m dl pthread ld c | 208 | 248/28 | 80 | - | 10 | 6133 (4116) | 1 | SDL48,dl5 | 0 |
| `libMiles.so` | 1412.2 | m pthread openal c | 103 | 1182/683 | 38 | - | 0 | 7175 (3551) | 1 | - | 0 |
| `libdxvk_d3d9.so` | 3407.7 | dl SDL2 m pthread c ld | 174 | なし | 530 | 0/12 | 115 | 5486 (5310) | 0 | SDL16,dl4 | 0 |
| `libmimalloc.so` | 200.7 | pthread ld c | 82 | 132/30 | 39 | 4/16 | 4 | 1444 (1147) | 1 | dl1 | 0 |
| `libsteam.so` | 4246.6 | dl pthread rt stdc++ m c | 345 | 11827/11301 | 280 | - | 0 | 11473 (9381) | 0 | dl4 | 1 |
| `libsteam_api.so` | 411.1 | dl pthread ld c | 94 | 1277/34 | 45 | 0/8 | 3 | 544 (354) | 0 | dl6 | 0 |
| `libsteam_api_linux.so` | 581.7 | m dl pthread c | 34 | 1066/496 | 12 | - | 0 | 1478 (244) | 1 | dl4 | 0 |
| `libtier0.so` | 361.2 | dl pthread ld c | 138 | 665/29 | 74 | 0/20 | 14 | 3052 (1710) | 1 | dl4 | 0 |
| `libtogl.so` | 797.2 | tier0 vstdlib m dl pthread ld c | 152 | 411/29 | 120 | 0/8 | 14 | 11112 (9225) | 1 | dl5 | 0 |
| `libvstdlib.so` | 396.1 | tier0 m dl pthread ld c | 188 | 285/29 | 73 | 0/12 | 13 | 4874 (3439) | 1 | dl5 | 3 |
| `localize.so` | 324.3 | tier0 vstdlib steam_api m dl pthread ld c | 146 | 185/28 | 66 | - | 8 | 4679 (3130) | 1 | Steam4,dl5 | 1 |
| `materialsystem.so` | 1547.5 | tier0 vstdlib m dl pthread ld c | 186 | 232/29 | 287 | 0/12 | 26 | 21726 (18541) | 1 | dl5 | 6 |
| `puzzlemaker_dll.so` | 2630.7 | tier0 vstdlib m dl pthread ld c | 190 | 719/29 | 383 | 0/8 | 78 | 4413 (3729) | 1 | dl5 | 0 |
| `scenefilecache.so` | 222.9 | tier0 vstdlib m dl pthread ld c | 110 | 156/29 | 43 | 0/8 | 6 | 1647 (1073) | 1 | dl5 | 1 |
| `shaderapidx9.so` | 1123.8 | tier0 vstdlib togl SDL2 m dl pthread ld c | 308 | 357/29 | 201 | 0/8 | 17 | 14917 (11467) | 1 | SDL48,dl5 | 7 |
| `shaderapiempty.so` | 243.0 | tier0 vstdlib m dl pthread ld c | 111 | 157/29 | 51 | 0/8 | 6 | 2417 (1832) | 1 | dl5 | 6 |
| `shaderapivk.so` | 1113.8 | tier0 vstdlib dxvk SDL2 m dl pthread ld c | 226 | 276/29 | 202 | 0/8 | 17 | 14522 (11404) | 1 | SDL48,dl5 | 7 |
| `soundemittersystem.so` | 412.4 | tier0 vstdlib m dl pthread ld c | 144 | 190/29 | 80 | 0/8 | 8 | 5064 (3906) | 1 | dl5 | 1 |
| `stdshader_dx9.so` | 1213.1 | tier0 vstdlib m dl pthread ld c | 136 | 182/29 | 198 | 0/8 | 107 | 30539 (28034) | 1 | dl5 | 1 |
| `studiorender.so` | 985.5 | tier0 vstdlib m dl pthread ld c | 150 | 196/29 | 125 | 0/8 | 15 | 9630 (6252) | 1 | dl5 | 1 |
| `valve_avi.so` | 511.3 | tier0 vstdlib m dl pthread ld c | 160 | 387/42 | 65 | 0/8 | 7 | 5017 (2791) | 1 | dl5 | 1 |
| `vaudio_miles.so` | 223.4 | tier0 vstdlib Miles m dl pthread ld c | 121 | 170/29 | 45 | 0/8 | 7 | 1735 (1120) | 1 | dl5 | 2 |
| `vaudio_speex.so` | 141.7 | tier0 vstdlib m dl stdc++ pthread uuid ld c | 78 | 243/28 | 10 | - | 5 | 1682 (976) | 1 | dl5 | 1 |
| `vgui2.so` | 511.1 | tier0 vstdlib SDL2 m dl pthread ld c | 154 | 203/29 | 103 | 0/8 | 13 | 6618 (5097) | 1 | SDL4,dl5 | 6 |
| `vguimatsurface.so` | 2287.3 | tier0 vstdlib fontconfig freetype SDL2 m dl pthread uuid ld c | 221 | 705/29 | 349 | 0/8 | 35 | 45609 (41428) | 1 | SDL1,dl5 | 2 |
| `vphysics.so` | 1986.0 | tier0 vstdlib m dl pthread ld c | 169 | 215/29 | 360 | 0/12 | 29 | 23441 (19643) | 1 | dl5 | 3 |
| `vrad_dll.so` | 1497.3 | tier0 vstdlib m dl pthread ld c | 204 | 250/29 | 242 | 0/8 | 27 | 21017 (17318) | 1 | dl5 | 2 |
| `vscript.so` | 1002.7 | tier0 vstdlib m dl pthread ld c | 223 | 276/29 | 214 | 0/8 | 7 | 9397 (7247) | 1 | dl5 | 1 |
| `vvis_dll.so` | 783.8 | tier0 vstdlib m dl pthread ld c | 192 | 238/29 | 135 | 0/8 | 15 | 12500 (10179) | 1 | dl5 | 1 |
| `portal2/client.so` | 25657.2 | tier0 vstdlib steam_api m dl pthread uuid ld c | 351 | 2458/29 | 3321 | 0/28 | 722 | 830572 (748414) | 1 | Steam11,dl5 | 18 |
| `portal2/matchmaking.so` | 745.2 | tier0 vstdlib steam_api m dl pthread ld c | 171 | 210/28 | 136 | - | 34 | 12124 (9272) | 1 | Steam9,dl5 | 1 |
| `portal2/server.so` | 18634.4 | tier0 vstdlib steam_api m dl pthread uuid ld c | 337 | 1969/29 | 2825 | 0/28 | 587 | 441933 (382207) | 1 | Steam13,dl5 | 13 |

補足: 共通 NEEDED の度数は libpthread/libc 39/39、libdl 37/39、ld-linux 36/39、libm 35/39、libtier0 31/39、libvstdlib 30/39、libsteam_api 8/39、libSDL2-2.0.so.0 8/39、libuuid 5/39、libstdc++ 3/39、librt 2/39、libtogl 2/39、libfreetype 1/39、libfontconfig 1/39、libopenal 1/39、libMiles 1/39、libdxvk_d3d9 1/39。

参考（.so 以外の実行ファイル、661）: `bin/linux32/vbsp_linux` 1,774,920B（NEEDED: mimalloc,tier0,vstdlib,m,dl,pthread,c,ld、symtab 4,931 エントリ、`CreateInterface` 定義）、`vrad_linux` 166,416B（mimalloc,tier0,m,dl,pthread,c,ld、symtab 459）、`vvis_linux` 166,228B（同左、symtab 456）、`portal2_linux` 242,151B（PIE、NEEDED: mimalloc,dl,pthread,c,ld、`.debug_info` 等 DWARF 付き、symtab 738）。4 本とも `.eh_frame`/`.tbss`(0/8)/`.init_array` を有する。`portal2_linux` は `CreateInterface` を持たず、`.so` への dlopen ローダ主体。

### 1.2 登録 CreateInterface 名（モジュール別）

33/39 が `CreateInterface` をエクスポート。以下の 30 本で計 142 名を検出（初期化コンストラクタ中の `InterfaceReg` 登録パターン、および crashhandler/libsteam の独自実装の即値比較を解析）。0 件の 9 本: launcher, libMiles, libdxvk_d3d9, libmimalloc, libsteam_api, libsteam_api_linux, libtier0, libtogl, puzzlemaker_dll（うち CreateInterface を定義するのは launcher, libtogl, puzzlemaker_dll。puzzlemaker は `g_pPuzzleMaker` をデータとしてエクスポート）。

| .so | 登録名 |
|---|---|
| `bsppack.so` | IBSPPACK003 |
| `crashhandler.so` | crashhandler001, crashhandler002 |
| `datacache.so` | MDLCache004, VDataCache003, VPrecacheSystem001, VResourceAccessControl001, VStudioDataCache005 |
| `dedicated.so` | VENGINE_DEDICATEDEXPORTS_API_VERSION003, VNewAsyncFileSystem001 |
| `engine.so` | BlackBoxVersion001, BugReporterUserName001, EngineTraceClient004, EngineTraceServer004, FileLoggingListener001, GAMEEVENTSMANAGER001, GAMEEVENTSMANAGER002, GameServerData001, IEngineSoundClient003, IEngineSoundServer003, INETSUPPORT_001, ISERVERPLUGINHELPERS001, ServerUploadGameStats001, SpatialPartition001, StaticPropMgrClient005, StaticPropMgrServer002, VBik001, VCLIENTENGINETOOLS001, VENGINETOOL003, VENGINETOOLFRAMEWORK003, VENGINE_GAMEUIFUNCS_VERSION005, VENGINE_LAUNCHER_API_VERSION004, VEngineClient015, VEngineClientStringTable001, VEngineEffects001, VEngineModel016, VEngineRandom001, VEngineRenderView013, VEngineServer022, VEngineServerStringTable001, VEngineShadowMgr002, VEngineVGui001, VModelInfoClient004, VModelInfoServer002, VPhysicsDebugOverlay001, VProfExport001, VSERVERENGINETOOLS001, VTOOLFRAMEWORKVERSION002, VoiceServer002, XboxSystemInterface002 |
| `filesystem_stdio.so` | QueuedLoaderVersion001, VBaseFileSystem011, VFileSystem017, VNewAsyncFileSystem001 |
| `inputsystem.so` | InputStackSystemVersion001, InputSystemVersion001 |
| `libsteam.so` | SteamDLLAppsystem001 |
| `libvstdlib.so` | EventSystem001, VEngineCvar007, VProcessUtils002 |
| `localize.so` | Localize_001 |
| `materialsystem.so` | COLORCORRECTION_VERSION_1, ShaderDLL004, ShaderSystem002, VEngineCvar007, VMaterialSystem080, VMaterialSystemStub001 |
| `scenefilecache.so` | SceneFileCache002 |
| `shaderapidx9.so` | DebugTextureInfo001, MaterialSystemHardwareConfig013, ShaderApi029, ShaderDevice001, ShaderDeviceMgr001, ShaderShadow010, VBAllocTracker001 |
| `shaderapiempty.so` | DebugTextureInfo001, MaterialSystemHardwareConfig013, ShaderApi029, ShaderDevice001, ShaderDeviceMgr001, ShaderShadow010 |
| `shaderapivk.so` | DebugTextureInfo001, MaterialSystemHardwareConfig013, ShaderApi029, ShaderDevice001, ShaderDeviceMgr001, ShaderShadow010, VBAllocTracker001 |
| `soundemittersystem.so` | VSoundEmitter003 |
| `stdshader_dx9.so` | ShaderDLL004 |
| `studiorender.so` | VStudioRender026 |
| `valve_avi.so` | VBik001 |
| `vaudio_miles.so` | VAudio002, vaudio_miles |
| `vaudio_speex.so` | vaudio_speex |
| `vgui2.so` | VGUI_Input005, VGUI_InputInternal001, VGUI_Panel009, VGUI_Scheme010, VGUI_System010, VGUI_ivgui008 |
| `vguimatsurface.so` | SchemeSurface001, VGUI_Surface031 |
| `vphysics.so` | VPhysics031, VPhysicsCollision007, VPhysicsSurfaceProps001 |
| `vrad_dll.so` | launchable_dll_1, vraddll_1 |
| `vscript.so` | VScriptManager009 |
| `vvis_dll.so` | launchable_dll_1 |
| `portal2/client.so` | ClientAlphaPropertyMgrV001, ClientLeafSystem002, ClientRenderTargets001, CustomSteamImageOnModel_IMaterialProxy003, GameClientExports001, GameConsole004, GameMovement001, GameUI011, IEffects001, RunGameEngine005, VCLIENTMATERIALSYSTEM001, VCLIENTTOOLS001, VClient016, VClientDllSharedAppSystems001, VClientEntityList003, VClientPrediction001, VGuiModuleLoader003, VParticleSystemQuery004 |
| `portal2/matchmaking.so` | MATCHFRAMEWORK_001 |
| `portal2/server.so` | BotManager001, GameMovement001, HLTVDirector001, IEffects001, PlayerInfoManager001, PlayerInfoManager002, PluginHelpersCheck001, ServerGameClients004, ServerGameDLL005, ServerGameEnts001, ServerGameTags001, VSERVERTOOLS001, VServerDllSharedAppSystems001 |

### 1.3 未定義シンボルの主要分類（0.2-1 / 0.2-4 の詳細）

- **Steam 系（25 名、PE と完全同一集合）**: `SteamAPI_GetHSteamPipe, SteamAPI_GetHSteamUser, SteamAPI_GetSteamInstallPath, SteamAPI_InitSafe, SteamAPI_RegisterCallResult, SteamAPI_RegisterCallback, SteamAPI_RestartAppIfNecessary, SteamAPI_RunCallbacks, SteamAPI_SetMiniDumpComment, SteamAPI_SetTryCatchCallbacks, SteamAPI_Shutdown, SteamAPI_UnregisterCallResult, SteamAPI_UnregisterCallback, SteamAPI_UseBreakpadCrashHandler, SteamAPI_WriteMiniDump, SteamGameServer_GetHSteamPipe, SteamGameServer_GetHSteamUser, SteamGameServer_GetIPCCallCount, SteamGameServer_RunCallbacks, SteamGameServer_Shutdown, SteamInternal_ContextInit, SteamInternal_CreateInterface, SteamInternal_FindOrCreateGameServerInterface, SteamInternal_FindOrCreateUserInterface, SteamInternal_GameServer_Init`。
- **SDL2 系（83 名）**: 8 本の .so が NEEDED（engine, inputsystem, launcher, libdxvk_d3d9, shaderapidx9, shaderapivk, vgui2, vguimatsurface）。機能別ではウィンドウ/マウス/イベント・オーディオ（SDL_OpenAudioDevice 等エンジン）・ジョイスティック/ゲームコントローラ/ハプティクス・GL（`SDL_GL_LoadLibrary`, `SDL_GL_GetProcAddress`, `SDL_GL_CreateContext` 等を launcher/shaderapidx9/shaderapivk が import）・Vulkan（`SDL_Vulkan_CreateSurface`, `SDL_Vulkan_GetInstanceExtensions` を libdxvk が import）。全 83 名は `02-binary-census-abi-elf.tsv` の namespace=SDL2 を参照。
- **OpenAL 22 名**（libMiles.so のみ: `al*`/`alc*`）、**FreeType 15 名 + Fontconfig 15 名**（vguimatsurface.so のみ）、**dlfcn 6 名**（`dlopen/dlclose/dlsym/dlerror/dl_iterate_phdr/dlmopen`; ほぼ全モジュールが 4〜5 個を import、libsteam_api のみ dlmopen 込み 6）。
- **GL 直接 import は 0**: GL 面は SDL_GL_* 経由（launcher/shaderapidx9/shaderapivk が各 SDL import 48 名）と `libtogl.so` の実行時解決に依存。`libtogl.so` は `libGL.so` を直接 NEEDED にせず、`dlopen/dlsym` と OpenGL 名の文字列を持つ。`libdxvk_d3d9.so` は文字列 `libvulkan.so`/`libvulkan.so.1` を持ち `dlopen` も import するが DT_NEEDED は libSDL2 等のみ。実際の GL/Vulkan ライブラリ取得呼び出しの厳密な経路は未確定（Gate 0 で確認）。
- **欠落している依存**: `libSDL2-2.0.so.0`（661 にファイルなし・8 本が NEEDED）、`libfontconfig.so.1`、`libopenal.so.1`、`libvulkan.so.1`（文字列参照）、`libstdc++.so.6`/`libuuid.so.1`/`librt.so.1`/glibc 一式はシステム依存。`libfreetype.so.6` は 661 ではなく `vendor/Portal 2/bin/linux32` と `vendor/depots/621/27196539/bin/linux32` に存在。`libsteam_api_linux.so` は `steamclient_linux.so`、libsteam/crashhandler は `steamclient.so` を文字列参照（dlopen 対象、661 に無し）。

### 1.4 TLS / init_array / リロケーション / .symtab の内訳

- **TLS 有り 30 本**（unwind は全 39 本が `.eh_frame` を持ち、`.eh_frame_hdr` も 39/39）。サイズは `0/8`（最多）〜`0/28`（client/server）。ファイル実体ありは `libmimalloc` のみ `4/16`。TLS 無し 9 本: crashhandler, inputsystem, launcher, libMiles, libsteam, libsteam_api_linux, localize, vaudio_speex, matchmaking。
- **`.init_array` 35 本**（合計 2,276 エントリ、最大 client 722 / server 587 / engine 257 / libdxvk 115 / stdshader_dx9 107）。`.init_array` 無し: crashhandler, libMiles, libsteam, libsteam_api_linux。`.fini_array` 34 本（無し 5: 上記 4 + vaudio_speex）。
- **リロケーション**: 合計 1,925,200（R_386_RELATIVE 1,673,874）。上位は client.so 830,572、server.so 441,933、engine.so 290,424、vguimatsurface.so 45,609。TEXTREL フラグ有り 35/39（無しは crashhandler, libdxvk_d3d9, libsteam, libsteam_api の 4 本）。PIC/ET_DYN だが TEXTREL と大量の REL を lifter が消化する必要がある。
- **`.symtab` 非空 LOCAL の内訳**: libMiles.so 683、libsteam.so 11,301、libsteam_api_linux.so 496。他 35 本は 28〜42 個の空名 LOCAL のみで、定義済み FUNC はすべて `.dynsym` 側と同一。`.symtab` は libdxvk_d3d9 に存在しない（.dynsym は 18 FUNC 定義、`.eh_frame` は有り）。

### 1.5 命令セット利用状況（全 39 .so、capstone 5.0.7）

実行セクション（SHF_EXECINSTR、engine の BINK* セクション含む）を線形 disasm。x87 は FPU グループ、atomics は `lock` プレフィクスと `cmpxchg/xadd/xchg` 系命令の2指標。合計 13,886,917 命令、実行バイト 48,506,909（46.3 MiB）。

| .so | 命令数 | x87 | x87% | SSE1 | SSE2 | lock付き | atomic系mn |
|---|---:|---:|---:|---:|---:|---:|---:|
| `bsppack.so` | 158,257 | 182 | 0.12% | 12,352 | 1,289 | 45 | 8 |
| `crashhandler.so` | 84,722 | 177 | 0.21% | 0 | 119 | 120 | 24 |
| `datacache.so` | 145,229 | 43 | 0.03% | 883 | 484 | 140 | 118 |
| `dedicated.so` | 149,761 | 212 | 0.14% | 8,152 | 1,002 | 137 | 108 |
| `engine.so` | 1,484,415 | 2,020 | 0.14% | 70,003 | 11,789 | 331 | 346 |
| `filesystem_stdio.so` | 142,462 | 52 | 0.04% | 227 | 520 | 167 | 113 |
| `inputsystem.so` | 53,004 | 32 | 0.06% | 228 | 325 | 12 | 4 |
| `launcher.so` | 69,677 | 35 | 0.05% | 228 | 309 | 12 | 4 |
| `libMiles.so` | 96,970 | 4,110 | 4.24% | 224 | 392 | 5 | 0 |
| `libdxvk_d3d9.so` | 703,616 | 141 | 0.02% | 4,653 | 9,703 | 2,847 | 68 |
| `libmimalloc.so` | 35,087 | 2 | 0.01% | 5 | 435 | 81 | 16 |
| `libsteam.so` | 736,017 | 655 | 0.09% | 120 | 0 | 1,980 | 0 |
| `libsteam_api.so` | 51,407 | 32 | 0.06% | 0 | 0 | 5 | 2 |
| `libsteam_api_linux.so` | 26,542 | 0 | 0.00% | 0 | 0 | 2 | 0 |
| `libtier0.so` | 56,595 | 95 | 0.17% | 34 | 549 | 89 | 53 |
| `libtogl.so` | 116,527 | 191 | 0.16% | 10,688 | 1,733 | 7 | 8 |
| `libvstdlib.so` | 69,906 | 35 | 0.05% | 206 | 298 | 139 | 51 |
| `localize.so` | 56,430 | 29 | 0.05% | 166 | 271 | 12 | 4 |
| `materialsystem.so` | 276,892 | 395 | 0.14% | 18,502 | 2,388 | 94 | 43 |
| `puzzlemaker_dll.so` | 561,854 | 1,025 | 0.18% | 42,131 | 5,346 | 111 | 54 |
| `scenefilecache.so` | 40,528 | 16 | 0.04% | 115 | 177 | 4 | 4 |
| `shaderapidx9.so` | 200,073 | 282 | 0.14% | 15,470 | 2,264 | 67 | 33 |
| `shaderapiempty.so` | 41,394 | 29 | 0.07% | 155 | 175 | 4 | 4 |
| `shaderapivk.so` | 201,700 | 282 | 0.14% | 15,810 | 2,306 | 67 | 33 |
| `soundemittersystem.so` | 74,431 | 42 | 0.06% | 314 | 339 | 16 | 8 |
| `stdshader_dx9.so` | 176,218 | 221 | 0.13% | 14,379 | 1,209 | 5 | 4 |
| `studiorender.so` | 192,758 | 758 | 0.39% | 63,149 | 2,527 | 11 | 10 |
| `valve_avi.so` | 97,817 | 293 | 0.30% | 4,305 | 377 | 35 | 40 |
| `vaudio_miles.so` | 39,483 | 16 | 0.04% | 109 | 175 | 4 | 4 |
| `vaudio_speex.so` | 26,458 | 2,662 | 10.06% | 30 | 47 | 0 | 0 |
| `vgui2.so` | 91,633 | 40 | 0.04% | 353 | 393 | 16 | 8 |
| `vguimatsurface.so` | 389,244 | 611 | 0.16% | 15,725 | 2,260 | 87 | 40 |
| `vphysics.so` | 347,679 | 879 | 0.25% | 59,747 | 6,774 | 20 | 8 |
| `vrad_dll.so` | 268,355 | 366 | 0.14% | 36,889 | 3,380 | 67 | 33 |
| `vscript.so` | 194,357 | 131 | 0.07% | 535 | 983 | 28 | 4 |
| `vvis_dll.so` | 128,872 | 187 | 0.15% | 12,841 | 1,164 | 18 | 11 |
| `portal2/client.so` | 3,397,400 | 4,771 | 0.14% | 218,214 | 25,601 | 1,462 | 225 |
| `portal2/matchmaking.so` | 128,940 | 269 | 0.21% | 7,990 | 2,005 | 15 | 4 |
| `portal2/server.so` | 2,774,207 | 3,753 | 0.14% | 180,536 | 17,366 | 1,129 | 101 |

**集計**: x87 25,071 (0.18%)、SSE1 815,468 (5.87%)、SSE2 106,474 (0.77%)、MMX 2,579（engine 1,290 / valve_avi 1,289）、SSE3 1（libdxvk のみ）、SSSE3/SSE4.x/3DNow/AVX は 0、lock 9,391、atomic 系 mnemonic 1,598。x87 比率が高いのは vaudio_speex.so 10.1% (2,662/26,458) と libMiles.so 4.2% (4,110/96,970) の 2 本で、他は 0.0〜0.4%。

## 2. 依存関係グラフ（検証 0.2-2）

内部 NEEDED エッジは全 39 .so で 73 本（全一覧は `02-binary-census-elf-modules.tsv` の needed 列）。

```
portal2_linux (PIE, NEEDED: libmimalloc, dl, pthread, c, ld)
  └─ dlopen 想定 → launcher.so / engine.so

launcher.so
  ├─ NEEDED → libtier0.so, libvstdlib.so, libsteam_api.so, libtogl.so, libSDL2-2.0.so.0 + (m,dl,pthread,ld,c)
  └─ strings に datacache.so/engine.so/inputsystem.so/materialsystem.so 等 (dlopen 対象)

engine.so
  ├─ NEEDED → libtier0.so, libvstdlib.so, libsteam_api.so, libSDL2-2.0.so.0 + (m,dl,pthread,uuid,ld,c)
  └─ strings に client.so, server.so, matchmaking.so, filesystem_stdio.so, soundemittersystem.so, vjobs.so 等 (dlopen 対象)

client.so  ─ NEEDED → libtier0.so, libvstdlib.so, libsteam_api.so + (m,dl,pthread,uuid,ld,c)
server.so  ─ NEEDED → libtier0.so, libvstdlib.so, libsteam_api.so + (m,dl,pthread,uuid,ld,c)
matchmaking.so ─ 同上 (uuid 無し)

shaderapidx9.so ─→ libtogl.so ─→ libtier0,vstdlib
shaderapivk.so  ─→ libdxvk_d3d9.so ─→ (dl,libSDL2,m,pthread,c,ld)
vaudio_miles.so ─→ libMiles.so ─→ (m,pthread,libopenal.1,c)
vguimatsurface.so ─→ libtier0,vstdlib + (libfontconfig,libfreetype,...)
libvstdlib.so ─→ libtier0.so
```

- `engine.so` の直接 NEEDED は `libtier0.so, libvstdlib.so, libsteam_api.so, libSDL2-2.0.so.0, libm.so.6, libdl.so.2, libpthread.so.0, libuuid.so.1, ld-linux.so.2, libc.so.6`。`client.so` と `server.so` の直接 NEEDED は共通で `libtier0.so, libvstdlib.so, libsteam_api.so, libm.so.6, libdl.so.2, libpthread.so.0, libuuid.so.1, ld-linux.so.2, libc.so.6`。
- 逆依存: `libtier0.so` ← 31 本、`libvstdlib.so` ← 30 本、`libsteam_api.so` ← 8 本（dedicated, engine, inputsystem, launcher, localize, client, matchmaking, server）、`libtogl.so` ← launcher/shaderapidx9、`libdxvk_d3d9.so` ← shaderapivk、`libMiles.so` ← vaudio_miles。`engine.so`/`client.so`/`server.so` を NEEDED にしている .so は無い（ローダの dlopen 経路）。
- 注意: `libSDL2-2.0.so.0`, `libfontconfig.so.1`, `libopenal.so.1`, `libuuid.so.1`, `libstdc++.so.6`, `librt.so.1`, glibc は 661 に不在。`libSDL2-2.0.so.0` は 8 本が NEEDED なのにデポに無い。`vendor/Portal 2/bin/linux32/libfreetype.so.6` は 621 側の共有コンテンツ。

## 3. macOS Mach-O と Win32 PE の比較要約（検証 0.2-3 / 0.9）

### 3.1 macOS (depot 623)

- `.dylib` 47 本、合計 **120.48 MiB**。すべて Mach-O i386（slice 後）。うち 6 本（vaudio_speex, bugreporter_filequeue, unitlib, serverbrowser, bugreporter_public, libsteam_api）は fat（ユニバーサル）ヘッダ付き（libsteam_api は 3 arch、他は i386 1 arch）。`bin/osx32` の `.asi`/`.mix` 5 本は PE32 (Windows DLL) であり Mach-O ではない。
- **システム/フレームワーク依存が広い**: 47 本中 42 本に `__eh_frame`、**TLS セクションは 0/47**。シンボルテーブルはリッチで LOCAL シンボル合計 796,824（例: client.dylib の local 258,159、うち N_SECT `__text` 111,441、非空 local 名 143,617、`*.cpp`/`.o` パスも多数）。一方 `libcef.dylib` は 28.0 MiB、Apple 系フレームワーク import が 848 名。
- 主要 dylib の依存（`LC_LOAD_DYLIB`、basename）: `engine.dylib` → libcurl.4, libsteam_api, libtier0, libvstdlib, Carbon, AppKit, OpenAL, CoreAudio, AudioToolbox, SystemConfiguration, QuickTime, AudioUnit, libiconv.2, libstdc++.6, libSystem.B, libgcc_s.1, CoreFoundation, ApplicationServices, CoreServices（19 本）。`client.dylib` → libsteam_api, libtier0, libvstdlib, Carbon, libiconv.2, libz.1, libstdc++.6, libSystem.B, libgcc_s.1（9 本）。`server.dylib` → libsteam_api, libtier0, libvstdlib, libiconv.2, libstdc++.6, libSystem.B, libgcc_s.1（7 本）。
- 外部 import は 2,047 ライブラリ修飾・distinct 1,952 名（namespace 別 distinct: macOS frameworks 848、libSystem 453、Valve 内部 315、libstdc++ 242、third-party 62、OpenAL 28、libc++ 14、libgcc_s 9）。`libsdl2-2.0.0.dylib` は同梱されるが、どの dylib の LC_LOAD_DYLIB にも現れない（dlopen か未使用、未確定）。
- 主要 3 本の命令統計は §5 参照。x87 は ELF と同水準（engine 0.11%、client 0.14%、server 0.14%）、SSE1 は 4.8〜7.4%、`lock` は client 495 / server 267 / engine 177。

### 3.2 Win32 PE (vendor/Portal 2)

- PE は **58 ファイル**（DLL 54 + EXE 4: portal2.exe, vbsp.exe, vrad.exe, vvis.exe）、合計 **79.78 MiB**。57 ファイルが x86 (0x14c)、1 ファイル（`bin/win64/steam_api64.dll`）のみ x64 (0x8664)。`portal2.exe` は USER32 1 + KERNEL32 69 を import。
- **COFF シンボルテーブルは全ファイル 0**（名前は export 表のみ）。EXPORT/IMPORT あり 57、TLS ディレクトリあり 5（dxvk_d3d9, libcef, steam_api, tier0, tier0_s）、LOAD_CONFIG 44、SECURITY 52、DELAY_IMPORT 2（binkw32→mss32、libcef→dbghelp/avcodec-52/avformat-52/avutil-50；後者は tree に無い）。EXCEPTION ディレクトリは x64 の steam_api64 のみ 1。
- `CreateInterface` をエクスポートする PE は 45/58。輸入 DLL は 44 種、distinct import 名 **1,736**（DLL 修飾 1,811）。主要 DLL の import 数: engine.dll 446（15 DLL）、client.dll 225（9 DLL）、server.dll 188（7 DLL）。engine.dll の import 内訳: KERNEL32 128, tier0 179, vstdlib 12, USER32 39, GDI32 8, WINMM 14, WS2_32 1, WSOCK32 24, WININET 7, RPCRT4 4, steam_api 20, 他。client.dll: KERNEL32 106, tier0 69, vstdlib 18, steam_api 11, GDI32 5, USER32 7 等。server.dll: KERNEL32 77, tier0 77, vstdlib 11, steam_api 13 等。
- **PE の import namespace 内訳（distinct 1,736）**: Win32 system 1,141（KERNEL32 374, USER32 290, GDI32 146, ADVAPI32 52, WS2_32 47, WSOCK32 24, ole32 24, SHELL32 21, CRYPT32 19, WININET 16, SHLWAPI 15, OLEAUT32 13, IMM32 12, Secur32 12, 他）、Valve 内部 DLL 422（tier0 215, tier0_s 132, vstdlib_s 100, vstdlib 24；重複あり）、CRT msvcrt 76、audio WINMM 34、middleware 29（mss32 10 + binkw32 19）、steam_api 25（ELF と同一 25 名）、graphics 9（d3d9 2, vulkan-1 1, OPENGL32 6, DXVK_D3D9 1）。Win32 側は `libcef.dll` を直接 import する DLL は無い。
- 主要 3 本の命令統計・x87 比率は §5 の比較表。Win32 は x87 が ELF/Mach-O の 5〜15 倍（engine 2.15%、client 0.96%、server 0.73%）。ただし atomics は `InterlockedIncrement` 等 6 つの KERNEL32 import に委ねる箇所もあり、lock プレフィクス数だけでは比較できない。

## 4. lifter の wasm importObject に必要な外部 ABI シンボル集合（検証 0.2-4）

「外部 ABI」を、各プラットフォームの実行モジュールが未定義参照する全シンボル名（wasm 化した場合に別 wasm モジュールまたはホスト shim のどちらかから importObject 経由で供給すべき名前）と定義。重複を除いた全集合を以下に確定し、完全一覧を TSV に保存した。

| プラットフォーム | 未定義/import distinct | 内部（別モジュール wasm 化候補） | ホスト shim 側 | 主な内訳（distinct） |
|---|---:|---:|---:|---|
| Linux ELF (39 .so, 延べ 7,292) | **1,113** | 308 | **805** | glibc 497（libc 381, libpthread 71, libm 46, libdl 6, ld-linux 5, librt 1 ※重複あり）、libstdc++/C++ABI 162、SDL2 83、OpenAL 22、Fontconfig 15、FreeType 15、weak/CRT 10、libuuid 1 |
| Win32 PE (58, DLL 修飾 1,811) | **1,736** | 422 | **1,314** | Win32 system 1,141、CRT msvcrt 76、WINMM 34、mss32+binkw32 29、steam_api 25、D3D9/Vulkan/OpenGL/DXVK 9 |
| macOS Mach-O (47 dylib, 修飾 2,047) | **1,952** | 315 | **1,637** | macOS frameworks 848、libSystem 453、libstdc++ 242、third-party 62（libcef/Bink/Miles/libcurl/libz/libiconv）、OpenAL 28、libc++ 14、libgcc_s 9 |

- 完全一覧: `02-binary-census-abi-elf.tsv`（1,113 行）、`02-binary-census-abi-pe.tsv`（1,736 行）、`02-binary-census-abi-macho.tsv`（2,047 行、distinct 1,952）。
- **PE+ELF の combined distinct は 2,668 名（共通 181 名、ELF のみ 932、PE のみ 1,555）**。共通 181 名の主体は SteamAPI 25 名、Valve の tier0 系 API（LoggingSystem_*, Plat_*, *Msg 等）、D3D 系名（ELF の libdxvk/shaderapi が同名 ABI を参照）など。
- **ホストが必ず用意すべき主要 API 面（ELF 母体時）**: glibc/posix 497 名、libstdc++/C++ ABI 162 名、SDL2 83 名（DOM/Canvas/WebAudio/Gamepad/WebGPU-Vulkan 変換）、OpenAL 22 名、FreeType+Fontconfig 30 名、Steam API 25 名、dlfcn 6 名（dlopen の動的解決を host の virtual loader に置換）、weak linker 10 名（`__gmon_start__`, `_ITM_*`, `_Jv_RegisterClasses`, `_fltused` 等は no-op 可）。Valve 内部 308 名は tier0/vstdlib/steam_api 等の lifted wasm export で供給。
- **PE 母体時の追加面**: Win32 KERNEL32/USER32/GDI32 等 1,141 名、msvcrt 76 名、mss32/binkw32 29 名、D3D9/Vulkan/OpenGL 9 名、Valve 内部 422 名。Windows 版は SDL/OpenAL/FreeType を直接 import せず、Miles/Bink/CEF の置換方針と整合的。
- **Mach-O 母体時の追加面**: Apple フレームワーク 848 名（Carbon/AppKit/OpenGL/ApplicationServices 等）+ libSystem 453 名 + Objective-C/Cocoa 系。Linux より ABI 面が広く、移植シムの実装量は大きい。

## 5. 0.9 補強: Linux vs macOS vs Win32 の lift 適性比較

### 5.1 主要 3 モジュールの命令ミックス（同一 capstone 分類）

| ビルド | モジュール | 命令数 | x87 | x87% | SSE1 | SSE2 | lock付き | atomic系mn |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| ELF | engine | 1,484,415 | 2,020 | 0.14% | 70,003 | 11,789 | 331 | 346 |
| PE | engine | 1,207,947 | 26,034 | 2.16% | 54,931 | 3,895 | 170 | 239 |
| MachO | engine | 1,249,391 | 1,421 | 0.11% | 59,751 | 11,183 | 177 | 268 |
| ELF | client | 3,397,400 | 4,771 | 0.14% | 218,214 | 25,601 | 1,462 | 225 |
| PE | client | 2,484,017 | 23,954 | 0.96% | 204,252 | 23,826 | 195 | 240 |
| MachO | client | 2,809,673 | 3,928 | 0.14% | 197,357 | 24,590 | 495 | 252 |
| ELF | server | 2,774,207 | 3,753 | 0.14% | 180,536 | 17,366 | 1,129 | 101 |
| PE | server | 1,917,428 | 13,967 | 0.73% | 162,579 | 23,497 | 82 | 136 |
| MachO | server | 2,180,665 | 3,146 | 0.14% | 161,594 | 16,232 | 267 | 129 |

### 5.2 総合評価

| 観点 | Linux ELF (661) | macOS Mach-O (623) | Win32 PE (vendor/Portal 2) |
|---|---|---|---|
| 実行形式・bit | ELF32 i386 ET_DYN 39 本 / 88.2 MiB | Mach-O i386 47 本 / 120.5 MiB（6 fat） | PE32 i386 57 本 + x64 1 本 / 79.8 MiB（54 DLL+4 EXE） |
| シンボル名 | `.symtab` 38/39 も内部ローカル名は 3 本のみ。公開 C++ 名は rich | ローカル nlist 796,824（ソースパス・C++ 名含む） | COFF シンボル 0、export 3,603 名のみ |
| 例外/unwind | `.eh_frame` 39/39（DWARF CFI）、`.gcc_except_table` 38/39 | `__eh_frame` 42/47 | SEH (x86)、EXCEPTION dir は x64 のみ、LoadConfig 44 |
| TLS | 30/39（memsz 4〜28B、tdata 1 本のみ 4B） | 0/47（TLS セクション無し） | TLS dir 5/58 |
| リロケーション | 1,925,200 件、TEXTREL 35/39、`R_386_RELATIVE` 1,673,874 | dylib 標準（解析値: 各 dylib のシンボルテーブルに多量の local） | `.reloc` 58/58、IAT |
| x87（主要3本） | 0.14% / 0.14% / 0.14% | 0.11% / 0.14% / 0.14% | **2.15% / 0.96% / 0.73%** |
| 外部 ABI distinct | **1,113**（glibc 497 ほぼ POSIX で shim 化容易） | 1,952（Framework 848 が重い） | 1,736（Win32 1,141 が重い） |
| 同梱依存 | libSDL2/fontconfig/openal が 661 に不在 | libsdl2 同梱（未参照）、libcef 28MB 同梱 | mss32/binkw32/msvcrt 同梱、CEF 同梱 |
| 総評 | **lift 母体として妥当**。`.eh_frame`・x87 低・inline atomics 多・依存最小。Gate 0 では (1) `.symtab` 過信禁止、(2) 1.9M reloc/TEXTREL の処理、(3) libSDL2/GL/Steam shim の先行的検証が必要 | 名前復元は最も有利で x87 も低いが、Apple フレームワーク 848 名・TLS 0・Carbon/OpenGL 依存でホスト移植面が広い | x87 が 6〜15 倍、名前なし、SEH/Win32 API で lift 難度は高い。対照 baseline として妥当 |

### 5.3 未確定・Gate 0 への申し送り

1. **DR-001 の記述補正**: ELF の `.symtab` 残存は「セクションは有る」が、通常 Valve .so の内部関数名はほぼ残っていない（公開シンボルのみ）。「シンボル名が保留され lifter の関数名復元が容易」は「公開シンボル/エクスポート名」に限定して解釈すべき。必要なら macOS のローカル nlist を名前辞書として併用する案を検討。
2. **GL 経路**: `libtogl.so` は libGL を direct NEEDED せず dlopen/dlsym を持つが、文字列に libGL.so が無い。利用側の `SDL_GL_LoadLibrary`/`SDL_GL_GetProcAddress` (launcher/shaderapidx9/shaderapivk) が実体か、ToGL 内部の dlopen かは未確定。`libdxvk_d3d9.so` は `libvulkan.so*` を文字列参照（DT_NEEDED 無し）。
3. **欠落ライブラリ**: libSDL2-2.0.so.0 / libfontconfig.so.1 / libopenal.so.1 / libvulkan.so.1 / steamclient(_linux).so はデポに無い。Gate 0 で 32-bit 版の入手または wasm 側シムを用意する必要。
4. **WebAssembly セマンティクス**: ELF 側の x87 は全体 0.18% だが vaudio_speex (10.1%) / libMiles (4.2%) に局在。TLS 30 本は 4〜28B の小さい `.tbss` 中心（tdata は libmimalloc の 4B）で、`.init_array` 2,276 本の順序実行と TEXTREL 1.67M relative reloc の静的解決が lifter 要件になる。
5. **PE の x87 数値は命令グループ分類に基づく実測**。capstone の FPU グループには x87 のみが入り、SSE 系は別グループ。PE の `bad` は 42〜153 命令（skipdata/desync 程度）で統計への影響は軽微。

---
付録データ: `02-binary-census-elf-modules.tsv`（39 行、NEEDED/TLS/reloc/登録名）、`02-binary-census-abi-elf.tsv`（1,113）、`02-binary-census-abi-pe.tsv`（1,736）、`02-binary-census-abi-macho.tsv`（2,047 行、distinct 1,952）、`02-binary-census-isa.tsv`（ELF 39 + PE/MachO 各 3 行）。
