# SDL2 / Steam ホスト shim ABI 仕様（Game Worker 内・ゼロコピー志向）

- 日付: 2026-12-27
- 関連: `docs/verification/09-sdl2-usage-and-web-implementations.md` (以下 V09), `docs/verification/06-middleware-and-platform-libs.md` (V06), `docs/verification/08-vendor-demo-steam-api.md` (V08), `docs/03-decision-records.md` DR-004 / DR-006 / DR-008 / DR-010, `docs/04-app-architecture.md`
- 実装: `app/src/host/sdl/*`, `app/src/host/steam/*`（本仕様と同時着手した TS モジュール。単体テスト付き）
- 方針: 元バイナリは ELF32 i386 のまま lift し、SDL2 2.32.10 / Steamworks 2011 世代の i386 ABI をホスト側でピンする。Emscripten SDL2 は持ち込まない（DR-010）。

---

## 1. ABI の基準と wasm↔JS 境界ルール

### 1.1 i386 SysV 呼び出し規約（SDL / Steam の C API）

- すべて **cdecl**: 引数は右から左へ 4 バイト単位でスタックに積み、戻り値は `eax`。スタック解放は呼び出し側（`add esp, N`）。i386 なのでポインタ・`int`・関数ポインタは 32-bit（wasm32 の i32 と同幅）。
- `uint64` / `int64`（Steam の `SteamAPICall_t`, `CSteamID` など）は i386 SysV では 4 バイト境界の 2 スロットに置き、戻り値は `edx:eax`（eax=下位 32bit, edx=上位 32bit）。lifter は wasm32 の i64 または i32 ペアへ正規化する。
- `float` / `double` 引数はスタック渡し（4/8 バイト）。`float` 戻り値は i386 SysV では `st(0)`（x87）だが、Portal 2 が使う SDL/Steam の関数で float を返すものはない（`SDL_HapticRumblePlay` は float **引数**）。
- `bool` 戻り値（C++ の `bool`, Win32 の `SDL_bool` は `int`）は、C++ `bool` は `al` のみ有効、`SDL_bool` は 32-bit `eax`。ホスト import は i32 を返し、lifter 側で `bool` 呼び出しサイトが `al` を参照する場合は下位 8bit を保つ（0/1 のみ返す）。
- 構造体戻り値（`SDL_JoystickGUID` 16B など）は **hidden sret ポインタ**が第 1 引数（スタック先頭）に入り、callee が `eax` にそのポインタを返す。i386 SysV では callee が hidden 引数を `ret $4` で落とす。lifted wasm の import 境界では `(sretPtr, explicitArgs...) -> sretPtr` として扱う。
- 構造体を値で渡す引数（`SDL_JoystickGetGUIDString(SDL_JoystickGUID guid, char*, int)`）は 16B を 4×i32 ワードとしてスタックに積む。import 境界では `(g0,g1,g2,g3, bufPtr, cb)` に平坦化する（リトルエンディアン）。
- **C++ メソッド**: Linux ELF は GCC ビルドなので **cdecl + `this` 第1引数**（MSVC の thiscall/ecx ではない。V08 の demo DLL は参照用）。vtable はオブジェクト先頭のポインタが指す 32-bit 関数ポインタ配列。
- スタックアラインメント: i386 SysV は呼び出し直前 16B 境界（SSE 用）を要求するが、引数領域そのものは 4B 境界。lifter/ホスト trampoline は wasm の i32 境界で受け、構造体オフセットは i386 ヘッダ定義を絶対視する（wasm32 の自然アラインメントに合わせない）。
- エンディアンはリトルエンディアン固定。すべての wasm メモリアクセスは境界検査し、0 ポインタは NULL として扱う（文字列は `""`、書き込み先なら no-op/-1）。

### 1.2 lifted wasm linear memory と SAB

- `WasmMemory` は `WebAssembly.Memory` または `ArrayBuffer|SharedArrayBuffer` をラップし、`memory.grow` 後は必ず `buffer` を取り直して view を再生成する。ホストは wasm メモリの view を呼び出しをまたいで保持しない。
- 既定の lifted wasm linear memory は **非共有**。DR-004 のゼロコピー要件は「ピクセルを main に送らない」「WebGPU には wasm メモリの ArrayBufferView を参照渡しする（ブラウザ内部ステージング以外コピーなし）」であり、制御・音声は別途 **SAB** で共有する。
- 音声 PCM は SAB PCM リング（§4.5）で main の AudioWorklet と共有する。wasm の audio callback は wasm メモリ上のスクラッチへ書き、Worker が SAB リングへ 1 チャンクコピーする（再生周期程度の小コピーで、ピクセルは通らない）。全 wasm を `WebAssembly.Memory({shared:true})` でインスタンス化できれば AudioWorklet が wasm メモリを直接読めるが、lifted wasm の TLS/アトミック前提と Safari 互換が未確定なため MVP は非共有 + SAB リングを採用する。
- **SAB/イベント/リングのメモリ順序**: 書き手はレコード全体を書いてから `Atomics.store` でヘッド/テールを更新し、`Atomics.notify` する。読み手は `Atomics.load` で長さを確認してからペイロードを読む（release/acquire）。リング容量は 2 の冪（events=64, audio=65536B）で、スロットは `index & (capacity-1)`。
- **Atomics.wait は Worker のみ**（main thread では不可）。Worker の `SDL_WaitEventTimeout` は SAB イベントヘッドの futex を上限 50ms スライスで `Atomics.wait` し、タイムアウト/通知で再ポーリングする。main/AudioWorklet は `Atomics.wait` せずポーリングまたは `Atomics.notify` のみ行う。`crossOriginIsolated` 必須（COOP/COEP はインフラ設定待ち、docs/04 §8）。
- **再入**: `SDL_AddEventWatch` の filter、`SDL_AudioSpec.callback`、`SDL_GL_GetProcAddress` が返す関数ポインタは host→wasm 再入。wasm が import 実行中に host が別 export を呼ぶ形になるため、lifter の呼び出し規約ラッパー（スタック/レジスタ退避）経由で呼び、再入中に wasm メモリを grow させない。EventWatch は `invokeEventWatch(filter, userdata, eventPtr)` フック、AudioCallback は `invokeAudioCallback(callback, userdata, pcmPtr, lenBytes)` フックとして実装している。
- **未定義 import で止めない**: 83 SDL + 25 Steam の全 import を名前解決で並べ、未実装経路も安全な既定値を返す（§5, §7）。クラッシュを避けるため、ホストは例外を投げずエラー文字列/戻り値に変換する。

---

## 2. SDL 構造体レイアウト（32-bit i386, SDL2 2.32.10 ピン）

V09 §2.3 の通り、ELF 側に SDL の実バージョン文字列はないが、`libdxvk_d3d9.so` が `SDL_Vulkan_*` を持つため 2.0.6 以降、互換性維持のため 2.32.10 ヘッダで固定する。i386 の配置は以下の通り（すべてリトルエンディアン）。

