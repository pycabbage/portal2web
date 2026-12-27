import {
  D3D9_MAX_RENDER_TARGETS,
  D3D9_MAX_STREAMS,
  D3D9_MAX_TEXTURE_STAGES,
  D3D9_MAX_VERTEX_SHADER_CONST,
  D3DPS_VERSION,
  D3DDEVTYPE_HAL,
  D3DVS_VERSION,
} from "./constants.ts"
import type { WasmMemory } from "../sdl/memory.ts"
import { formatName } from "./formats.ts"

export const D3DPRESENT_PARAMETERS_BYTES = 56
export const D3DDEVICE_CREATION_PARAMETERS_BYTES = 16
export const D3DCAPS9_BYTES = 300
export const D3DADAPTER_IDENTIFIER9_BYTES = 1580
export const D3DDISPLAYMODE_BYTES = 16
export const D3DVIEWPORT9_BYTES = 24
export const D3DLIGHT9_BYTES = 104
export const D3DMATERIAL9_BYTES = 68
export const D3DVERTEXELEMENT9_BYTES = 8
export const D3DSURFACE_DESC_BYTES = 32
export const D3DVERTEXBUFFER_DESC_BYTES = 24
export const D3DINDEXBUFFER_DESC_BYTES = 20
export const D3DLOCKED_RECT_BYTES = 8
export const D3DLOCKED_BOX_BYTES = 12
export const D3DBOX_BYTES = 24
export const D3DMATRIX_BYTES = 64
export const D3DRECT_BYTES = 16
export const D3DGAMMARAMP_BYTES = 1536
export const D3DRASTER_STATUS_BYTES = 8
export const D3DCLIPSTATUS9_BYTES = 8

export interface D3DPresentParameters {
  readonly backBufferWidth: number
  readonly backBufferHeight: number
  readonly backBufferFormat: number
  readonly backBufferCount: number
  readonly multiSampleType: number
  readonly multiSampleQuality: number
  readonly swapEffect: number
  readonly hDeviceWindow: number
  readonly windowed: number
  readonly enableAutoDepthStencil: number
  readonly autoDepthStencilFormat: number
  readonly flags: number
  readonly fullScreenRefreshRateInHz: number
  readonly presentationInterval: number
}

export const DEFAULT_PRESENT_PARAMETERS: D3DPresentParameters = {
  backBufferWidth: 640,
  backBufferHeight: 480,
  backBufferFormat: 21, // D3DFMT_A8R8G8B8
  backBufferCount: 1,
  multiSampleType: 0,
  multiSampleQuality: 0,
  swapEffect: 1,
  hDeviceWindow: 0,
  windowed: 1,
  enableAutoDepthStencil: 0,
  autoDepthStencilFormat: 0,
  flags: 0,
  fullScreenRefreshRateInHz: 0,
  presentationInterval: 0,
}

function bytesOf(size: number): { bytes: Uint8Array; view: DataView } {
  const bytes = new Uint8Array(size)
  return { bytes, view: new DataView(bytes.buffer) }
}

function writeStruct(memory: WasmMemory, ptr: number, bytes: Uint8Array): number {
  if (ptr !== 0) {
    memory.writeBytes(ptr, bytes)
  }
  return ptr
}

function readStruct(memory: WasmMemory, ptr: number, size: number): DataView {
  const bytes = ptr === 0 ? new Uint8Array(size) : memory.readBytes(ptr, size)
  return new DataView(bytes.buffer)
}

export function readPresentParameters(memory: WasmMemory, ptr: number): D3DPresentParameters {
  const view = readStruct(memory, ptr, D3DPRESENT_PARAMETERS_BYTES)
  return {
    backBufferWidth: view.getUint32(0x00, true),
    backBufferHeight: view.getUint32(0x04, true),
    backBufferFormat: view.getUint32(0x08, true),
    backBufferCount: view.getUint32(0x0c, true),
    multiSampleType: view.getUint32(0x10, true),
    multiSampleQuality: view.getUint32(0x14, true),
    swapEffect: view.getUint32(0x18, true),
    hDeviceWindow: view.getUint32(0x1c, true),
    windowed: view.getUint32(0x20, true),
    enableAutoDepthStencil: view.getUint32(0x24, true),
    autoDepthStencilFormat: view.getUint32(0x28, true),
    flags: view.getUint32(0x2c, true),
    fullScreenRefreshRateInHz: view.getUint32(0x30, true),
    presentationInterval: view.getUint32(0x34, true),
  }
}

export function writePresentParameters(
  memory: WasmMemory,
  ptr: number,
  params: D3DPresentParameters
): void {
  const { bytes, view } = bytesOf(D3DPRESENT_PARAMETERS_BYTES)
  view.setUint32(0x00, params.backBufferWidth >>> 0, true)
  view.setUint32(0x04, params.backBufferHeight >>> 0, true)
  view.setUint32(0x08, params.backBufferFormat >>> 0, true)
  view.setUint32(0x0c, params.backBufferCount >>> 0, true)
  view.setUint32(0x10, params.multiSampleType >>> 0, true)
  view.setUint32(0x14, params.multiSampleQuality >>> 0, true)
  view.setUint32(0x18, params.swapEffect >>> 0, true)
  view.setUint32(0x1c, params.hDeviceWindow >>> 0, true)
  view.setUint32(0x20, params.windowed >>> 0, true)
  view.setUint32(0x24, params.enableAutoDepthStencil >>> 0, true)
  view.setUint32(0x28, params.autoDepthStencilFormat >>> 0, true)
  view.setUint32(0x2c, params.flags >>> 0, true)
  view.setUint32(0x30, params.fullScreenRefreshRateInHz >>> 0, true)
  view.setUint32(0x34, params.presentationInterval >>> 0, true)
  writeStruct(memory, ptr, bytes)
}

export interface D3DDeviceCreationParameters {
  readonly adapterOrdinal: number
  readonly deviceType: number
  readonly hFocusWindow: number
  readonly behaviorFlags: number
}

export function writeCreationParameters(
  memory: WasmMemory,
  ptr: number,
  params: D3DDeviceCreationParameters
): void {
  const { bytes, view } = bytesOf(D3DDEVICE_CREATION_PARAMETERS_BYTES)
  view.setUint32(0x00, params.adapterOrdinal >>> 0, true)
  view.setUint32(0x04, params.deviceType >>> 0, true)
  view.setUint32(0x08, params.hFocusWindow >>> 0, true)
  view.setUint32(0x0c, params.behaviorFlags >>> 0, true)
  writeStruct(memory, ptr, bytes)
}

