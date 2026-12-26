# 検証項目 0.4 — 描画バックエンド ABI の解明 (ToGL / shaderapidx9 / shaderapivk / DXVK)

- 実施日: 2026-12-27
- 対象: `vendor/depots/661/27196539/bin/linux32/{libtogl.so, shaderapidx9.so, shaderapivk.so, libdxvk_d3d9.so}`、関連: `materialsystem.so`, `launcher.so`, `engine.so`、`vendor/Portal 2/platform/shaders/**/*.vcs`
- 手法: すべて実ファイルに対する静的解析 (`readelf -d/--dyn-syms/-s/-r/-S`, `objdump -d`, `nm -D`, `strings`, Python による ELF/rodata/即値抽出)。バイナリの動的実行は未実施。ベンダー配下は読み取り専用。
- 参照文書: `docs/00-research-vendor-tree.md`, `docs/01-draft-approach.md`, `docs/03-decision-records.md` (DR-001 Linux 661 母体、DR-004 ゼロコピー)、`docs/verification/06-middleware-and-platform-libs.md` (SDL2 shim 83 シンボル)。
- 表記: ELF の VA は `readelf` の symbol/objdump 逆アセンブリ上のアドレス。`.rodata` は本 4 ファイルでは VA = ファイルオフセット (`readelf -S` で確認、例: `shaderapidx9.so` .rodata VA=0xcb000 / off=0xcb000)。パラメータ型は一部省略。

## 0. 結論サマリ

| # | 結論 | 根拠 (要約) |
|---|---|---|
| 1 | 661 Linux の描画モジュールは 2 系統。既定は **shaderapidx9.so + libtogl.so (ToGL: D3D9 風 C++ IF → OpenGL)**, `-vulkan` で **shaderapivk.so + libdxvk_d3d9.so (D3D9 COM → Vulkan/DXVK)** に切替わる。`-noshaderapi` は shaderapiempty。いずれもインターフェース名は `ShaderApi029`。 | `materialsystem.so` の `ShaderApi029` / `shaderapidx9` / `shaderapivk` / `shaderapiempty` / `-vulkan` / `-noshaderapi` 文字列 (off 0x11746e, 0x117607, 0x117623, 0x117614, 0x117911, 0x1178fc) と選択コード 0x45639–0x45671, 0x498b0–0x4993f。shaderapidx9.so / shaderapivk.so の .rodata に `ShaderApi029` (各 off 0xce125 / 0xcced9)。 |
| 2 | `libtogl.so` は D3D9 の 14 クラス 161 メソッド (Device9 だけで 90) + 13 名前付き export を公開し、`Direct3DCreate9` を提供。**GL は直接 dlopen せず**、`GetOpenGLEntryPoints(resolver)` に渡されたコールバック経由で **194 個の GL エントリ**を 0x398 バイトのディスパッチ表に格納する。shaderapidx9 は `SDL_GL_GetProcAddress` ラッパを渡す。 | `libtogl.so` dynsym 230 定義 (161 C++ + 13 named + 56 vtable/RTTI)、`GetOpenGLEntryPoints` 0x3d820、resolver 呼出 0x3abff (`call DWORD PTR ds:0x4c47b8`)、表構築 0x3b050–0x3d820、194 エントリのオフセット 0x34–0x38c。shaderapidx9 `GetOpenGLEntryPoints(0x818f0)` 0x82d94、0x818f0→SDL_GL_GetProcAddress 0x81919。 |
| 3 | ToGL は **OpenGL 2.0.0 以上 + GLSL 1.20 (ARB_shader_objects)** 前提で、D3D9 シェーダバイトコード→GLSL 1.20 を実行時翻訳する (`OD3DToGL`)。FBO (EXT/ARB 両方)、VBO/VAO、同期フェンス、クエリ、サンプラオブジェクト、DSA、条件付き bindless/pinned memory を使う。固定機能即時モードはデバッグ等の一部のみ (主要描画はシェーダ + 頂点配列)。 | 要求バージョン `2,0,0` push (0x3d6c6) + 文字列 0x83a28。`#version 120` / `#extension GL_ARB_shader_texture_lod : require` / `glCreateShaderObjectARB` 等。拡張検査文字列群 (0x83aa4–0x84e02) と 194 GL 表。 |
| 4 | shaderapidx9.so の D3D9 ABI は **非 COM の静的 C++ ABI** で、79 個の D3D9 メソッドを直接 import する。さらにホットパスの state setter はヘッダ inline で shaderapidx9 内に展開され、**libtogl の struct レイアウト (device+0x118 等) と GL ディスパッチ表を直接読み書きして GL 関数を呼ぶ**。 | shaderapidx9 UND: D3D9 C++ 79、SDL 48、ToGL/D3D 5 (`Direct3DCreate9`, `GetOpenGLEntryPoints`, `ToGLConnectLibraries`, `ToGLDisconnectLibraries`, `D3DPERF_SetOptions`)。inline 例: 0x3c463 `mov eax,ds:0x11e9fc` → 0x3c48b `call [eax+0x38]` (=glActiveTexture), 0x3c4a8 `call [eax+0x54]` (=glBindTexture)。device 書換例: 0x2d55e `mov [edx+0xcc],eax`。 |
| 5 | shaderapivk.so の D3D9 ABI は **標準 COM vtable**。D3D9 C++ メソッドの直接 import は 0、`Direct3DCreate9` のみ libdxvk_d3d9.so から import。`GetOpenGLEntryPoints` は `xor eax,eax; ret` のスタブ。 | shaderapivk dynsym: 定義 21 (CreateInterface 0x658e0, GetOpenGLEntryPoints 0x535d0, s_pInterfaceRegs)、UND 226 中 D3D9 C++ 0、Direct3DCreate9 のみ。2059 個の間接 `call DWORD PTR [...]`。Direct3DCreate9 呼出 0x56957 (引数 0x20=32)、COM Release `call [edx+0x8]` 0x569a5。 |
| 6 | libdxvk_d3d9.so は DXVK の完全な D3D9-on-Vulkan 実装 (Vulkan 1.3 文字列、255 個の `vk*` 名、VK 拡張名 27、DXSO→SPIR-V コンパイラ文字列)。`libvulkan.so.1` を dlopen/dlsym で取得し、pthread_create と SDL_Vulkan_* を使う。 | exports 18 (Direct3DCreate9/Ex 等)、NEEDED に libvulkan なし、文字列 off 0x29bf52 `libvulkan.so.1` / 0x29bf61 `vkGetInstanceProcAddr`、`DxsoCompiler` 等 17 文字列、`pthread_create` import、SDL_Vulkan_CreateSurface import。 |
| 7 | **WebGPU バックエンドの ABI 境界としては shaderapivk.so (COM D3D9) + ホスト D3D9→WebGPU シムが最も素直**。DXVK ごと lift すると Vulkan API 全体 (255 関数/拡張 27) を WebGPU へ写像する必要があり大規模。shaderapidx9 ルートは GL 194 関数表 + GLSL 1.20→ES3/WGSL 変換が必要で、inline で GL を直接呼ぶため GL シムは必須。 | §2, §3 の比較表。 |
| 8 | 最小 D3D9 面の目安: **Device9 90 メソッド (うち 30 は 16 B 以下の未実装 (`int3`+ret0) または no-op/転送スタブ)、IDirect3D9 14、リソース系 57**。状態は render state 102 種 (呼出即値から抽出、ToGL switch は state 7–195 の 189 種) + sampler state 13 種。D3D9 state block API (Create/Begin/EndStateBlock) は ToGL export に無く未使用。固定機能 T&L/ライティング/FVF/テクスチャステージ状態はスタブで不要。 | §3 と付録 A/C。libtogl export の size≤16 バイト関数 30 個 (`SetFVF`, `SetTransform`, `SetTextureStageState`, `SetMaterial`, `SetLight`, `DrawPrimitive`, `DrawIndexedPrimitiveUP`, `GetFrontBufferData` 等)。ToGL `SetRenderState` 0x34001–0x34010、`SetSamplerState` 0x349ff `cmp esi,0xc`。 |
| 9 | シェーダ資産は `.vcs` 371 本で、**SM3.0 (ps30 34 + vs30 31 = 65 本) を含む** (00-research の「PS20/VS20 のみ」表記より広い)。`shaderapidx9/vk` は `CreateVertexShader/CreatePixelShader` で DX9 バイトコードトークン列を受け取るため、事前 WGSL 変換 (DXSO→SPIR-V→WGSL 等) とレジスタ/定数/サンプラ対応表が必要。 | `vendor/Portal 2/platform/shaders/fxc/*.vcs` 371 本のファイル名モデル分布: ps20b 113, ps20 109, vs20 79, ps30 34, vs30 31, vs11 1, other 4。libtogl .rodata に `LinkShaderPair`/`QueryShaderPair`/`GLMShaderPairInfo` と `uniform sampler2D sampler15;` (16 サンプラ) 等。 |
| 10 | DR-004 の「wasm linear memory→GPU へ直接」は WebGPU 標準 API では **JS 境界でのコピーなし** に留まり、ブラウザ/ドライバ内部のステージングコピーは避けられない。実装上の最大リスクは ①Lock/Unlock→writeBuffer/writeTexture のダーティ追跡、②同期 D3D9 読み戻し (GetRenderTargetData/GetData/LockRect on RT) と非同期 WebGPU mapAsync の溝、③ゲーム Worker の `Atomics.wait` ブロッキングと Promise の両立、④immutable pipeline 生成と state キャッシュ、⑤COM vtable を wasm 内関数ポインタで提供するホストシム構成。 | §4。 |