| 構造体 | サイズ | オフセット / フィールド |
|---|---:|---|
| `SDL_Event` (union) | 56 | union の末尾パディング `Uint8 padding[56]` で 56B。`type`@0x00 (Uint32), `timestamp`@0x04 (Uint32) |
| `SDL_WindowEvent` | 24 | `type`@0x00, `timestamp`@0x04, `windowID`@0x08, `event`@0x0c, padding@0x0d-0x0f, `data1`@0x10 (Sint32), `data2`@0x14 |
| `SDL_KeyboardEvent` | 32 | `type`@0, `timestamp`@4, `windowID`@8, `state`@0x0c, `repeat`@0x0d, `keysym`@0x10: `scancode`@0x10, **`sym`@0x14**, `mod`@0x18 (Uint16), `unused`@0x1c |
| `SDL_TextInputEvent` | — | `type`@0, `timestamp`@4, `windowID`@8, `text[32]`@0x0c（NUL 終端） |
| `SDL_MouseMotionEvent` | 36 | `type`@0, `timestamp`@4, `windowID`@8, `which`@0x0c, `state`@0x10, `x`@0x14, `y`@0x18, `xrel`@0x1c, `yrel`@0x20 |
| `SDL_MouseButtonEvent` | 28 | `type`@0, `timestamp`@4, `windowID`@8, `which`@0x0c, `button`@0x10, `state`@0x11, `clicks`@0x12, padding@0x13, `x`@0x14, `y`@0x18 |
| `SDL_MouseWheelEvent` | 36 | `type`@0, `timestamp`@4, `windowID`@8, `which`@0x0c, `x`@0x10, `y`@0x14, `direction`@0x18, `preciseX`@0x1c (float), `preciseY`@0x20 |
| `SDL_QuitEvent` | 8 | `type`@0x00=0x100, `timestamp`@0x04 |
| `SDL_ControllerDeviceEvent` | 12 | `type`@0, `timestamp`@4, `which`@8 (Sint32) |
| `SDL_ControllerAxisEvent` | 20 | `type`@0, `timestamp`@4, `which`@8, `axis`@0x0c, padding@0x0d-0x0f, `value`@0x10 (Sint16), padding@0x12-0x13 |
| `SDL_ControllerButtonEvent` | 16 | `type`@0, `timestamp`@4, `which`@8, `button`@0x0c, `state`@0x0d, padding@0x0e-0x0f |
| `SDL_AudioSpec` | 24 | `freq`@0 (int), `format`@4 (Uint16), `channels`@6 (Uint8), `silence`@7, `samples`@8 (Uint16), `padding`@10 (Uint16), `size`@12 (Uint32), `callback`@16 (ptr), `userdata`@20 (ptr) |
| `SDL_DisplayMode` | 20 | `format`@0 (Uint32), `w`@4 (int), `h`@8, `refresh_rate`@12, `driverdata`@16 (ptr) |
| `SDL_Rect` | 16 | `x`@0, `y`@4, `w`@8, `h`@12 (各 int) |
| `SDL_JoystickGUID` | 16 | `Uint8 data[16]`@0。値渡し引数は 4×i32、戻り値は sret |
| `SDL_Keysym` | 16 | `scancode`@0 (int), `sym`@4 (Sint32), `mod`@8 (Uint16), `unused`@12 (Uint32) |

イベント定数: `SDL_QUIT=0x100`, `SDL_WINDOWEVENT=0x200`（`EXPOSED=3`, `RESIZED=5`, `SIZE_CHANGED=6`, `FOCUS_GAINED=12`, `FOCUS_LOST=13`, `CLOSE=14`）, `SDL_KEYDOWN=0x300`, `SDL_KEYUP=0x301`, `SDL_TEXTINPUT=0x303`, `SDL_MOUSEMOTION=0x400`, `SDL_MOUSEBUTTONDOWN=0x401`, `SDL_MOUSEBUTTONUP=0x402`, `SDL_MOUSEWHEEL=0x403`, `SDL_JOYDEVICEADDED=0x605`, `SDL_JOYDEVICEREMOVED=0x606`, `SDL_CONTROLLERDEVICEADDED=0x653`, `SDL_CONTROLLERDEVICEREMOVED=0x654`。`engine.so 0x579d30` が書く `type=0x200, windowID@+0x08, window.event=3` と一致。`launcher.so 0x395f0` の keysym 読み出し `+0x14` は `SDL_KEYBOARD_EVENT_KEY_SYM_OFFSET=0x14` と一致。

**不透明ハンドル**: `SDL_Window*`, `SDL_Cursor*`, `SDL_Joystick*`, `SDL_GameController*`, `SDL_Haptic*`, `SDL_RWops*`, `SDL_Surface*`, `SDL_GLContext` はゲームがフィールドを読まない（V09）。ホストは 0 でない整数トークン（実装では 0x100000/0x200000/0x300000/0x500000/0x600000 系）を返し、JS の Map で管理する。`SDL_Event*` / `SDL_AudioSpec*` / `SDL_DisplayMode*` / `SDL_Rect*` は wasm メモリ上の実体を直接読み書きする。

---

## 3. 全 83 SDL シンボル ABI 表

略号: 呼び出し元は V09 に従い **L**=launcher/shaderapidx9/shaderapivk, **E**=engine, **I**=inputsystem, **D**=libdxvk_d3d9, **V**=vgui2, **M**=vguimatsurface。分類はコードの `SDL_SYMBOLS`/`sdlSupportOf` と一致: **実装**=Worker 内で状態/ロジック実装（DOM 副作用は main ブローカーへ要求）、**条件**=描画ルート/ブラウザ権限/カーソル表現に依存（論理フォールバックあり）、**stub**=安全な no-op/固定値でよい。

### 3.1 コア/初期化/エラー/ヒント（6）

| シンボル | i386 SysV ABI | 呼び出し元 | 分担・意味論 | 分類 |
|---|---|---|---|---|
| `SDL_Init` | `int(Uint32 flags)` | L | Worker: サブシステム参照カウント初期化。L は 0x20 (VIDEO) | 実装 |
| `SDL_InitSubSystem` | `int(Uint32 flags)` | E,I | Worker: 参照カウント加算。E=0x10 (AUDIO), I=0x2000 (GAMECONTROLLER), I=0x1000 (HAPTIC) | 実装 |
| `SDL_QuitSubSystem` | `void(Uint32 flags)` | E,I,L | Worker: 参照カウント減算、0 で解除 | 実装 |
| `SDL_WasInit` | `Uint32(Uint32 flags)` | E,I,L | Worker: 初期化済みビットマスク（flags=0 は全ビット、非0は交差） | 実装 |
| `SDL_GetError` | `const char*()` | E,I,L,D | Worker: 最後のエラーを wasm メモリの固定 512B バッファに返す（次のエラーまで有効） | 実装 |
| `SDL_SetHint` | `SDL_bool(const char* name, const char* value)` | I,L | Worker: Map 保持して 1 を返す。X11 ヒントは実質保持のみ | stub |

### 3.2 ウィンドウ（18）