export interface D3DCaps9 {
  readonly deviceType: number
  readonly adapterOrdinal: number
  readonly maxTextureWidth: number
  readonly maxTextureHeight: number
  readonly maxVertexIndex: number
  readonly maxPrimitiveCount: number
  readonly maxStreams: number
  readonly maxStreamStride: number
  readonly vertexShaderVersion: number
  readonly maxVertexShaderConst: number
  readonly pixelShaderVersion: number
  readonly numSimultaneousRTs: number
  readonly maxSimultaneousTextures: number
  readonly maxAnisotropy: number
  readonly declarationTypes: number
  readonly caps: number
  readonly caps2: number
  readonly caps3: number
  readonly presentationIntervals: number
  readonly devCaps: number
  readonly primitiveMiscCaps: number
  readonly rasterCaps: number
  readonly zCmpCaps: number
  readonly srcBlendCaps: number
  readonly destBlendCaps: number
  readonly alphaCmpCaps: number
  readonly shadeCaps: number
  readonly textureCaps: number
  readonly textureFilterCaps: number
  readonly cubeTextureFilterCaps: number
  readonly volumeTextureFilterCaps: number
  readonly textureAddressCaps: number
  readonly volumeTextureAddressCaps: number
  readonly lineCaps: number
  readonly maxVolumeExtent: number
  readonly maxTextureRepeat: number
  readonly maxTextureAspectRatio: number
  readonly maxVertexW: number
  readonly guardBandLeft: number
  readonly guardBandTop: number
  readonly guardBandRight: number
  readonly guardBandBottom: number
  readonly extentsAdjust: number
  readonly stencilCaps: number
  readonly fvfCaps: number
  readonly textureOpCaps: number
  readonly maxTextureBlendStages: number
  readonly vertexProcessingCaps: number
  readonly maxActiveLights: number
  readonly maxUserClipPlanes: number
  readonly maxVertexBlendMatrices: number
  readonly maxVertexBlendMatrixIndex: number
  readonly maxPointSize: number
  readonly pixelShader1xMaxValue: number
  readonly devCaps2: number
  readonly maxNpatchTessellationLevel: number
  readonly masterAdapterOrdinal: number
  readonly adapterOrdinalInGroup: number
  readonly numberOfAdaptersInGroup: number
  readonly numSimultaneousRTs2: number
  readonly stretchRectFilterCaps: number
  readonly vs20Caps: number
  readonly vs20DynamicFlowControlDepth: number
  readonly vs20NumTemps: number
  readonly vs20StaticFlowControlDepth: number
  readonly ps20Caps: number
  readonly ps20DynamicFlowControlDepth: number
  readonly ps20NumTemps: number
  readonly ps20StaticFlowControlDepth: number
  readonly ps20NumInstructionSlots: number
  readonly vertexTextureFilterCaps: number
  readonly maxVertexShader30InstructionSlots: number
  readonly maxPixelShader30InstructionSlots: number
  readonly miscCaps: number
}

/**
 * Caps advertised to shaderapivk: SM3.0 VS/PS, 8 vertex streams (WebGPU
 * default maxVertexBuffers), 16 texture stages/samplers, 4 MRTs.
 */
export const DEFAULT_D3D9_CAPS: D3DCaps9 = {
  deviceType: D3DDEVTYPE_HAL,
  adapterOrdinal: 0,
  // D3DCAPS_READ_SCANLINE | D3DCAPS_OVERLAY ... keep minimal CPU/GPU caps.
  caps: 0,
  caps2: 0,
  caps3: 0,
  presentationIntervals: 0x00_00_00_01 | 0x00_00_00_04 | 0x80_00_00_00,
  devCaps: 0x00_00_00_01, // D3DDEVCAPS_EXECUTESYSTEMMEMORY (base)
  primitiveMiscCaps: 0x00_00_00_01 | 0x00_00_00_02 | 0x00_00_00_40, // cull/blend/fog basic
  rasterCaps: 0x00_00_00_01 | 0x00_00_01_00 | 0x00_00_80_00, // dither, ztest, zbuffer
  zCmpCaps: 0xff,
  srcBlendCaps: 0x0f_ff,
  destBlendCaps: 0x0f_ff,
  alphaCmpCaps: 0xff,
  shadeCaps: 0x00_00_00_01 | 0x00_00_00_02 | 0x00_00_00_04, // flat/gouraud/phong
  textureCaps: 0x00_00_00_05 | 0x00_00_00_10 | 0x00_00_00_40, // perspective/filter/bumpenvmap
  textureFilterCaps: 0x00_00_00_03 | 0x00_00_01_00 | 0x00_00_04_00 | 0x00_00_10_00, // point/linear/aniso
  cubeTextureFilterCaps: 0x00_00_00_03,
  volumeTextureFilterCaps: 0x00_00_00_03,
  textureAddressCaps: 0x00_00_00_1f, // wrap/mirror/clamp/border/mirroronce
  volumeTextureAddressCaps: 0x00_00_00_0f,
  lineCaps: 0x1,
  maxTextureWidth: 8192,
  maxTextureHeight: 8192,
  maxVolumeExtent: 2048,
  maxTextureRepeat: 8192,
  maxTextureAspectRatio: 8192,
  maxAnisotropy: 16,
  maxVertexW: 1e9,
  guardBandLeft: 0,
  guardBandTop: 0,
  guardBandRight: 0,
  guardBandBottom: 0,
  extentsAdjust: 0,
  stencilCaps: 0xff,
  fvfCaps: 0,
  textureOpCaps: 0x00_00_00_01 | 0x00_00_00_02 | 0x00_00_00_04 | 0x00_00_00_08,
  maxTextureBlendStages: D3D9_MAX_TEXTURE_STAGES,
  maxSimultaneousTextures: D3D9_MAX_TEXTURE_STAGES,
  vertexProcessingCaps: 0x00_00_00_01 | 0x00_00_00_02 | 0x00_00_00_04 | 0x00_00_00_10,
  maxActiveLights: 8,
  maxUserClipPlanes: 8,
  maxVertexBlendMatrices: 4,
  maxVertexBlendMatrixIndex: 255,
  maxPointSize: 64,
  maxPrimitiveCount: 0x00_ff_ff_ff,
  maxVertexIndex: 0x00_ff_ff_ff,
  maxStreams: D3D9_MAX_STREAMS,
  maxStreamStride: 255,
  vertexShaderVersion: D3DVS_VERSION(3, 0),
  maxVertexShaderConst: D3D9_MAX_VERTEX_SHADER_CONST,
  pixelShaderVersion: D3DPS_VERSION(3, 0),
  pixelShader1xMaxValue: 1,
  devCaps2: 0,
  maxNpatchTessellationLevel: 1,
  masterAdapterOrdinal: 0,
  adapterOrdinalInGroup: 0,
  numberOfAdaptersInGroup: 1,
  numSimultaneousRTs2: D3D9_MAX_RENDER_TARGETS,
  stretchRectFilterCaps: 0x00_00_00_03,
  vs20Caps: 0x00_00_00_01, // D3DVS20CAPS_PREDICATION
  vs20DynamicFlowControlDepth: 24,
  vs20NumTemps: 32,
  vs20StaticFlowControlDepth: 4,
  ps20Caps: 0x00_00_00_01, // D3DPS20CAPS_PREDICATION
  ps20DynamicFlowControlDepth: 24,
  ps20NumTemps: 32,
  ps20StaticFlowControlDepth: 4,
  ps20NumInstructionSlots: 512,
  vertexTextureFilterCaps: 0x00_00_00_03,
  maxVertexShader30InstructionSlots: 512,
  maxPixelShader30InstructionSlots: 512,
  miscCaps: 0,
  numSimultaneousRTs: D3D9_MAX_RENDER_TARGETS,
  declarationTypes: 0,
}