---

## 1. `libtogl.so` 解析

### 1.1 基本属性

| 項目 | 値 |
|---|---|
| 形式 / サイズ / BuildID | ELF32 i386 DYN / 816,344 B / `c176edbd289a720f1eba66e2c84c8458bbd7a78e` ("not stripped" だが .symtab ローカル関数シンボルは 0、nm 定義は 230 の公開シンボルのみ) |
| NEEDED | `libtier0.so`, `libvstdlib.so`, `libm.so.6`, `libdl.so.2`, `libpthread.so.0`, `ld-linux.so.2`, `libc.so.6` (**libGL / libSDL2 は NEEDED に無い**) |
| dynsym | 383 entries: 定義 230 (C++ メソッド 161 / 名前付き 13 / RTTI+vtable 56)、UND 152 |
| 依存先との関係 | shaderapidx9.so から `Direct3DCreate9`, `GetOpenGLEntryPoints`, `ToGLConnectLibraries`, `ToGLDisconnectLibraries`, `D3DPERF_SetOptions` を import される |

### 1.2 エクスポート (DX9 風インターフェース)

名前付き export 13:
`ClearOpenGLEntryPoints`, `CreateInterface`, `D3DPERF_SetOptions`, `Direct3DCreate9` (size 34, 0x34da0), `GLMBeginPIXEvent`, `GLMDecode`, `GLMEndPIXEvent`, `GLMKnob`, `GLMKnobToggle`, `GetOpenGLEntryPoints` (0x3d820, size 109), `ToGLConnectLibraries` (0x3afa0, size 138), `ToGLDisconnectLibraries` (0x3b030), `s_pInterfaceRegs`.

C++ クラス別 export シンボル数 (全 161、引数型省略・完全一覧は付録 A):

| クラス | 数 | 備考 |
|---|---:|---|
| `IDirect3DDevice9` | 90 | コンストラクタ/デストラクタ 3 variant 含む。状態 setter に `*NonInline` 名 (SetTextureNonInline, SetStreamSourceNonInline, SetVertexShaderNonInline, SetPixelShaderNonInline, SetSamplerStateNonInline, SetSamplerStatesNonInline, SetVertexShaderConstantFNonInline 等) |
| `IDirect3D9` | 14 | アダプタ列挙/Caps/CreateDevice 等 11 メソッド + dtor 3 |
| `IDirect3DIndexBuffer9` | 7 | Lock/Unlock/UnlockActualSize/GetDesc + dtor |
| `IDirect3DTexture9` | 6 | GetSurfaceLevel, LockRect, UnlockRect + dtor (LockRect/UnlockRect は 0x2f5d0/0x2f5e0 の `int3`+0返しスタブ。エンジンは GetSurfaceLevel→Surface9::LockRect を使う) |
| `IDirect3DSurface9` / `IDirect3DVertexBuffer9` / `IDirect3DVolumeTexture9` / `IDirect3DBaseTexture9` | 各 6 | LockRect/UnlockRect/GetDesc, Lock/Unlock/UnlockActualSize, LockBox/UnlockBox, GetLevelDesc/GetLevelCount/GetType |
| `IDirect3DCubeTexture9` | 5 | GetCubeMapSurface/GetLevelDesc/dtor |
| `IDirect3DQuery9` | 5 | Issue/GetData + dtor |
| `IDirect3DPixelShader9` / `IDirect3DVertexShader9` / `IDirect3DVertexDeclaration9` | 各 3 | **dtor のみ export**。操作は Device9 側 API で行う設計 |
| `IDirect3DResource9` | 1 | SetPriority |

特記: `IDirect3DDevice9` の `LinkShaderPair` / `QueryShaderPair` と `GLMShaderPairInfo` は **ToGL 独自拡張** (標準 D3D9 COM には無い)。`IDirect3DDevice9::Create` / `InitStates` / `FullFlushStates` / `ScrubFBOMap` / `UpdateBoundFBO` 等も ToGL 内部用。

### 1.3 GL 函数のロード機構とディスパッチ表

- 直接の `dlopen`/`dlsym` は libtogl の UND に存在するが、参照箇所 (reloc 0x4bbb0 dlopen, 0x4be85 dlsym 等) は `CDllDemandLoader` 系 (文字列 `CDllDemandLoader`, `.so`, `BuiltDebug`, `CreateInterface`) であり **libGL のロードではない**。libGL 相当の解決は `GetOpenGLEntryPoints` の引数 resolver に委譲される。
- `GetOpenGLEntryPoints` (0x3d820):
  - 引数 [ebp+8] をグローバル `0x4c47b8` に保存 (0x3d84b)。
  - `0x398` バイト (920 B) を確保し (0x3d846/0x3d850 で確保関数 0x1d400 呼出) 初期化関数 0x3b050 に渡す。0x3b050 内のヘルパ 0x3abd0 が `call DWORD PTR ds:0x4c47b8` (0x3abff) で resolver(name, ...) を呼び、返値 (GL 関数ポインタ) を表の `[ebx+0x34+4*i]` に格納する。
  - 失敗時は `Could not find required OpenGL entry point '%s'!` (rodata 0x839c0) を出す。
  - 確保済みなら既存表を返す (0x3d825–0x3d837)。`ClearOpenGLEntryPoints` (0x3e030) でクリア。
- shaderapidx9 側: `GetOpenGLEntryPoints(0x818f0)` を 0x82d94 で呼び、返値を `0x11e9fc` に保存 (0x82d9c)。0x818f0 は **`SDL_GL_GetProcAddress` (reloc 0x81919) を呼ぶラッパ**。したがって「GL 関数名の全リスト」= libtogl 0x3b050 が rodata から引く **194 名前** (付録 B) + 別参照の GLX 2 名 (`glXGetCurrentDisplay` 0x83e3a / `glXQueryExtensionsString` 0x83e4f、各 0x3ae98 / 0x3aef8 で参照)。`strings` 上の `gl*` 文字列は計 196 (194 + 2 glX)。
- 表の先頭: offset 0x34 = `glGetError`, 0x38 = `glActiveTexture`, 0x3c = `glAlphaFunc`, 0x40 = `glAttachObjectARB`, 0x44 = `glBegin`, 0x54 = `glBindTexture` … 末尾 0x388 = `glPushClientAttrib`, 0x38c = `glPopClientAttrib` (194 エントリを確認)。`glGetString` (0x?—表に含む), `glGetIntegerv` も表内。
- **shaderapidx9 自身もこの表を直接呼ぶ**: 0x3c463 で `eax = ds:0x11e9fc`、0x3c48b で `call [eax+0x38]` (=glActiveTexture)、0x3c4a8 で `call [eax+0x54]` (=glBindTexture)。これは libtogl の `SetTextureNonInline` (0x34d15 `call [eax+0x38]`, 0x34d2e `call [eax+0x54]`, eax=ds:0x4c47bc) と同じ処理の inline 展開。

### 1.4 GL 使用特徴 (rodata/strings/逆アセンブリからの推定)

