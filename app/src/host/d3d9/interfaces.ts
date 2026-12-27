/**
 * Standard Direct3D 9 COM vtable layouts (d3d9.h, i386).
 *
 * Slot order is the interface declaration order: IUnknown (0..2) followed by
 * the interface methods. shaderapivk.so calls these slots via
 * `call DWORD PTR [reg + slot*4]` where `this` is passed first on the stack
 * (Linux/GCC i386 cdecl ABI). The same tables are used by the host object
 * manager to materialize wasm-side [vtablePtr, ...] objects.
 */

export const IDIRECT3D9_METHODS = [
  "QueryInterface",
  "AddRef",
  "Release",
  "RegisterSoftwareDevice",
  "GetAdapterCount",
  "GetAdapterIdentifier",
  "GetAdapterModeCount",
  "EnumAdapterModes",
  "GetAdapterDisplayMode",
  "CheckDeviceType",
  "CheckDeviceFormat",
  "CheckDeviceMultiSampleType",
  "CheckDepthStencilMatch",
  "CheckDeviceFormatConversion",
  "GetDeviceCaps",
  "CreateDevice",
] as const

export const IDIRECT3DDEVICE9_METHODS = [
  // IUnknown 0..2
  "QueryInterface",
  "AddRef",
  "Release",
  // IDirect3DDevice9 3..
  "TestCooperativeLevel",
  "GetAvailableTextureMem",
  "EvictManagedResources",
  "GetDirect3D",
  "GetDeviceCaps",
  "GetDisplayMode",
  "GetCreationParameters",
  "SetCursorProperties",
  "SetCursorPosition",
  "ShowCursor",
  "CreateAdditionalSwapChain",
  "GetSwapChain",
  "GetNumberOfSwapChains",
  "Reset",
  "Present",
  "GetBackBuffer",
  "GetRasterStatus",
  "SetDialogBoxMode",
  "SetGammaRamp",
  "GetGammaRamp",
  "CreateTexture",
  "CreateVolumeTexture",
  "CreateCubeTexture",
  "CreateVertexBuffer",
  "CreateIndexBuffer",
  "CreateRenderTarget",
  "CreateDepthStencilSurface",
  "UpdateSurface",
  "UpdateTexture",
  "GetRenderTargetData",
  "GetFrontBufferData",
  "StretchRect",
  "CreateOffscreenPlainSurface",
  "SetRenderTarget",
  "GetRenderTarget",
  "SetDepthStencilSurface",
  "GetDepthStencilSurface",
  "BeginScene",
  "EndScene",
  "Clear",
  "SetTransform",
  "GetTransform",
  "MultiplyTransform",
  "SetViewport",
  "GetViewport",
  "SetMaterial",
  "GetMaterial",
  "SetLight",
  "GetLight",
  "LightEnable",
  "GetLightEnable",
  "SetClipPlane",
  "GetClipPlane",
  "SetRenderState",
  "GetRenderState",
  "CreateStateBlock",
  "BeginStateBlock",
  "EndStateBlock",
  "SetClipStatus",
  "GetClipStatus",
  "GetTexture",
  "SetTexture",
  "GetTextureStageState",
  "SetTextureStageState",
  "GetSamplerState",
  "SetSamplerState",
  "ValidateDevice",
  "SetPaletteEntries",
  "GetPaletteEntries",
  "SetCurrentTexturePalette",
  "GetCurrentTexturePalette",
  "SetScissorRect",
  "GetScissorRect",
  "SetSoftwareVertexProcessing",
  "GetSoftwareVertexProcessing",
  "SetNPatchMode",
  "GetNPatchMode",
  "DrawPrimitive",
  "DrawIndexedPrimitive",
  "DrawPrimitiveUP",
  "DrawIndexedPrimitiveUP",
  "ProcessVertices",
  "CreateVertexDeclaration",
  "SetVertexDeclaration",
  "GetVertexDeclaration",
  "SetFVF",
  "GetFVF",
  "CreateVertexShader",
  "SetVertexShader",
  "GetVertexShader",
  "SetVertexShaderConstantF",
  "GetVertexShaderConstantF",
  "SetVertexShaderConstantB",
  "GetVertexShaderConstantB",
  "SetVertexShaderConstantI",
  "GetVertexShaderConstantI",
  "CreatePixelShader",
  "SetPixelShader",
  "GetPixelShader",
  "SetPixelShaderConstantF",
  "GetPixelShaderConstantF",
  "SetPixelShaderConstantB",
  "GetPixelShaderConstantB",
  "SetPixelShaderConstantI",
  "GetPixelShaderConstantI",
  "DrawRectPatch",
  "DrawTriPatch",
  "SetStreamSource",
  "GetStreamSource",
  "SetStreamSourceFreq",
  "GetStreamSourceFreq",
  "SetIndices",
  "GetIndices",
  "CreateQuery",
] as const