/** D3DCAPS9 i386 offsets (size 300, 4-byte fields only). */
export const D3DCAPS9_OFFSETS = {
  deviceType: 0x0_00,
  adapterOrdinal: 0x0_04,
  caps: 0x0_08,
  caps2: 0x0_0c,
  caps3: 0x0_10,
  presentationIntervals: 0x0_14,
  cursorCaps: 0x0_18,
  devCaps: 0x0_1c,
  primitiveMiscCaps: 0x0_20,
  rasterCaps: 0x0_24,
  zCmpCaps: 0x0_28,
  srcBlendCaps: 0x0_2c,
  destBlendCaps: 0x0_30,
  alphaCmpCaps: 0x0_34,
  shadeCaps: 0x0_38,
  textureCaps: 0x0_3c,
  textureFilterCaps: 0x0_40,
  cubeTextureFilterCaps: 0x0_44,
  volumeTextureFilterCaps: 0x0_48,
  textureAddressCaps: 0x0_4c,
  volumeTextureAddressCaps: 0x0_50,
  lineCaps: 0x0_54,
  maxTextureWidth: 0x0_58,
  maxTextureHeight: 0x0_5c,
  maxVolumeExtent: 0x0_60,
  maxTextureRepeat: 0x0_64,
  maxTextureAspectRatio: 0x0_68,
  maxAnisotropy: 0x0_6c,
  maxVertexW: 0x0_70,
  guardBandLeft: 0x0_74,
  guardBandTop: 0x0_78,
  guardBandRight: 0x0_7c,
  guardBandBottom: 0x0_80,
  extentsAdjust: 0x0_84,
  stencilCaps: 0x0_88,
  fvfCaps: 0x0_8c,
  textureOpCaps: 0x0_90,
  maxTextureBlendStages: 0x0_94,
  maxSimultaneousTextures: 0x0_98,
  vertexProcessingCaps: 0x0_9c,
  maxActiveLights: 0x0_a0,
  maxUserClipPlanes: 0x0_a4,
  maxVertexBlendMatrices: 0x0_a8,
  maxVertexBlendMatrixIndex: 0x0_ac,
  maxPointSize: 0x0_b0,
  maxPrimitiveCount: 0x0_b4,
  maxVertexIndex: 0x0_b8,
  maxStreams: 0x0_bc,
  maxStreamStride: 0x0_c0,
  vertexShaderVersion: 0x0_c4,
  maxVertexShaderConst: 0x0_c8,
  pixelShaderVersion: 0x0_cc,
  pixelShader1xMaxValue: 0x0_d0,
  devCaps2: 0x0_d4,
  maxNpatchTessellationLevel: 0x0_d8,
  reserved5: 0x0_dc,
  masterAdapterOrdinal: 0x0_e0,
  adapterOrdinalInGroup: 0x0_e4,
  numberOfAdaptersInGroup: 0x0_e8,
  declTypes: 0x0_ec,
  numSimultaneousRTs: 0x0_f0,
  stretchRectFilterCaps: 0x0_f4,
  vs20Caps: 0x0_f8,
  vs20DynamicFlowControlDepth: 0x0_fc,
  vs20NumTemps: 0x1_00,
  vs20StaticFlowControlDepth: 0x1_04,
  ps20Caps: 0x1_08,
  ps20DynamicFlowControlDepth: 0x1_0c,
  ps20NumTemps: 0x1_10,
  ps20StaticFlowControlDepth: 0x1_14,
  ps20NumInstructionSlots: 0x1_18,
  vertexTextureFilterCaps: 0x1_1c,
  maxVertexShader30InstructionSlots: 0x1_20,
  maxPixelShader30InstructionSlots: 0x1_24,
  miscCaps: 0x1_28,
} as const