| シンボル | i386 SysV ABI | 呼び出し元 | 分担・意味論 | 分類 |
|---|---|---|---|---|
| `SDL_CreateWindow` | `SDL_Window*(const char* title, int x, int y, int w, int h, Uint32 flags)` | L,D | Worker: ウィンドウトークン生成、タイトル/サイズ/フラグ保持。D は `VULKAN|HIDDEN` ダミー。実画面は Worker 内 OffscreenCanvas と同一サーフェス状態 | 実装 |
| `SDL_DestroyWindow` | `void(SDL_Window*)` | L,D | Worker: トークン解放（canvas 所有権自体は Worker が維持） | 実装 |
| `SDL_ShowWindow` | `void(SDL_Window*)` | L | Worker: visible=true、main に表示状態通知 | 実装 |
| `SDL_HideWindow` | `void(SDL_Window*)` | L | Worker: visible=false | 実装 |
| `SDL_RaiseWindow` | `void(SDL_Window*)` | E,L | Worker: 論理的な前面化要求（ブラウザは focus 要求のみ） | stub |
| `SDL_SetWindowTitle` | `void(SDL_Window*, const char*)` | L | Worker: 保持し main の `document.title` 更新を依頼 | 実装 |
| `SDL_SetWindowIcon` | `void(SDL_Window*, SDL_Surface*)` | L | Worker: BMP デコード済みサーフェスを main に渡す（favicon/論理保持） | 実装 |
| `SDL_SetWindowPosition` | `void(SDL_Window*, int x, int y)` | L | Worker: 論理座標のみ保持（ブラウザでウィンドウ位置制御不可） | stub |
| `SDL_SetWindowSize` | `void(SDL_Window*, int w, int h)` | L,D | Worker: 論理サイズ更新。OffscreenCanvas 解像度は renderer/main ブローカー経由で連動 | 実装 |
| `SDL_GetWindowSize` | `void(SDL_Window*, int* w, int* h)` | L,D | Worker: 書き込み（無効ポインタは無視、無効ウィンドウは 0） | 実装 |
| `SDL_SetWindowDisplayMode` | `int(SDL_Window*, const SDL_DisplayMode*)` | L,D | Worker: ウィンドウ内モードとして保持、0/-1 | 実装 |
| `SDL_GetWindowDisplayMode` | `int(SDL_Window*, SDL_DisplayMode*)` | L | Worker: 保持モード（既定はデスクトップモード）を書き込む | 実装 |
| `SDL_SetWindowFullscreen` | `int(SDL_Window*, Uint32 flags)` | L,D | Worker: 論理状態更新、main に Fullscreen API 要求。失敗時は論理状態のみ | 条件 |
| `SDL_SetWindowBordered` | `void(SDL_Window*, SDL_bool bordered)` | E | Worker: `-noborder` の論理保持のみ | stub |
| `SDL_SetWindowGrab` | `void(SDL_Window*, SDL_bool grabbed)` | L | Worker: グラブ状態保持、main の Pointer Lock 要求と連動 | 実装 |
| `SDL_GetWindowGrab` | `SDL_bool(SDL_Window*)` | L | Worker: 保持状態を返す | 実装 |
| `SDL_SetWindowGammaRamp` | `int(SDL_Window*, const Uint16* r, const Uint16* g, const Uint16* b)` | L | Worker: Web API にガンマ補正がないため no-op、0（ポインタ範囲だけ検査） | stub |
| `SDL_GetWindowID` | `Uint32(SDL_Window*)` | E | Worker: 安定した 32-bit windowID（Engine が `SDL_PushEvent` に使用）。無効は 0 | 実装 |

### 3.3 ディスプレイ/ビデオモード（8）

| シンボル | i386 SysV ABI | 呼び出し元 | 分担・意味論 | 分類 |
|---|---|---|---|---|
| `SDL_GetNumVideoDisplays` | `int()` | L,D | Worker: 共有ディスプレイメタデータの件数（既定 1） | 実装 |
| `SDL_GetDisplayBounds` | `int(int displayIndex, SDL_Rect* rect)` | E,L,D | Worker: 共有画面サイズ/位置を `SDL_Rect` で返す | 実装 |
| `SDL_GetDesktopDisplayMode` | `int(int displayIndex, SDL_DisplayMode* mode)` | E,L,D | Worker: 物理解像度/リフレッシュを `format=SDL_PIXELFORMAT_RGB888` で返す | 実装 |
| `SDL_GetCurrentDisplayMode` | `int(int displayIndex, SDL_DisplayMode* mode)` | E,D | Worker: デスクトップモードと同じ値を返す（E の起動解像度取得用） | 実装 |
| `SDL_GetDisplayMode` | `int(int displayIndex, int modeIndex, SDL_DisplayMode* mode)` | D | Worker: modeIndex=0 のみ有効、他は -1 | 実装 |
| `SDL_GetClosestDisplayMode` | `SDL_DisplayMode*(int displayIndex, const SDL_DisplayMode* mode, SDL_DisplayMode* closest)` | D | Worker: 要求モードをそのまま/画面サイズへ補完して closest に書き、closest ポインタを返す（無効時 NULL） | 実装 |
| `SDL_GetCurrentVideoDriver` | `const char*()` | L | Worker: `"portal2web"` を固定文字列で返す | 実装 |
| `SDL_GetWindowDisplayIndex` | `int(SDL_Window*)` | E,L,D | Worker: ウィンドウの displayIndex（既定 0、無効 -1） | 実装 |

### 3.4 GL コンテキスト（9）

主経路 `shaderapivk` + WebGPU では `-opengl` のときのみ到達。`-opengl` フォールバックでは Worker 内 WebGL2 コンテキスト + 194 GL 名の thunk へ接続する（V09 §5.1, DR-006）。

| シンボル | i386 SysV ABI | 呼び出し元 | 分担・意味論 | 分類 |
|---|---|---|---|---|
| `SDL_GL_LoadLibrary` | `int(const char* path)` | L | Worker: loaded フラグ。パスは無視（WebGL2 は内部生成） | 条件 |
| `SDL_GL_UnloadLibrary` | `void()` | L | Worker: loaded=false、全コンテキスト破棄 | 条件 |
| `SDL_GL_GetProcAddress` | `void*(const char* proc)` | L | Worker: `glProcResolver(name)` が返す wasm テーブル/関数インデックス。未解決は 0+エラー（ToGL 194 名は別途） | 条件 |
| `SDL_GL_SetAttribute` | `int(SDL_GLattr attr, int value)` | L | Worker: 属性 Map に保持。プロファイル等は WebGL2 生成時に参照 | 条件 |
| `SDL_GL_CreateContext` | `SDL_GLContext(SDL_Window*)` | L | Worker: トークン返却、main/Worker 内 WebGL コンテキスト生成フック。`-vulkan` では未使用 | 条件 |
| `SDL_GL_DeleteContext` | `void(SDL_GLContext)` | L | Worker: トークン破棄 | 条件 |
| `SDL_GL_MakeCurrent` | `int(SDL_Window*, SDL_GLContext)` | L | Worker: カレント管理、0/-1 | 条件 |
| `SDL_GL_SetSwapInterval` | `int(int interval)` | L | Worker: rAF 同期設定として保持（0=adaption）。実質 no-op | stub |
| `SDL_GL_SwapWindow` | `void(SDL_Window*)` | L | Worker: `onSwapWindow` フック（WebGL は rAF/コミット、WebGPU 主経路では no-op） | 条件 |

### 3.5 Vulkan WSI（2）

DXVK を残す場合のみ `libdxvk_d3d9.so` が使用。WebGPU 主経路では D3D9→WebGPU shim が描画を担当し、Vulkan シムはサーフェストークンの受け渡しだけを行う。

