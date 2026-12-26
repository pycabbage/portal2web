# 検証 09 — SDL2 の実利用範囲と Web 向け SDL2 実装の評価

- 実施日: 2026-12-27
- 対象: `vendor/depots/661/27196539` の ELF 39 本（`bin/linux32/*.so` 36 + `portal2/bin/linux32/*.so` 3）および `docs/verification/02-binary-census-abi-elf.tsv`
- 参照: `docs/00-research-vendor-tree.md`, `docs/01-draft-approach.md`, `docs/03-decision-records.md`（DR-001/003/004/005）, `docs/verification/02-binary-census.md`, `docs/verification/04-graphics-abi.md`, `docs/verification/06-middleware-and-platform-libs.md`
- 手法: `readelf -W --dyn-syms/-r/-r -S/-l/--debug-dump=frames-interp`、`objdump -d`、Capstone 5.0.7（i386 逆アセンブリ + FDE 範囲突合）、`strings -a`、Python による再配置サイト集計。ベンダー配下は読み取り専用。動的実行は未実施（静的解析のみ）。
- 注: 本稿のモジュール内アドレスは各 `.so` の ELF VA。シンボル数・呼び出しサイト数は UND シンボルと `.rel.dyn`/`.rel.plt` の静的参照の計測値。

## 0. 結論サマリ

1. **SDL2 は音声専用ではない。** ELF 8 モジュールが SDL2 を NEEDED に持ち、未定義シンボルのユニオンは **83 シンボル**、静的呼び出し再配置は **432 サイト**（8 モジュール合計）。うち音声専用は `engine.so` の 4 関数（`SDL_OpenAudioDevice` / `SDL_CloseAudioDevice` / `SDL_PauseAudioDevice` / `SDL_GetCurrentAudioDriver`）だけで、残りはウィンドウ・ディスプレイモード・GL コンテキスト・Vulkan WSI・イベント/キー入力・マウス/カーソル・ゲームパッド/ハプティクス・クリップボード・BMP 画像読み込みに使われる。
2. **中核は 3 モジュール共有の SDL マネージャ層。** `launcher.so` / `shaderapidx9.so` / `shaderapivk.so` は同じ 48 シンボル・各 100 再配置サイトを持ち、関数サイズ・エラー文字列・`SDLMgrInterface001` 参照が一致する同一の静的 SDL マネージャコードを含む。`-opengl` では `SDL_GL_CreateContext` を通る ToGL/GL 経路、`-vulkan` では SDL ウィンドウのみ作って GL コンテキストを省略し、DXVK の SDL2 WSI（`libdxvk_d3d9.so` の `SDL_Vulkan_*`）に渡す。
3. **Web 向け既存 SDL2 実装の本命は Emscripten 公式 SDL2 ポートだが、そのままでは本件の ABI/実行基盤に合いにくい。** Emscripten ポートは上流 SDL2 2.32.10（zlib、SDL2 はメンテナンスモード）を Emscripten の HTML5/JS ランタイム前提でビルドする。WebGL 止まりで WebGPU は無く、Emscripten SDL2 バックエンドは `SDL_Vulkan_*` を実装しない。OffscreenCanvas + Worker は既知の未解決 EGL プロキシ問題（emscripten#24792、2026-01 時点 open）、音声は ScriptProcessorNode とメインスレッド前提の注意書き、Haptic はダミー、クリップボードは SDL 内部フォールバックのみ、カーソルは CSS/メインスレッド依存。SDL3 は 3.4.22（2026-12-01）には WebGPU GPU バックエンドが無く、プレビュー 3.5.2（2026-12-19）以降の main に実験的に入った段階で、Emscripten の sdl3 ポートは 3.4.2 固定で GPU バックエンド未搭載、かつ SDL2 ABI 非互換。
4. **WASI 向けの公式 SDL2/SDL3 バックエンドは存在しない**（SDL issue #6810 は 2023 年に inactive close）。`wasmcart-sdl2`（MIT、2026-12 更新）は wasmcart 独自フレームバッファ/音声リング向けの非標準 SDL2 バックエンドだが、DR-004 の WebGPU/OffscreenCanvas 構成にはそのまま乗らない。npm にブラウザ向け SDL2 ABI をそのまま提供するパッケージは見当たらない（`sdl2.c` 等は Node バインディング、`php-sdl-wasm` は PHP ランタイム同梱）。
5. **推奨: SDL2 は独自のホスト shim（83 シンボル）を Game Worker 内で実装する。** 理由は (a) 直接 API 面が 83 シンボルと小さく、大半は DOM/Worker/WebAudio/Gamepad/OffscreenCanvas への薄い状態橋渡しで済む、(b) `SDL_Event` 56 バイト等の 32-bit ABI をピンして一致させられる、(c) DR-004 の Worker + OffscreenCanvas + WebGPU ゼロコピー構成と衝突せず、wasm linear memory ビューをそのまま WebGPU/AudioWorklet に渡せる、(d) Emscripten SDL2 wasm を持ち込むと Emscripten JS グルー/独自 libc/スレッドモデルの二重ランタイムになり、Vulkan WSI と WebGPU、Worker 実行の不足を結局自前で埋めることになる。
6. **整合経路:** 描画は `docs/verification/04-graphics-abi.md` の結論に従い **`shaderapivk.so`（D3D9 COM）+ ホスト D3D9→WebGPU shim** を主経路とする。SDL shim は Worker 内で OffscreenCanvas を保持する「ウィンドウ」トークンを返し、レンダラ shim と同じサーフェス状態を共有する。DXVK を残す場合のみ `SDL_Vulkan_*` を Vulkan シム/サーフェストークンへ接続する（Vulkan→WebGPU の写像は別課題）。ToGL/GL 経路（`shaderapidx9.so`）を残す場合のみ `SDL_GL_*` を WebGL2 コンテキスト + 194 GL エントリの wasm thunk に接続する。
7. **Steam shim（25 シンボル + 偽 `ISteam*` vtable）は SDL2 より別軸のホスト実装課題**として §7 に概要のみ記す。優先度は SDL2/描画/音声の方が高い。

---

## 1. SDL2 は音声にのみ使用されているか — モジュール別の実測

### 1.1 要求シンボル数・静的呼び出しサイト数

`NEEDED` に `libSDL2-2.0.so.0` を持つのは 8 本。UND の `SDL_*` ユニオンは 83、再配置サイト（R_386_PC32 の call/jmp、および libdxvk の R_386_JUMP_SLOT 経由の `call SDL_*@plt`）は合計 432。**83 シンボルすべてが少なくとも 1 サイトの静的参照を持つ**（import だけの死んだシンボルはない）。

| モジュール | UND `SDL_*` | 静的参照サイト | 主な用途 |
|---|---:|---:|---|
| `launcher.so` | 48 | 100 | ウィンドウ生成、GL コンテキスト、イベントポンプ（キーボード/マウス/テキスト/ウィンドウ）、ディスプレイモード、カーソル/アイコン BMP、X11 ヒント |
| `shaderapidx9.so` | 48 | 100 | 上記と同一の SDL マネージャコード（`-opengl` 時は GL コンテキスト生成、ToGL 経路） |
| `shaderapivk.so` | 48 | 100 | 上記と同一コード（`-vulkan` 時は GL コンテキストを省略しウィンドウのみ。DXVK へ引き渡し） |
| `engine.so` | 17 | 29 | `CAudioDeviceSDLAudio`（SDL 音声）、ディスプレイ境界/モード、ウィンドウイベント注入、ウィンドウ枠/カーソル表示、ウィンドウ表示上げ |
| `inputsystem.so` | 22 | 47 | ジョイスティック/ゲームコントローラ、ハプティクス（ランブル）、ホットプラグ監視イベントウォッチ |
| `libdxvk_d3d9.so` | 16 | 33 | DXVK の SDL2 WSI: ダミー Vulkan ウィンドウ、Vulkan サーフェス生成、ディスプレイ列挙/フルスクリーン切替 |
| `vgui2.so` | 4 | 11 | クリップボード（取得/設定/有無）+ `SDL_free` |
| `vguimatsurface.so` | 1 | 12 | システムカーソル 12 種の生成（`SDL_CreateSystemCursor(0..11)`） |
| **ユニオン** | **83** | **432** | |

音声専用 4 シンボルは `engine.so` のみ。画面・入力・カーソル・クリップボード・ゲームパッド・GL/Vulkan の合計 79 シンボルが音声以外の実体を持つ。