export function writeCaps(
  memory: WasmMemory,
  ptr: number,
  caps: D3DCaps9 = DEFAULT_D3D9_CAPS
): void {
  const { bytes, view } = bytesOf(D3DCAPS9_BYTES)
  const u32 = (offset: number, value: number): void => view.setUint32(offset, value >>> 0, true)
  const f32 = (offset: number, value: number): void => view.setFloat32(offset, value, true)
  u32(D3DCAPS9_OFFSETS.deviceType, caps.deviceType)
  u32(D3DCAPS9_OFFSETS.adapterOrdinal, caps.adapterOrdinal)
  u32(D3DCAPS9_OFFSETS.caps, caps.caps)
  u32(D3DCAPS9_OFFSETS.caps2, caps.caps2)
  u32(D3DCAPS9_OFFSETS.caps3, caps.caps3)
  u32(D3DCAPS9_OFFSETS.presentationIntervals, caps.presentationIntervals)
  u32(D3DCAPS9_OFFSETS.devCaps, caps.devCaps)
  u32(D3DCAPS9_OFFSETS.primitiveMiscCaps, caps.primitiveMiscCaps)
  u32(D3DCAPS9_OFFSETS.rasterCaps, caps.rasterCaps)
  u32(D3DCAPS9_OFFSETS.zCmpCaps, caps.zCmpCaps)
  u32(D3DCAPS9_OFFSETS.srcBlendCaps, caps.srcBlendCaps)
  u32(D3DCAPS9_OFFSETS.destBlendCaps, caps.destBlendCaps)
  u32(D3DCAPS9_OFFSETS.alphaCmpCaps, caps.alphaCmpCaps)
  u32(D3DCAPS9_OFFSETS.shadeCaps, caps.shadeCaps)
  u32(D3DCAPS9_OFFSETS.textureCaps, caps.textureCaps)
  u32(D3DCAPS9_OFFSETS.textureFilterCaps, caps.textureFilterCaps)
  u32(D3DCAPS9_OFFSETS.cubeTextureFilterCaps, caps.cubeTextureFilterCaps)
  u32(D3DCAPS9_OFFSETS.volumeTextureFilterCaps, caps.volumeTextureFilterCaps)
  u32(D3DCAPS9_OFFSETS.textureAddressCaps, caps.textureAddressCaps)
  u32(D3DCAPS9_OFFSETS.volumeTextureAddressCaps, caps.volumeTextureAddressCaps)
  u32(D3DCAPS9_OFFSETS.lineCaps, caps.lineCaps)
  u32(D3DCAPS9_OFFSETS.maxTextureWidth, caps.maxTextureWidth)
  u32(D3DCAPS9_OFFSETS.maxTextureHeight, caps.maxTextureHeight)
  u32(D3DCAPS9_OFFSETS.maxVolumeExtent, caps.maxVolumeExtent)
  u32(D3DCAPS9_OFFSETS.maxTextureRepeat, caps.maxTextureRepeat)
  u32(D3DCAPS9_OFFSETS.maxTextureAspectRatio, caps.maxTextureAspectRatio)
  u32(D3DCAPS9_OFFSETS.maxAnisotropy, caps.maxAnisotropy)
  f32(D3DCAPS9_OFFSETS.maxVertexW, caps.maxVertexW)
  f32(D3DCAPS9_OFFSETS.guardBandLeft, caps.guardBandLeft)
  f32(D3DCAPS9_OFFSETS.guardBandTop, caps.guardBandTop)
  f32(D3DCAPS9_OFFSETS.guardBandRight, caps.guardBandRight)
  f32(D3DCAPS9_OFFSETS.guardBandBottom, caps.guardBandBottom)
  f32(D3DCAPS9_OFFSETS.extentsAdjust, caps.extentsAdjust)
  u32(D3DCAPS9_OFFSETS.stencilCaps, caps.stencilCaps)
  u32(D3DCAPS9_OFFSETS.fvfCaps, caps.fvfCaps)
  u32(D3DCAPS9_OFFSETS.textureOpCaps, caps.textureOpCaps)
  u32(D3DCAPS9_OFFSETS.maxTextureBlendStages, caps.maxTextureBlendStages)
  u32(D3DCAPS9_OFFSETS.maxSimultaneousTextures, caps.maxSimultaneousTextures)
  u32(D3DCAPS9_OFFSETS.vertexProcessingCaps, caps.vertexProcessingCaps)
  u32(D3DCAPS9_OFFSETS.maxActiveLights, caps.maxActiveLights)
  u32(D3DCAPS9_OFFSETS.maxUserClipPlanes, caps.maxUserClipPlanes)
  u32(D3DCAPS9_OFFSETS.maxVertexBlendMatrices, caps.maxVertexBlendMatrices)
  u32(D3DCAPS9_OFFSETS.maxVertexBlendMatrixIndex, caps.maxVertexBlendMatrixIndex)
  f32(D3DCAPS9_OFFSETS.maxPointSize, caps.maxPointSize)
  u32(D3DCAPS9_OFFSETS.maxPrimitiveCount, caps.maxPrimitiveCount)
  u32(D3DCAPS9_OFFSETS.maxVertexIndex, caps.maxVertexIndex)
  u32(D3DCAPS9_OFFSETS.maxStreams, caps.maxStreams)
  u32(D3DCAPS9_OFFSETS.maxStreamStride, caps.maxStreamStride)
  u32(D3DCAPS9_OFFSETS.vertexShaderVersion, caps.vertexShaderVersion)
  u32(D3DCAPS9_OFFSETS.maxVertexShaderConst, caps.maxVertexShaderConst)
  u32(D3DCAPS9_OFFSETS.pixelShaderVersion, caps.pixelShaderVersion)
  f32(D3DCAPS9_OFFSETS.pixelShader1xMaxValue, caps.pixelShader1xMaxValue)
  u32(D3DCAPS9_OFFSETS.devCaps2, caps.devCaps2)
  f32(D3DCAPS9_OFFSETS.maxNpatchTessellationLevel, caps.maxNpatchTessellationLevel)
  u32(D3DCAPS9_OFFSETS.masterAdapterOrdinal, caps.masterAdapterOrdinal)
  u32(D3DCAPS9_OFFSETS.adapterOrdinalInGroup, caps.adapterOrdinalInGroup)
  u32(D3DCAPS9_OFFSETS.numberOfAdaptersInGroup, caps.numberOfAdaptersInGroup)
  u32(D3DCAPS9_OFFSETS.declTypes, caps.declarationTypes)
  u32(D3DCAPS9_OFFSETS.numSimultaneousRTs, caps.numSimultaneousRTs)
  u32(D3DCAPS9_OFFSETS.stretchRectFilterCaps, caps.stretchRectFilterCaps)
  u32(D3DCAPS9_OFFSETS.vs20Caps, caps.vs20Caps)
  u32(D3DCAPS9_OFFSETS.vs20DynamicFlowControlDepth, caps.vs20DynamicFlowControlDepth)
  u32(D3DCAPS9_OFFSETS.vs20NumTemps, caps.vs20NumTemps)
  u32(D3DCAPS9_OFFSETS.vs20StaticFlowControlDepth, caps.vs20StaticFlowControlDepth)
  u32(D3DCAPS9_OFFSETS.ps20Caps, caps.ps20Caps)
  u32(D3DCAPS9_OFFSETS.ps20DynamicFlowControlDepth, caps.ps20DynamicFlowControlDepth)
  u32(D3DCAPS9_OFFSETS.ps20NumTemps, caps.ps20NumTemps)
  u32(D3DCAPS9_OFFSETS.ps20StaticFlowControlDepth, caps.ps20StaticFlowControlDepth)
  u32(D3DCAPS9_OFFSETS.ps20NumInstructionSlots, caps.ps20NumInstructionSlots)
  u32(D3DCAPS9_OFFSETS.vertexTextureFilterCaps, caps.vertexTextureFilterCaps)
  u32(D3DCAPS9_OFFSETS.maxVertexShader30InstructionSlots, caps.maxVertexShader30InstructionSlots)
  u32(D3DCAPS9_OFFSETS.maxPixelShader30InstructionSlots, caps.maxPixelShader30InstructionSlots)
  u32(D3DCAPS9_OFFSETS.miscCaps, caps.miscCaps)
  writeStruct(memory, ptr, bytes)
}