- **対象 GL**: OpenGL **2.0.0 以上** (0x3d6c6 で `push 2; push 0; push 0` → メッセージ 0x83a28 `PROBLEM: You appear to have OpenGL %d.%d.%d, but we need at least %d.%d.%d!`)。0x3b104–0x3b0fb で version > 0x30d3f (=199999) を要求。
- **シェーダ**: GLSL **1.20** + ARB shader objects (`glCreateShaderObjectARB`, `glCompileShaderARB`, `glLinkProgramARB`, `glUseProgram`, `glBindAttribLocationARB`, `glGetUniformLocationARB`, `glUniform1f/1i/1iARB/4fv`)。rodata に `#version %s`, `#version 120  `, literal `120`, `#extension GL_ARB_shader_texture_lod : require`, `OPTION ARB_fragment_program_shadow;`。生成 GLSL 文字列の断片: `uniform sampler2D sampler%d;`, `uniform sampler3D sampler%d;`, `uniform samplerCube sampler%d;`, `uniform sampler2DShadow sampler%d;`, `uniform vec4 pc[31];  `, `centroid varying vec4 oT%d;`, `uniform sampler2D sampler15;` (最大 16 サンプラ), `gl_FragColor = r0;`, `texture2DLod`, `texldd`, `texldl`。
- **D3D9→GLSL ランタイム変換**: 文字列 `OD3DToGL: GLSL translation error!`, `GetGLSLOperatorString: unknown operator`, `Output dcl_ hit for register #%d more than once!`, `// Now we're storing the oN variables from the output dcl_ statements back into their GLSL equivalents.`, `m4x4`, `ps_static`/`ps_dynamic`/`vs_static`/`vs_dynamic`, `deferred_global_light_ps`。シェーダペアキャッシュ (`LinkShaderPair` / `QueryShaderPair` / `gl_shaderpair_cachelog` / `shaderdump.txt` / `-dumpallshaders`) を持つ。SPIR-V/GLSL 4.x 等の文字列は無し。
- **フレーミング/同期**:
  - FBO: **EXT 系** (`glGenFramebuffersEXT`, `glBindFramebufferEXT`, `glFramebufferTexture2DEXT`, `glBlitFramebufferEXT`, `glRenderbufferStorageMultisampleEXT` 等) と **ARB/core 系** (`glBindFramebuffer`, `glFramebufferTexture2D`, `glBlitFramebuffer`, `glRenderbufferStorageMultisample` 等) の両方をロードし、拡張を検査 (0x84518 `GL_EXT_framebuffer_object`, 0x849d0 `GL_ARB_framebuffer_object`, 0x84626 `GL_EXT_framebuffer_blit`, 0x83aa4 `GL_EXT_framebuffer_multisample`, 0x83b50 `GL_EXT_framebuffer_multisample_blit_scaled`)。
  - fence: `GL_NV_fence` / `GL_APPLE_fence` / `GL_ARB_sync` のいずれか必須 (文字列 0x83c04 "Required OpenGL extension ... is not supported")。全関数群をロード。
  - occlusion query: `GL_ARB_occlusion_query` (glBeginQueryARB 等) と core query (glGenQueries/glBeginQuery/glQueryCounter/glGetQueryObjectui64v) の両方。
  - VBO/IBO/VAO: `GL_ARB_vertex_buffer_object` (`glBindBufferARB`, `glBufferDataARB`, `glMapBufferARB`, `glBufferSubData`), `GL_ARB_map_buffer_range` (`glMapBufferRange`, `glFlushMappedBufferRange`), `GL_APPLE_flush_buffer_range` (glBufferParameteriAPPLE 等), `glCopyBufferSubData`, core VAO (`glGenVertexArrays/glBindVertexArray/glDeleteVertexArrays`), `GL_ARB_vertex_array_bgra`/`GL_EXT_vertex_array_bgra`。
  - sampler object: `glGenSamplers/glBindSampler/glSamplerParameteri/f/fv`。
  - その他検査文字列: `GL_EXT_draw_buffers2` (glColorMaskIndexedEXT/glEnableIndexedEXT/glDisableIndexedEXT), `GL_EXT_bindable_uniform` (glUniformBufferEXT 等), `GL_ARB_uniform_buffer`, `GL_EXT_direct_state_access` (glBindMultiTextureEXT), `GL_NV_bindless_texture` (glGetTextureHandleNV 等 9 関数、convar `-gl_nv_bindless_texturing`), `GL_AMD_pinned_memory` (convar `-gl_amd_pinned_memory`), `GL_GREMEDY_string_marker`, `GL_ARB_debug_output` (glDebugMessageCallbackARB/ControlARB), `GL_APPLE_texture_range` / `GL_APPLE_client_storage`, `GL_NVX_gpu_memory_info` / `GL_ATI_meminfo`, `GLX_EXT_swap_control_tear`。
  - 必須のテクスチャ圧縮: S3TC/DXT 系 (0x83ca8 "This application requires either the GL_EXT_texture_compression_s3tc, or ... GL_ANGLE_texture_compression_dxt3/dxt5")。`GL_EXT_texture_sRGB_decode` は必須 (0x83d98 "Required OpenGL extension ..." メッセージ)、0x83c88 "GL_EXT_texture_sRGB_decode: %s"。
- **固定機能**: `glBegin/glEnd`, `glVertex3f`, `glTexCoord2f`, `glColor4f/glColor4sv`, `glOrtho`, `glPushAttrib/glPopAttrib`, `glPushClientAttrib/glPopClientAttrib`, `glEnableClientState/DisableClientState`, `glClientActiveTexture`, `glVertexPointer/glTexCoordPointer`, `glAlphaFunc`, `glClipPlane`, `glPolygonMode`, `glPolygonOffset`, `glDrawBuffer/glDrawBuffers` をロード。`glMatrixMode/glLoadIdentity` は表に無い。`glGenProgramsARB/glBindProgramARB/glProgramStringARB/glProgramEnvParameters4fvEXT` もロード。rodata に `GLM debug font` があり、デバッグオーバーレイ等の即時モード利用が推定される。主要描画は VBO/VAO + GLSL プログラム。ARB program 系は補助/フォールバックと推定 (動的到達性は未検証)。
- GL 関数 194 の内訳 (名前の接尾辞分類): ARB 31, EXT 21, NV 14, APPLE 9, GREMEDY 1, それ以外(core 等) 118。

---

## 2. `shaderapidx9.so` / `shaderapivk.so` / `libdxvk_d3d9.so` の役割とインターフェイス

### 2.1 基本属性と export

| ファイル | サイズ (B) | BuildID | NEEDED | dynsym 定義 | 主要 export |
|---|---:|---|---|---:|---|
| shaderapidx9.so | 1,150,804 | 03c11f977339b97dd20159c410d0b5b5ca9f628d | libtier0, libvstdlib, **libtogl**, libSDL2-2.0.so.0, libm, libdl, libpthread, ld-linux, libc | 20 (実質 2) | `CreateInterface` (0x66e10), `s_pInterfaceRegs` (0x11c708) |
| shaderapivk.so | 1,140,544 | a8935753fa5a1a8b818a3eb367d48ac889a1d3a9 | libtier0, libvstdlib, **libdxvk_d3d9**, libSDL2-2.0.so.0, libm, libdl, libpthread, ld-linux, libc | 21 (実質 3) | `CreateInterface` (0x658e0), `GetOpenGLEntryPoints` (0x535d0, `31 c0 c3` = xor eax,eax; ret), `s_pInterfaceRegs` (0x11b728) |
| libdxvk_d3d9.so | 3,489,448 | fe04526178c92834b1a225ee9c60d0418b39e7c8 | libdl, libSDL2-2.0.so.0, libm, libpthread, ld-linux, libc (**libvulkan は dlopen**) | 18 | `Direct3DCreate9` (0x399e0), `Direct3DCreate9Ex`, `D3DPERF_*` 7, `DebugSetLevel/Mute`, `Direct3D9EnableMaximizedWindowedModeShim`, `Direct3D9ForceHybridEnumeration`, `Direct3DShaderValidatorCreate9`, `DXVK_RegisterAnnotation`, `DXVK_UnRegisterAnnotation`, `PSGPError`, `PSGPSampleTexture` |

- shaderapidx9.so と shaderapivk.so は同じ `CShaderAPIDx8` / `IShaderAPIDX8` / `IShaderAPI` クラス文字列を持ち、登録インターフェース名は両方 **`ShaderApi029`** (rodata off 0xce125 / 0xcced9、直後に `ShaderDevice001`, `DebugTextureInfo001`)。両者とも SDL2 の UND は 48 個で同一集合 (`SDL_GL_GetProcAddress`, `SDL_GL_CreateContext`, `SDL_GL_MakeCurrent`, `SDL_GL_SwapWindow`, `SDL_CreateWindow`, `SDL_PollEvent`, ...)。
- 選択は `materialsystem.so`:
  - 文字列: `ShaderApi029` (off 0x11746e), `shaderapidx9` (0x117607), `shaderapiempty` (0x117614), `shaderapivk` (0x117623), `Using shader api: %s` (0x11762f), `-noshaderapi` (0x1178fc), `-opengl` (0x117909), `-vulkan` (0x117911)。
  - 0x498b0–0x4993f: `-noshaderapi` → 値 4。それ以外は `ad3f0()` と `-opengl`/`-vulkan` の有無で値 2 または 3 をフィールド `[esi+0x2b88]` に設定 (通常経路で `-vulkan` 無し→2、`-vulkan` 有り→3)。
  - 0x45639–0x45671/0x456ce: 値 2 (および 1) → **`shaderapidx9`**、値 3 → **`shaderapivk`**、値 0/4 → `shaderapiempty`。0x42993/0x471fc/0x47201 で `CreateInterface("ShaderApi029")` を呼ぶ。
