/** Standard Direct3D 9 COM vtable layouts (d3d9.h, i386). */

function m(names: string): ReadonlyArray<string> {
  return names.trim().split(/\s+/)
}

const IU = m("QueryInterface AddRef Release")
const RES = [
  ...IU,
  ...m(
    "GetDevice SetPrivateData GetPrivateData FreePrivateData " +
      "SetPriority GetPriority PreLoad GetType"
  ),
]
const BTEX = [
  ...RES,
  ...m(
    "SetLOD GetLOD GetLevelCount SetAutoGenFilterType " +
      "GetAutoGenFilterType GenerateMipSubLevels"
  ),
]
const BUF = [...RES, ...m("Lock Unlock GetDesc UnlockActualSize")]
const SH = [...IU, "GetDevice", "GetFunction"]

export const IDIRECT3D9_METHODS = [
  ...IU,
  ...m(
    "RegisterSoftwareDevice GetAdapterCount GetAdapterIdentifier " +
      "GetAdapterModeCount EnumAdapterModes GetAdapterDisplayMode " +
      "CheckDeviceType CheckDeviceFormat CheckDeviceMultiSampleType " +
      "CheckDepthStencilMatch CheckDeviceFormatConversion " +
      "GetDeviceCaps GetAdapterMonitor CreateDevice"
  ),
]

export const IDIRECT3DDEVICE9_METHODS = [
  ...IU,
  ...m(
    "TestCooperativeLevel GetAvailableTextureMem EvictManagedResources " +
      "GetDirect3D GetDeviceCaps GetDisplayMode GetCreationParameters " +
      "SetCursorProperties SetCursorPosition ShowCursor " +
      "CreateAdditionalSwapChain GetSwapChain GetNumberOfSwapChains " +
      "Reset Present GetBackBuffer GetRasterStatus SetDialogBoxMode " +
      "SetGammaRamp GetGammaRamp CreateTexture CreateVolumeTexture " +
      "CreateCubeTexture CreateVertexBuffer CreateIndexBuffer " +
      "CreateRenderTarget CreateDepthStencilSurface UpdateSurface " +
      "UpdateTexture GetRenderTargetData GetFrontBufferData StretchRect " +
      "CreateOffscreenPlainSurface SetRenderTarget GetRenderTarget " +
      "SetDepthStencilSurface GetDepthStencilSurface BeginScene EndScene " +
      "Clear SetTransform GetTransform MultiplyTransform SetViewport " +
      "GetViewport SetMaterial GetMaterial SetLight GetLight LightEnable " +
      "GetLightEnable SetClipPlane GetClipPlane SetRenderState " +
      "GetRenderState CreateStateBlock BeginStateBlock EndStateBlock " +
      "SetClipStatus GetClipStatus GetTexture SetTexture " +
      "GetTextureStageState SetTextureStageState GetSamplerState " +
      "SetSamplerState ValidateDevice SetPaletteEntries GetPaletteEntries " +
      "SetCurrentTexturePalette GetCurrentTexturePalette SetScissorRect " +
      "GetScissorRect SetSoftwareVertexProcessing " +
      "GetSoftwareVertexProcessing SetNPatchMode GetNPatchMode " +
      "DrawPrimitive DrawIndexedPrimitive DrawPrimitiveUP " +
      "DrawIndexedPrimitiveUP ProcessVertices CreateVertexDeclaration " +
      "SetVertexDeclaration GetVertexDeclaration SetFVF GetFVF " +
      "CreateVertexShader SetVertexShader GetVertexShader " +
      "SetVertexShaderConstantF GetVertexShaderConstantF " +
      "SetVertexShaderConstantB GetVertexShaderConstantB " +
      "SetVertexShaderConstantI GetVertexShaderConstantI " +
      "CreatePixelShader SetPixelShader GetPixelShader " +
      "SetPixelShaderConstantF GetPixelShaderConstantF " +
      "SetPixelShaderConstantB GetPixelShaderConstantB " +
      "SetPixelShaderConstantI GetPixelShaderConstantI DrawRectPatch " +
      "DrawTriPatch SetStreamSource GetStreamSource SetStreamSourceFreq " +
      "GetStreamSourceFreq SetIndices GetIndices CreateQuery " +
      "SetConvolutionMonoKernel GetConvolutionMonoKernel"
  ),
]

export const D3D9_INTERFACE_METHODS = {
  IDirect3D9: IDIRECT3D9_METHODS,
  IDirect3DDevice9: IDIRECT3DDEVICE9_METHODS,
  IDirect3DSwapChain9: [
    ...IU,
    ...m(
      "Present GetFrontBufferData GetBackBuffer GetRasterStatus " +
        "GetDisplayMode GetDevice GetPresentParameters"
    ),
  ],
  IDirect3DResource9: RES,
  IDirect3DBaseTexture9: BTEX,
  IDirect3DTexture9: [
    ...BTEX,
    ...m("GetLevelDesc GetSurfaceLevel LockRect UnlockRect AddDirtyRect"),
  ],
  IDirect3DCubeTexture9: [
    ...BTEX,
    ...m("GetLevelDesc GetCubeMapSurface LockRect UnlockRect AddDirtyRect"),
  ],
  IDirect3DVolumeTexture9: [
    ...BTEX,
    ...m("GetLevelDesc LockBox UnlockBox AddDirtyRect"),
  ],
  IDirect3DSurface9: [
    ...RES,
    ...m("GetContainer GetDesc LockRect UnlockRect GetDC ReleaseDC"),
  ],
  IDirect3DVertexBuffer9: BUF,
  IDirect3DIndexBuffer9: BUF,
  IDirect3DVertexShader9: SH,
  IDirect3DPixelShader9: SH,
  IDirect3DVertexDeclaration9: [...IU, "GetDevice", "GetDeclaration"],
  IDirect3DQuery9: [...IU, ...m("GetDevice GetType GetDataSize Issue GetData")],
  IDirect3DStateBlock9: [...IU, "GetDevice", "Capture", "Apply"],
} as const

export type D3D9InterfaceName = keyof typeof D3D9_INTERFACE_METHODS

function isIface(name: string): name is D3D9InterfaceName {
  return Object.hasOwn(D3D9_INTERFACE_METHODS, name)
}

export const D3D9_INTERFACE_NAMES: Array<D3D9InterfaceName> = Object.keys(
  D3D9_INTERFACE_METHODS
).filter(isIface)

export function methodCountOf(name: D3D9InterfaceName): number {
  return D3D9_INTERFACE_METHODS[name].length
}

export function methodNameOf(
  name: D3D9InterfaceName,
  slot: number
): string | undefined {
  return D3D9_INTERFACE_METHODS[name][slot]
}

export function slotOf(name: D3D9InterfaceName, method: string): number {
  return D3D9_INTERFACE_METHODS[name].indexOf(method)
}