export function readCaps(memory: WasmMemory, ptr: number): D3DCaps9 {
  const view = readStruct(memory, ptr, D3DCAPS9_BYTES)
  const u32 = (offset: number): number => view.getUint32(offset, true)
  const f32 = (offset: number): number => view.getFloat32(offset, true)
  return {
    ...DEFAULT_D3D9_CAPS,
    deviceType: u32(D3DCAPS9_OFFSETS.deviceType),
    adapterOrdinal: u32(D3DCAPS9_OFFSETS.adapterOrdinal),
    caps: u32(D3DCAPS9_OFFSETS.caps),
    caps2: u32(D3DCAPS9_OFFSETS.caps2),
    caps3: u32(D3DCAPS9_OFFSETS.caps3),
    presentationIntervals: u32(D3DCAPS9_OFFSETS.presentationIntervals),
    devCaps: u32(D3DCAPS9_OFFSETS.devCaps),
    primitiveMiscCaps: u32(D3DCAPS9_OFFSETS.primitiveMiscCaps),
    rasterCaps: u32(D3DCAPS9_OFFSETS.rasterCaps),
    zCmpCaps: u32(D3DCAPS9_OFFSETS.zCmpCaps),
    srcBlendCaps: u32(D3DCAPS9_OFFSETS.srcBlendCaps),
    destBlendCaps: u32(D3DCAPS9_OFFSETS.destBlendCaps),
    alphaCmpCaps: u32(D3DCAPS9_OFFSETS.alphaCmpCaps),
    shadeCaps: u32(D3DCAPS9_OFFSETS.shadeCaps),
    textureCaps: u32(D3DCAPS9_OFFSETS.textureCaps),
    textureFilterCaps: u32(D3DCAPS9_OFFSETS.textureFilterCaps),
    cubeTextureFilterCaps: u32(D3DCAPS9_OFFSETS.cubeTextureFilterCaps),
    volumeTextureFilterCaps: u32(D3DCAPS9_OFFSETS.volumeTextureFilterCaps),
    textureAddressCaps: u32(D3DCAPS9_OFFSETS.textureAddressCaps),
    volumeTextureAddressCaps: u32(D3DCAPS9_OFFSETS.volumeTextureAddressCaps),
    lineCaps: u32(D3DCAPS9_OFFSETS.lineCaps),
    maxTextureWidth: u32(D3DCAPS9_OFFSETS.maxTextureWidth),
    maxTextureHeight: u32(D3DCAPS9_OFFSETS.maxTextureHeight),
    maxVolumeExtent: u32(D3DCAPS9_OFFSETS.maxVolumeExtent),
    maxTextureRepeat: u32(D3DCAPS9_OFFSETS.maxTextureRepeat),
    maxTextureAspectRatio: u32(D3DCAPS9_OFFSETS.maxTextureAspectRatio),
    maxAnisotropy: u32(D3DCAPS9_OFFSETS.maxAnisotropy),
    maxVertexW: f32(D3DCAPS9_OFFSETS.maxVertexW),
    guardBandLeft: f32(D3DCAPS9_OFFSETS.guardBandLeft),
    guardBandTop: f32(D3DCAPS9_OFFSETS.guardBandTop),
    guardBandRight: f32(D3DCAPS9_OFFSETS.guardBandRight),
    guardBandBottom: f32(D3DCAPS9_OFFSETS.guardBandBottom),
    extentsAdjust: f32(D3DCAPS9_OFFSETS.extentsAdjust),
    stencilCaps: u32(D3DCAPS9_OFFSETS.stencilCaps),
    fvfCaps: u32(D3DCAPS9_OFFSETS.fvfCaps),
    textureOpCaps: u32(D3DCAPS9_OFFSETS.textureOpCaps),
    maxTextureBlendStages: u32(D3DCAPS9_OFFSETS.maxTextureBlendStages),
    maxSimultaneousTextures: u32(D3DCAPS9_OFFSETS.maxSimultaneousTextures),
    vertexProcessingCaps: u32(D3DCAPS9_OFFSETS.vertexProcessingCaps),
    maxActiveLights: u32(D3DCAPS9_OFFSETS.maxActiveLights),
    maxUserClipPlanes: u32(D3DCAPS9_OFFSETS.maxUserClipPlanes),
    maxVertexBlendMatrices: u32(D3DCAPS9_OFFSETS.maxVertexBlendMatrices),
    maxVertexBlendMatrixIndex: u32(D3DCAPS9_OFFSETS.maxVertexBlendMatrixIndex),
    maxPointSize: f32(D3DCAPS9_OFFSETS.maxPointSize),
    maxPrimitiveCount: u32(D3DCAPS9_OFFSETS.maxPrimitiveCount),
    maxVertexIndex: u32(D3DCAPS9_OFFSETS.maxVertexIndex),
    maxStreams: u32(D3DCAPS9_OFFSETS.maxStreams),
    maxStreamStride: u32(D3DCAPS9_OFFSETS.maxStreamStride),
    vertexShaderVersion: u32(D3DCAPS9_OFFSETS.vertexShaderVersion),
    maxVertexShaderConst: u32(D3DCAPS9_OFFSETS.maxVertexShaderConst),
    pixelShaderVersion: u32(D3DCAPS9_OFFSETS.pixelShaderVersion),
    pixelShader1xMaxValue: f32(D3DCAPS9_OFFSETS.pixelShader1xMaxValue),
    devCaps2: u32(D3DCAPS9_OFFSETS.devCaps2),
    maxNpatchTessellationLevel: f32(D3DCAPS9_OFFSETS.maxNpatchTessellationLevel),
    masterAdapterOrdinal: u32(D3DCAPS9_OFFSETS.masterAdapterOrdinal),
    adapterOrdinalInGroup: u32(D3DCAPS9_OFFSETS.adapterOrdinalInGroup),
    numberOfAdaptersInGroup: u32(D3DCAPS9_OFFSETS.numberOfAdaptersInGroup),
    declarationTypes: u32(D3DCAPS9_OFFSETS.declTypes),
    numSimultaneousRTs: u32(D3DCAPS9_OFFSETS.numSimultaneousRTs),
    numSimultaneousRTs2: u32(D3DCAPS9_OFFSETS.numSimultaneousRTs),
    stretchRectFilterCaps: u32(D3DCAPS9_OFFSETS.stretchRectFilterCaps),
    vs20Caps: u32(D3DCAPS9_OFFSETS.vs20Caps),
    vs20DynamicFlowControlDepth: u32(D3DCAPS9_OFFSETS.vs20DynamicFlowControlDepth),
    vs20NumTemps: u32(D3DCAPS9_OFFSETS.vs20NumTemps),
    vs20StaticFlowControlDepth: u32(D3DCAPS9_OFFSETS.vs20StaticFlowControlDepth),
    ps20Caps: u32(D3DCAPS9_OFFSETS.ps20Caps),
    ps20DynamicFlowControlDepth: u32(D3DCAPS9_OFFSETS.ps20DynamicFlowControlDepth),
    ps20NumTemps: u32(D3DCAPS9_OFFSETS.ps20NumTemps),
    ps20StaticFlowControlDepth: u32(D3DCAPS9_OFFSETS.ps20StaticFlowControlDepth),
    ps20NumInstructionSlots: u32(D3DCAPS9_OFFSETS.ps20NumInstructionSlots),
    vertexTextureFilterCaps: u32(D3DCAPS9_OFFSETS.vertexTextureFilterCaps),
    maxVertexShader30InstructionSlots: u32(D3DCAPS9_OFFSETS.maxVertexShader30InstructionSlots),
    maxPixelShader30InstructionSlots: u32(D3DCAPS9_OFFSETS.maxPixelShader30InstructionSlots),
    miscCaps: u32(D3DCAPS9_OFFSETS.miscCaps),
  }
}

