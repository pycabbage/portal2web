export const D3D_SDK_VERSION = 32

export const S_OK = 0
export const E_NOINTERFACE = 0x80_00_40_02 | 0
export const E_NOTIMPL = 0x80_00_40_01 | 0
export const D3DERR_INVALIDCALL = 0x88_76_08_6c | 0
export const D3DERR_NOTAVAILABLE = 0x88_76_08_6a | 0
export const D3DERR_MOREDATA = 0x88_76_08_66 | 0

export const D3DDEVTYPE_HAL = 1
export const D3DPOOL_DEFAULT = 0
export const D3DPOOL_MANAGED = 1
export const D3DPOOL_SYSTEMMEM = 2
export const D3DPOOL_SCRATCH = 3
export const D3DUSAGE_RENDERTARGET = 1
export const D3DUSAGE_DEPTHSTENCIL = 2

export const D3DFMT_A8R8G8B8 = 21
export const D3DFMT_D24S8 = 75
export const D3DFMT_VERTEXDATA = 100
export const D3DFMT_INDEX16 = 101
export const D3DFMT_INDEX32 = 102
export const D3DFMT_DXT5 = 0x35_54_58_44

export const D3DRTYPE_SURFACE = 1
export const D3DRTYPE_TEXTURE = 3
export const D3DRTYPE_VERTEXBUFFER = 6
export const D3DRTYPE_INDEXBUFFER = 7
export const D3DRTYPE_VERTEXDECLARATION = 8
export const D3DRTYPE_VERTEXSHADER = 9
export const D3DRTYPE_PIXELSHADER = 10

export const D3DPRIM_TRIANGLELIST = 4
export const D3DPRIM_TRIANGLEFAN = 6

export const D3DCLEAR_TARGET = 1
export const D3DCLEAR_ZBUFFER = 2
export const D3DCLEAR_STENCIL = 4

export const D3DDECLTYPE_FLOAT1 = 0
export const D3DDECLTYPE_FLOAT2 = 1
export const D3DDECLTYPE_FLOAT3 = 2
export const D3DDECLTYPE_FLOAT4 = 3
export const D3DDECLTYPE_D3DCOLOR = 4
export const D3DDECLTYPE_UNUSED = 16

export const D3D9_MAX_VERTEX_SHADER_CONST = 256
export const D3D9_MAX_PIXEL_SHADER_CONST = 224
export const D3D9_MAX_BOOL_CONST = 16
export const D3D9_MAX_INT_CONST = 16
export const D3D9_MAX_TEXTURE_STAGES = 16
export const D3D9_MAX_STREAMS = 8
export const D3D9_MAX_RENDER_TARGETS = 4

export function D3DVS_VERSION(major: number, minor: number): number {
  return (0xff_fe_00_00 | ((major & 0xff) << 8) | (minor & 0xff)) >>> 0
}

export function D3DPS_VERSION(major: number, minor: number): number {
  return (0xff_ff_00_00 | ((major & 0xff) << 8) | (minor & 0xff)) >>> 0
}