- `launcher.so` は `GetOpenGLEntryPoints` を UND に持つ (shaderapivk はスタブを export、shaderapidx9 は libtogl から解決)。

### 2.2 shaderapidx9.so の ABI 断面 (ToGL 密結合)

- UND 内訳 (nm -D): D3D9 C++ メソッド **79** (Device9 45, IDirect3D9 11, BaseTexture9 3, Texture9 3, CubeTexture9 2, VolumeTexture9 3, Surface9 3, VertexBuffer9 3, IndexBuffer9 3, Query9 2, Resource9 1)、SDL 48、ToGL/D3D 5 (`Direct3DCreate9`, `GetOpenGLEntryPoints`, `ToGLConnectLibraries`, `ToGLDisconnectLibraries`, `D3DPERF_SetOptions`)、tier0/libc 等。
- 起動時呼出: 0x5705c `ToGLConnectLibraries`、0x5707d `Direct3DCreate9(0x20)` (SDK version 32; 0x57076 `mov [esp],0x20`)。失敗時 `Failed to create D3D9!` (0xd05d2)。
- **非 COM 静的 ABI**: libtogl のクラスは `_ZTV16IDirect3DDevice9` が 16 B (dtor 2 スロット + offset/typeinfo) だけで、メソッドは仮想関数ではなくシンボル直呼び。shaderapidx9 は 79 メソッドを `R_386_PC32` で直接呼ぶ。
- **ホットパスは inline 展開**:
  - import に無い `SetTexture`, `SetSamplerState`, `SetStreamSource`, `SetVertexShader`, `SetPixelShader`, `SetVertexShaderConstantF`, `SetPixelShaderConstantF`, `SetVertexDeclaration`, `SetIndices` 等は、shaderapidx9 内に展開された ToGL ヘッダ inline 実装が `IDirect3DDevice9` オブジェクトの内部フィールド (例: `[device+0x118]` = GL ディスパッチ表、`[device+0x468]` etc.) を直接操作し、GL ディスパッチ表経由で GL 関数を呼ぶ。
  - 検証例: 0x3c463 `mov eax,ds:0x11e9fc`; 0x3c48b `call [eax+0x38]` (glActiveTexture); 0x3c4a8 `call [eax+0x54]` (glBindTexture)。libtogl の `SetTextureNonInline` 0x34cc0 と同じ構造 (0x34cd3 で `[edx+ebx*4+0xd8]` に保存、0x34d15/0x34d2e で同 table offset 呼出)。
  - 0x2d555–0x2d55e で `mov edx,ds:0x11bf18; mov [edx+0xcc],eax` — device オブジェクトの内部フィールドへの直接書込。
  - 0x11bf18 は shaderapidx9 の BSS 内グローバル (`g_pD3DDevice` 相当) で、既知の writer は 0x555b7 (`mov ds:0x11bf18, edx`)。0x11e9fc は GetOpenGLEntryPoints 結果 (0x82d9c) / ToGLConnectLibraries 結果 (0x57061) を保存する。
- そのため shaderapidx9 を lift して「D3D9 シムだけ」を差す構成は不可 (inline コードが device レイアウトと GL table を直接触る)。実質のホスト境界は **GL 194 関数 + SDL2 + ToGL 互換の device/GLM 構造体**。

### 2.3 shaderapivk.so の ABI 断面 (COM vtable)

- UND 226 中 D3D9 C++ メソッドは **0**、D3D 関連は `Direct3DCreate9` のみ (libdxvk_d3d9.so、NEEDED により解決)。他は SDL 48 + tier0/libc 等 + `ZeroMemory`。
- `Direct3DCreate9(0x20)` 呼出 0x56957、返値を `[esi+0x30]` に格納 (0x5695e)、解放/参照は `[vtable+0x8]` (Release) を呼ぶ (0x569a5 `call DWORD PTR [edx+0x8]`)。全体で 2059 個の間接 `call DWORD PTR [...]` があり、COM vtable ディスパッチが使用される。
- ToGL 独自の `LinkShaderPair`/`QueryShaderPair`/`GLMShaderPairInfo` シンボルは無く、標準 D3D9 COM 面のみ (クラス文字列に `GLMDisplayDB` が残る程度)。`GetOpenGLEntryPoints` は 0x535d0 のスタブ。
- SDL_*GL* は import に残る (共通ウィンドウコード) が、GL ディスパッチ表は使わない。DXVK が `SDL_Vulkan_GetInstanceExtensions` / `SDL_Vulkan_CreateSurface` を直接 import して Vulkan surface を作る。

### 2.4 libdxvk_d3d9.so の内容

- 3,489,448 B、stripped (.symtab なし)、dynsym 18 定義 / UND 174、NEEDED に libvulkan が無い。
- 文字列から: `libvulkan.so.1` (off 0x29bf52), `vkGetInstanceProcAddr` (0x29bf61) を dlopen/dlsym。`pthread_create` を import (dxvk worker threads)、SDL_Vulkan_CreateSurface / SDL_Vulkan_GetInstanceExtensions を import。`Vulkan 1.1/1.2/1.3`、`DXVK: ...` 各種。`vk*` 関数名 **255**、`VK_*` 拡張名 **27** (例: `VK_KHR_swapchain`, `VK_KHR_surface`, `VK_EXT_extended_dynamic_state3`, `VK_EXT_graphics_pipeline_library`, `VK_EXT_robustness2`, `VK_EXT_transform_feedback`, `VK_NVX_binary_import`), `vkCmdBeginRendering`, `vkCmdBindVertexBuffers2` 等の最新 Vulkan 経路を含む。DXVK の正確なバージョン文字列は未確認。
- D3D9 実装本体: クラス文字列 `dxvk::D3D9InterfaceEx`, `dxvk::D3D9DeviceEx`, `dxvk::D3D9ShaderValidator`, `dxvk::DxvkContext` 等、`DXSO` コンパイラ文字列 17 個 (`DxsoCompiler::emitVectorAlu`, `DxsoCompiler::processInstruction: unhandled opcode`, `DxsoHeader: invalid header - invalid version`, `.dxso`, `DxsoProgramInfo`) → **DX9 シェーダバイトコードを実行時に SPIR-V へコンパイルする dxso を内蔵**。`D3D9DeviceEx::SetRenderState: Unhandled render state` 等の D3D9 状態処理文字列も存在。

### 2.5 どちらをホスト描画バックエンドに据えるか (WebGPU/WebGL 観点)

| 観点 | A: shaderapidx9 + libtogl (既定 GL ルート) | B: shaderapivk のみ lift + ホスト D3D9→WebGPU シム | C: shaderapivk + libdxvk lift + ホスト Vulkan→WebGPU シム |
|---|---|---|---|
| ホスト境界 API 数 | SDL2 48 + **GL 194 関数** (0x398 B ディスパッチ表) + resolver/テーブル + tier0 | SDL2 48 (GL はスタブ/no-op 可) + **D3D9 COM** (Direct3DCreate9 + 14 クラス 161 メソッドのうち使用面) | SDL2 16 + **Vulkan API 255 関数 + 拡張 27** + pthread + memory/同期 |
| シェーダ変換 | DX9→GLSL1.20 (lift済 libtogl 内で動作) → さらに **GLSL1.20→GLSL ES3.00/WGSL** が必要 | DX9 bytecode をホストが横取り → **事前変換 WGSL (R2)** を pipeline に紐付け (1 段) | DXVK 内 DXSO→SPIR-V → SPIR-V→WGSL (Naga/tint) |
| ABI の素直さ | 低: shaderapidx9 inline が device 構造体 + GL table を直接操作。libtogl も lift して連携させる必要 | **高**: 標準 COM vtable。ホストは opaque pointer + 自前 vtable で実装可 | 中: Vulkan 型/構造体/同期/メモリを忠実に再現する必要 |
| 実装量・リスク | 中〜高: GL の多数拡張・FBO/クエリ/VAO/サンプラ/FBO blit・デスクトップ GLSL 差分・bindless 等の不要分岐 | **最小**: D3D9 状態機械 + WebGPU パイプラインキャッシュ + テクスチャ/バッファ転送 | 非常に大: Vulkan の render pass/dynamic rendering, descriptor, barrier, compute, MSAA, 拡張多数。DXVK 3.5MiB の x86 複雑コード + pthread を lift |
| 参照実装価値 | ToGL は D3D9 状態→GL 変換の動作参照 (DR-002 SDK の dxabstract と同系) | DXVK の dxso (zlib、upstream source あり) を **オフライン/ソースビルド wasm の VCS→SPIR-V→WGSL 変換器**として流用可能 (DR-003) | DXVK 全体は重いが、将来 Vulkan 経路を評価する参照にはなる |
| WebGL2 / WebGPU 適合 | WebGL2 なら GLSL 1.20→ES3.00 のテキスト書換で併用可。WebGPU なら GLSL→WGSL 変換器が必要 (Naga の GLSL 入力は 1.20 非対応の可能性、要検証) | WebGPU 直結 (WGSL 事前変換)。WebGL2 へも fallback 可 | SPIR-V→WGSL は実績ルート (DR-001 §5) だが Vulkan シムが過大 |

