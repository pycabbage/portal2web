/**
 * D3D9 constants pinned for the shaderapivk COM boundary (i386 Linux).
 * Values follow the Direct3D 9 headers (d3d9types.h / d3d9caps.h) and are
 * documented in docs/design/12-d3d9-webgpu-shim.md.
 */

export const D3D_SDK_VERSION = 32

export const D3D_OK = 0
export const S_OK = 0
export const S_FALSE = 1
export const E_FAIL = 0x80_00_40_05 | 0
export const E_NOINTERFACE = 0x80_00_40_02 | 0
export const E_NOTIMPL = 0x80_00_40_01 | 0
export const E_INVALIDARG = 0x80_07_00_57 | 0
export const D3DERR_INVALIDCALL = 0x88_76_08_6c | 0
export const D3DERR_NOTAVAILABLE = 0x88_76_08_6a | 0
export const D3DERR_MOREDATA = 0x88_76_08_66 | 0
export const D3DERR_DEVICELOST = 0x88_76_08_68 | 0
export const D3DERR_DEVICENOTRESET = 0x88_76_08_69 | 0

export const D3DDEVTYPE_HAL = 1
export const D3DDEVTYPE_REF = 2
export const D3DDEVTYPE_SW = 3

export const D3DADAPTER_DEFAULT = 0

export const D3DPOOL_DEFAULT = 0
export const D3DPOOL_MANAGED = 1
export const D3DPOOL_SYSTEMMEM = 2
export const D3DPOOL_SCRATCH = 3

export const D3DUSAGE_RENDERTARGET = 0x00_00_00_01
export const D3DUSAGE_DEPTHSTENCIL = 0x00_00_00_02
export const D3DUSAGE_WRITEONLY = 0x00_00_00_08
export const D3DUSAGE_SOFTWAREPROCESSING = 0x00_00_00_10
export const D3DUSAGE_DONOTCLIP = 0x00_00_00_20
export const D3DUSAGE_POINTS = 0x00_00_00_40
export const D3DUSAGE_RTPATCHES = 0x00_00_00_80
export const D3DUSAGE_NPATCHES = 0x00_00_01_00
export const D3DUSAGE_DYNAMIC = 0x00_00_02_00
export const D3DUSAGE_AUTOGENMIPMAP = 0x00_00_04_00
export const D3DUSAGE_QUERY_SRGBREAD = 0x00_01_00_00
export const D3DUSAGE_QUERY_SRGBWRITE = 0x00_04_00_00
export const D3DUSAGE_QUERY_FILTER = 0x00_02_00_00
export const D3DUSAGE_QUERY_VERTEXTEXTURE = 0x00_10_00_00

export const D3DCREATE_FPU_PRESERVE = 0x00_00_00_02
export const D3DCREATE_MULTITHREADED = 0x00_00_00_04
export const D3DCREATE_SOFTWARE_VERTEXPROCESSING = 0x00_00_00_20
export const D3DCREATE_HARDWARE_VERTEXPROCESSING = 0x00_00_00_40