export const IDIRECT3DSWAPCHAIN9_METHODS = [
  "QueryInterface",
  "AddRef",
  "Release",
  "Present",
  "GetFrontBufferData",
  "GetBackBuffer",
  "GetRasterStatus",
  "GetDisplayMode",
  "GetDevice",
  "GetPresentParameters",
] as const

export const IDIRECT3DRESOURCE9_METHODS = [
  "QueryInterface",
  "AddRef",
  "Release",
  "GetDevice",
  "SetPrivateData",
  "GetPrivateData",
  "FreePrivateData",
  "SetPriority",
  "GetPriority",
  "PreLoad",
  "GetType",
] as const

export const IDIRECT3DBASETEXTURE9_METHODS = [
  ...IDIRECT3DRESOURCE9_METHODS,
  "SetLOD",
  "GetLOD",
  "GetLevelCount",
  "SetAutoGenFilterType",
  "GetAutoGenFilterType",
  "GenerateMipSubLevels",
] as const

export const IDIRECT3DTEXTURE9_METHODS = [
  ...IDIRECT3DBASETEXTURE9_METHODS,
  "GetLevelDesc",
  "GetSurfaceLevel",
  "LockRect",
  "UnlockRect",
  "AddDirtyRect",
] as const

export const IDIRECT3DCUBETEXTURE9_METHODS = [
  ...IDIRECT3DBASETEXTURE9_METHODS,
  "GetLevelDesc",
  "GetCubeMapSurface",
  "LockRect",
  "UnlockRect",
  "AddDirtyRect",
] as const

export const IDIRECT3DVOLUMETEXTURE9_METHODS = [
  ...IDIRECT3DBASETEXTURE9_METHODS,
  "GetLevelDesc",
  "LockBox",
  "UnlockBox",
  "AddDirtyRect",
] as const

export const IDIRECT3DSURFACE9_METHODS = [
  ...IDIRECT3DRESOURCE9_METHODS,
  "GetContainer",
  "GetDesc",
  "LockRect",
  "UnlockRect",
  "GetDC",
  "ReleaseDC",
] as const

export const IDIRECT3DVERTEXBUFFER9_METHODS = [
  ...IDIRECT3DRESOURCE9_METHODS,
  "Lock",
  "Unlock",
  "GetDesc",
  // ToGL extension; standard DXVK builds ignore the extra slot.
  "UnlockActualSize",
] as const

export const IDIRECT3DINDEXBUFFER9_METHODS = [
  ...IDIRECT3DRESOURCE9_METHODS,
  "Lock",
  "Unlock",
  "GetDesc",
  "UnlockActualSize",
] as const

export const IDIRECT3DVERTEXSHADER9_METHODS = [
  "QueryInterface",
  "AddRef",
  "Release",
  "GetDevice",
  "GetFunction",
] as const

export const IDIRECT3DPIXELSHADER9_METHODS = [
  "QueryInterface",
  "AddRef",
  "Release",
  "GetDevice",
  "GetFunction",
] as const

export const IDIRECT3DVERTEXDECLARATION9_METHODS = [
  "QueryInterface",
  "AddRef",
  "Release",
  "GetDevice",
  "GetDeclaration",
] as const

export const IDIRECT3DQUERY9_METHODS = [
  "QueryInterface",
  "AddRef",
  "Release",
  "GetDevice",
  "GetType",
  "GetDataSize",
  "Issue",
  "GetData",
] as const

export const IDIRECT3DSTATEBLOCK9_METHODS = [
  "QueryInterface",
  "AddRef",
  "Release",
  "GetDevice",
  "Capture",
  "Apply",
] as const

export const D3D9_INTERFACE_METHODS = {
  IDirect3D9: IDIRECT3D9_METHODS,
  IDirect3DDevice9: IDIRECT3DDEVICE9_METHODS,
  IDirect3DSwapChain9: IDIRECT3DSWAPCHAIN9_METHODS,
  IDirect3DResource9: IDIRECT3DRESOURCE9_METHODS,
  IDirect3DBaseTexture9: IDIRECT3DBASETEXTURE9_METHODS,
  IDirect3DTexture9: IDIRECT3DTEXTURE9_METHODS,
  IDirect3DCubeTexture9: IDIRECT3DCUBETEXTURE9_METHODS,
  IDirect3DVolumeTexture9: IDIRECT3DVOLUMETEXTURE9_METHODS,
  IDirect3DSurface9: IDIRECT3DSURFACE9_METHODS,
  IDirect3DVertexBuffer9: IDIRECT3DVERTEXBUFFER9_METHODS,
  IDirect3DIndexBuffer9: IDIRECT3DINDEXBUFFER9_METHODS,
  IDirect3DVertexShader9: IDIRECT3DVERTEXSHADER9_METHODS,
  IDirect3DPixelShader9: IDIRECT3DPIXELSHADER9_METHODS,
  IDirect3DVertexDeclaration9: IDIRECT3DVERTEXDECLARATION9_METHODS,
  IDirect3DQuery9: IDIRECT3DQUERY9_METHODS,
  IDirect3DStateBlock9: IDIRECT3DSTATEBLOCK9_METHODS,
} as const