### 1.2 逆アセンブリ・strings による用途確認

#### (1) `launcher.so` / `shaderapidx9.so` / `shaderapivk.so` — 共有 SDL マネージャ（各 48 シンボル / 100 サイト）

- 3 モジュールとも `SDLMgrInterface001` 文字列を持ち、`CreateInterface` 系の取得処理から参照される。対応する関数の FDE サイズは一致する（例: ウィンドウ生成関数 `launcher.so 0x37ba0` / `shaderapivk.so 0x81640` / `shaderapidx9.so 0x82b30` はすべて 1695 B、初期化関数 `0x38240` / `0x81ce0` / `0x831d0` はすべて 836 B、イベントポンプ `0x395f0` / `0x83090` / `0x84580` はすべて 1775 B）。同一の静的 SDL マネージャ実装が 3 本に埋め込まれていると判断する。
- **映像/GL:** `SDL_Init(0x20 = SDL_INIT_VIDEO)`（`launcher.so 0x3845b`）、`SDL_CreateWindow`（`0x37c98`）、`SDL_GL_LoadLibrary(NULL)`（`0x384da`）、`SDL_GL_SetAttribute`（`0x38036` ほかループ）、`SDL_GL_CreateContext`（`0x37d04`）、`SDL_GL_MakeCurrent`、`SDL_GL_GetProcAddress("glGetString"/"glGetIntegerv")`（`0x37d52`, `0x38165`）、`SDL_GL_SetSwapInterval`、`SDL_GL_SwapWindow`。エラー文字列 `SDL_Init(SDL_INIT_VIDEO) failed: %s`, `SDL_GL_LoadLibrary(NULL) failed: %s`, `Failed to create SDL window: %s`, `Failed to create GL context: %s`, `SDL failed to create GL compatibility profile (whichProfile=%x!`, `SDL_SetWindowGammaRamp failed: %d` を保持。
- **ウィンドウ/フルスクリーン:** `SDL_SetWindowDisplayMode`, `SDL_SetWindowFullscreen`, `SDL_SetWindowPosition`, `SDL_SetWindowGrab`, `SDL_GetWindowGrab`, `SDL_SetRelativeMouseMode`, `SDL_WarpMouseInWindow`, `SDL_ShowCursor`, `SDL_SetCursor`, `SDL_RaiseWindow`, `SDL_HideWindow`, `SDL_ShowWindow`, `SDL_SetWindowTitle`, `SDL_SetWindowIcon`。`CommandLine` で `-opengl` / `-vulkan` / `-noshaderapi` / `-gl_debug` / `-gl_dump_strings` を分岐し、`-vulkan` 経路では `SDL_GL_CreateContext` をスキップしてウィンドウのみ生成する。
- **イベント/入力（キーボード・マウス・テキスト）:** イベントポンプ関数 `launcher.so 0x395f0` が `SDL_PollEvent`（`0x39674`）をループし、`type` を `0x100`=SDL_QUIT、`0x200`=SDL_WINDOWEVENT、`0x300/0x301`=SDL_KEYDOWN/KEYUP、`0x303`=SDL_TEXTINPUT、`0x400`=SDL_MOUSEMOTION、`0x402`=SDL_MOUSEBUTTONUP、`0x403`=SDL_MOUSEWHEEL で分岐する（`0x39694` 以降の比較）。あわせて `SDL_SetModState`、`SDL_GetMouseState`、`SDL_WarpMouseInWindow` を呼び、SDL 入力イベントをエンジンの入力系へ変換する。SDL_Event の keysym 読み出しは 32-bit レイアウトの `+0x14`（sym オフセット）と整合する。
- **カーソル/アイコン:** `0x37130` が `SDL_RWFromFile("rb")` → `SDL_LoadBMP_RW` → `SDL_SetWindowIcon` → `SDL_FreeSurface` を実行し、`0x37190` が `.bmp` / `resource/cursor/cursor.res` から `SDL_CreateColorCursor` 用の BMP を読み込んで `SDL_FreeCursor` で解放する。文字列 `Failed to load image for cursor from %s: %s`, `Failed to load cursor from %s: %s`。
- **ヒント/ディスプレイ:** `SDL_SetHint("SDL_VIDEO_X11_XINERAMA"/"XRANDR"/"XVIDMODE")`（`0x385b8` ほか）、`SDL_GetNumVideoDisplays`、`SDL_GetDisplayBounds`、`SDL_GetDesktopDisplayMode`、`SDL_GetWindowDisplayIndex`、`SDL_GetCurrentVideoDriver`。これらはブラウザではno-op/仮想ディスプレイ情報で代替可能。

#### (2) `engine.so` — SDL 音声デバイス + ウィンドウ制御（17 シンボル / 29 サイト）

- **音声:** `0x2c9220`（`CAudioDeviceSDLAudio` 初期化）が `PULSE_PROP_application.name=Portal 2`, `PULSE_PROP_media.role=game` を `setenv` した後、`SDL_WasInit` → `SDL_InitSubSystem(0x10 = SDL_INIT_AUDIO)`（`0x2c9266`）→ `SDL_GetCurrentAudioDriver` → `SDL_OpenAudioDevice(NULL, 0, desired, obtained, 0)`（`0x2c930c`、`desired` の callback に `0x2c8e40` を設定）→ `SDL_PauseAudioDevice(dev, 0)`（`0x2c933f`）を呼ぶ。終了側は `0x2c9030` / `0x2c9120` / `0x2c9220` で `SDL_CloseAudioDevice` / `SDL_QuitSubSystem` を呼ぶ。失敗時は `SDLAUDIO: SDL_InitSubSystem(SDL_INIT_AUDIO) failed: %s`, `SDLAUDIO: SDL_OpenAudioDevice() failed: %s`。文字列 `Trying SDL Audio Interface`, `20CAudioDeviceSDLAudio`, `CAudioDeviceSDLAudio::SpatializeChannel`。**SDL_QueueAudio/SDL_LockAudio は import されていないので、SDL からのコールバック方式が前提**。なお `engine.so` は `vaudio_miles` / `VAudio002` 文字列も持ち、Miles 系は別系統として併存する。
- **ディスプレイ/ウィンドウ:** `0x57b4c0` が `SDL_GetCurrentDisplayMode` / `SDL_GetDisplayBounds` / `SDL_GetWindowDisplayIndex` を呼び、ConVar `sdl_displayindex` と `-negx` / `-negy` で画面境界を計算。`0x57b680` は `SDL_SetWindowBordered` を呼び `-noborder` を処理。`0x579d30` は `-noshaderapi` をチェックのうえ `SDL_GetWindowID` + `SDL_PushEvent` でイベントを注入する（`SDL_Event.type=0x200`=SDL_WINDOWEVENT、`windowID` を `+0x08`、`window.event=0x3`=SDL_WINDOWEVENT_EXPOSED に設定）。`0x57d7d0` は `SDL_RaiseWindow` への tail jump、`0x57daa0` は `SDL_ShowCursor` を 3 箇所で呼ぶ。`SDL_GetError` は音声初期化失敗のログ用（`0x2c9220`）。

#### (3) `inputsystem.so` — ゲームパッド/ジョイスティック/ハプティクス（22 シンボル / 47 サイト）

- 初期化 `0x127f0` が `SDL_SetHint("SDL_GAMECONTROLLERCONFIG", ...)`、`SDL_WasInit(0x2000)` / `SDL_InitSubSystem(0x2000 = SDL_INIT_GAMECONTROLLER)`、`SDL_InitSubSystem(0x1000 = SDL_INIT_HAPTIC)`（`0x1299b`）を実行し、`SDL_AddEventWatch(0x13040 コールバック)` でホットプラグを監視する。終了 `0x12b80` で `SDL_DelEventWatch` / `SDL_QuitSubSystem`。
- `SDL_NumJoysticks`, `SDL_IsGameController`, `SDL_JoystickNameForIndex`, `SDL_JoystickGetDeviceGUID`, `SDL_JoystickGetGUIDString`, `SDL_JoystickOpen/Close`, `SDL_JoystickInstanceID`, `SDL_GameControllerOpen/Close`, `SDL_GameControllerGetJoystick`, `SDL_HapticOpenFromJoystick`, `SDL_HapticRumbleInit/RumblePlay/Close`, `SDL_GetError` を各処理から呼ぶ。strings に `SDL_GAMECONTROLLERCONFIG`, `@joystick`, `joy_gamecontroller_config`, `Gamecontroller not found -- SDL_Init(SDL_INIT_GAMECONTROLLER) failed: %s.`, `Joystick init failed -- SDL_Init(SDL_INIT_HAPTIC) failed: %s.`, `Unable to initialize rumble for joystick #%i: %s`, `Detected supported joystick #%d ... maximum.`, `Got hotplug remove event ...`。
- **キーボード/マウスの SDL API は inputsystem には無い**。キーボード/マウス/テキストは前記 SDL マネージャの `SDL_PollEvent` 側で受ける構成。`-forcejoy` / `-nojoy` の CommandLine 分岐あり。