export interface D3DAdapterIdentifier {
  readonly driver: string
  readonly deviceName: string
  readonly description: string
  readonly vendorId?: number
  readonly deviceId?: number
  readonly whqlLevel?: number
}

export const DEFAULT_ADAPTER_IDENTIFIER: D3DAdapterIdentifier = {
  driver: "portal2web",
  deviceName: "WebGPU D3D9 Shim",
  description: "Portal2Web WebGPU D3D9 COM shim",
  vendorId: 0x12_34,
  deviceId: 0x00_01,
  whqlLevel: 0,
}

export function writeAdapterIdentifier(
  memory: WasmMemory,
  ptr: number,
  info: D3DAdapterIdentifier = DEFAULT_ADAPTER_IDENTIFIER
): void {
  const { bytes, view } = bytesOf(D3DADAPTER_IDENTIFIER9_BYTES)
  const putString = (offset: number, length: number, value: string): void => {
    const encoded = new TextEncoder().encode(value)
    const count = Math.min(encoded.byteLength, length - 1)
    bytes.set(encoded.subarray(0, count), offset)
    bytes[offset + count] = 0
  }
  putString(0, 512, info.driver)
  putString(512, 512, info.deviceName)
  putString(1024, 512, info.description)
  view.setUint32(0x6_00, 1, true)
  view.setUint32(0x6_04, 0, true)
  view.setUint32(0x6_08, info.vendorId ?? 0x12_34, true)
  view.setUint32(0x6_0c, info.deviceId ?? 1, true)
  view.setUint32(0x6_10, 0, true)
  view.setUint32(0x6_14, 0, true)
  view.setUint32(0x6_28, info.whqlLevel ?? 0, true)
  writeStruct(memory, ptr, bytes)
}

export interface D3DDisplayMode {
  readonly width: number
  readonly height: number
  readonly refreshRate: number
  readonly format: number
}

export function readDisplayMode(memory: WasmMemory, ptr: number): D3DDisplayMode {
  const view = readStruct(memory, ptr, D3DDISPLAYMODE_BYTES)
  return {
    width: view.getUint32(0, true),
    height: view.getUint32(4, true),
    refreshRate: view.getUint32(8, true),
    format: view.getUint32(12, true),
  }
}

export function writeDisplayMode(memory: WasmMemory, ptr: number, mode: D3DDisplayMode): void {
  const { bytes, view } = bytesOf(D3DDISPLAYMODE_BYTES)
  view.setUint32(0, mode.width >>> 0, true)
  view.setUint32(4, mode.height >>> 0, true)
  view.setUint32(8, mode.refreshRate >>> 0, true)
  view.setUint32(12, mode.format >>> 0, true)
  writeStruct(memory, ptr, bytes)
}

export interface D3DViewport9 {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly minZ: number
  readonly maxZ: number
}

export const DEFAULT_VIEWPORT: D3DViewport9 = {
  x: 0,
  y: 0,
  width: 640,
  height: 480,
  minZ: 0,
  maxZ: 1,
}

export function readViewport(memory: WasmMemory, ptr: number): D3DViewport9 {
  const view = readStruct(memory, ptr, D3DVIEWPORT9_BYTES)
  return {
    x: view.getUint32(0, true),
    y: view.getUint32(4, true),
    width: view.getUint32(8, true),
    height: view.getUint32(12, true),
    minZ: view.getFloat32(16, true),
    maxZ: view.getFloat32(20, true),
  }
}

export function writeViewport(memory: WasmMemory, ptr: number, viewport: D3DViewport9): void {
  const { bytes, view } = bytesOf(D3DVIEWPORT9_BYTES)
  view.setUint32(0, viewport.x >>> 0, true)
  view.setUint32(4, viewport.y >>> 0, true)
  view.setUint32(8, viewport.width >>> 0, true)
  view.setUint32(12, viewport.height >>> 0, true)
  view.setFloat32(16, viewport.minZ, true)
  view.setFloat32(20, viewport.maxZ, true)
  writeStruct(memory, ptr, bytes)
}

export interface D3DLight9 {
  readonly type: number
  readonly diffuse: readonly [number, number, number, number]
  readonly specular: readonly [number, number, number, number]
  readonly ambient: readonly [number, number, number, number]
  readonly position: readonly [number, number, number]
  readonly direction: readonly [number, number, number]
  readonly range: number
  readonly falloff: number
  readonly attenuation0: number
  readonly attenuation1: number
  readonly attenuation2: number
  readonly theta: number
  readonly phi: number
}

export const DEFAULT_LIGHT9: D3DLight9 = {
  type: 1, // D3DLIGHT_DIRECTIONAL
  diffuse: [1, 1, 1, 1],
  specular: [0, 0, 0, 0],
  ambient: [0, 0, 0, 0],
  position: [0, 0, 0],
  direction: [0, 0, 1],
  range: 0,
  falloff: 0,
  attenuation0: 1,
  attenuation1: 0,
  attenuation2: 0,
  theta: 0,
  phi: 0,
}