**推奨 (0.4 時点)**: **B 案 (shaderapivk.so を lift し、ホストに D3D9 COM→WebGPU シムを実装)**。理由: (1) D3D9 面は opaque な COM vtable で境界が明確、(2) 固定機能・状態 block が実質未使用で最小状態機械に絞れる、(3) シェーダは事前変換 WGSL キャッシュで済み実行時 DX9→WGSL 変換を回避、(4) Vulkan 255 関数や GL 194 関数の写像を避けられる。  
A 案は libtogl の D3D9→GLSL 変換と D3D 意味論の実装済み参照が得られる点で価値が高く、デバッグ oracle / WebGL2 fallback / SIG 比較用に残す。C 案 (DXVK lift) はまず dxso 単体の source-build/オフライン利用で足り、Vulkan-on-WebGPU シムは Phase 3 以降の高性能化候補に留めるのが現実的。

---

## 3. WebGPU シムが実装すべき最小 API 面 (尺度感)

前提: 上記 B 案 (shaderapivk + D3D9 COM→WebGPU) の場合の D3D9 面。A 案 (ToGL) ではこれに加えて付録 B の 194 GL 関数 (うち必須・使用頻度は実行時 trace で確定) が必要。

### 3.1 インターフェース規模 (実測)

| 面 | 数 | 根拠 |
|---|---:|---|
| ToGL の D3D9 メソッド export 総数 | 161 (14 クラス) | libtogl dynsym; うち 30 は 16 B 以下のスタブ/転送 |
| shaderapidx9 が直接 import する D3D9 メソッド | 79 | Device9 45 / IDirect3D9 11 / その他リソース 23 |
| shaderapidx9 が使う D3DRS 即値 | 102 種 (SetRenderState 呼出 143 箇所中 141 解決、2 はレジスタ渡し) | shaderapidx9 objdump + reloc 解析。値は 7–209。ToGL の switch は state 7–195 の 189 種ジャンプテーブル (0x34001–0x34010) |
| sampler state 種別 | 13 (0..12) | libtogl `SetSamplerStateNonInline` 0x349ff `cmp esi,0xc` |
| テクスチャ次元 / 形式 | 2D, Cube, Volume (3D), OffscreenPlainSurface, RenderTarget (MSAA 可), DepthStencil | exports (`CreateTexture`, `CreateCubeTexture`, `CreateVolumeTexture`, `CreateRenderTarget`, `CreateDepthStencilSurface`, `CreateOffscreenPlainSurface`) |
| 定数レジスタ | VS/PS の vec4 (`*ConstantF`)、bool (`*ConstantB`)、int (`*ConstantI`; I はスタブ 0 返し) | libtogl exports / disasm 0x31ed0 (`SetPixelShaderConstantI` = `xor eax,eax; ret`) |
| シェーダモデル (資産) | SM2.0/2.0b 301 本 + SM3.0 65 本 + vs11 1 + other 4 = **371 .vcs** | `vendor/Portal 2/platform/shaders/fxc/*.vcs` ファイル名分布 |
| D3D9 state block API | 未使用 (CreateStateBlock/BeginStateBlock/EndStateBlock は libtogl export に無い) | dynsym 一覧 |
| 固定機能 T&L / FVF / ライティング / テクスチャステージ | 実質不要 (SetFVF/SetTransform/SetTextureStageState/SetMaterial/SetLight/LightEnable/GetFVF は未実装/no-op スタブ) | size≤16 関数一覧: `SetFVF` 0x328c0 (int3+ret0), `SetTextureStageState` 0x33ce0, `SetMaterial` 0x33d00, `SetLight` 等。`DrawPrimitive` 0x33c70 / `DrawIndexedPrimitiveUP` 0x33c80 も int3+ret0 スタブ (主要描画は `DrawIndexedPrimitive`) |

### 3.2 WebGPU に必要な対応面 (最小セット)

1. **Device / Swapchain / フレーム制御**: `Direct3DCreate9(32)` → `IDirect3D9` (アダプタ列挙・フォーマット/マルチサンプル/Caps 問合せ 11 メソッド) → `CreateDevice` → COM オブジェクト群。`BeginScene/EndScene`, `Present`, `Clear`, `Reset`, `SetViewport`, `SetScissorRect`, `SetRenderTarget(0..3)`, `SetDepthStencilSurface`, `StretchRect`, `GetRenderTarget/GetDepthStencilSurface`, `TestCooperativeLevel` (常に S_OK 可), `EvictManagedResources` (no-op)。Present を WebGPU の `GPUCanvasContext.getCurrentTexture()` + submit に接続。
2. **状態ブロック (D3D9 state の影)**: 102 種の render state を shadow し、WebGPU の immutable pipeline キーに変換。実質的に効く群は (a) blend: ALPHABLENDENABLE/SRCBLEND/DESTBLEND/BLENDOP/BLENDCOLOR/SEPARATEALPHABLENDENABLE/SRCBLENDALPHA/DESTBLENDALPHA/BLENDOPALPHA/COLORWRITEENABLE(1..3), (b) depth/stencil: ZENABLE/ZWRITEENABLE/ZFUNC/STENCILENABLE/STENCILFAIL/ZFAIL/PASS/FUNC/REF/MASK/WRITEMASK/TWOSIDEDSTENCIL*/CCW_STENCIL*, (c) raster: CULLMODE/FILLMODE(ワイヤフレームは WebGPU の `polygon-mode-line` 機能または no-op)、DEPTHBIAS/SLOPESCALEDEPTHBIAS, SCISSORTESTENABLE, (d) texture/sampler: 13 種 (ADDRESSU/V/W, MIN/MAG/MIPFILTER, MIPMAPLODBIAS, MAXANISOTROPY, SRGBTEXTURE, ELEMENTINDEX, DMAPOFFSET), (e) シェーダ制御: ALPHATESTENABLE/ALPHAREF/ALPHAFUNC (WebGPU は固定 alpha test が無いため WGSL の `discard` を状態キーで variant 化 or uniform 分岐)、FOG* (シェーダ定数/state で再現)、SRGBWRITEENABLE, CLIPPLANEENABLE/SetClipPlane, POINTSIZE*。多数のレガシー state (LIGHTING, WRAP0..7, MATERIALSOURCE 等) は既定値設定のみで実質無視可。
3. **シェーダ / バインド**:
   - `CreateVertexShader`/`CreatePixelShader` (D3D9 トークン列) → 事前変換 WGSL + メタデータ (入力レジスタ/出力セマンティクス、使用定数レジスタ、サンプラ、centroid/texcoord 情報) を R2 から引き、ハッシュで対応付け。未知シェーダ用にフォールバック変換器 (dxso 由来) を用意。
   - `SetVertexShader`/`SetPixelShader` (idx9 では inline、vk では COM vtable)、`SetVertexShaderConstantF`/`SetPixelShaderConstantF`、B (bool)、I (int, no-op 可)、`GetVertexShader`/`GetTexture` 等の取得系。
   - ToGL 独自の `LinkShaderPair`/`QueryShaderPair` は idx9 ルートのみ。vk ルートでは標準の VS/PS 個別バインド。VS 出力/PS 入力のレジスタ割当・centroid マスク・サンプラスロット (最大 16) を WGSL の `@location`/`@binding` に写像。
   - WebGPU のパイプラインは (VS, PS, vertex layout, topology, RT formats, blend, depth/stencil, MSAA, primitive state, alpha-test variant) の組でキャッシュ。シェーダペアごとの定数バッファはリングバッファ + `writeBuffer` で更新。