export const D3DFMT_UNKNOWN = 0
export const D3DFMT_R8G8B8 = 20
export const D3DFMT_A8R8G8B8 = 21
export const D3DFMT_X8R8G8B8 = 22
export const D3DFMT_R5G6B5 = 23
export const D3DFMT_X1R5G5B5 = 24
export const D3DFMT_A1R5G5B5 = 25
export const D3DFMT_A4R4G4B4 = 26
export const D3DFMT_R3G3B2 = 27
export const D3DFMT_A8 = 28
export const D3DFMT_A8R3G3B2 = 29
export const D3DFMT_X4R4G4B4 = 30
export const D3DFMT_A2B10G10R10 = 31
export const D3DFMT_A8B8G8R8 = 32
export const D3DFMT_X8B8G8R8 = 33
export const D3DFMT_G16R16 = 34
export const D3DFMT_A2R10G10B10 = 35
export const D3DFMT_A16B16G16R16 = 36
export const D3DFMT_A8P8 = 40
export const D3DFMT_P8 = 41
export const D3DFMT_L8 = 50
export const D3DFMT_A8L8 = 51
export const D3DFMT_A4L4 = 52
export const D3DFMT_V8U8 = 60
export const D3DFMT_L6V5U5 = 61
export const D3DFMT_X8L8V8U8 = 62
export const D3DFMT_Q8W8V8U8 = 63
export const D3DFMT_V16U16 = 64
export const D3DFMT_A2W10V10U10 = 67
export const D3DFMT_UYVY = 0x59_55_59
export const D3DFMT_R8G8_B8G8 = 0x47_42_47_52
export const D3DFMT_YUY2 = 0x32_59_55_59
export const D3DFMT_G8R8_G8B8 = 0x42_47_52_47
export const D3DFMT_DXT1 = 0x31_54_58_44
export const D3DFMT_DXT2 = 0x32_54_58_44
export const D3DFMT_DXT3 = 0x33_54_58_44
export const D3DFMT_DXT4 = 0x34_54_58_44
export const D3DFMT_DXT5 = 0x35_54_58_44
export const D3DFMT_D16_LOCKABLE = 70
export const D3DFMT_D32 = 71
export const D3DFMT_D15S1 = 73
export const D3DFMT_D24S8 = 75
export const D3DFMT_D24X8 = 77
export const D3DFMT_D24X4S4 = 79
export const D3DFMT_D16 = 80
export const D3DFMT_L16 = 81
export const D3DFMT_D32F_LOCKABLE = 82
export const D3DFMT_D24FS8 = 83
export const D3DFMT_D32_LOCKABLE = 84
export const D3DFMT_S8_LOCKABLE = 85
export const D3DFMT_VERTEXDATA = 100
export const D3DFMT_INDEX16 = 101
export const D3DFMT_INDEX32 = 102
export const D3DFMT_R16F = 111
export const D3DFMT_G16R16F = 112
export const D3DFMT_A16B16G16R16F = 113
export const D3DFMT_R32F = 114
export const D3DFMT_G32R32F = 115
export const D3DFMT_A32B32G32R32F = 116
export const D3DFMT_A1 = 118
export const D3DFMT_BINARYBUFFER = 199
export const D3DFMT_MULTI2_ARGB8 = 0x31_54_45_4d

export const D3DRTYPE_SURFACE = 1
export const D3DRTYPE_VOLUME = 2
export const D3DRTYPE_TEXTURE = 3
export const D3DRTYPE_VOLUMETEXTURE = 4
export const D3DRTYPE_CUBETEXTURE = 5
export const D3DRTYPE_VERTEXBUFFER = 6
export const D3DRTYPE_INDEXBUFFER = 7
export const D3DRTYPE_VERTEXDECLARATION = 8
export const D3DRTYPE_VERTEXSHADER = 9
export const D3DRTYPE_PIXELSHADER = 10

export const D3DPRIM_POINTLIST = 1
export const D3DPRIM_LINELIST = 2
export const D3DPRIM_LINESTRIP = 3
export const D3DPRIM_TRIANGLELIST = 4
export const D3DPRIM_TRIANGLESTRIP = 5
export const D3DPRIM_TRIANGLEFAN = 6

export const D3DCLEAR_TARGET = 0x1
export const D3DCLEAR_ZBUFFER = 0x2
export const D3DCLEAR_STENCIL = 0x4

export const D3DCULL_NONE = 1
export const D3DCULL_CW = 2
export const D3DCULL_CCW = 3

export const D3DFILL_POINT = 1
export const D3DFILL_WIREFRAME = 2
export const D3DFILL_SOLID = 3

export const D3DSHADE_FLAT = 1
export const D3DSHADE_GOURAUD = 2
export const D3DSHADE_PHONG = 3

export const D3DZB_FALSE = 0
export const D3DZB_TRUE = 1
export const D3DZB_USEW = 2

export const D3DCMP_NEVER = 1
export const D3DCMP_LESS = 2
export const D3DCMP_EQUAL = 3
export const D3DCMP_LESSEQUAL = 4
export const D3DCMP_GREATER = 5
export const D3DCMP_NOTEQUAL = 6
export const D3DCMP_GREATEREQUAL = 7
export const D3DCMP_ALWAYS = 8