| シンボル | i386 SysV ABI | 呼び出し元 | 分担・意味論 | 分類 |
|---|---|---|---|---|
| `SDL_Vulkan_GetInstanceExtensions` | `SDL_bool(SDL_Window*, unsigned int* count, const char** names)` | D | Worker: 拡張名 `VK_KHR_surface`, `VK_KHR_portal2web_surface`。names=NULL で個数設定、容量不足は 0 | 条件 |
| `SDL_Vulkan_CreateSurface` | `SDL_bool(SDL_Window*, VkInstance instance, VkSurfaceKHR* surface)` | D | Worker: ウィンドウトークンからサーフェストークンを生成し `*surface` に書く（Vulkan→WebGPU 写像は別課題） | 条件 |

### 3.6 イベント/キーボード修飾（6）

| シンボル | i386 SysV ABI | 呼び出し元 | 分担・意味論 | 分類 |
|---|---|---|---|---|
| `SDL_PollEvent` | `int(SDL_Event* event)` | L | Worker: SAB リングをローカルキューに取り込み 1 件書く。event=NULL はキュー有無のみ返し消費しない | 実装 |
| `SDL_WaitEventTimeout` | `int(SDL_Event* event, int timeout)` | L | Worker: `Atomics.wait` で最大 timeout ms 待機、1=イベント/0=タイムアウト | 実装 |
| `SDL_PushEvent` | `int(SDL_Event* event)` | E | Worker: 56B コピーをキューへ。Engine の `WINDOWEVENT_EXPOSED` 注入を受理。1=成功/0=失敗 | 実装 |
| `SDL_AddEventWatch` | `void(SDL_EventFilter filter, void* userdata)` | I | Worker: 登録。イベント到着時に wasm コールバックを再入実行（ホットプラグ監視） | 実装 |
| `SDL_DelEventWatch` | `void(SDL_EventFilter filter, void* userdata)` | I | Worker: 一致エントリ解除 | 実装 |
| `SDL_SetModState` | `void(SDL_Keymod mod)` | L | Worker: SAB 入力状態の mod フィールド更新 | 実装 |

### 3.7 マウス/カーソル/相対モード（8）

| シンボル | i386 SysV ABI | 呼び出し元 | 分担・意味論 | 分類 |
|---|---|---|---|---|
| `SDL_GetMouseState` | `Uint32(int* x, int* y)` | L | Worker: SAB の最新マウス位置/ボタンビット（LMASK=1,MMASK=2,RMASK=4）。x,y を書き戻す | 実装 |
| `SDL_WarpMouseInWindow` | `void(SDL_Window*, int x, int y)` | L | Worker: SAB 座標更新、main に Pointer Lock 中の相対差分/ワープ要求を通知 | 実装 |
| `SDL_ShowCursor` | `int(int toggle)` | E,L | Worker: 論理表示状態を更新し 1/0 を返す。main は CSS cursor を切替（OffscreenCanvas では CSS 不可のため container へ依頼） | 条件 |
| `SDL_SetCursor` | `void(SDL_Cursor*)` | L | Worker: 現在カーソル設定、main に CSS 名/data URL を通知 | 条件 |
| `SDL_CreateColorCursor` | `SDL_Cursor*(SDL_Surface* surface, int hot_x, int hot_y)` | L | Worker: BMP デコード済みサーフェス + hotspot からトークン生成 | 条件 |
| `SDL_CreateSystemCursor` | `SDL_Cursor*(SDL_SystemCursor id)` | M | Worker: id 0..11 を CSS 名 12 種（default,text,wait,crosshair,progress,nwse-resize,nesw-resize,ew-resize,ns-resize,all-scroll,not-allowed,pointer）へ写像 | 条件 |
| `SDL_FreeCursor` | `void(SDL_Cursor*)` | L | Worker: トークン破棄 | 実装 |
| `SDL_SetRelativeMouseMode` | `int(SDL_bool enabled)` | L | Worker: SAB フラグ更新、main に Pointer Lock 要求/解除。0/-1 | 実装 |

### 3.8 ゲームパッド/ジョイスティック/ハプティクス（15）

入力スナップショットは main が `navigator.getGamepads()` を rAF/イベントでポーリングし、SAB の最大 4 スロットへ正規化して書く（axes は SDL の Sint16 相当 -32768..32767、buttons はビットマスク、GUID 16B、名前 UTF-8 96B）。Worker はその読み取りのみで、Worker から Gamepad API は触らない。

| シンボル | i386 SysV ABI | 呼び出し元 | 分担・意味論 | 分類 |
|---|---|---|---|---|
| `SDL_NumJoysticks` | `int()` | I | Worker: SAB で connected なスロット数 | 実装 |
| `SDL_IsGameController` | `SDL_bool(int joystick_index)` | I | Worker: 該当スロットが接続済みなら 1 | 実装 |
| `SDL_GameControllerOpen` | `SDL_GameController*(int joystick_index)` | I | Worker: コントローラ/対応ジョイスティックのトークン生成 | 実装 |
| `SDL_GameControllerClose` | `void(SDL_GameController*)` | I | Worker: トークン破棄 | 実装 |
| `SDL_GameControllerGetJoystick` | `SDL_Joystick*(SDL_GameController*)` | I | Worker: 対応ジョイスティックトークン返却 | 実装 |
| `SDL_JoystickOpen` | `SDL_Joystick*(int device_index)` | I | Worker: ジョイスティックトークン生成 | 実装 |
| `SDL_JoystickClose` | `void(SDL_Joystick*)` | I | Worker: 破棄 | 実装 |
| `SDL_JoystickInstanceID` | `SDL_JoystickID(SDL_Joystick*)` (Sint32) | I | Worker: スナップショット instanceId（無効 -1） | 実装 |
| `SDL_JoystickGetDeviceGUID` | `SDL_JoystickGUID(int device_index)` | I | Worker: sret 第1引数へ 16B GUID を書き、sret ポインタを返す | 実装 |
| `SDL_JoystickGetGUIDString` | `void(SDL_JoystickGUID guid, char* pszGUID, int cbGUID)` | I | Worker: 4×i32 の GUID を 32 桁小文字 hex + NUL にし、cbGUID で切り詰め | 実装 |
| `SDL_JoystickNameForIndex` | `const char*(int device_index)` | I | Worker: 名前を wasm メモリの固定プールへ返す | 実装 |
| `SDL_HapticOpenFromJoystick` | `SDL_Haptic*(SDL_Joystick*)` | I | Worker: 常に成功トークン（未対応でも警告ログを避ける） | stub |
| `SDL_HapticRumbleInit` | `int(SDL_Haptic*)` | I | Worker: 有効なら 0（Web は `vibrationActuator` 任意） | stub |
| `SDL_HapticRumblePlay` | `int(SDL_Haptic*, float strength, Uint32 length)` | I | Worker: strength を [0,1] に丸め、main へ vibration 再生要求。非対応は成功 no-op | stub |
| `SDL_HapticClose` | `void(SDL_Haptic*)` | I | Worker: トークン破棄 | stub |

### 3.9 オーディオ（4）