export function readLight9(memory: WasmMemory, ptr: number): D3DLight9 {
  const view = readStruct(memory, ptr, D3DLIGHT9_BYTES)
  const vec4 = (offset: number): readonly [number, number, number, number] => [
    view.getFloat32(offset, true),
    view.getFloat32(offset + 4, true),
    view.getFloat32(offset + 8, true),
    view.getFloat32(offset + 12, true),
  ]
  const vec3 = (offset: number): readonly [number, number, number] => [
    view.getFloat32(offset, true),
    view.getFloat32(offset + 4, true),
    view.getFloat32(offset + 8, true),
  ]
  return {
    type: view.getUint32(0, true),
    diffuse: vec4(4),
    specular: vec4(20),
    ambient: vec4(36),
    position: vec3(52),
    direction: vec3(64),
    range: view.getFloat32(76, true),
    falloff: view.getFloat32(80, true),
    attenuation0: view.getFloat32(84, true),
    attenuation1: view.getFloat32(88, true),
    attenuation2: view.getFloat32(92, true),
    theta: view.getFloat32(96, true),
    phi: view.getFloat32(100, true),
  }
}

export function writeLight9(memory: WasmMemory, ptr: number, light: D3DLight9): void {
  const { bytes, view } = bytesOf(D3DLIGHT9_BYTES)
  const putVec4 = (offset: number, value: readonly [number, number, number, number]): void => {
    view.setFloat32(offset, value[0], true)
    view.setFloat32(offset + 4, value[1], true)
    view.setFloat32(offset + 8, value[2], true)
    view.setFloat32(offset + 12, value[3], true)
  }
  const putVec3 = (offset: number, value: readonly [number, number, number]): void => {
    view.setFloat32(offset, value[0], true)
    view.setFloat32(offset + 4, value[1], true)
    view.setFloat32(offset + 8, value[2], true)
  }
  view.setUint32(0, light.type >>> 0, true)
  putVec4(4, light.diffuse)
  putVec4(20, light.specular)
  putVec4(36, light.ambient)
  putVec3(52, light.position)
  putVec3(64, light.direction)
  view.setFloat32(76, light.range, true)
  view.setFloat32(80, light.falloff, true)
  view.setFloat32(84, light.attenuation0, true)
  view.setFloat32(88, light.attenuation1, true)
  view.setFloat32(92, light.attenuation2, true)
  view.setFloat32(96, light.theta, true)
  view.setFloat32(100, light.phi, true)
  writeStruct(memory, ptr, bytes)
}

export interface D3DMaterial9 {
  readonly diffuse: readonly [number, number, number, number]
  readonly ambient: readonly [number, number, number, number]
  readonly specular: readonly [number, number, number, number]
  readonly emissive: readonly [number, number, number, number]
  readonly power: number
}

export const DEFAULT_MATERIAL9: D3DMaterial9 = {
  diffuse: [1, 1, 1, 1],
  ambient: [0, 0, 0, 1],
  specular: [0, 0, 0, 1],
  emissive: [0, 0, 0, 1],
  power: 0,
}

export function readMaterial9(memory: WasmMemory, ptr: number): D3DMaterial9 {
  const view = readStruct(memory, ptr, D3DMATERIAL9_BYTES)
  const vec4 = (offset: number): readonly [number, number, number, number] => [
    view.getFloat32(offset, true),
    view.getFloat32(offset + 4, true),
    view.getFloat32(offset + 8, true),
    view.getFloat32(offset + 12, true),
  ]
  return {
    diffuse: vec4(0),
    ambient: vec4(16),
    specular: vec4(32),
    emissive: vec4(48),
    power: view.getFloat32(64, true),
  }
}

export function writeMaterial9(memory: WasmMemory, ptr: number, material: D3DMaterial9): void {
  const { bytes, view } = bytesOf(D3DMATERIAL9_BYTES)
  const putVec4 = (offset: number, value: readonly [number, number, number, number]): void => {
    view.setFloat32(offset, value[0], true)
    view.setFloat32(offset + 4, value[1], true)
    view.setFloat32(offset + 8, value[2], true)
    view.setFloat32(offset + 12, value[3], true)
  }
  putVec4(0, material.diffuse)
  putVec4(16, material.ambient)
  putVec4(32, material.specular)
  putVec4(48, material.emissive)
  view.setFloat32(64, material.power, true)
  writeStruct(memory, ptr, bytes)
}

export interface D3DVertexElement9 {
  readonly stream: number
  readonly offset: number
  readonly type: number
  readonly method: number
  readonly usage: number
  readonly usageIndex: number
}

export function readVertexElement9(memory: WasmMemory, ptr: number): D3DVertexElement9 {
  const bytes = memory.readBytes(ptr, D3DVERTEXELEMENT9_BYTES)
  const view = new DataView(bytes.buffer)
  return {
    stream: view.getUint16(0, true),
    offset: view.getUint16(2, true),
    type: view.getUint8(4),
    method: view.getUint8(5),
    usage: view.getUint8(6),
    usageIndex: view.getUint8(7),
  }
}

export function writeVertexElement9(
  memory: WasmMemory,
  ptr: number,
  element: D3DVertexElement9
): void {
  const { bytes, view } = bytesOf(D3DVERTEXELEMENT9_BYTES)
  view.setUint16(0, element.stream & 0xff_ff, true)
  view.setUint16(2, element.offset & 0xff_ff, true)
  view.setUint8(4, element.type & 0xff)
  view.setUint8(5, element.method & 0xff)
  view.setUint8(6, element.usage & 0xff)
  view.setUint8(7, element.usageIndex & 0xff)
  writeStruct(memory, ptr, bytes)
}

export function readVertexElements(
  memory: WasmMemory,
  ptr: number,
  maxElements = 64
): Array<D3DVertexElement9> {
  const elements: Array<D3DVertexElement9> = []
  for (let index = 0; index < maxElements; index += 1) {
    const element = readVertexElement9(memory, ptr + index * D3DVERTEXELEMENT9_BYTES)
    if (element.stream === 0xff || element.stream === 0xff_ff) {
      break
    }
    elements.push(element)
  }
  return elements
}

export interface D3DSurfaceDesc {
  readonly format: number
  readonly type: number
  readonly usage: number
  readonly pool: number
  readonly multiSampleType: number
  readonly multiSampleQuality: number
  readonly width: number
  readonly height: number
}

export function readSurfaceDesc(memory: WasmMemory, ptr: number): D3DSurfaceDesc {
  const view = readStruct(memory, ptr, D3DSURFACE_DESC_BYTES)
  return {
    format: view.getUint32(0, true),
    type: view.getUint32(4, true),
    usage: view.getUint32(8, true),
    pool: view.getUint32(12, true),
    multiSampleType: view.getUint32(16, true),
    multiSampleQuality: view.getUint32(20, true),
    width: view.getUint32(24, true),
    height: view.getUint32(28, true),
  }
}