export const D3DBLEND_ZERO = 1
export const D3DBLEND_ONE = 2
export const D3DBLEND_SRCCOLOR = 3
export const D3DBLEND_INVSRCCOLOR = 4
export const D3DBLEND_SRCALPHA = 5
export const D3DBLEND_INVSRCALPHA = 6
export const D3DBLEND_DESTALPHA = 7
export const D3DBLEND_INVDESTALPHA = 8
export const D3DBLEND_DESTCOLOR = 9
export const D3DBLEND_INVDESTCOLOR = 10
export const D3DBLEND_SRCALPHASAT = 11
export const D3DBLEND_BOTHSRCALPHA = 12
export const D3DBLEND_BOTHINVSRCALPHA = 13
export const D3DBLEND_BLENDFACTOR = 14
export const D3DBLEND_INVBLENDFACTOR = 15

export const D3DBLENDOP_ADD = 1
export const D3DBLENDOP_SUBTRACT = 2
export const D3DBLENDOP_REVSUBTRACT = 3
export const D3DBLENDOP_MIN = 4
export const D3DBLENDOP_MAX = 5

export const D3DSTENCILOP_KEEP = 1
export const D3DSTENCILOP_ZERO = 2
export const D3DSTENCILOP_REPLACE = 3
export const D3DSTENCILOP_INCRSAT = 4
export const D3DSTENCILOP_DECRSAT = 5
export const D3DSTENCILOP_INVERT = 6
export const D3DSTENCILOP_INCR = 7
export const D3DSTENCILOP_DECR = 8

export const D3DFOG_NONE = 0
export const D3DFOG_EXP = 1
export const D3DFOG_EXP2 = 2
export const D3DFOG_LINEAR = 3

export const D3DTEXF_NONE = 0
export const D3DTEXF_POINT = 1
export const D3DTEXF_LINEAR = 2
export const D3DTEXF_ANISOTROPIC = 3

export const D3DTADDRESS_WRAP = 1
export const D3DTADDRESS_MIRROR = 2
export const D3DTADDRESS_CLAMP = 3
export const D3DTADDRESS_BORDER = 4
export const D3DTADDRESS_MIRRORONCE = 5