`engine.so` の `CAudioDeviceSDLAudio` が `SDL_OpenAudioDevice(NULL, 0, desired, obtained, 0)` を callback 付きで呼ぶ（V09 §1.2）。`SDL_QueueAudio` は未 import なのでコールバック方式のみ。

| シンボル | i386 SysV ABI | 呼び出し元 | 分担・意味論 | 分類 |
|---|---|---|---|---|
| `SDL_OpenAudioDevice` | `SDL_AudioDeviceID(const char* device, int iscapture, const SDL_AudioSpec* desired, SDL_AudioSpec* obtained, int allowed_changes)` (Uint32) | E | Worker: desired を読み、freq/channels/format/samples を確定（capture 未対応は 0）。`obtained` に実値・callback/userdata・size を書き戻し、SAB PCM リングを configure。ID≥1 | 実装 |
| `SDL_CloseAudioDevice` | `void(SDL_AudioDeviceID)` | E | Worker: デバイス破棄、playing 解除 | 実装 |
| `SDL_PauseAudioDevice` | `void(SDL_AudioDeviceID, int pause_on)` | E | Worker: pause フラグ/リング flags 更新、main AudioWorklet に再生状態通知 | 実装 |
| `SDL_GetCurrentAudioDriver` | `const char*()` | E | Worker: `"webaudio"` 固定文字列 | 実装 |

### 3.10 クリップボード/メモリ（4）

| シンボル | i386 SysV ABI | 呼び出し元 | 分担・意味論 | 分類 |
|---|---|---|---|---|
| `SDL_SetClipboardText` | `int(const char* text)` | V | Worker: ローカル文字列 + SAB ミラー更新、main に `navigator.clipboard.writeText` を依頼（失敗してもローカルは保持）。NULL は -1 | 実装 |
| `SDL_GetClipboardText` | `char*()` | V | Worker: SAB ミラー（main が権限/フォーカス時に更新）とローカルを同期し、allocator で NUL 終端文字列を確保して返す。`SDL_free` で解放 | 実装 |
| `SDL_HasClipboardText` | `SDL_bool()` | V | Worker: ミラーが空でなければ 1 | 実装 |
| `SDL_free` | `void(void* mem)` | V | Worker: `SDL_GetClipboardText` などホスト割当の解放（allocator.free） | 実装 |

### 3.11 画像/RW（アイコン・カーソル BMP）（3）

| シンボル | i386 SysV ABI | 呼び出し元 | 分担・意味論 | 分類 |
|---|---|---|---|---|
| `SDL_RWFromFile` | `SDL_RWops*(const char* file, const char* mode)` | L | Worker: `readFile(path)`（AssetFS/OPFS または埋め込み）から読み込みトークン生成。read モードのみ | 実装 |
| `SDL_LoadBMP_RW` | `SDL_Surface*(SDL_RWops* src, int freesrc)` | L | Worker: 非圧縮 24/32-bit BMP をデコードして RGBA サーフェストークン生成（freesrc で RWops 解放） | 実装 |
| `SDL_FreeSurface` | `void(SDL_Surface*)` | L | Worker: サーフェストークン破棄 | 実装 |

分類件数: 実装 58 / 条件 15 / stub 10（合計 83）。`SDL_*SYSWM` や `SDL_QueueAudio` など未 import シンボルは実装対象外。

---

## 4. Worker / main 責任分担とゼロコピー設計

### 4.1 分担の原則

- **Game Worker**: SDL 83 import の実体、イベントのソフトウェアキュー、ウィンドウ/ディスプレイ/カーソル/GL/Vulkan/ゲームパッドの状態、BMP デコード、wasm コールバック再入、OffscreenCanvas/WebGPU/WebGL コンテキスト所有（DR-004）。ピクセルは main に送らない。
- **Main thread（制御プレーンのみ）**: OffscreenCanvas の一度だけの transfer、DOM イベント（keydown/keyup/textinput/pointer/mouse/wheel/focus/blur/resize/visibility）の正規化と SAB 書込み、Pointer Lock/Fullscreen のユーザー操作起点 API、CSS cursor、Clipboard API、AudioContext/AudioWorklet の生成と PCM リング消費、Gamepad API のポーリングと SAB スナップショット書込み、Haptic の `vibrationActuator.playEffect`。main は SAB 制御ブロックと小メッセージのみ扱う。
- **SAB は 1 本**（`createSdlSharedBuffer()`, 74,304 B）。wasm linear memory とは別で、`app/src/shared/protocol.ts` の `ToGameWorkerMessage` init に `sdlShared?: SharedArrayBuffer` を追加して Game Worker へ共有する（App が生成、Game Worker は `SdlSharedState` でラップし resize で display を更新）。

### 4.2 SAB レイアウト（`app/src/host/sdl/sab.ts` と一致）

| 領域 | オフセット | サイズ | 内容 |
|---|---:|---:|---|
| Header | 0 | 128 B (32×i32) | `[0]` magic=`0x53444c32`, `[1]` version=1, `[2]` eventHead (main→worker 書き込み), `[3]` eventTail, `[4]` eventDropped, `[5]` controlSeq。以下予約 |
| Event ring | 128 | 3,584 B = 64×56 | `SDL_Event` 56B × 64 スロット。main が全 56B を書いてから `Atomics.add(head)`+notify。Worker が tail を進める。あふれは dropped 加算し `SDL_PushEvent=0` |
| Input state | 3,712 | 128 B (32×i32) | `[0]` mouseX, `[1]` mouseY, `[2]` relX, `[3]` relY, `[4]` buttons, `[5]` wheelX, `[6]` wheelY, `[7]` mod, `[8]` flags (bit0 relativeMouse, bit1 cursorVisible, bit2 focused, bit3 pointerLocked), `[11]` seq |
| Display | 3,840 | 64 B (16×i32) | width, height, dprMilli, refreshRate, count, x, y, seq |
| Clipboard meta | 3,904 | 32 B (8×i32) | length, seq |
| Clipboard text | 3,936 | 4,096 B | UTF-8 ミラー（NUL 終端、最大 4095B） |
| Gamepad header | 8,032 | 32 B (8×i32) | connectedCount, seq, connectedMask, hotplugCounter |
| Gamepad slots | 8,064 | 4×160 B | 各スロット: int 0 connected, 1 instanceId, 2 buttonMask, 3..8 axes[6] (Sint16 値), 9 axesCount, 10 buttonCount, 11 seq; byte 48..63 GUID 16B; byte 64..159 name UTF-8 96B |
| Audio control | 8,704 | 32 B (8×i32) | writeIndex, readIndex (byte 単調増加), frameBytes, sampleRate, channels, flags (bit0 playing, bit1 paused), underruns, overruns |
| Audio PCM ring | 8,768 | 65,536 B | 固定 SAB PCM リング（frameBytes 単位、容量 2^16） |
| 合計 | — | 74,304 B | `SDL_SAB_BYTES` |

`pushEvent`/`popEvent` と `AudioRing.write/read` は `Atomics.load/store/notify` でヘッド/テールを管理し、`availableToRead/Write` は head-tail を容量でクランプする。音声/イベントとも書き手が複数にならない前提（main→worker イベントは main のみ、音声は Worker のみ、AudioWorklet は read のみ）。