export type D3D9InterfaceName = keyof typeof D3D9_INTERFACE_METHODS

function isD3D9InterfaceName(name: string): name is D3D9InterfaceName {
  return Object.hasOwn(D3D9_INTERFACE_METHODS, name)
}

export const D3D9_INTERFACE_NAMES: Array<D3D9InterfaceName> =
  Object.keys(D3D9_INTERFACE_METHODS).filter(isD3D9InterfaceName)

export function methodCountOf(interfaceName: D3D9InterfaceName): number {
  return D3D9_INTERFACE_METHODS[interfaceName].length
}

export function methodNameOf(interfaceName: D3D9InterfaceName, slot: number): string | undefined {
  const methods: ReadonlyArray<string> = D3D9_INTERFACE_METHODS[interfaceName]
  return methods[slot]
}

export function slotOf(interfaceName: D3D9InterfaceName, methodName: string): number {
  const methods: ReadonlyArray<string> = D3D9_INTERFACE_METHODS[interfaceName]
  return methods.indexOf(methodName)
}

/** Key slots pinned by tests and the design doc. */
export const D3D9_SLOTS = {
  IDirect3D9: {
    RegisterSoftwareDevice: 3,
    GetAdapterCount: 4,
    GetAdapterIdentifier: 5,
    GetAdapterModeCount: 6,
    EnumAdapterModes: 7,
    GetAdapterDisplayMode: 8,
    CheckDeviceType: 9,
    CheckDeviceFormat: 10,
    CheckDeviceMultiSampleType: 11,
    CheckDepthStencilMatch: 12,
    CheckDeviceFormatConversion: 13,
    GetDeviceCaps: 14,
    CreateDevice: 15,
  },
  IDirect3DDevice9: {
    TestCooperativeLevel: 3,
    GetDirect3D: 6,
    GetDeviceCaps: 7,
    GetCreationParameters: 9,
    Reset: 16,
    Present: 17,
    GetBackBuffer: 18,
    CreateTexture: 23,
    CreateVolumeTexture: 24,
    CreateCubeTexture: 25,
    CreateVertexBuffer: 26,
    CreateIndexBuffer: 27,
    CreateRenderTarget: 28,
    CreateDepthStencilSurface: 29,
    CreateOffscreenPlainSurface: 35,
    SetRenderTarget: 36,
    SetDepthStencilSurface: 38,
    BeginScene: 40,
    EndScene: 41,
    Clear: 42,
    SetViewport: 46,
    SetRenderState: 56,
    GetTexture: 63,
    SetTexture: 64,
    SetSamplerState: 68,
    SetScissorRect: 74,
    DrawPrimitive: 80,
    DrawIndexedPrimitive: 81,
    CreateVertexDeclaration: 85,
    SetVertexDeclaration: 86,
    SetFVF: 88,
    CreateVertexShader: 90,
    SetVertexShader: 91,
    SetVertexShaderConstantF: 93,
    CreatePixelShader: 99,
    SetPixelShader: 100,
    SetPixelShaderConstantF: 102,
    SetStreamSource: 110,
    SetIndices: 114,
    CreateQuery: 116,
  },
  IDirect3DTexture9: {
    GetType: 10,
    SetLOD: 11,
    GetLOD: 12,
    GetLevelCount: 13,
    GetLevelDesc: 17,
    GetSurfaceLevel: 18,
    LockRect: 19,
    UnlockRect: 20,
    AddDirtyRect: 21,
  },
  IDirect3DSurface9: {
    GetDevice: 3,
    GetType: 10,
    GetContainer: 11,
    GetDesc: 12,
    LockRect: 13,
    UnlockRect: 14,
  },
  IDirect3DVertexBuffer9: {
    GetDevice: 3,
    GetType: 10,
    Lock: 11,
    Unlock: 12,
    GetDesc: 13,
  },
  IDirect3DIndexBuffer9: {
    Lock: 11,
    Unlock: 12,
    GetDesc: 13,
  },
  IDirect3DVertexShader9: { GetDevice: 3, GetFunction: 4 },
  IDirect3DPixelShader9: { GetDevice: 3, GetFunction: 4 },
  IDirect3DVertexDeclaration9: { GetDevice: 3, GetDeclaration: 4 },
  IDirect3DQuery9: { GetDevice: 3, GetType: 4, GetDataSize: 5, Issue: 6, GetData: 7 },
} as const