export const D3DRS_ZENABLE = 7
export const D3DRS_FILLMODE = 8
export const D3DRS_SHADEMODE = 9
export const D3DRS_ZWRITEENABLE = 14
export const D3DRS_ALPHATESTENABLE = 15
export const D3DRS_LASTPIXEL = 16
export const D3DRS_SRCBLEND = 19
export const D3DRS_DESTBLEND = 20
export const D3DRS_CULLMODE = 22
export const D3DRS_ZFUNC = 23
export const D3DRS_ALPHAREF = 24
export const D3DRS_ALPHAFUNC = 25
export const D3DRS_DITHERENABLE = 26
export const D3DRS_ALPHABLENDENABLE = 27
export const D3DRS_FOGENABLE = 28
export const D3DRS_SPECULARENABLE = 29
export const D3DRS_FOGCOLOR = 34
export const D3DRS_FOGTABLEMODE = 35
export const D3DRS_FOGSTART = 36
export const D3DRS_FOGEND = 37
export const D3DRS_FOGDENSITY = 38
export const D3DRS_RANGEFOGENABLE = 48
export const D3DRS_STENCILENABLE = 52
export const D3DRS_STENCILFAIL = 53
export const D3DRS_STENCILZFAIL = 54
export const D3DRS_STENCILPASS = 55
export const D3DRS_STENCILFUNC = 56
export const D3DRS_STENCILREF = 57
export const D3DRS_STENCILMASK = 58
export const D3DRS_STENCILWRITEMASK = 59
export const D3DRS_TEXTUREFACTOR = 60
export const D3DRS_WRAP0 = 128
export const D3DRS_WRAP15 = 143
export const D3DRS_CLIPPING = 136
export const D3DRS_LIGHTING = 137
export const D3DRS_AMBIENT = 139
export const D3DRS_FOGVERTEXMODE = 140
export const D3DRS_COLORVERTEX = 141
export const D3DRS_LOCALVIEWER = 142
export const D3DRS_NORMALIZENORMALS = 143
export const D3DRS_DIFFUSEMATERIALSOURCE = 145
export const D3DRS_SPECULARMATERIALSOURCE = 146
export const D3DRS_AMBIENTMATERIALSOURCE = 147
export const D3DRS_EMISSIVEMATERIALSOURCE = 148
export const D3DRS_VERTEXBLEND = 151
export const D3DRS_CLIPPLANEENABLE = 152
export const D3DRS_POINTSIZE = 154
export const D3DRS_POINTSIZE_MIN = 155
export const D3DRS_POINTSPRITEENABLE = 156
export const D3DRS_POINTSCALEENABLE = 157
export const D3DRS_POINTSCALE_A = 158
export const D3DRS_POINTSCALE_B = 159
export const D3DRS_POINTSCALE_C = 160
export const D3DRS_MULTISAMPLEANTIALIAS = 161
export const D3DRS_MULTISAMPLEMASK = 162
export const D3DRS_PATCHEDGESTYLE = 163
export const D3DRS_DEBUGMONITORTOKEN = 165
export const D3DRS_POINTSIZE_MAX = 166
export const D3DRS_INDEXEDVERTEXBLENDENABLE = 167
export const D3DRS_COLORWRITEENABLE = 168
export const D3DRS_TWEENFACTOR = 170
export const D3DRS_BLENDOP = 171
export const D3DRS_POSITIONDEGREE = 172
export const D3DRS_NORMALDEGREE = 173
export const D3DRS_SCISSORTESTENABLE = 174
export const D3DRS_SLOPESCALEDEPTHBIAS = 175
export const D3DRS_ANTIALIASEDLINEENABLE = 176
export const D3DRS_MINTESSELLATIONLEVEL = 178
export const D3DRS_MAXTESSELLATIONLEVEL = 179
export const D3DRS_TWOSIDEDSTENCILMODE = 185
export const D3DRS_CCW_STENCILFAIL = 186
export const D3DRS_CCW_STENCILZFAIL = 187
export const D3DRS_CCW_STENCILPASS = 188
export const D3DRS_CCW_STENCILFUNC = 189
export const D3DRS_COLORWRITEENABLE1 = 190
export const D3DRS_COLORWRITEENABLE2 = 191
export const D3DRS_COLORWRITEENABLE3 = 192
export const D3DRS_BLENDFACTOR = 193
export const D3DRS_SRGBWRITEENABLE = 194
export const D3DRS_DEPTHBIAS = 195
export const D3DRS_WRAP8 = 198
export const D3DRS_WRAP15_END = 205
export const D3DRS_SEPARATEALPHABLENDENABLE = 206
export const D3DRS_SRCBLENDALPHA = 207
export const D3DRS_DESTBLENDALPHA = 208
export const D3DRS_BLENDOPALPHA = 209

export const D3DSAMP_ADDRESSU = 1
export const D3DSAMP_ADDRESSV = 2
export const D3DSAMP_ADDRESSW = 3
export const D3DSAMP_BORDERCOLOR = 4
export const D3DSAMP_MAGFILTER = 5
export const D3DSAMP_MINFILTER = 6
export const D3DSAMP_MIPFILTER = 7
export const D3DSAMP_MIPMAPLODBIAS = 8
export const D3DSAMP_MAXMIPLEVEL = 9
export const D3DSAMP_MAXANISOTROPY = 10
export const D3DSAMP_SRGBTEXTURE = 11
export const D3DSAMP_ELEMENTINDEX = 12
export const D3DSAMP_DMAPOFFSET = 13

export const D3DTSS_COLOROP = 1
export const D3DTSS_COLORARG1 = 2
export const D3DTSS_COLORARG2 = 3
export const D3DTSS_ALPHAOP = 4
export const D3DTSS_ALPHAARG1 = 5
export const D3DTSS_ALPHAARG2 = 6
export const D3DTSS_TEXTURETRANSFORMFLAGS = 15
export const D3DTSS_CONSTANT = 19