### 4.3 イベント変換（main→SAB→Worker）

- main は DOM イベントを SDL 型へ正規化して SAB へ書く。例: keydown → `SDL_KEYDOWN(0x300)`（scancode/sym/mod、repeat）。keyup → 0x301。文字入力 → `SDL_TEXTINPUT(0x303)`（text@0x0c）。pointermove → `SDL_MOUSEMOTION(0x400)` または Pointer Lock 中の相対 xrel/yrel。pointerdown/up → 0x401/0x402（button 1/2/3, state）。wheel → `SDL_MOUSEWHEEL(0x403)`（preciseX/Y も設定）。focus/visibility/resize → `SDL_WINDOWEVENT(0x200)`（FOCUS_GAINED/LOST, EXPOSED, SIZE_CHANGED）。Gamepad connected/disconnected は main がスナップショット更新 + 0x653/0x654 を注入し、Worker は `SDL_AddEventWatch` コールバックを再入呼び出しする。
- Engine の `SDL_PushEvent`（`0x200/EXPOSED`）はローカルキューへ入り、watch にも通知する。`SDL_PollEvent(NULL)` はドレインのみでピーク。`SDL_WaitEventTimeout` は SAB ヘッドを futex 待機し、通知またはタイムアウトで `drainShared`→poll。

### 4.4 入力/カーソル/クリップボードのフォールバック

- Pointer Lock / Fullscreen はユーザー操作起点のため main がクリック等で要求する。拒否・未対応時は SAB の論理フラグ（relativeMouse / fullscreen）を維持し、ゲームを止めない。
- OffscreenCanvas では CSS cursor を直接設定できないため、main が canvas を内包する container の CSS cursor を切替える。`SDL_CreateColorCursor` は BMP の RGBA + hotspot を渡し、main が data URL/CSS cursor へ変換（失敗時は default）。
- Clipboard は `navigator.clipboard` の権限・フォーカス制約があるため、SAB テキストミラー + Worker ローカル文字列を常に更新し、`SDL_GetClipboardText` は同期に返せる。返却バッファは注入 allocator（実 wasm では lifted wasm の `malloc/free`、テストでは bump allocator）で確保し、`SDL_free` で解放。**実運用では wasm の malloc/free を `HostAllocator` に接続すること**。

### 4.5 音声（Worker callback → SAB PCM → main AudioWorklet）

- `SDL_OpenAudioDevice` は `SDL_AudioSpec`（24B）を読み、callback/userdata を含む obtained を書き戻す。`desired.samples` を 1 周期とし、`size = samples * frameBytes`（例: 512×4=2048B）。`AudioRing.configure(frameBytes, freq, channels)` で SAB 制御を初期化。
- Worker は `pumpAudio()` で空き容量と 1 周期の小さい方を chunk とし、`invokeAudioCallback(callback, userdata, scratchPtr, chunk)` で wasm の audio callback を実行、wasm scratch から SAB PCM リングへ書き込む。byte 単調 index のリングで、フレーム境界を割らない（端数は切り捨て）。溢れは overrun としてカウント。
- main は `AudioContext`（autoplay policy のためユーザー操作後に `resume()`）と `AudioWorkletProcessor` を生成。Worklet は `SDL_AUDIO_WRITE` を `Atomics.load` し、足りる分だけ SAB から読み、`SDL_AUDIO_READ` を更新して `Atomics.notify(control, READ)`。足りないフレームは無音で埋め underrun を加算。Worklet は必要なら `Atomics.wait` 可能だが、基本はポーリング（メインスレッド制約なし）。Worker がリング満杯で待つ場合のみ `Atomics.wait(control, READ, ...)` + Worklet の notify。
- `SDL_PauseAudioDevice`: 0 で再開、非0で一時停止。`SDL_CloseAudioDevice` で停止・解放。`SDL_GetCurrentAudioDriver` は `"webaudio"`。

### 4.6 描画との接続（OffscreenCanvas 所有権）

- `SDL_CreateWindow` は Worker 内のウィンドウトークンのみ返し、OffscreenCanvas は Game Worker が所有し続ける（main は transfer のみ）。`SDL_SetWindowSize` は論理サイズ更新とrenderer resize 通知（`sdlShared.publishDisplay` も resize で更新）。
- WebGPU 主経路では `SDL_CreateWindow` のサーフェス状態を D3D9→WebGPU shim（DR-006）と共有。SDL shim はフレームバッファのピクセルに触れず、WebGPU の `writeBuffer/writeTexture` は wasm linear memory view を直接渡す。フレームは main を通らない。
- GL フォールバックでは `SDL_GL_CreateContext` で Worker 内 OffscreenCanvas の WebGL2 コンテキストを関連付け、`SDL_GL_GetProcAddress` は wasm テーブル/インデックスを返す（ToGL の 194 名は docs/04 の GL shim と接続）。Vulkan は DXVK を残す場合のみサーフェストークンで接続。

---

## 5. stub / 条件付きの分類根拠

- **stub でよい（10）**:
  - `SDL_Haptic*` 4: V09 §3.1 の通り Emscripten も `haptic/dummy`。Web の `vibrationActuator` 非対応環境で `HapticOpenFromJoystick` が失敗すると inputsystem が警告を出す（V09 §1.2 (3)）ため、open/init/play を成功 no-op とし main へ任意通知する設計にする。
  - `SDL_SetWindowGammaRamp`: Web に gamma API なし。`SDL_SetWindowPosition` / `SDL_SetWindowBordered` / `SDL_RaiseWindow`: ブラウザウィンドウの位置・枠・前面化を直接制御できない。`SDL_SetHint`: X11 ヒント（`SDL_VIDEO_X11_*`）は Web で無意味なので保持のみ。`SDL_GL_SetSwapInterval`: rAF/制御で代替、値を保持。
- **条件付き（15）**: `SDL_GL_*` 8（`-opengl` ToGL ルート時のみ実体が必要。Vulkan 主経路では未使用だが import は存在する）、`SDL_Vulkan_*` 2（DXVK を残す場合のみ）、`SDL_SetWindowFullscreen`（Fullscreen API の権限/ユーザー操作）、カーソル 4（OffscreenCanvas は CSS cursor を持たないため main の container へ委譲、失敗時は論理状態）。いずれも Worker 側に状態管理とフォールバックを持ち、利用不可でもゲームループを止めない。
- **実装（58）**: 上記以外。音声・イベント・入力・クリップボード・ゲームパッドは V09 の全呼び出しサイト（`engine.so` の音声/ウィンドウ、`inputsystem.so` の 22 シンボル、`vgui2.so` のクリップボード、`vguimatsurface.so` の 12 カーソル、`libdxvk_d3d9.so` のディスプレイ列挙等）をカバーする。
- 未使用/非対応で切り捨てられるもの: ネイティブの X11/Wayland サーフェス、OS レベルのマウスワープ（画面外）、gamma、実 Haptic ハードウェア制御、複数モニタの物理配置。いずれも上記の論理代替/成功 no-op で吸収する。

---

## 6. Steam 25 シンボル + ISteam* vtable 設計

### 6.1 25 シンボル ABI と安全既定値

V06 §2.1 のゲーム横断 UND 25 シンボル。`libsteam_api.so` を lift せず、ホスト import として提供する（`app/src/host/steam/shim.ts`）。