#### (4) `libdxvk_d3d9.so` — DXVK の SDL2 WSI（16 シンボル / 33 サイト）

- strings: `SDL2 WSI`, `SDL2 WSI: Failed to create dummy window.`, `SDL2 WSI: Failed to get instance extension count.`, `SDL2 WSI: Failed to get instance extensions.`, `SDL2 WSI: setWindowMode: SDL_GetClosestDisplayMode:`, `SDL2 WSI: setWindowMode: SDL_SetWindowDisplayMode:`, `SDL2 WSI: enterFullscreenMode: SDL_SetWindowFullscreen:`, `SDL2 WSI: leaveFullscreenMode: SDL_SetWindowFullscreen:`, `libvulkan.so` / `libvulkan.so.1`。
- `0x158310` が `SDL_CreateWindow(..., flags=0x10000008 = SDL_WINDOW_VULKAN(0x10000000) | SDL_WINDOW_HIDDEN(0x8))` でダミーウィンドウを作り、`SDL_Vulkan_GetInstanceExtensions` を 2 回呼んで必要インスタンス拡張を取得した後 `SDL_DestroyWindow` する。`0x18c000` が `SDL_Vulkan_CreateSurface(window, instance, &surface)` を呼ぶ（SDL_Window* は D3D9 側から渡されたウィンドウ）。
- `SDL_GetNumVideoDisplays`（8 サイト: `0x18b100` ほか）、`SDL_GetDisplayBounds` / `SDL_GetDisplayMode` / `SDL_GetCurrentDisplayMode` / `SDL_GetDesktopDisplayMode` / `SDL_GetClosestDisplayMode` / `SDL_GetWindowDisplayIndex` / `SDL_GetWindowSize` / `SDL_SetWindowSize` / `SDL_SetWindowDisplayMode` / `SDL_SetWindowFullscreen` / `SDL_GetError`（9 サイト）でディスプレイ列挙・モード切替・エラー報告。音声・入力 API は無い。

#### (5) `vgui2.so` — クリップボード（4 シンボル / 11 サイト）

- `0x25be0`, `0x25c30`, `0x25de0` が `SDL_HasClipboardText` → `SDL_GetClipboardText` → `SDL_free`（後者は `V_UTF8ToUnicode` へ変換）、`0x25c80` が `SDL_SetClipboardText`。strings: `SDL_HasClipboardText`, `SDL_GetClipboardText`, `SDL_SetClipboardText`, `SDL_free`, `SetClipboardText`, `V_UTF8ToUnicode`。テキスト入力のコピー/ペースト用途。

#### (6) `vguimatsurface.so` — システムカーソル（1 シンボル / 12 サイト）

- 単一関数 `0x69b80` が `SDL_CreateSystemCursor(id)` を id=0,1,2,...,11 の順で 12 回呼び、結果を `0x236c28` ほかのグローバル配列に保存する（`SDL_SYSTEM_CURSOR_ARROW` 〜 `SDL_SYSTEM_CURSOR_HAND` の 12 種）。他の SDL 機能は使わない。

---

## 2. SDL2 ホスト shim の必要 API 面（83 シンボル全リスト）

モジュール略号: **L** = `launcher.so` / `shaderapidx9.so` / `shaderapivk.so`（3 本は同一の 48 シンボル集合）、**E** = `engine.so`、**I** = `inputsystem.so`、**D** = `libdxvk_d3d9.so`、**V** = `vgui2.so`、**M** = `vguimatsurface.so`。

分類件数: コア/初期化 6、ウィンドウ 18、ディスプレイ 8、GL 9、Vulkan 2、イベント 6、マウス/カーソル 8、ゲームパッド/ハプティクス 15、オーディオ 4、クリップボード/メモリ 4、画像/RW 3（合計 83）。

### 2.1 分類サマリ

| 分類 | 件数 | シンボル |
|---|---:|---|
| コア/初期化/エラー/ヒント | 6 | `SDL_Init`, `SDL_InitSubSystem`, `SDL_QuitSubSystem`, `SDL_WasInit`, `SDL_GetError`, `SDL_SetHint` |
| ウィンドウ | 18 | `SDL_CreateWindow` 〜 `SDL_GetWindowID`（下表） |
| ディスプレイ/ビデオモード | 8 | `SDL_GetNumVideoDisplays` 〜 `SDL_GetWindowDisplayIndex`（下表） |
| GL コンテキスト | 9 | `SDL_GL_*` 9 関数 |
| Vulkan WSI | 2 | `SDL_Vulkan_GetInstanceExtensions`, `SDL_Vulkan_CreateSurface` |
| イベント/キーボード修飾 | 6 | `SDL_PollEvent`, `SDL_WaitEventTimeout`, `SDL_PushEvent`, `SDL_AddEventWatch`, `SDL_DelEventWatch`, `SDL_SetModState` |
| マウス/カーソル/相対モード | 8 | `SDL_GetMouseState`, `SDL_WarpMouseInWindow`, `SDL_ShowCursor`, `SDL_SetCursor`, `SDL_CreateColorCursor`, `SDL_CreateSystemCursor`, `SDL_FreeCursor`, `SDL_SetRelativeMouseMode` |
| ゲームパッド/ジョイスティック/ハプティクス | 15 | `SDL_NumJoysticks` 〜 `SDL_HapticClose`（下表） |
| オーディオ | 4 | `SDL_OpenAudioDevice`, `SDL_CloseAudioDevice`, `SDL_PauseAudioDevice`, `SDL_GetCurrentAudioDriver` |
| クリップボード/メモリ | 4 | `SDL_SetClipboardText`, `SDL_GetClipboardText`, `SDL_HasClipboardText`, `SDL_free` |
| 画像/RW（アイコン・カーソル） | 3 | `SDL_RWFromFile`, `SDL_LoadBMP_RW`, `SDL_FreeSurface` |

### 2.2 全 83 シンボル一覧と意味づけ