export const D3DDECLUSAGE_POSITION = 0
export const D3DDECLUSAGE_BLENDWEIGHT = 1
export const D3DDECLUSAGE_BLENDINDICES = 2
export const D3DDECLUSAGE_NORMAL = 3
export const D3DDECLUSAGE_PSIZE = 4
export const D3DDECLUSAGE_TEXCOORD = 5
export const D3DDECLUSAGE_TANGENT = 6
export const D3DDECLUSAGE_BINORMAL = 7
export const D3DDECLUSAGE_TESSFACTOR = 8
export const D3DDECLUSAGE_POSITIONT = 9
export const D3DDECLUSAGE_COLOR = 10
export const D3DDECLUSAGE_BLENDINDICES_END = 11
export const D3DDECLUSAGE_FOG = 11
export const D3DDECLUSAGE_DEPTH = 12
export const D3DDECLUSAGE_SAMPLE = 13

export const D3DDECLMETHOD_DEFAULT = 0

export const D3DDECLTYPE_FLOAT1 = 0
export const D3DDECLTYPE_FLOAT2 = 1
export const D3DDECLTYPE_FLOAT3 = 2
export const D3DDECLTYPE_FLOAT4 = 3
export const D3DDECLTYPE_D3DCOLOR = 4
export const D3DDECLTYPE_UBYTE4 = 5
export const D3DDECLTYPE_SHORT2 = 6
export const D3DDECLTYPE_SHORT4 = 7
export const D3DDECLTYPE_UBYTE4N = 8
export const D3DDECLTYPE_USHORT2N = 9
export const D3DDECLTYPE_USHORT4N = 10
export const D3DDECLTYPE_USHORT2 = 11
export const D3DDECLTYPE_USHORT4 = 12
export const D3DDECLTYPE_DEC3N = 13
export const D3DDECLTYPE_FLOAT16_2 = 14
export const D3DDECLTYPE_FLOAT16_4 = 15
export const D3DDECLTYPE_UNUSED = 16

export const D3DQUERYTYPE_VCACHE = 4
export const D3DQUERYTYPE_RESOURCEMANAGER = 5
export const D3DQUERYTYPE_VERTEXSTATS = 6
export const D3DQUERYTYPE_EVENT = 8
export const D3DQUERYTYPE_OCCLUSION = 9
export const D3DQUERYTYPE_TIMESTAMP = 10
export const D3DQUERYTYPE_TIMESTAMPDISJOINT = 11
export const D3DQUERYTYPE_TIMESTAMPFREQ = 12
export const D3DQUERYTYPE_PIPELINETIMINGS = 13
export const D3DQUERYTYPE_INTERFACETIMINGS = 14
export const D3DQUERYTYPE_VERTEXTIMINGS = 15
export const D3DQUERYTYPE_PIXELTIMINGS = 16
export const D3DQUERYTYPE_BANDWIDTHTIMINGS = 17
export const D3DQUERYTYPE_CACHEUTILIZATION = 18

export const D3DGETDATA_FLUSH = 0x1
export const D3DISSUE_BEGIN = 0x2
export const D3DISSUE_END = 0x1

export const D3DSWAPEFFECT_DISCARD = 1
export const D3DSWAPEFFECT_FLIP = 2
export const D3DSWAPEFFECT_COPY = 3
export const D3DSWAPEFFECT_OVERWRITE = 4

export const D3DBACKBUFFER_TYPE_MONO = 0
export const D3DBACKBUFFER_TYPE_LEFT = 1
export const D3DBACKBUFFER_TYPE_RIGHT = 2

export const D3DVS_VERSION = (major: number, minor: number): number =>
  (0xff_fe_00_00 | ((major & 0xff) << 8) | (minor & 0xff)) >>> 0
export const D3DPS_VERSION = (major: number, minor: number): number =>
  (0xff_ff_00_00 | ((major & 0xff) << 8) | (minor & 0xff)) >>> 0

export const D3D9_MAX_VERTEX_SHADER_CONST = 256
export const D3D9_MAX_PIXEL_SHADER_CONST = 224
export const D3D9_MAX_BOOL_CONST = 16
export const D3D9_MAX_INT_CONST = 16
export const D3D9_MAX_TEXTURE_STAGES = 16
export const D3D9_MAX_STREAMS = 8
export const D3D9_MAX_RENDER_TARGETS = 4