| シンボル | i386 SysV ABI | 実装（`SteamShim`） |
|---|---|---|
| `SteamAPI_GetHSteamPipe` | `HSteamPipe()` (int32) | 1 |
| `SteamAPI_GetHSteamUser` | `HSteamUser()` (int32) | 1 |
| `SteamAPI_GetSteamInstallPath` | `const char*()` | `"/portal2web"`（wasm メモリ固定） |
| `SteamAPI_InitSafe` | `bool()` | 成功 1、initialized=true（Steam クライアント不要） |
| `SteamAPI_RegisterCallResult` | `void(CCallbackBase*, SteamAPICall_t uint64)` | callback ポインタ→call handle を Map に保持 |
| `SteamAPI_RegisterCallback` | `void(CCallbackBase*, int iCallback)` | Set に保持 |
| `SteamAPI_RestartAppIfNecessary` | `bool(uint32 unOwnAppID)` | 常に 0（再起動しない）。appid 記録 |
| `SteamAPI_RunCallbacks` | `void()` | no-op（フック `onRunCallbacks`、回数記録） |
| `SteamAPI_SetMiniDumpComment` | `void(const char* pchMsg)` | 文字列を保持 |
| `SteamAPI_SetTryCatchCallbacks` | `void(void* pvContext, PFNPreMinidumpCallback, void* m_pContext)` | 引数を保持する no-op（呼び出し実数は Gate 0 で確認、余剰引数は無視） |
| `SteamAPI_Shutdown` | `void()` | initialized=false |
| `SteamAPI_UnregisterCallResult` | `void(CCallbackBase*, SteamAPICall_t)` | Map から削除 |
| `SteamAPI_UnregisterCallback` | `void(CCallbackBase*)` | Set から削除 |
| `SteamAPI_UseBreakpadCrashHandler` | `void(const char* ver, const char* date, const char* time, bool fullDumps, void* ctx, PFNPreMinidumpCallback, void* m_pContext)` | breakpad フラグ保持 no-op |
| `SteamAPI_WriteMiniDump` | `void(uint32 code, void* exceptionInfo, uint32 buildId)` | ダンプ回数のみ記録 |
| `SteamGameServer_GetHSteamPipe` | `HSteamPipe()` | 2 |
| `SteamGameServer_GetHSteamUser` | `HSteamUser()` | 2 |
| `SteamGameServer_GetIPCCallCount` | `uint32()` | 0 |
| `SteamGameServer_RunCallbacks` | `void()` | no-op |
| `SteamGameServer_Shutdown` | `void()` | gameServerInitialized=false |
| `SteamInternal_ContextInit` | `void*(void* pContext)` | pContext が非 NULL ならそれを返す、NULL なら wasm メモリ上の 64B ゼロ化コンテキストを返す（`SteamInternal_ContextInit` の 1 回初期化を模倣） |
| `SteamInternal_CreateInterface` | `void*(const char* conVer)` | `SteamClient020` 等のインターフェースオブジェクトを生成/再利用。非 `Steam*` 名は NULL |
| `SteamInternal_FindOrCreateGameServerInterface` | `void*(HSteamUser, const char* pszVersion)` | サーバー用インターフェースを生成/再利用 |
| `SteamInternal_FindOrCreateUserInterface` | `void*(HSteamUser, const char* pszVersion)` | ユーザー用インターフェースを生成/再利用 |
| `SteamInternal_GameServer_Init` | `bool(uint32 ip, uint16 steamPort, uint16 gamePort, uint16 queryPort, int mode, const char* version)` | gameServerInitialized=true、1（オフライン/単独用） |

### 6.2 ISteam* オブジェクトと vtable のトランポリン方式

- `SteamInternal_CreateInterface` / `FindOrCreate*Interface` の戻り値は wasm 線形メモリ上の偽オブジェクト。レイアウトは `[vtablePtr: i32, reserved: i32]`。vtable は `methodCount × 4B` の配列で、各スロットに **wasm の関数インデックス（call_indirect のテーブル index）またはホストが予約した trampoline 番号**を書く（`SteamInterfaces.create` が `allocator` で確保し、`resolveTrampoline(version, methodIndex, methodName)` の戻っても埋める）。同じ (kind, version) は同一オブジェクトを返す。
- vtable スロットの trampoline は、lifter が生成する i386 呼び出しアダプタ（またはホスト import を呼ぶ固定 wasm スタブ）で、次の ABI を守る:
  1. i386 cdecl のスタックから `this`（第1引数）以降を読み取る。引数個数は **インターフェース版本ごとのメソッド試署名**で確定する必要がある（Gate 0 の動的トレース + Steamworks SDK ヘッダ一致で固定）。
  2. ホスト import `steamMethodDispatch(interfaceId: i32, methodIndex: i32, argsPtr: i32, argCount: i32, retPtr: i32) -> i32` を呼ぶ。`argsPtr` は emulated i386 スタック引数（`this` を除く）を wasm メモリに並べたもの、`retPtr` は `{eax, edx}` を返す 8B の wasm メモリ。
  3. ホストは `SteamInterfaces.dispatchMethod(version, methodIndex, args)` で処理し、`retPtr` へ結果を書く。64-bit 戻り（`CSteamID` 等）は `eax`/`edx` に分割、構造体戻りは sret ポインタへ書き込んで `eax=sretPtr`、float 戻りは x87 規約に従い lifter 側アダプタで処理する。trampoline は `eax`/`edx` を復元して `ret`（cdecl なので callee は引数を pop しない。呼び出し側の `add esp` はゲームのまま）。
- **動的メソッド解決**: `SteamInterfaces` はインターフェース名 → メソッド名配列の Spec（`registerSpec` で登録）を持ち、未登録版本はプレフィックス（`SteamClient`, `SteamUser`, `SteamUserStats`, ...）からスロット数を推定（`STEAM_INTERFACE_METHOD_COUNTS`、不明は 64 スロットの safe stub）。メソッド名が未確定のスロットは `method_N` として安全既定値（0）を返す。既知の安全既定値: `GetAppID=620`（Portal 2）、`GetCurrentGameLanguage/GetSteamUILanguage="english"`、`GetPersonaName="Player"`、`BLoggedOn=1`、`BIsSubscribedApp/BIsAppInstalled=1`、`RequestCurrentStats/StoreStats/SetAchievement/ClearAchievement=1`、`GetAchievement(out)` は保存済みなら 1、`GetNumAchievements=0`、`GetStat*` は 0 / 保存値、`GetServerRealTime` は現在 Unix 時刻、`IsOverlayEnabled=0`、`FileExists/FileRead=0`。その他は 0。
- **未実装時の safe stub**: 未知の `Steam*` インターフェース名でも vtable 全スロットを有効な safe trampoline で埋めたオブジェクトを返し、NULL 参照クラッシュを避ける（`onUnknownInterface` でログ）。`Steam*` でない文字列は NULL。`SteamAPI_InitSafe` は常に成功し、ネットワーク/フレンド/クラウド/マッチメイキングは選択的 no-op（オフライン単独プレイ継続、V08 §4.1 の oracle 方針）。
- **実利用 vtable メソッドの確定**: V06 §2.1/V09 §7 の通り、25 直接シンボルだけでは vtable 呼び出し数が未確定。Gate 0 で demo の `steam_interfaces.txt` 相当または動的トレースを取り、`STEAM_INTERFACE_SPECS` へ版本別メソッド順をピンする。それまで unknown スロットは 0 を返す安全 stub とし、ゲーム起動を止めない。