| 分類 | シンボル | 要求元 | 意味 / shim 実装上の意味 |
|---|---|---|---|
| コア | `SDL_Init` | L | サブシステム初期化。L は `SDL_INIT_VIDEO`(0x20) を渡す |
| コア | `SDL_InitSubSystem` | E,I | 追加初期化。E=`SDL_INIT_AUDIO`(0x10)、I=`GAMECONTROLLER`(0x2000) / `HAPTIC`(0x1000) |
| コア | `SDL_QuitSubSystem` | E,I,L | サブシステム終了（参照カウント管理） |
| コア | `SDL_WasInit` | E,I,L | 初期化済みサブシステム取得 |
| コア | `SDL_GetError` | E,I,L,D | 最後のエラー文字列返却。空でない固定/リングバッファ文字列を返す |
| コア | `SDL_SetHint` | I,L | ヒント設定。I=`SDL_GAMECONTROLLERCONFIG`、L=`SDL_VIDEO_X11_*`。Web では保持/無視 |
| ウィンドウ | `SDL_CreateWindow` | L,D | ウィンドウ生成。L は実画面、D は Vulkan ダミー（`WINDOW_VULKAN\|HIDDEN`）。Web では OffscreenCanvas トークンを返す |
| ウィンドウ | `SDL_DestroyWindow` | L,D | ウィンドウ破棄。トークン解放 |
| ウィンドウ | `SDL_ShowWindow` | L | 表示（Web では論理状態 + 必要なら canvas 表示） |
| ウィンドウ | `SDL_HideWindow` | L | 非表示 |
| ウィンドウ | `SDL_RaiseWindow` | E,L | 前面化/フォーカス要求 |
| ウィンドウ | `SDL_SetWindowTitle` | L | タイトル設定（`document.title` へ通知） |
| ウィンドウ | `SDL_SetWindowIcon` | L | BMP アイコン設定（favicon/論理保持） |
| ウィンドウ | `SDL_SetWindowPosition` | L | 位置設定（ブラウザでは主に無視/仮想座標） |
| ウィンドウ | `SDL_SetWindowSize` | L,D | リサイズ要求。OffscreenCanvas 解像度と連動 |
| ウィンドウ | `SDL_GetWindowSize` | L,D | 論理サイズ返却（canvas CSS/バッファサイズと SAB 共有可） |
| ウィンドウ | `SDL_SetWindowDisplayMode` | L,D | フルスクリーン用モード設定 |
| ウィンドウ | `SDL_GetWindowDisplayMode` | L | 現在のウィンドウモード取得 |
| ウィンドウ | `SDL_SetWindowFullscreen` | L,D | フルスクリーン切替。main thread の Fullscreen API へメッセージ |
| ウィンドウ | `SDL_SetWindowBordered` | E | 枠あり/なし切替（`-noborder`）。Web では論理保持 |
| ウィンドウ | `SDL_SetWindowGrab` | L | マウスグラブ（ポインタロック要求に翻訳） |
| ウィンドウ | `SDL_GetWindowGrab` | L | グラブ状態取得 |
| ウィンドウ | `SDL_SetWindowGammaRamp` | L | ガンマランプ設定。Web では no-op/状態保持 |
| ウィンドウ | `SDL_GetWindowID` | E | ウィンドウ ID 返却。E が SDL_PushEvent の window.event に使用 |
| ディスプレイ | `SDL_GetNumVideoDisplays` | L,D | 表示数。Web では 1（または main から共有したメタデータ数） |
| ディスプレイ | `SDL_GetDisplayBounds` | E,L,D | 表示境界（SDL_Rect）。E は解像度計算に使用 |
| ディスプレイ | `SDL_GetDesktopDisplayMode` | E,L,D | デスクトップモード（w/h/refresh/format） |
| ディスプレイ | `SDL_GetCurrentDisplayMode` | E,D | 現在モード（E は起動時解像度取得） |
| ディスプレイ | `SDL_GetDisplayMode` | D | 指定インデックスのモード列挙（DXVK のモード列挙） |
| ディスプレイ | `SDL_GetClosestDisplayMode` | D | 要求解像度に最も近いモード選択（DXVK フルスクリーン） |
| ディスプレイ | `SDL_GetCurrentVideoDriver` | L | ドライバ名文字列（例 `"emscripten"`/`"web"`） |
| ディスプレイ | `SDL_GetWindowDisplayIndex` | E,L,D | ウィンドウがある表示の index。E は `sdl_displayindex`、DXVK はアダプタ対応付け |
| GL | `SDL_GL_LoadLibrary` | L | GL ライブラリロード。Web では内部フラグ/WebGL2 初期化 |
| GL | `SDL_GL_UnloadLibrary` | L | アンロード |
| GL | `SDL_GL_GetProcAddress` | L | GL 関数名→関数ポインタ。ToGL は 194 名を要求（docs/04）。wasm thunk を返す |
| GL | `SDL_GL_SetAttribute` | L | GL コンテキスト属性設定（プロファイル/バッファ等） |
| GL | `SDL_GL_CreateContext` | L | GL コンテキスト生成。OffscreenCanvas の WebGL2 等へ接続 |
| GL | `SDL_GL_DeleteContext` | L | GL コンテキスト破棄 |
| GL | `SDL_GL_MakeCurrent` | L | コンテキストのカレント化 |
| GL | `SDL_GL_SetSwapInterval` | L | VSync 設定（adaption: rAF） |
| GL | `SDL_GL_SwapWindow` | L | フレーム提示。WebGL では no-op/`requestAnimationFrame` 同期、WebGPU 経路では提示は D3D9 shim 側 |
| Vulkan | `SDL_Vulkan_GetInstanceExtensions` | D | 必要 Vulkan 拡張名一覧返却。Vulkan シム/DXVK WSI 用 |
| Vulkan | `SDL_Vulkan_CreateSurface` | D | SDL_Window → VkSurfaceKHR 作成。ホストのサーフェストークンへ写像 |
| イベント | `SDL_PollEvent` | L | イベントキューから 1 件取り出す（非ブロック） |
| イベント | `SDL_WaitEventTimeout` | L | タイムアウト付き待機。Worker では `Atomics.wait` で実装可能 |
| イベント | `SDL_PushEvent` | E | イベント注入。E は SDL_WINDOWEVENT(0x200, EXPOSED=3) を注入 |
| イベント | `SDL_AddEventWatch` | I | イベント監視コールバック登録（I はホットプラグ監視 0x13040） |
| イベント | `SDL_DelEventWatch` | I | 監視解除 |
| イベント | `SDL_SetModState` | L | キー修飾状態設定（SDL_Event の keysym mod 反映） |
| カーソル | `SDL_GetMouseState` | L | マウス座標/ボタン状態取得（SAB の最新ポインタ状態から） |
| カーソル | `SDL_WarpMouseInWindow` | L | ポインタ位置ワープ要求（Pointer Lock 中は差分扱い） |
| カーソル | `SDL_ShowCursor` | E,L | カーソル表示/非表示（CSS cursor と SAB 状態） |
| カーソル | `SDL_SetCursor` | L | 現在カーソル設定（CSS cursor 名/画像へ） |
| カーソル | `SDL_CreateColorCursor` | L | BMP 画像 + hotspot からカラーカーソル生成 |
| カーソル | `SDL_CreateSystemCursor` | M | システムカーソル 0..11 生成（CSS cursor 名へ写像、M は 12 個保持） |
| カーソル | `SDL_FreeCursor` | L | カーソル解放 |
| カーソル | `SDL_SetRelativeMouseMode` | L | Pointer Lock API の要求/解除へ写像 |
| ゲームパッド | `SDL_NumJoysticks` | I | 接続ジョイスティック数 |
| ゲームパッド | `SDL_IsGameController` | I | GameController 対応判定 |
| ゲームパッド | `SDL_GameControllerOpen` | I | GameController オープン |
| ゲームパッド | `SDL_GameControllerClose` | I | クローズ |
| ゲームパッド | `SDL_GameControllerGetJoystick` | I | 対応 SDL_Joystick* 取得 |
| ゲームパッド | `SDL_JoystickOpen` | I | ジョイスティックオープン |
| ゲームパッド | `SDL_JoystickClose` | I | クローズ |
| ゲームパッド | `SDL_JoystickInstanceID` | I | インスタンス ID 取得 |
| ゲームパッド | `SDL_JoystickGetDeviceGUID` | I | デバイス GUID（16 B 構造体返却）取得 |
| ゲームパッド | `SDL_JoystickGetGUIDString` | I | GUID を文字列化（ログ/設定用） |
| ゲームパッド | `SDL_JoystickNameForIndex` | I | デバイス名取得 |
| ゲームパッド | `SDL_HapticOpenFromJoystick` | I | ジョイスティックからハプティクスオープン |
| ゲームパッド | `SDL_HapticRumbleInit` | I | ランブル初期化 |
| ゲームパッド | `SDL_HapticRumblePlay` | I | ランブル再生（`Gamepad.vibrationActuator` へ通知、非対応は成功 no-op/dummy） |
| ゲームパッド | `SDL_HapticClose` | I | ハプティクスクローズ |
| オーディオ | `SDL_OpenAudioDevice` | E | 音声デバイスオープン。SDL_AudioSpec（callback/userdata 含む）を受け取り obtained を返す |
| オーディオ | `SDL_CloseAudioDevice` | E | 音声デバイスクローズ |
| オーディオ | `SDL_PauseAudioDevice` | E | 一時停止/再開（0 で開始） |
| オーディオ | `SDL_GetCurrentAudioDriver` | E | ドライバ名文字列（例 `"webaudio"`） |
| クリップボード | `SDL_SetClipboardText` | V | クリップボード設定（`navigator.clipboard.writeText` へブリッジ、ローカルミラー更新） |
| クリップボード | `SDL_GetClipboardText` | V | クリップボード取得（SDL_malloc 相当の wasm メモリ確保文字列を返す） |
| クリップボード | `SDL_HasClipboardText` | V | テキスト有無 |
| クリップボード | `SDL_free` | V | `SDL_GetClipboardText` の返却メモリ解放 |
| 画像/RW | `SDL_RWFromFile` | L | ファイル読み取り RWops 生成（アイコン/カーソル BMP 用） |
| 画像/RW | `SDL_LoadBMP_RW` | L | BMP デコードして SDL_Surface 相当（不透明ハンドル）を返す |
| 画像/RW | `SDL_FreeSurface` | L | サーフェス解放 |