4. **テクスチャ / サーフェス**: 2D/Cube/Volume の作成 (mip levels, format, usage/pool)、`GetSurfaceLevel` + `Surface9::LockRect/UnlockRect` (Texture9 側の LockRect/UnlockRect は 0x2f5d0/0x2f5e0 の int3+ret0 スタブ)、`LockBox/UnlockBox`、`GetLevelDesc/GetLevelCount/GetDesc/GetType`。DXT1/3/5 は WebGPU の `texture-compression-bc` 機能 (無ければ KTX2/BasisU→RGBA 変換) と sRGB 形式。レンダーターゲット/深度ステンシルは WebGPU texture + view。MSAA は `GPUMultisampleState` + resolveTarget。
5. **バッファ / 頂点入力**: `CreateVertexBuffer`/`CreateIndexBuffer` (D3DFMT_INDEX16/32, usage/pool), `Lock`/`Unlock`/`UnlockActualSize`、`CreateVertexDeclaration` (`D3DVERTEXELEMENT9` 配列 → `GPUVertexBufferLayout` 変換)、`SetVertexDeclaration`, `SetStreamSource` (stream/offset/stride), `SetIndices`, `DrawIndexedPrimitive`, `DrawPrimitive` (実質未使用)。`SetFVF`/`GetFVF` は no-op。WebGPU 既定 limit は maxVertexBuffers=8 なので D3D9 の stream index 8 以上を使う場合 `device.limits` 引上げ要検証 (D3D9 は最大 16 stream)。
6. **クエリ**: `CreateQuery`/`Issue`/`GetData` (occlusion/event/timestamp)。WebGPU の query set (timestamp-query 機能) または async readback/前フレーム値でエミュレート。`GetRenderTargetData` は GPU→CPU コピー (非同期) が必要。`GetFrontBufferData` は no-op スタブ。
7. **リソース/フォーマット変換の注意**: D3D9 の A8R8G8B8 (BGRA) ↔ WebGPU の bgra8unorm / rgba8unorm、D24S8/D16、R16F/R32F/A16B16G16R16F、深度フォーマット、sRGB、half-texel/座標系差 (D3D9 NDC z 0..1 は WebGPU と同じだが Y 向き・テクスチャ V は要検証)、プラットフォーム形式。BC 非対応環境向けの KTX2/ETC フォールバック。

---

## 4. DR-004 (ゼロコピー / Worker 所有 OffscreenCanvas) 下の主要実装課題

### 4.1 前提の整理: WebGPU における「ゼロコピー」の限界

- WebGPU には wasm linear memory の外部バッファを直接 `GPUBuffer`/`GPUTexture` に結び付ける標準 API が無い。実行可能な経路は `GPUQueue.writeBuffer(buffer, offset, ArrayBufferView)` と `GPUQueue.writeTexture(dst, ArrayBufferView, ...)` のみで、**JS 側で TypedArray を作らず wasm memory のビューを渡す**ことはできるが、ブラウザ内部ではステージングへの memcpy が発生する (厳密なハードウェア zero-copy ではない)。WebGL2 の `bufferData/texImage2D` も同様にコピーする。
- wasm memory ビューは `memory.grow` で **detach される**ため、保持せず呼出のたびに `new Uint8Array(memory.buffer, ptr, len)` を作る。SharedArrayBuffer を `writeBuffer/writeTexture` に渡せるかはブラウザ実装依存 (AllowShared の扱い未検証)。4-byte/256-byte アラインメント制約 (writeBuffer offset/size は 4 の倍数、writeTexture の bytesPerRow は通常 256 の倍数) に合わせたパディング/タイル分割が必要。32-bit wasm アドレス空間とサイズ超過に注意。
- したがって DR-004 の「コピーなし」は「メインスレッド/JS を経由しない・JS での追加コピーをしない」レベルで満たし、GPU ドライバのステージングコピーは許容する、と解釈を明文化する必要がある (DR-004 の文言と厳密 zero-copy 要求の再確認事項)。

### 4.2 描画シム固有の実装課題

1. **Lock/Unlock とアップロード**: D3D9 の `Lock`/`LockRect`/`LockBox` はポインタを返す同期 API。ホストは wasm heap 内に shadow/staging 領域を確保し、書き込み範囲を dirty tracking して `Unlock` 時に `writeBuffer/writeTexture` (または `GPUBuffer` MAP_WRITE リング) で転送する。D3D9 の DYNAMIC/DEFAULT/SYSTEMMEM プールの区別、フレーム毎の大量 Lock (動的 VB/IB/定数) をリングバッファ化して GPU の 「buffer is used in pending command buffer」 制約を避ける。`SetStreamSource`/`SetIndices` のオフセット/ストライドと WebGPU の `GPUBufferBinding` size/offset の整合。
2. **同期 API と WebGPU 非同期 API の衝突**: ゲームは wasm 内で同期実行され、1 スレッドのブロッキング (`Atomics.wait`) 中は Promise が解決しない。`createRenderPipelineAsync`, `GPUBuffer.mapAsync`, `GPUQueue.onSubmittedWorkDone` は使えず、同期 `createRenderPipeline`, `writeBuffer/writeTexture`, `submit` で完結させる設計が必要。パイプライン生成はシェーダ/状態キーごとに初回のみ大きくスタールするので、VCS コーパスから事前に pipeline cache を構築するか、トレースで出現キーを収集してウォームアップする。
3. **D3D9 の同期読み戻し**: `GetRenderTargetData` (RT→テクスチャ/システムメモリ), RT の `LockRect`, `GetData` (クエリ) は同期で結果を要求するが、WebGPU では `copyTextureToBuffer` + `mapAsync` が非同期。前フレームの staging バッファから返す、または Game Worker のイベントポンプ境界 (Present 等) で非同期完了を回収する二段構えが必要。エンジンが読み戻し結果を同一フレーム内で参照する箇所の有無は実行時 trace で要確認 (shaderapidx9 の import には存在する)。`GetFrontBufferData` は ToGL ではスタブなのでスクリーンショット用途以外は不要。
4. **immutable pipeline と状態爆発**: WebGPU では blend/depth/stencil/cull/vertex layout/topology/RT format/MSAA/shader の組が pipeline を決める。D3D9 は動的 state なので、状態キャッシュをキー化 (ハッシュ) して `GPURenderPipeline` を再利用。D3D9 の alpha test は固定機能なので WGSL に反映する必要があり、`ALPHATESTENABLE/ALPHAREF/ALPHAFUNC` を uniform パラメータ化した全 PS か、状態キー別の WGSL variant を用意する。`discard` は fragment で使用可。ワイヤフレーム (`FILLMODE`) は `polygon-mode-line` 機能が無ければ無視/no-op とする。
5. **レンダーターゲット / FBO / MSAA**: D3D9 のサーフェスは WebGPU texture/view に 1:1 対応させるが、`SetRenderTarget(i)` (0..3 MRT)、深度・ステンシル別サーフェス、MSAA サンプル数/クオリティ、`Clear` の対象 (color ビットマスク/深度/ステンシル/矩形)、`StretchRect` (blit/copy/resolve)、`UpdateSurface`/`GetRenderTargetData`、D3D9 のロード/ストア挙動 (preserve) を `GPURenderPassDescriptor` の loadOp/storeOp に正しく写像。`Clear` が RT の一部矩形/複数 RT に及ぶ場合の分割。Present で `GPUCanvasContext` の bgra8unorm (+ alpha) と `swapChain` 相当の二重/三重バッファ管理。
6. **シェーダ/定数バッファ**: D3D9 の定数レジスタ (VS/PS の vec4/bool/int) は WGSL uniform バッファへ 16-byte アラインでパックし、`writeBuffer` で毎ドロー更新。シェーダごとの使用レジスタ範囲/サンプラ番号を事前変換メタデータに含める。SM3.0 のループ/分岐・動的インデックスは WGSL へ正しく変換 (dxso→SPIR-V→WGSL の場合は Naga/tint の対応範囲を検証)。VCS は圧縮コンテナ (先頭 dword 6/4、raw DX9 トークンが先頭に見えない) なので、エンジン内 VCS 展開後の DX9 トークン列取得と変換パイプラインは 0.5 と接続して確定する。
7. **COM オブジェクトと wasm 関数ポインタ**: shaderapivk は vtable 経由で `this` を渡す。ホストシムが JS 実装の場合、wasm 側から呼べる関数ポインタ (wasm funcref/table) を返す仕組みが必要。**Rust 製のホストシムを wasm コンパニオンモジュールとして同じ linear memory にリンク**し、D3D9 COM オブジェクトの vtable を wasm 関数で構成、最内周は wasm 内で状態記録/コマンドバッファリングして WebGPU 呼出だけを JS import にするのが現実的 (JS 境界を毎 D3D 呼出で跨ぐと数千ドロー/フレームで遅い)。COM の呼出規約 (Linux i386 SysV の C++ ABI、this の渡し方) と vtable スロット順は d3d9.h 標準に従うと推定されるが、実行 trace での一致検証が必要。
8. **OffscreenCanvas / Worker / スレッド (DR-004 共通)**:
   - main thread の `<canvas>` から `transferControlToOffscreen()` で Worker に一度だけ移譲し、Worker 内で `new OffscreenCanvas` ではなく移譲された canvas に `getContext('webgpu')` (または WebGL2) を構成。リサイズ/DPR/可視性は制御メッセージ + SAB 制御ブロック。crossOriginIsolated (COOP/COEP) を SAB 用に必須化。
   - GPUDevice/GPUCanvasContext は同一 Worker 内に閉じる (WebGPU オブジェクトは Worker 間転送不可)。複数 Worker に分ける場合も pix バッファは移動せず、描画 Worker が OffscreenCanvas と device を所有し、engine Worker からは SAB 上のコマンド/参照のみ (DR-004 §2)。ただし GPU バッファを跨ぐ場合の同期・寿命管理が複雑化。
   - Worker での `requestAnimationFrame` の利用可否、Present の振動 (main thread 制御 vs Worker 自走)、device lost/context lost 復旧、`navigator.gpu` 取得の非同期初期化 (engine 起動前に await 完了) はブラウザ検証項目 (現時点未検証)。
   - Audio/Network 等の補助 Worker は別途 (DR-003) だが、描画のピクセル成果物は main thread に戻さない。スクリーンショット等は Phase 6 の例外経路。