### 6.3 実績/統計の OPFS 保存（任意）

- `SteamLocalStore` は `{ achievements: Record<string, boolean>, stats: Record<string, number> }` を JSON 化し、`SteamStoreBackend`（`MemorySteamBackend` または `OpfsSteamBackend`）へ保存する。OPFS は Game Worker 内で `navigator.storage.getDirectory()` → `getFileHandle("portal2web-steam.json", {create:true})` → `createWritable()` を使う。読み込みは起動時 `load()`、更新は `SetAchievement/ClearAchievement/SetStat*/ResetAllStats` で dirty を立て、`StoreStats` または一定間隔で `flush()`。OPFS 不可/権限なしはメモリのみで継続する（実績はローカル、Steam サーバー同期なし）。

---

## 7. 実装ファイルとテスト

| ファイル | 内容 |
|---|---|
| `app/src/host/sdl/memory.ts` | `WasmMemory`（grow 追従、境界検査、LE 読み書き、C 文字列）、`HostAllocator`/`createBumpAllocator` |
| `app/src/host/sdl/structs.ts` | SDL_Event / AudioSpec / DisplayMode / Rect / GUID の固定オフセットと encode/decode |
| `app/src/host/sdl/sab.ts` | SAB レイアウト定数（74,304B）、`createSdlSharedBuffer`、`SdlSharedState`（event ring/input/display/clipboard/gamepad） |
| `app/src/host/sdl/events.ts` | Worker 内ソフトウェアイベントキュー、EventWatch、`Atomics.wait` 待機 |
| `app/src/host/sdl/input.ts` | マウス状態、mod、相対モード、カーソル表示状態 |
| `app/src/host/sdl/audio.ts` | `AudioRing`（SAB PCM）、`SdlAudio`（SDL_AudioSpec、callback pump、pause/close） |
| `app/src/host/sdl/clipboard.ts` | ローカル/SAB ミラー、allocator 返却文字列、SDL_free |
| `app/src/host/sdl/surface.ts` / `image.ts` | `SDL_RWFromFile/LoadBMP_RW/FreeSurface`、24/32-bit BMP デコーダ、12 システムカーソル CSS 名 |
| `app/src/host/sdl/window.ts` | ウィンドウ/ディスプレイ/カーソル/アイコン/モード/フルスクリーン等の状態管理 |
| `app/src/host/sdl/gl.ts` / `vulkan.ts` | GL 属性/コンテキスト/プロシージャ、Vulkan 拡張名/サーフェストークン |
| `app/src/host/sdl/gamepad.ts` | SAB ゲームパッドスロット読み取り、GUID 文字列化、Haptic safe stub |
| `app/src/host/sdl/symbols.ts` | 83 シンボル一覧と分類（`implemented/conditional/stub`） |
| `app/src/host/sdl/shim.ts` | 83 import のディスパッチ、エラー文字列、初期化参照カウント、`toImportObject()` |
| `app/src/host/steam/shim.ts` | 25 Steam import、コールバック/クラッシュハンドラ safe stub |
| `app/src/host/steam/interfaces.ts` | `SteamInterfaces`（vtable 配置、trampoline 解決、メソッド dispatch、safe 既定値） |
| `app/src/host/steam/store.ts` | `SteamLocalStore`、`MemorySteamBackend`、`OpfsSteamBackend` |
| `app/src/shared/protocol.ts` / `App.tsx` / `game/game-worker.ts` | init に `sdlShared?: SharedArrayBuffer` を追加、App が生成、Game Worker が `SdlSharedState` を作成し resize で display 更新 |

テスト: `app/src/host/sdl/structs.test.ts`, `sab.test.ts`, `shim.test.ts`, `app/src/host/steam/shim.test.ts`。`pnpm --filter app test --run` は 6 ファイル / 23 テスト全成功、`pnpm --filter app check` も成功（2026-12-27 時点）。

---

## 8. 残課題（Gate 0 以降）

1. **実 lifted wasm への importObject 接続**: `SdlShim.toImportObject()` / `SteamShim.toImportObject()` を実モジュールの import 表へ割り当て、`HostAllocator` を lifted wasm の malloc/free に接続する。モジュールごとの SDL/Steam import 名（L/E/I/D/V/M）と 25 シンボルの交差は V06/V09 の静的実測と一致することを loader で検証する。
2. **i386 ABI アダプタの実機検証**: `SDL_JoystickGetDeviceGUID` の sret/callee-pop、`SDL_JoystickGetGUIDString` の 16B 値渡し、Steam vtable の `this` + cdecl、bool 戻り値の `al`、64-bit 戻り値の `edx:eax` を Unicorn/PoC で突合する。特に trampoline の引数個数は版本別メソッド順に依存するため、V08 の demo oracle と Gate 0 トレースでメソッド集合/版本を確定する。
3. **main ブローカー/AudioWorklet の実装**: 本項は Worker 側コアと SAB レイアウトまで。DOM イベント正規化、Pointer Lock/Fullscreen、CSS cursor、Clipboard、`AudioWorkletProcessor`（`SDL_AUDIO_WRITE/READ` 消費と underrun 計測）、Gamepad ポーリング、Haptic `vibrationActuator` を main 側に追加する。
4. **GL/Vulkan 経路**: `SDL_GL_GetProcAddress` の ToGL 194 名 thunk、WebGL2 コンテキスト生成、`SDL_GL_SwapWindow` の rAF 連携、DXVK を残す場合の `VK_KHR_portal2web_surface` → Vulkan シム/WebGPU 写像を実装する。
5. **イベント/入力の網羅**: SDL のキーコード/スキャンコード対応表（ブラウザ KeyboardEvent.code → SDL_Scancode、key → SDL_Keycode）、テキスト入力 IME、タッチ、フォーカス遷移、リサイズ/DPR の SAB 反映を詰める。
6. **意味論の差**: `SDL_GetWindowSize`/ディスプレイモードの DPI、`SDL_SetWindowDisplayMode`/フルスクリーンの実挙動、`SDL_OpenAudioDevice` の obtained 値（format/channels/samples の交渉）、BMP の 8-bit パレット/BI_BITFIELDS マスク、Haptic の非対応ログ制御を、Emscripten SDL2 2.32.10 オラクルと差分テストで固定する。
7. **Steam 実利用メソッド**: `ISteam*` vtable の版本別メソッド順・引数・戻り値（特に Out パラメータ/64-bit）を確定し、実績/統計/クラウド/言語 API の既定値を V08 の oracle と照合する。OPFS 実績保存を有効化するかは MVP の UX 判断。
8. **SAB 待機の実機検証**: `SDL_WaitEventTimeout` の `Atomics.wait` が lifted wasm の実行スレッド/イベントループ（Worker）で安全に割り込めるか、AudioWorklet の `Atomics.notify`/ポーリング遅延、COOP/COEP 設定を検証する。