### 2.3 ABI 上の注意（32-bit i386 / wasm32）

- 元バイナリは ELF32 i386。ポインタ/関数ポインタは 32-bit。SDL2 は 2.0.x 内で ABI 互換を維持するが、shim は **SDL2 2.32.10 のヘッダ定義をピン**してレイアウトを一致させる必要がある（mac 同梱 `libsdl2-2.0.0.dylib` の LC_ID_DYLIB バージョンは `2.0.0`、ELF 側は SONAME `libSDL2-2.0.so.0` のみで実バージョン文字列なし。`SDL_Vulkan_*` を含むため libdxvk は少なくとも SDL 2.0.6 以降でビルド）。
- 構造体で実質的に ABI が効くもの:
  - **`SDL_Event`**: 32-bit では union の `padding[56]`（SDL_events.h 2.32.10）。`type` +0x00、`window.windowID` +0x08、`window.event` +0x0c、`key.keysym.sym` +0x14 等。`engine.so 0x579d30` が書く `type=0x200` / `windowID` / `event=3` と一致する。L のイベントポンプも同レイアウトで読む。
  - **`SDL_AudioSpec`**: 32-bit では `freq`(0, int)、`format`(4, Uint16)、`channels`(6)、`silence`(7)、`samples`(8, Uint16)、`padding`(10)、`size`(12, Uint32)、`callback`(16, ptr)、`userdata`(20, ptr)、合計 24 B。`engine.so 0x2c930c` は callback `0x2c8e40` を設定して渡すので、shim はこの関数ポインタを wasm コールバックとして呼び出す必要がある。
  - **`SDL_DisplayMode`**: 32-bit で 20 B（format/w/h/refresh_rate/driverdata）。`SDL_Rect` 16 B（x/y/w/h）。`SDL_JoystickGUID` 16 B（i386 SysV の構造体返却規約 = 隠し sret 引数）に注意。
  - `SDL_Window*`, `SDL_Cursor*`, `SDL_Joystick*`, `SDL_GameController*`, `SDL_Haptic*`, `SDL_RWops*`, `SDL_Surface*` は、本件の呼び出しパターンでは不透明ハンドルとして扱える（L は `SDL_Surface` を `SetWindowIcon`/`CreateColorCursor`/`FreeSurface` に渡すだけ、`SDL_RWops` は `SDL_LoadBMP_RW` に渡すだけ）。ホストは wasm メモリ上にトークン（または整数 ID）を割り当て、JS 側マップで実体を管理できる。
- コールバック: `SDL_AudioSpec.callback`、`SDL_AddEventWatch` のコールバック（I は `0x13040`）、`SDL_GL_GetProcAddress` が返す関数ポインタは、いずれも **wasm 内の関数ポインタ/テーブルインデックス**として呼べる形でホストが提供する必要がある（ホスト import 呼び出し規約と lifted wasm のスタック/レジスタ保存の整合が必須）。

---

## 3. Web 向けサードパーティ SDL2 実装の調査（2026-12-27 時点）

### 3.1 一覧評価

| 実装 / プロジェクト | 現状・ライセンス | WebGPU / OffscreenCanvas / Worker | DR-004（ゼロコピー）との整合 | 本件での扱い |
|---|---|---|---|---|
| **Emscripten 公式 SDL2 ポート**（`--use-port=sdl2` / `-sUSE_SDL=2`） | Emscripten main の `tools/ports/sdl2.py` は上流 SDL **2.32.10**（2025-09-01）をタグ固定で取得・ビルド（`sdl2` と `sdl2-mt` の 2 variant、`sdl2-mt` は PTHREADS=1）。SDL2 自体はメンテナンスモード（issue #6810 で slouken が 2023-11 に言及）だが `SDL2` branch は 2026-12-26 も commit あり。ライセンス zlib（Emscripten 側 MIT/NCSA）。 | **WebGL のみ**。GL は EGL→`emscripten_webgl`（`GL_ENABLE_GET_PROC_ADDRESS=1` 必須）。`SDL_Vulkan_*` は Emscripten ビデオドライバが `Vulkan_CreateSurface`/`Vulkan_GetInstanceExtensions` を設定しないため利用不可（`SDL_video.c` のチェックで generate 失敗）。WebGPU は Emscripten の別 port `emdawnwebgpu`（Emscripten 4.0.10+、Dawn の `webgpu.h` 実装）で別途使う形で、SDL2 とは未統合。Worker/OffscreenCanvas は `-sPTHREADS -sOFFSCREENCANVAS_SUPPORT -sPROXY_TO_PTHREAD` で対応するが、**EGL 呼び出しが常にメインスレッドへプロキシされ、ワーカー移譲 canvas で `getContext` 失敗**する open issue #24792（2026-01-22 更新、open）。`style.cursor` の OffscreenCanvas 問題 #16492（2022 close）あり。 | △ / ×。Emscripten の JS グルー経由の WebGL なので Worker 内レンダリング自体は可能だが、WebGPU ゼロコピーには直結しない。wasm メモリ参照を WebGPU に渡す経路は Emscripten の WebGPU port 側でも JS サンドボックス境界は残る。 | **第一候補の比較対象**だが、主経路としては不採用（後述）。仕様オラクル/フォールバックに保持 |
| **上流 SDL2 の Emscripten バックエンド** | SDL2 本体に同梱（`src/video/emscripten`, `src/audio/emscripten`, `src/joystick/emscripten`, `src/haptic/dummy`）。Emscripten ポートはこの上流ソースをビルドするだけ。zlib。 | 上記と同じ。ビデオは `#canvas` 固定（`wdata->canvas_id = SDL_strdup("#canvas")`）、`SDL_emscriptenmouse.c` は `Module['canvas'].style['cursor']` を MAIN_THREAD_EM_ASM で操作。オーディオは `ScriptProcessorNode`、ソース冒頭に「audio callback runs in main thread」前提の FIXME。Haptic は `haptic/dummy`（`SDL_SYS_HapticOpenFromJoystick` が失敗）で、ランブルは実質ダミー。クリップボードは Emscripten video にコールバック実装が無く、`SDL_clipboard.c` の SDL 内部文字列フォールバック。 | 同上 | 同上（実装ソースのリファレンスとして有用） |
| **Emscripten SDL3 ポート / SDL3** | SDL3 最新安定は **3.4.22**（2026-12-01）、プレビュー **3.5.2**（2026-12-19）。Emscripten `tools/ports/sdl3.py` は **3.4.2** 固定で、`gpu/*.c` のみビルドし `src/gpu/webgpu` は含まない（`SDL_build_config.h` も GPU バックエンド未定義）。一方 SDL 本体 main / preview-3.5.2 には **実験的 WebGPU GPU バックエンド** `src/gpu/webgpu` が入り、SDL3 3.6 向け `README-GPU-3.6.md` に WebGPU 制約（タイムスタンプ精度、頂点書き込み非対応等）の記載。issue #10768 は 2026-11-30 close。ライセンス zlib。 | SDL3 Emscripten ビデオは `SDL_VIDEO_WEBGPU` 用 `WGPU_CreateSurface` を持つ。ただし Emscripten ポート固定 3.4.2 では WebGPU バックエンド未搭載。SDL3 GPU WebGPU バックエンドは Emscripten では `emdawnwebgpu` が必要で、Emscripten ビルド時は Asyncify が要るとの記載がある。API は SDL2 と非互換（SDL_Init 戻り値、SDL_Event 型分離等）。 | SDL2 バイナリの ABI（SDL2 83 関数）にはそのまま使えない。将来の別実装リファレンス。 | 直接は不採用。設計参照（WebGPU バックエンドの制約把握） |
| **WASI / wasm32-wasi 向け SDL2** | 公式 SDL2/SDL3 に WASI バックエンドは無い（SDL `src/video` に `wasi` ディレクトリなし）。SDL issue #6810（wasm/wasi support?）は 2023-11 に inactive close、icculus は「SDL の多くのコードが Emscripten 前提」とコメント。WASI は `wasi-sdk` でビルドできるが、ブラウザ canvas/input/audio との接続はホスト import を自作する必要がある。 | WASI 標準には DOM/Canvas/WebAudio は無い。WASI 0.2/0.3 の議論はあるがブラウザ UI バインディングは未標準。 | ゼロコピー以前に Web API ブリッジが全て自作になる。 | 主経路としては不採用（Emscripten よりさらに低レベル） |
| **wasmcart-sdl2**（`wasmcart/wasmcart-sdl2`） | MIT License、最終 push 2026-12-09（star 0、誕生間もない）。wasmcart 独自のフレームバッファ/音声リング向け SDL2 バックエンド（`SDL_wasmcart_video.c`, `SDL_wasmcart_audio.c`, `SDL_wasmcart_joystick.c`）。ビルドは `build_sdl2_wc.sh` で Emscripten を使用。 | WebGL blit とソフトウェア framebuffer、音声リング、ゲームパッド対応。WebGPU 無し、OffscreenCanvas/Worker は wasmcart ホスト依存。 | ×/△。独自ホスト API 前提で DR-004 の WebGPU/OffscreenCanvas には直結しない。 | SDL2 バックエンドをホスト API へ写像する設計参考。実装そのものは流用不可 |
| **npm パッケージ** | ブラウザ向け SDL2 ABI wasm パッケージは見当たらない。`sdl2.c@2.0.7` は Node 向け SDL2 ラッパ（zlib 表記）、`@kmamal/sdl` は Node bindings、`php-sdl-wasm@0.2.0` は PHP wasm ランタイムに SDL2/image/mixer/ttf を同梱するもの（Apache-2.0 OR GPL-2.0-only）。Emscripten 公式 port 自体はツールチェーン組み込みで npm 配布ではない。 | Node 系はブラウザ Worker/OffscreenCanvas/WebGPU と無関係。`php-sdl-wasm` は Emscripten SDL2 を内部利用（ブラウザ PHP 向けで汎用 SDL2 ABI ライブラリではない）。 | — | 直接利用不可。npm 経由で SDL2 を引くより自前 shim が明確 |
| **その他**（`eliemichel/sdl2webgpu`, `sdl3webgpu`） | SDL2/SDL3 のウィンドウから **native WebGPU**（wgpu-native/Dawn）サーフェスを作る小さな拡張（MIT、sdl2webgpu 最終 push 2025-04、sdl3webgpu 2025-05）。SDL3 WebGPU に関して 2026-01 に保守停止を指摘するフォーラム投稿あり。 | 完全な SDL2 Web バックエンドではなく、C 側で WebGPU API を直接使うための補助。Emscripten/ブラウザ用の SDL_Vulkan 実装ではない。 | 参考程度 | — |