export function writeSurfaceDesc(memory: WasmMemory, ptr: number, desc: D3DSurfaceDesc): void {
  const { bytes, view } = bytesOf(D3DSURFACE_DESC_BYTES)
  view.setUint32(0, desc.format >>> 0, true)
  view.setUint32(4, desc.type >>> 0, true)
  view.setUint32(8, desc.usage >>> 0, true)
  view.setUint32(12, desc.pool >>> 0, true)
  view.setUint32(16, desc.multiSampleType >>> 0, true)
  view.setUint32(20, desc.multiSampleQuality >>> 0, true)
  view.setUint32(24, desc.width >>> 0, true)
  view.setUint32(28, desc.height >>> 0, true)
  writeStruct(memory, ptr, bytes)
}

export interface D3DVertexBufferDesc {
  readonly format: number
  readonly type: number
  readonly usage: number
  readonly pool: number
  readonly size: number
  readonly fvf: number
}

export function writeVertexBufferDesc(
  memory: WasmMemory,
  ptr: number,
  desc: D3DVertexBufferDesc
): void {
  const { bytes, view } = bytesOf(D3DVERTEXBUFFER_DESC_BYTES)
  view.setUint32(0, desc.format >>> 0, true)
  view.setUint32(4, desc.type >>> 0, true)
  view.setUint32(8, desc.usage >>> 0, true)
  view.setUint32(12, desc.pool >>> 0, true)
  view.setUint32(16, desc.size >>> 0, true)
  view.setUint32(20, desc.fvf >>> 0, true)
  writeStruct(memory, ptr, bytes)
}

export interface D3DIndexBufferDesc {
  readonly format: number
  readonly type: number
  readonly usage: number
  readonly pool: number
  readonly size: number
}

export function writeIndexBufferDesc(
  memory: WasmMemory,
  ptr: number,
  desc: D3DIndexBufferDesc
): void {
  const { bytes, view } = bytesOf(D3DINDEXBUFFER_DESC_BYTES)
  view.setUint32(0, desc.format >>> 0, true)
  view.setUint32(4, desc.type >>> 0, true)
  view.setUint32(8, desc.usage >>> 0, true)
  view.setUint32(12, desc.pool >>> 0, true)
  view.setUint32(16, desc.size >>> 0, true)
  writeStruct(memory, ptr, bytes)
}

export function writeLockedRect(
  memory: WasmMemory,
  ptr: number,
  pitch: number,
  bits: number
): void {
  const { bytes, view } = bytesOf(D3DLOCKED_RECT_BYTES)
  view.setInt32(0, pitch | 0, true)
  view.setUint32(4, bits >>> 0, true)
  writeStruct(memory, ptr, bytes)
}

export interface D3DLockedRect {
  readonly pitch: number
  readonly bits: number
}

export function readLockedRect(memory: WasmMemory, ptr: number): D3DLockedRect {
  const view = readStruct(memory, ptr, D3DLOCKED_RECT_BYTES)
  return { pitch: view.getInt32(0, true), bits: view.getUint32(4, true) }
}

export function writeLockedBox(
  memory: WasmMemory,
  ptr: number,
  rowPitch: number,
  slicePitch: number,
  bits: number
): void {
  const { bytes, view } = bytesOf(D3DLOCKED_BOX_BYTES)
  view.setInt32(0, rowPitch | 0, true)
  view.setInt32(4, slicePitch | 0, true)
  view.setUint32(8, bits >>> 0, true)
  writeStruct(memory, ptr, bytes)
}

export interface D3DBox {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
  readonly front: number
  readonly back: number
}

export function readBox(memory: WasmMemory, ptr: number): D3DBox {
  const view = readStruct(memory, ptr, D3DBOX_BYTES)
  return {
    left: view.getUint32(0, true),
    top: view.getUint32(4, true),
    right: view.getUint32(8, true),
    bottom: view.getUint32(12, true),
    front: view.getUint32(16, true),
    back: view.getUint32(20, true),
  }
}

export interface D3DRect {
  readonly x1: number
  readonly y1: number
  readonly x2: number
  readonly y2: number
}

export function readRect(memory: WasmMemory, ptr: number): D3DRect {
  const view = readStruct(memory, ptr, D3DRECT_BYTES)
  return {
    x1: view.getInt32(0, true),
    y1: view.getInt32(4, true),
    x2: view.getInt32(8, true),
    y2: view.getInt32(12, true),
  }
}

export function writeRect(memory: WasmMemory, ptr: number, rect: D3DRect): void {
  const { bytes, view } = bytesOf(D3DRECT_BYTES)
  view.setInt32(0, rect.x1 | 0, true)
  view.setInt32(4, rect.y1 | 0, true)
  view.setInt32(8, rect.x2 | 0, true)
  view.setInt32(12, rect.y2 | 0, true)
  writeStruct(memory, ptr, bytes)
}

export function readMatrix(memory: WasmMemory, ptr: number): Float32Array {
  const bytes = memory.readBytes(ptr, D3DMATRIX_BYTES)
  return new Float32Array(bytes.buffer, 0, 16)
}

export function writeMatrix(memory: WasmMemory, ptr: number, matrix: Float32Array): void {
  const { bytes, view } = bytesOf(D3DMATRIX_BYTES)
  for (let index = 0; index < 16; index += 1) {
    view.setFloat32(index * 4, matrix[index] ?? 0, true)
  }
  writeStruct(memory, ptr, bytes)
}

export function identityMatrix(): Float32Array {
  const m = new Float32Array(16)
  m[0] = 1
  m[5] = 1
  m[10] = 1
  m[15] = 1
  return m
}

export function writeRasterStatus(
  memory: WasmMemory,
  ptr: number,
  inVBlank: boolean,
  scanLine: number
): void {
  const { bytes, view } = bytesOf(D3DRASTER_STATUS_BYTES)
  view.setUint32(0, inVBlank ? 1 : 0, true)
  view.setUint32(4, scanLine >>> 0, true)
  writeStruct(memory, ptr, bytes)
}

export function writeClipStatus(memory: WasmMemory, ptr: number): void {
  const { bytes } = bytesOf(D3DCLIPSTATUS9_BYTES)
  writeStruct(memory, ptr, bytes)
}

export function writeGammaRamp(memory: WasmMemory, ptr: number): void {
  if (ptr !== 0) {
    memory.writeBytes(ptr, new Uint8Array(D3DGAMMARAMP_BYTES))
  }
}

export function formatDescription(format: number): string {
  return formatName(format)
}