### 4.3 GL ルート (A 案) を採る場合の追加課題

- 194 関数の `gl*` を WebGPU/WebGL2 に写像。`glGetError`/`glGetString`/`glGetIntegerv` 等の状態問合せ、FBO EXT/ARB 両系統のエイリアス、GLSL 1.20 のテキスト変換 (`#version 120` → ES 3.00/3.10、`attribute/varying` → `in/out`、`gl_FragColor` → 出力変数、`texture2DLod` → `textureLod`、sampler2DShadow、centroid、`OPTION ARB_fragment_program_shadow` 等)、ARB shader objects のオブジェクト/リンク管理 (GLhandleARB)、`LinkShaderPair` 互換の VS/PS ペアプログラムを WebGPU でどう結合するか (シェーダリンク結果を pipeline キャッシュキーに)。
- `shaderapidx9` 内 inline コードが GL ディスパッチ表を直接呼ぶため、ホスト GL シムは単なる libtogl の外側ではなく、**wasm の関数ポインタ表 (194 スロット、オフセット 0x34–0x38c) に登録され、引数 (cdecl) を wasm シム内で処理できる形**で提供する必要がある。同様に GL 呼出の cdecl ABI とスタック引数が lifted wasm と一致するか lifter 側で保証する。

---

## 5. 未確定・要検証事項

- 動的実行・GPU 実機描画は未実施。モジュール選択 (`-vulkan`/`-opengl` 分岐の `ad3f0()` の意味)、実際に走る D3D9 状態/シェーダ集合、読み戻し API の利用頻度は実行 trace が必要。
- shaderapidx9/vk の COM vtable スロット順・呼出規約 (i386 SysV) の完全一致、`UnlockActualSize` 等 ToGL 固有 API の vk 側利用有無。
- libdxvk_d3d9.so の正確な DXVK バージョン (文字列に明示なし)。`-vulkan` 経路で DXVK が要求する全 Vulkan 拡張の実行時必須/任意の別。
- VCS コンテナの展開形式と、shaderapidx9/vk に渡される DX9 トークン列の実体 (SM3.0 の 65 ファイルを含む)。Naga/tint の GLSL 1.20 / SPIR-V→WGSL 変換のカバレッジ、dxso を source-build wasm 化する場合の改変範囲 (DR-003)。
- WebGPU の SAB ビューを `writeBuffer/writeTexture` に渡せるか、Worker の rAF/Present スケジューリング、BC/KTX2 拡張のブラウザ対応、`occlusion-query`/`timestamp-query`/`polygon-mode-line` 等の機能可用性。DR-004 の「ゼロコピー」の厳密定義 (ドライバ内部コピーを許容するか) の再確認。
- ToGL の固定機能即時モード/ARB program パスが本ゲームで実際に到達するか (デバッグ描画以外)。
- WebGPU 既定 limits (maxVertexBuffers=8 等) と D3D9 使用 stream/サンプラ/RT 数 (最大 4 MRT、16 stream、16 sampler) の突合。

---

## 付録 A: `libtogl.so` export 一覧 (引数型省略、名前は c++filt 後)

名前付き export (13):
`ClearOpenGLEntryPoints` (FUNC 17), `CreateInterface` (5), `D3DPERF_SetOptions` (1), `Direct3DCreate9` (34, 0x34da0), `GLMBeginPIXEvent` (353), `GLMDecode` (71), `GLMEndPIXEvent` (502), `GLMKnob` (3), `GLMKnobToggle` (3), `GetOpenGLEntryPoints` (109, 0x3d820), `ToGLConnectLibraries` (138, 0x3afa0), `ToGLDisconnectLibraries` (21, 0x3b030), `s_pInterfaceRegs` (OBJECT 4)

クラス別 (161 C++ メソッド、`~X` はデストラクタ 3 variant をまとめて 1 表記; 実際の export symbol 数は括弧内):
- `IDirect3D9` (14): CheckDepthStencilMatch, CheckDeviceFormat, CheckDeviceMultiSampleType, CheckDeviceType, CreateDevice, EnumAdapterModes, GetAdapterCount, GetAdapterDisplayMode, GetAdapterIdentifier, GetAdapterModeCount, GetDeviceCaps, ~IDirect3D9
- `IDirect3DDevice9` (90): AcquireThreadOwnership, BeginScene, Clear, Create, CreateCubeTexture, CreateDepthStencilSurface, CreateIndexBuffer, CreateOffscreenPlainSurface, CreatePixelShader, CreateQuery, CreateRenderTarget, CreateTexture, CreateVertexBuffer, CreateVertexDeclaration, CreateVertexShader, CreateVolumeTexture, DrawIndexedPrimitive, DrawIndexedPrimitiveUP, DrawPrimitive, DumpStatsToConsole, EndScene, EvictManagedResources, FlushClipPlaneEquation, FullFlushStates, GetDepthStencilSurface, GetDeviceCaps, GetFVF, GetFrontBufferData, GetRenderTarget, GetRenderTargetData, GetTexture, GetViewport, IDirect3DDevice9, InitStates, LightEnable, LinkShaderPair, Present, PrintObjectStats, QueryShaderPair, ReleaseThreadOwnership, ReleasedCGLMTex, ReleasedIndexBuffer, ReleasedPixelShader, ReleasedQuery, ReleasedSurface, ReleasedTexture, ReleasedVertexBuffer, ReleasedVertexDeclaration, ReleasedVertexShader, Reset, ResetFBOMap, RestoreGLState, SaveGLState, ScrubFBOMap, SetClipPlane, SetDepthStencilSurface, SetFVF, SetGammaRamp, SetIndicesNonInline, SetLight, SetMaterial, SetMaxUsedVertexShaderConstantsHintNonInline, SetPixelShaderConstantB, SetPixelShaderConstantFNonInline, SetPixelShaderConstantI, SetPixelShaderNonInline, SetRenderState, SetRenderTarget, SetSamplerStateNonInline, SetSamplerStatesNonInline, SetScissorRect, SetStreamSourceNonInline, SetTextureNonInline, SetTextureStageState, SetTransform, SetVertexDeclarationNonInline, SetVertexShaderConstantBNonInline, SetVertexShaderConstantFNonInline, SetVertexShaderConstantINonInline, SetVertexShaderNonInline, SetViewport, ShowCursor, StretchRect, TestCooperativeLevel, UpdateBoundFBO, ValidateDevice, ~IDirect3DDevice9
- `IDirect3DBaseTexture9` (6): GetLevelCount, GetLevelDesc, GetType, ~
- `IDirect3DTexture9` (6): GetSurfaceLevel, LockRect, UnlockRect, ~
- `IDirect3DCubeTexture9` (5): GetCubeMapSurface, GetLevelDesc, ~
- `IDirect3DVolumeTexture9` (6): GetLevelDesc, LockBox, UnlockBox, ~
- `IDirect3DSurface9` (6): GetDesc, LockRect, UnlockRect, ~
- `IDirect3DIndexBuffer9` (7): GetDesc, Lock, Unlock, UnlockActualSize, ~
- `IDirect3DVertexBuffer9` (6): Lock, Unlock, UnlockActualSize, ~
- `IDirect3DQuery9` (5): GetData, Issue, ~
- `IDirect3DPixelShader9` (3): ~ のみ
- `IDirect3DVertexShader9` (3): ~ のみ
- `IDirect3DVertexDeclaration9` (3): ~ のみ
- `IDirect3DResource9` (1): SetPriority
- その他 56: vtable/typeinfo/typeinfo-name (`_ZTV*`, `_ZTI*`, `_ZTS*`) と C++ runtime 用 weak object。