### 3.2 参考 URL

- Emscripten Building Projects（`--use-port=sdl2` の説明）: https://emscripten.org/docs/compiling/Building-Projects.html
- Emscripten SDL2 port ソース（VERSION 2.32.10, zlib, sdl2-mt variant）: https://github.com/emscripten-core/emscripten/blob/main/tools/ports/sdl2.py
- Emscripten SDL3 port ソース（VERSION 3.4.2, gpu/*.c のみ）: https://github.com/emscripten-core/emscripten/blob/main/tools/ports/sdl3.py
- Emscripten WebGPU ドキュメント / emdawnwebgpu: https://emscripten.org/docs/porting/multimedia_and_graphics/WebGPU-support.html , https://github.com/emscripten-core/emscripten/blob/main/tools/ports/emdawnwebgpu.py
- Emscripten コンパイラ設定（OFFSCREENCANVAS_SUPPORT, OFFSCREENCANVASES_TO_PTHREAD, PROXY_TO_PTHREAD 等）: https://emscripten.org/docs/tools_reference/settings_reference.html
- SDL2 upstream Emscripten バックエンド: https://github.com/libsdl-org/SDL/tree/SDL2/src/video/emscripten （`SDL_emscriptenvideo.c`, `SDL_emscriptenmouse.c`, `SDL_emscriptenopengles.c`）
- SDL2 upstream オーディオ（ScriptProcessorNode、メインスレッド前提 FIXME）: https://github.com/libsdl-org/SDL/blob/SDL2/src/audio/emscripten/SDL_emscriptenaudio.c
- SDL2 upstream `SDL_video.c`（Vulkan_CreateSurface 必須チェック）: https://github.com/libsdl-org/SDL/blob/SDL2/src/video/SDL_video.c
- SDL2 README-emscripten: https://wiki.libsdl.org/SDL2/README-emscripten
- SDL2 2.32.10 release: https://github.com/libsdl-org/SDL/releases/tag/release-2.32.10
- Emscripten issue #24792（Open, 2026-01-22 更新, EGL proxy × OFFSCREENCANVAS_SUPPORT × PROXY_TO_PTHREAD）: https://github.com/emscripten-core/emscripten/issues/24792
- Emscripten issue #16492（Closed 2022, style.cursor × OffscreenCanvas）: https://github.com/emscripten-core/emscripten/issues/16492
- SDL issue #6810（wasm/wasi support?, inactive close）: https://github.com/libsdl-org/SDL/issues/6810
- SDL3 release 3.4.22 / preview 3.5.2: https://github.com/libsdl-org/SDL/releases/tag/release-3.4.22 , https://github.com/libsdl-org/SDL/releases/tag/preview-3.5.2
- SDL3 WebGPU GPU バックエンド（main）: https://github.com/libsdl-org/SDL/tree/main/src/gpu/webgpu , https://github.com/libsdl-org/SDL/blob/main/docs/README-GPU-3.6.md
- SDL issue #10768（SDL3 GPU WebGPU backend tracking）: https://github.com/libsdl-org/SDL/issues/10768
- wasmcart-sdl2: https://github.com/wasmcart/wasmcart-sdl2
- WASI.dev languages: https://wasi.dev/languages
- sdl2webgpu: https://github.com/eliemichel/sdl2webgpu , sdl3webgpu: https://github.com/eliemichel/sdl3webgpu
- npm: https://www.npmjs.com/package/sdl2.c , https://www.npmjs.com/package/php-sdl-wasm
- DXVK SDL2 WSI（upstream）: https://github.com/doitsujin/dxvk/blob/1a5919b7/src/wsi/sdl2/wsi_platform_sdl2.cpp

---

## 4. 既存実装を wasm ビルドして使う場合の具体的不適合

1. **実行基盤の二重化**: Emscripten SDL2 は wasm バイナリ単体ではなく、Emscripten の JS ライブラリ（`emscripten_set_canvas_element_size`, `emscripten_webgl_*`, `SDL2.audio` JS オブジェクト、HTML5 イベント登録、`MAIN_THREAD_EM_ASM`）と Emscripten の libc/スレッド初期化を前提にする。本プロジェクトの lifted ELF→wasm（`docs/01`, DR-005）は自前ホスト importObject で動かすため、SDL2 を side module として持つと Emscripten ランタイム/JS グルー/別メモリ空間のブリッジが増える。`-sSTANDALONE_WASM` でも Emscripten の DOM/GL/audio バインディングは JS グルー依存のまま。
2. **83 シンボル中、Emscripten SDL2 の機能差**:
   - `SDL_Vulkan_GetInstanceExtensions` / `SDL_Vulkan_CreateSurface`: Emscripten ビデオドライバに実装がなく失敗する。DXVK を wasm ビルドして SDL2 上で動かす場合、結局 `SDL_Vulkan_*` をホスト shim で補う必要がある（Vulkan→WebGPU 写像も別途）。
   - `SDL_GL_*`: Emscripten の GL は WebGL であり、WebGPU 経路のゼロコピー描画とは別系統。ToGL ルートなら使える可能性があるが、GL 2.0 + GLSL 1.20 + 拡張/FBO/fence/S3TC を要求し、WebGL2 との差異検証が別途必要（docs/04）。
   - `SDL_CreateSystemCursor`/`SDL_CreateColorCursor`/`SDL_ShowCursor`: CSS cursor と `Module.canvas.style` のメインスレッド操作。OffscreenCanvas / Worker では `style.cursor` 問題とメインスレッドプロキシの制約。
   - `SDL_AddEventWatch`/`SDL_DelEventWatch`: Emscripten SDL2 では動くが、ホットプラグ通知はブラウザのゲームパッドイベントポーリングに依存。
   - `SDL_HapticOpenFromJoystick`/`HapticRumble*`: `haptic/dummy` がビルドされ、ランブルは失敗/未対応（I の警告ログ経路に入る）。
   - クリップボード: Emscripten バックエンドは `navigator.clipboard` を呼ばず SDL 内部のメモリ文字列フォールバックのみ。
   - 音声: ScriptProcessorNode とメインスレッド audio callback 前提（FIXME）。DR-004 の Worker 実行ではコールバックがメインスレッド/ワーカーのどちらで走るか設計を合わせる必要があり、再生開始のユーザー操作（autoplay policy）も main thread 側の UI が必要。
   - メインループ: SDL2 README の通り、Emscripten では `main()` の無限ループを `emscripten_set_main_loop` に変える前提。`SDL_GL_SwapWindow` はメインループから戻るまで画面に反映されない。engine 側の同期ループ/`SDL_WaitEventTimeout` と相性が悪く、Asyncify の導入も検討される。
3. **DR-004 ゼロコピーとの整合**: Emscripten SDL2 の WebGL 経路は「wasm→Emscripten JS グルー→WebGL」で完結し、WebGPU の wasm linear memory 直接ビュー（`GPUQueue.writeBuffer/writeTexture` への ArrayBufferView 参照渡し）を使う構成にはならない。一方、ホスト shim なら Engine Worker 内で `Uint8Array/DataView` をそのまま WebGPU/AudioWorklet に渡せる（コピーはブラウザ内部のステージングのみ、docs/04 #10 と同じ整理）。
4. **ABI 互換の利点はある**: Emscripten SDL2 を SDL2 ABI そのままで wasm ビルドすれば `SDL_Event`/`SDL_AudioSpec` は完全一致する。ただし本件は 83 シンボルしか使わず、その大半は状態管理なので、構造体定義だけホスト側でピンすれば十分に再現可能。

---

## 5. 推奨する構成案（独自ホスト shim）

### 5.1 基本方針

- **SDL2 は 83 シンボルのホスト shim を `app/src/host/sdl`（TS/JS）または Rust/Worker ホストで実装**する。lifted wasm の import 表には 83 個の `SDL_*` を名前解決で並べる。ホスト shim は Game Worker 内で実行し、wasm linear memory（SAB）への直接ビューで入出力する。
- **main thread は「DOM ブローカー」**: OffscreenCanvas を一度だけ Worker へ transfer（DR-004）。DOM イベント（keydown/keyup/textinput/mouse/pointer/wheel/focus/blur/resize/visibility）、Pointer Lock（`canvas.requestPointerLock`）、Fullscreen API（`requestFullscreen`）、CSS cursor、クリップボード（`navigator.clipboard`）、AudioContext/AudioWorklet、Gamepad ポーリング（Worker から `navigator.getGamepads` が使えない環境の場合は main で rAF ポーリング）を担当し、小さな制御レコードを SAB/MessagePort で Worker に渡す。ピクセルは main を通らない。
- **Worker 側 SDL shim**:
  - イベント: 固定容量の SAB イベントリング（main→worker）＋Worker 内の `SDL_Event` ソフトウェアキュー（`SDL_PushEvent`/`SDL_AddEventWatch`/`SDL_PollEvent`/`SDL_WaitEventTimeout`）。`WaitEventTimeout` は Worker の `Atomics.wait` で待機。`SDL_Event` 56 B レイアウトを完全一致させ、engine の `SDL_WINDOWEVENT_EXPOSED` 注入も受理。
  - 入力: main から正規化したキー/スキャンコード/`SDL_Keycode`/mod、マウス絶対座標・クリック・ホイール、Pointer Lock 中の相対差分を SAB に書き込む。`SDL_GetMouseState`、`SDL_SetRelativeMouseMode`、`SDL_WarpMouseInWindow`、`SDL_SetModState` は SAB 状態と main への制御要求で実装。Pointer Lock はユーザー操作が必要なので、起動時または最初のクリックで main が要求する。
  - ゲームパッド: Gamepad API のスナップショットから `SDL_NumJoysticks`/`SDL_IsGameController`/`SDL_GameControllerOpen` 等を合成。GUID/名前は Gamepad の id/vendor/product から決定的に生成。`SDL_HapticRumblePlay` は `Gamepad.vibrationActuator.playEffect` を main 経由で要求し、非対応は成功扱い（I の警告を避ける）。ホットプラグは main の `gamepadconnected/disconnected` をイベントとして注入し、`SDL_AddEventWatch` コールバックを Worker から呼ぶ。
  - 音声: `SDL_OpenAudioDevice` で `SDL_AudioSpec` を読み（callback/userdata 含む）、`obtained` を書き戻す。SAB の PCM リングを確保し、Worker 側で engine の音声コールバック（例: `0x2c8e40`）を呼んで PCM を満たす（例: 10〜20 ms 周期）。main thread の `AudioContext` + `AudioWorkletProcessor` が SAB リングを読み出して出力する（AudioContext を Worker で使える環境でも基本は main 側でよい）。autoplay 制限は main の「クリックして開始」UI で `AudioContext.resume()` する。`Pause/Close/Quit` と `SDL_GetCurrentAudioDriver`（`"webaudio"`）を実装。音声のみ SAB 経由で、ピクセルは送らない。
  - クリップボード: VGUI の呼び出しは同期 API。`SDL_SetClipboardText` は Worker ローカル文字列バッファを更新しつつ main に `navigator.clipboard.writeText` を依頼。`SDL_GetClipboardText`/`SDL_HasClipboardText` は main がユーザー操作/フォーカス時に更新する SAB ミラーを読む（権限エラー時は内部クリップボードにフォールバック）。返却文字列は wasm メモリ確保（`SDL_free` で解放）。
  - カーソル/ウィンドウ: `SDL_CreateSystemCursor(0..11)` は CSS cursor 名へ写像（arrow/default, ibeam/text, wait, crosshair, waitarrow/progress, nwse-resize, nesw-resize, ew-resize, ns-resize, all-scroll, not-allowed, pointer）。`SDL_CreateColorCursor` は BMP デコード結果（ホットスポット含む）を main に送り CSS cursor の data URL か `ImageBitmap` で適用。`SDL_LoadBMP_RW` は簡易 BMP デコーダ（24/32 bit, top-down/bottom-up）を Worker に置く。ウィンドウ API はトークン + SAB の論理状態（サイズ/フルスクリーン/枠/タイトル）で管理し、必要操作だけ main にメッセージ。
  - ディスプレイ: `screen.width/height/devicePixelRatio` を main から SAB に共有し、1 ディスプレイとして返す。`SDL_GetDisplayMode`/`GetClosestDisplayMode` は候補モード（物理解像度/DPR 由来）を合成。E の `sdl_displayindex`、DXVK の表示列挙（DXVK を残す場合）が破綻しない値を返す。
- **描画経路との接続**:
  - **WebGPU 主経路（推奨）**: `shaderapivk.so` は `-vulkan` で SDL ウィンドウだけ作る（GL コンテキストは作らない）。ホストは `SDL_CreateWindow` で **OffscreenCanvas を所有する Worker 内のウィンドウトークン**を返し、`Direct3DCreate9` を提供するホスト D3D9→WebGPU COM shim（docs/04 #7 の方針）が同じトークンを描画先として WebGPU デバイス/サーフェスを初期化する。`SDL_Window*` をそのまま COM shim が受け取れるよう、ウィンドウトークンとサーフェス状態を共有する。`SDL_GL_*` は `-vulkan` では使われない。DXVK を残す場合のみ `SDL_Vulkan_GetInstanceExtensions`/`SDL_Vulkan_CreateSurface` を Vulkan シム向けサーフェストークンで実装（DXVK の SDL2 WSI はダミーウィンドウとサーフェス生成だけに SDL を使う）。
  - **ToGL/GL 経路（副/フォールバック）**: `shaderapidx9.so` では Worker 内で OffscreenCanvas に WebGL2 コンテキストを作り、`SDL_GL_GetProcAddress` が返す関数ポインタを wasm テーブル/ホスト import の thunk にする（ToGL が必要とする 194 GL 名、docs/04）。`SDL_GL_SwapWindow` は rAF 同期/no-op、`SDL_GL_SetSwapInterval` は rAF/制御。GLSL 1.20→GLSL ES 3.0/WebGPU の変換は別課題（docs/05）。
  - **ゼロコピー**: WebGPU 主経路では、レンダラ shim は wasm linear memory の `Uint8Array/ArrayBufferView` を `GPUQueue.writeBuffer`/`writeTexture` にそのまま渡す（JS サンドボックス境界の参照渡し、コピーなし）。SDL shim はフレームバッファのピクセルに触れず、OffscreenCanvas の表示・サイズ・入力・音声リングだけを扱う。main thread は画素配列を受け取らない（DR-004 遵守）。

### 5.2 実装ステップと検証

1. Phase 0: 83 import の型付きスタブ（すべて戻り値/エラーを返す）を Game Worker に用意し、lifted engine/shaderapi が SDL import 未解決で止まらないこと、`SDL_Event`/`SDL_AudioSpec` のオフセットを実 lifted コード（`0x579d30`, `0x2c930c` 等）で検証する。
2. Phase 1: `SDL_Init/Quit/WasInit/GetError/SetHint`、ウィンドウ/ディスプレイ、イベントキュー、カーソル、クリップボードを実装し、launcher のウィンドウ生成・イベントポンプを静的/動的に通す。
3. Phase 2: inputsystem（Gamepad API + hotplug イベントウォッチ）、vguimatsurface の 12 システムカーソル、vgui2 クリップボードを実装。
4. Phase 3: SDL 音声（Worker callback → SAB PCM → main AudioWorklet）を実装し、engine の `CAudioDeviceSDLAudio` 初期化ログ/波形で検証。
5. 比較用に Emscripten SDL2 (2.32.10) の同一シナリオ（イベント種別、SDL_AudioSpec obtained 値、BMP カーソル、クリップボード、フルスクリーン）をオラクルとして小さなハーネスで実行し、挙動差をテストに固定する。

---

## 6. 未確定事項・リスク

- 実バイナリの動的実行は未実施。実際に実行される分岐（`-opengl`/`-vulkan`/`-noshaderapi`、`SDL_ShowCursor` の条件、engine が Miles と SDL 音声のどちらを既定で使うか、Gamepad/Haptic の到達性）は Gate 0 の実行トレースで確認する。静的には `CAudioDeviceSDLAudio` の初期化コードと全 83 シンボルの参照を確認済み。
- SDL2 の実バージョンは ELF に埋まっていない。SDL2 2.0.x ABI 互換を前提に 2.32.10 ヘッダで shim をピンし、`SDL_Event`/`SDL_AudioSpec`/`SDL_DisplayMode`/`SDL_JoystickGUID` の 32-bit オフセットを lifted コードの即値と突合する必要がある。
- `SDL_AddEventWatch` コールバックや `SDL_AudioSpec.callback` はホスト→wasm の再入呼び出しになる。lift された wasm のスタック/レジスタ保存と `Atomics.wait` 中の割り込み可否を Phase 0 で検証する。
- Pointer Lock / Fullscreen / Clipboard はユーザー操作・権限・ブラウザ差の影響を受ける。フォールバック（内部クリップボード、カーソル CSS 名、フルスクリーン不可時の論理状態）を用意する。
- 音声出力の SAB リングは main AudioWorklet との遅延・underrun を監視する。engine 側の callback が main thread を期待しない（Worker 内で完結）ことを確認する。
- `SDL_GL_GetProcAddress` の 194 GL thunk / D3D9 COM vtable の wasm 内関数ポインタ提供は docs/04 のホスト shim 設計と統合する。DXVK を wasm lift する場合は Vulkan 255 関数の写像が別途必要になる。

---

## 7. Steam shim の概要設計（軽く）

`docs/verification/06-middleware-and-platform-libs.md §2.1–2.2` の通り、ゲーム全体が直接要求する Steam シンボルは **25 個**（engine 19 / client 11 / server 13 の交差）。`libsteam_api.so` を丸ごと lift せず、ホスト側で C 関数 25 個 + 偽 `ISteam*` インターフェース vtable を提供する方針が妥当。

- **C 関数 25 個の分類**:
  - 初期化/識別: `SteamAPI_InitSafe`, `SteamAPI_Shutdown`, `SteamAPI_RestartAppIfNecessary`, `SteamAPI_GetSteamInstallPath`, `SteamInternal_ContextInit`, `SteamInternal_GameServer_Init`, `SteamGameServer_Shutdown`
  - ハンドル/状態: `SteamAPI_GetHSteamUser`, `SteamAPI_GetHSteamPipe`, `SteamGameServer_GetHSteamUser`, `SteamGameServer_GetHSteamPipe`, `SteamGameServer_GetIPCCallCount`
  - コールバック: `SteamAPI_RegisterCallback`, `SteamAPI_UnregisterCallback`, `SteamAPI_RegisterCallResult`, `SteamAPI_UnregisterCallResult`, `SteamAPI_RunCallbacks`, `SteamGameServer_RunCallbacks`, `SteamAPI_SetTryCatchCallbacks`
  - クラッシュ: `SteamAPI_UseBreakpadCrashHandler`, `SteamAPI_SetMiniDumpComment`, `SteamAPI_WriteMiniDump`
  - インターフェース取得: `SteamInternal_CreateInterface`, `SteamInternal_FindOrCreateUserInterface`, `SteamInternal_FindOrCreateGameServerInterface`
- **vtable/インターフェース設計**: `SteamInternal_CreateInterface`/`FindOrCreate*` は `SteamClient020` 等の文字列で C++ オブジェクトの vtable を返す。ゲームが実際に呼ぶメソッド集合は文字列と動的トレースで確定する（`ISteamClient`/`ISteamApps`/`ISteamUser`/`ISteamUtils`/`ISteamFriends`/`ISteamUserStats`/`ISteamRemoteStorage`/`ISteamMatchmaking`/`ISteamGameServer` 等）。ホストは wasm 線形メモリにオブジェクト領域と vtable 配列を確保し、各エントリに wasm テーブル内のトランポリン（ホスト import 呼び出し）を置く。i386 SysV のメソッド呼び出し（`this` が第 1 スタック引数、呼び出し側で `add esp` する cdecl 相当）と lifted wasm の呼び出し規約を合わせる必要がある。MVP は `SteamAPI_RestartAppIfNecessary=0`、`InitSafe` 成功、`RunCallbacks` no-op、ユーザー/フレンド/実績/クラウド系は既定値返却（実績はローカル JSON / OPFS 保存も選択可）、「セーブ/接続」は失敗を返してシングルプレイ継続、が現実的。
- **リスク**: 25 個の直接シンボル以上に、`ISteam*` vtable 経由のメソッド数と引数 ABI が未確定。まず動的トレースで `SteamInternal_CreateInterface` 以降の呼び出し回数を取得し、メソッド単位でスタブを追加する。Steam shim は SDL2/グラフィックスの主経路と独立しており、SDL2 shim 完成後に着手する。

---

## 付録: 再現コマンド（抜粋）

```bash
B=vendor/depots/661/27196539/bin/linux32
# NEEDED と SDL_* UND シンボル
for f in "$B"/*.so vendor/depots/661/27196539/portal2/bin/linux32/*.so; do
  readelf -d "$f" 2>/dev/null | rg -q 'libSDL2' && {
    echo "=== $(basename "$f") ==="
    LC_ALL=C readelf -W --dyn-syms "$f" | rg ' UND SDL_'
  }
done
# 再配置サイト（PC32 は .rel.dyn、dxvk は JUMP_SLOT/.plt 経由）
readelf -W -r "$B/launcher.so" | rg 'SDL_'
readelf -W -r "$B/inputsystem.so" | rg 'SDL_'
# イベント種別・window event 注入の確認
objdump -d --start-address=0x395f0 --stop-address=0x39840 "$B/launcher.so"
objdump -d --start-address=0x579d30 --stop-address=0x579da3 "$B/engine.so"
# 音声 SDL_InitSubSystem(0x10)/OpenAudioDevice
objdump -d --start-address=0x2c9220 --stop-address=0x2c949e "$B/engine.so"
# vguimatsurface の 12 カーソル生成
objdump -d --start-address=0x69b80 --stop-address=0x69c70 "$B/vguimatsurface.so"
# DXVK SDL2 WSI のダミーウィンドウ / Vulkan サーフェス
objdump -d --start-address=0x158310 --stop-address=0x158480 "$B/libdxvk_d3d9.so"
objdump -d --start-address=0x18c000 --stop-address=0x18c030 "$B/libdxvk_d3d9.so"
# strings 証拠
strings -a "$B/engine.so" | rg 'SDLAUDIO|CAudioDeviceSDLAudio|Trying SDL Audio'
strings -a "$B/inputsystem.so" | rg 'SDL_GAMECONTROLLERCONFIG|SDL_Init\\(SDL_INIT_HAPTIC|hotplug'
strings -a "$B/libdxvk_d3d9.so" | rg 'SDL2 WSI|libvulkan'
```

（注: 上記の実行アドレスはローカル `.so` の VA。集計スクリプトは `/tmp/opencode` に一時作成し、ベンダー配下へは書き込んでいない。）