## 付録 B: libtogl が GetOpenGLEntryPoints で解決する GL 関数 194 名 (ディスパッチ表 0x398 B、オフセット 0x34–0x38c)

(分類: core等 118 / ARB 31 / EXT 21 / NV 14 / APPLE 9 / GREMEDY 1。別参照の GLX 2 名: `glXGetCurrentDisplay`, `glXQueryExtensionsString` — メイン表には含まれない)

```
glActiveTexture, glAlphaFunc, glAttachObjectARB, glBegin, glBeginQuery, glBeginQueryARB, glBindAttribLocationARB, glBindBufferARB, glBindFramebuffer, glBindFramebufferEXT, glBindMultiTextureEXT, glBindProgramARB, glBindRenderbuffer, glBindRenderbufferEXT, glBindSampler, glBindTexture, glBindVertexArray, glBlendColor, glBlendEquation, glBlendFunc, glBlitFramebuffer, glBlitFramebufferEXT, glBufferDataARB, glBufferParameteriAPPLE, glBufferSubData, glCheckFramebufferStatus, glCheckFramebufferStatusEXT, glClear, glClearColor, glClearDepth, glClearStencil, glClientActiveTexture, glClientWaitSync, glClipPlane, glColor4f, glColor4sv, glColorMask, glColorMaskIndexedEXT, glCompileShaderARB, glCompressedTexImage2D, glCompressedTexImage3D, glCopyBufferSubData, glCreateProgramObjectARB, glCreateShaderObjectARB, glDebugMessageCallbackARB, glDebugMessageControlARB, glDeleteBuffersARB, glDeleteFencesAPPLE, glDeleteFencesNV, glDeleteFramebuffers, glDeleteFramebuffersEXT, glDeleteObjectARB, glDeleteProgramsARB, glDeleteQueries, glDeleteQueriesARB, glDeleteRenderbuffers, glDeleteRenderbuffersEXT, glDeleteSamplers, glDeleteShader, glDeleteSync, glDeleteTextures, glDeleteVertexArrays, glDepthFunc, glDepthMask, glDepthRange, glDetachObjectARB, glDisable, glDisableClientState, glDisableIndexedEXT, glDisableVertexAttribArray, glDrawArrays, glDrawBuffer, glDrawBuffers, glDrawRangeElements, glDrawRangeElementsBaseVertex, glEnable, glEnableClientState, glEnableIndexedEXT, glEnableVertexAttribArray, glEnd, glEndQuery, glEndQueryARB, glFenceSync, glFinish, glFinishFenceAPPLE, glFinishFenceNV, glFlush, glFlushMappedBufferRange, glFlushMappedBufferRangeAPPLE, glFramebufferRenderbuffer, glFramebufferRenderbufferEXT, glFramebufferTexture2D, glFramebufferTexture2DEXT, glFramebufferTexture3D, glFramebufferTexture3DEXT, glFrontFace, glGenBuffersARB, glGenFencesAPPLE, glGenFencesNV, glGenFramebuffers, glGenFramebuffersEXT, glGenProgramsARB, glGenQueries, glGenQueriesARB, glGenRenderbuffers, glGenRenderbuffersEXT, glGenSamplers, glGenTextures, glGenVertexArrays, glGetBooleanIndexedvEXT, glGetBooleanv, glGetCompressedTexImage, glGetDoublev, glGetError, glGetFloatv, glGetInfoLogARB, glGetIntegerv, glGetObjectParameterivARB, glGetProgramivARB, glGetQueryObjectiv, glGetQueryObjectivARB, glGetQueryObjectui64v, glGetQueryObjectuivARB, glGetString, glGetSynciv, glGetTexImage, glGetTexLevelParameteriv, glGetTexParameterPointervAPPLE, glGetTextureHandleNV, glGetTextureSamplerHandleNV, glGetUniformBufferSizeEXT, glGetUniformLocationARB, glGetUniformOffsetEXT, glIsEnabled, glIsTexture, glIsTextureHandleResidentNV, glLinkProgramARB, glMakeTextureHandleNonResidentNV, glMakeTextureHandleResidentNV, glMapBufferARB, glMapBufferRange, glOrtho, glPixelStorei, glPolygonMode, glPolygonOffset, glPopAttrib, glPopClientAttrib, glProgramEnvParameters4fvEXT, glProgramStringARB, glProgramUniformHandleui64NV, glProgramUniformHandleui64vNV, glPushAttrib, glPushClientAttrib, glQueryCounter, glReadBuffer, glRenderbufferStorageMultisample, glRenderbufferStorageMultisampleEXT, glSamplerParameterf, glSamplerParameterfv, glSamplerParameteri, glScissor, glSetFenceAPPLE, glSetFenceNV, glShaderSourceARB, glStencilFunc, glStencilFuncSeparate, glStencilMask, glStencilOp, glStencilOpSeparate, glStringMarkerGREMEDY, glTestFenceAPPLE, glTestFenceNV, glTexCoord2f, glTexCoordPointer, glTexImage2D, glTexImage3D, glTexParameterfv, glTexParameteri, glTexSubImage2D, glTextureRangeAPPLE, glUniform1f, glUniform1i, glUniform1iARB, glUniform4fv, glUniformBufferEXT, glUniformHandleui64NV, glUniformHandleui64vNV, glUnmapBuffer, glUseProgram, glVertex3f, glVertexAttribPointer, glVertexPointer, glViewport, glWaitSync
```

## 付録 C: shaderapidx9.so が直接 import する D3D9 メソッド 79 (nm -D -u より)

- IDirect3D9 (11): CheckDepthStencilMatch, CheckDeviceFormat, CheckDeviceMultiSampleType, CheckDeviceType, CreateDevice, EnumAdapterModes, GetAdapterCount, GetAdapterDisplayMode, GetAdapterIdentifier, GetAdapterModeCount, GetDeviceCaps
- IDirect3DDevice9 (45): AcquireThreadOwnership, BeginScene, Clear, CreateCubeTexture, CreateDepthStencilSurface, CreateIndexBuffer, CreateOffscreenPlainSurface, CreatePixelShader, CreateQuery, CreateRenderTarget, CreateTexture, CreateVertexBuffer, CreateVertexDeclaration, CreateVertexShader, CreateVolumeTexture, DrawIndexedPrimitive, DrawIndexedPrimitiveUP, DrawPrimitive, EndScene, EvictManagedResources, GetDepthStencilSurface, GetDeviceCaps, GetFVF, GetFrontBufferData, GetRenderTarget, GetRenderTargetData, GetTexture, LinkShaderPair, Present, QueryShaderPair, ReleaseThreadOwnership, Reset, SetClipPlane, SetDepthStencilSurface, SetFVF, SetGammaRamp, SetPixelShaderConstantB, SetPixelShaderConstantI, SetRenderState, SetRenderTarget, SetScissorRect, SetViewport, ShowCursor, StretchRect, TestCooperativeLevel
- IDirect3DBaseTexture9 (3): GetLevelCount, GetLevelDesc, GetType
- IDirect3DTexture9 (3): GetSurfaceLevel, LockRect, UnlockRect
- IDirect3DCubeTexture9 (2): GetCubeMapSurface, GetLevelDesc
- IDirect3DVolumeTexture9 (3): GetLevelDesc, LockBox, UnlockBox
- IDirect3DSurface9 (3): GetDesc, LockRect, UnlockRect
- IDirect3DVertexBuffer9 (3): Lock, Unlock, UnlockActualSize
- IDirect3DIndexBuffer9 (3): Lock, Unlock, UnlockActualSize
- IDirect3DQuery9 (2): GetData, Issue
- IDirect3DResource9 (1): SetPriority

(上記以外のホットパス setter: SetStreamSource, SetIndices, SetVertexDeclaration, SetVertexShader, SetPixelShader, SetVertexShaderConstantF, SetPixelShaderConstantF, SetTexture, SetSamplerState, SetSamplerStates は shaderapidx9 内に inline 展開され、GL ディスパッチ表を直接呼ぶ。shaderapivk.so では同コードが COM vtable 経由になる。)
