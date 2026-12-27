# CP3 end-to-end D3D9 immediate-mode draw fixture: Direct3DCreate9(32) ->
# CreateDevice(64x64 HAL) -> BeginScene -> Clear -> VS/PS + VB/IB/texture/VDecl
# + state setup -> indexed DrawIndexedPrimitive -> EndScene -> Present through
# the D3D9 COM shim's lifter imports. i386, freestanding, no libc.
#
# Linked with -Ttext=0x10000 -Tdata=0x20000 -Tbss=0x22000 so the fixture test
# can read g_present_params/g_results at fixed addresses:
#   g_present_params = 0x22000 (56 bytes, D3DPRESENT_PARAMETERS)
#   g_results        = 0x22040 (256 bytes, dwords below)
	.equ R_D3D9, 0
	.equ R_ADAPTER_COUNT, 4
	.equ R_CREATE_DEVICE, 8
	.equ R_DEVICE, 12
	.equ R_BEGIN_SCENE, 16
	.equ R_CLEAR, 20
	.equ R_CREATE_VS, 24
	.equ R_VS, 28
	.equ R_CREATE_PS, 32
	.equ R_PS, 36
	.equ R_CREATE_VB, 40
	.equ R_VB, 44
	.equ R_VB_LOCK, 48
	.equ R_VB_UNLOCK, 52
	.equ R_CREATE_IB, 56
	.equ R_IB, 60
	.equ R_IB_LOCK, 64
	.equ R_IB_UNLOCK, 68
	.equ R_CREATE_TEXTURE, 72
	.equ R_TEXTURE, 76
	.equ R_GET_SURFACE, 80
	.equ R_SURFACE, 84
	.equ R_TEX_LOCK, 88
	.equ R_TEX_UNLOCK, 92
	.equ R_REL_SURFACE, 96
	.equ R_CREATE_DECL, 100
	.equ R_DECL, 104
	.equ R_SET_DECL, 108
	.equ R_RS_CULL, 112
	.equ R_RS_ZENABLE, 116
	.equ R_RS_ALPHABLEND, 120
	.equ R_SET_VIEWPORT, 124
	.equ R_SET_VS, 128
	.equ R_SET_PS, 132
	.equ R_SET_PS_CONST, 136
	.equ R_SET_TEXTURE, 140
	.equ R_SAMP_MAG, 144
	.equ R_SAMP_MIN, 148
	.equ R_SAMP_U, 152
	.equ R_SAMP_V, 156
	.equ R_SET_STREAM, 160
	.equ R_SET_INDICES, 164
	.equ R_DRAW, 168
	.equ R_END_SCENE, 172
	.equ R_PRESENT, 176
	.equ R_REL_TEXTURE, 180
	.equ R_REL_VB, 184
	.equ R_REL_IB, 188
	.equ R_REL_VS, 192
	.equ R_REL_PS, 196
	.equ R_REL_DECL, 200
	.equ R_REL_DEVICE, 204
	.equ R_REL_D3D9, 208
	.equ R_VB_LOCK_PTR, 212
	.equ R_IB_LOCK_PTR, 216
	.equ R_TEX_LOCK_PITCH, 220
	.equ R_TEX_LOCK_BITS, 224
	.text
	.type Direct3DCreate9,@function
	.globl run
	.type run,@function
run:
	pushl %ebp
	movl %esp, %ebp
	pushl %ebx
	pushl %esi
	pushl %edi

	# Zeroed .bss present params; initialize fields read by the shim.
	leal g_present_params, %ecx
	movl $64, 0(%ecx)          # BackBufferWidth
	movl $64, 4(%ecx)          # BackBufferHeight
	movl $21, 8(%ecx)          # BackBufferFormat = D3DFMT_A8R8G8B8
	movl $1, 12(%ecx)          # BackBufferCount
	movl $1, 24(%ecx)          # SwapEffect = D3DSWAPEFFECT_DISCARD
	movl $1, 32(%ecx)          # Windowed

	# IDirect3D9* Direct3DCreate9(UINT SDKVersion=32)
	pushl $32
	call Direct3DCreate9@PLT
	addl $4, %esp
	movl %eax, g_results+R_D3D9
	testl %eax, %eax
	jz .Lfinish

	movl %eax, %ebx            # ebx = IDirect3D9*
	movl (%ebx), %esi          # esi = IDirect3D9 vtable

	# IDirect3D9::GetAdapterCount() slot 4
	pushl %ebx
	call *16(%esi)
	addl $4, %esp
	movl %eax, g_results+R_ADAPTER_COUNT

	# IDirect3D9::CreateDevice(0, HAL(1), 0, 0x20, pPresent, ppDevice) slot 15
	leal g_results+R_DEVICE, %eax
	leal g_present_params, %ecx
	pushl %eax                 # ppDevice
	pushl %ecx                 # pPresentationParameters
	pushl $0x20                # D3DCREATE_SOFTWARE_VERTEXPROCESSING
	pushl $0                   # hFocusWindow
	pushl $1                   # D3DDEVTYPE_HAL
	pushl $0                   # Adapter
	pushl %ebx                 # this
	call *60(%esi)
	addl $28, %esp
	movl %eax, g_results+R_CREATE_DEVICE

	movl g_results+R_DEVICE, %eax
	testl %eax, %eax
	jz .Lfinish
	movl %eax, %ebx            # ebx = IDirect3DDevice9*
	movl (%ebx), %esi          # esi = IDirect3DDevice9 vtable

	# IDirect3DDevice9::BeginScene() slot 40
	pushl %ebx
	call *160(%esi)
	addl $4, %esp
	movl %eax, g_results+R_BEGIN_SCENE

	# IDirect3DDevice9::Clear(0, 0, D3DCLEAR_TARGET(1), 0xff1a2b4a, 1.0, 0) slot 42
	pushl $0                   # Stencil
	pushl $0x3f800000          # Z
	pushl $0xff1a2b4a          # Color (ARGB)
	pushl $1                   # Flags = D3DCLEAR_TARGET
	pushl $0                   # pRects
	pushl $0                   # Count
	pushl %ebx
	call *168(%esi)
	addl $28, %esp
	movl %eax, g_results+R_CLEAR

	# IDirect3DDevice9::CreateVertexShader(vsBytecode, &vs) slot 90
	leal g_results+R_VS, %eax
	leal g_vs_bytecode, %ecx
	pushl %eax
	pushl %ecx
	pushl %ebx
	call *360(%esi)
	addl $12, %esp
	movl %eax, g_results+R_CREATE_VS
	cmpl $0, g_results+R_VS
	je .Lfinish

	# IDirect3DDevice9::CreatePixelShader(psBytecode, &ps) slot 99
	leal g_results+R_PS, %eax
	leal g_ps_bytecode, %ecx
	pushl %eax
	pushl %ecx
	pushl %ebx
	call *396(%esi)
	addl $12, %esp
	movl %eax, g_results+R_CREATE_PS
	cmpl $0, g_results+R_PS
	je .Lfinish

	# IDirect3DDevice9::CreateVertexBuffer(64, 0, 0, POOL_DEFAULT, &vb, 0) slot 26
	leal g_results+R_VB, %eax
	pushl $0                   # pSharedHandle
	pushl %eax                 # ppVertexBuffer
	pushl $0                   # Pool = D3DPOOL_DEFAULT
	pushl $0                   # FVF
	pushl $0                   # Usage
	pushl $64                  # Length
	pushl %ebx
	call *104(%esi)
	addl $28, %esp
	movl %eax, g_results+R_CREATE_VB
	cmpl $0, g_results+R_VB
	je .Lfinish

	# VertexBuffer::Lock(0, 0, &ptr, 0) slot 11, write 3 POSITION/TEXCOORD
	# float2 vertices (stride 16, 64 bytes), then Unlock slot 12.
	movl g_results+R_VB, %ebx
	movl (%ebx), %esi
	leal g_results+R_VB_LOCK_PTR, %eax
	pushl $0                   # Flags
	pushl %eax                 # ppbData
	pushl $0                   # SizeToLock (0 = whole buffer)
	pushl $0                   # OffsetToLock
	pushl %ebx
	call *44(%esi)
	addl $20, %esp
	movl %eax, g_results+R_VB_LOCK
	testl %eax, %eax
	jnz .Lvb_copy_done
	movl g_results+R_VB_LOCK_PTR, %edi
	leal g_vertex_data, %esi
	movl 0(%esi), %eax
	movl %eax, 0(%edi)
	movl 4(%esi), %eax
	movl %eax, 4(%edi)
	movl 8(%esi), %eax
	movl %eax, 8(%edi)
	movl 12(%esi), %eax
	movl %eax, 12(%edi)
	movl 16(%esi), %eax
	movl %eax, 16(%edi)
	movl 20(%esi), %eax
	movl %eax, 20(%edi)
	movl 24(%esi), %eax
	movl %eax, 24(%edi)
	movl 28(%esi), %eax
	movl %eax, 28(%edi)
	movl 32(%esi), %eax
	movl %eax, 32(%edi)
	movl 36(%esi), %eax
	movl %eax, 36(%edi)
	movl 40(%esi), %eax
	movl %eax, 40(%edi)
	movl 44(%esi), %eax
	movl %eax, 44(%edi)
	movl 48(%esi), %eax
	movl %eax, 48(%edi)
	movl 52(%esi), %eax
	movl %eax, 52(%edi)
	movl 56(%esi), %eax
	movl %eax, 56(%edi)
	movl 60(%esi), %eax
	movl %eax, 60(%edi)
.Lvb_copy_done:
	movl g_results+R_VB, %ebx
	movl (%ebx), %esi
	pushl %ebx
	call *48(%esi)
	addl $4, %esp
	movl %eax, g_results+R_VB_UNLOCK

	# IDirect3DDevice9::CreateIndexBuffer(8, 0, D3DFMT_INDEX16(101), 0, &ib, 0)
	# slot 27
	movl g_results+R_DEVICE, %ebx
	movl (%ebx), %esi
	leal g_results+R_IB, %eax
	pushl $0                   # pSharedHandle
	pushl %eax                 # ppIndexBuffer
	pushl $0                   # Pool = D3DPOOL_DEFAULT
	pushl $101                 # Format = D3DFMT_INDEX16
	pushl $0                   # Usage
	pushl $8                   # Length
	pushl %ebx
	call *108(%esi)
	addl $28, %esp
	movl %eax, g_results+R_CREATE_IB
	cmpl $0, g_results+R_IB
	je .Lfinish

	# IndexBuffer::Lock(0, 0, &ptr, 0) slot 11, write [0,1,2], Unlock slot 12.
	movl g_results+R_IB, %ebx
	movl (%ebx), %esi
	leal g_results+R_IB_LOCK_PTR, %eax
	pushl $0
	pushl %eax
	pushl $0
	pushl $0
	pushl %ebx
	call *44(%esi)
	addl $20, %esp
	movl %eax, g_results+R_IB_LOCK
	testl %eax, %eax
	jnz .Lib_copy_done
	movl g_results+R_IB_LOCK_PTR, %edi
	leal g_indices, %esi
	movl 0(%esi), %eax
	movl %eax, 0(%edi)
	movl 4(%esi), %eax
	movl %eax, 4(%edi)
.Lib_copy_done:
	movl g_results+R_IB, %ebx
	movl (%ebx), %esi
	pushl %ebx
	call *48(%esi)
	addl $4, %esp
	movl %eax, g_results+R_IB_UNLOCK

	# IDirect3DDevice9::CreateTexture(2, 2, 1, 0, D3DFMT_A8R8G8B8(21),
	# D3DPOOL_MANAGED(1), &tex, 0) slot 23
	movl g_results+R_DEVICE, %ebx
	movl (%ebx), %esi
	leal g_results+R_TEXTURE, %eax
	pushl $0                   # pSharedHandle
	pushl %eax                 # ppTexture
	pushl $1                   # Pool = D3DPOOL_MANAGED
	pushl $21                  # Format = D3DFMT_A8R8G8B8
	pushl $0                   # Usage
	pushl $1                   # Levels
	pushl $2                   # Height
	pushl $2                   # Width
	pushl %ebx
	call *92(%esi)
	addl $36, %esp
	movl %eax, g_results+R_CREATE_TEXTURE
	cmpl $0, g_results+R_TEXTURE
	je .Lfinish

	# Texture::GetSurfaceLevel(0, &surface) slot 18
	movl g_results+R_TEXTURE, %ebx
	movl (%ebx), %esi
	leal g_results+R_SURFACE, %eax
	pushl %eax
	pushl $0
	pushl %ebx
	call *72(%esi)
	addl $12, %esp
	movl %eax, g_results+R_GET_SURFACE
	cmpl $0, g_results+R_SURFACE
	je .Lfinish

	# Surface::LockRect(&lockedRect, 0, 0) slot 13, write 2x2 BGRA pixels,
	# UnlockRect slot 14, Release surface slot 2.
	movl g_results+R_SURFACE, %ebx
	movl (%ebx), %esi
	leal g_results+R_TEX_LOCK_PITCH, %eax
	pushl $0                   # Flags
	pushl $0                   # pRect (NULL = full surface)
	pushl %eax                 # pLockedRect
	pushl %ebx
	call *52(%esi)
	addl $16, %esp
	movl %eax, g_results+R_TEX_LOCK
	testl %eax, %eax
	jnz .Ltex_copy_done
	movl g_results+R_TEX_LOCK_BITS, %edi
	leal g_tex_pixels, %esi
	movl 0(%esi), %eax
	movl %eax, 0(%edi)
	movl 4(%esi), %eax
	movl %eax, 4(%edi)
	movl 8(%esi), %eax
	movl %eax, 8(%edi)
	movl 12(%esi), %eax
	movl %eax, 12(%edi)
.Ltex_copy_done:
	movl g_results+R_SURFACE, %ebx
	movl (%ebx), %esi
	pushl %ebx
	call *56(%esi)
	addl $4, %esp
	movl %eax, g_results+R_TEX_UNLOCK
	movl g_results+R_SURFACE, %ebx
	movl (%ebx), %esi
	pushl %ebx
	call *8(%esi)
	addl $4, %esp
	movl %eax, g_results+R_REL_SURFACE

	# IDirect3DDevice9::CreateVertexDeclaration(elements, &decl) slot 85
	movl g_results+R_DEVICE, %ebx
	movl (%ebx), %esi
	leal g_results+R_DECL, %eax
	leal g_vertex_elements, %ecx
	pushl %eax
	pushl %ecx
	pushl %ebx
	call *340(%esi)
	addl $12, %esp
	movl %eax, g_results+R_CREATE_DECL
	cmpl $0, g_results+R_DECL
	je .Lfinish

	# SetVertexDeclaration(decl) slot 86
	pushl g_results+R_DECL
	pushl %ebx
	call *344(%esi)
	addl $8, %esp
	movl %eax, g_results+R_SET_DECL

	# SetRenderState(CULLMODE=22, NONE=1) slot 56
	pushl $1
	pushl $22
	pushl %ebx
	call *224(%esi)
	addl $12, %esp
	movl %eax, g_results+R_RS_CULL

	# SetRenderState(ZENABLE=7, FALSE=0) slot 56
	pushl $0
	pushl $7
	pushl %ebx
	call *224(%esi)
	addl $12, %esp
	movl %eax, g_results+R_RS_ZENABLE

	# SetRenderState(ALPHABLENDENABLE=27, FALSE=0) slot 56
	pushl $0
	pushl $27
	pushl %ebx
	call *224(%esi)
	addl $12, %esp
	movl %eax, g_results+R_RS_ALPHABLEND

	# SetViewport(&viewport 0,0,64,64 minZ=0 maxZ=1) slot 46
	leal g_viewport, %ecx
	pushl %ecx
	pushl %ebx
	call *184(%esi)
	addl $8, %esp
	movl %eax, g_results+R_SET_VIEWPORT

	# SetVertexShader(vs) slot 91
	pushl g_results+R_VS
	pushl %ebx
	call *364(%esi)
	addl $8, %esp
	movl %eax, g_results+R_SET_VS

	# SetPixelShader(ps) slot 100
	pushl g_results+R_PS
	pushl %ebx
	call *400(%esi)
	addl $8, %esp
	movl %eax, g_results+R_SET_PS

	# SetPixelShaderConstantF(0, tint(0.25,0.5,0.75,1), 1) slot 102
	leal g_tint, %ecx
	pushl $1
	pushl %ecx
	pushl $0
	pushl %ebx
	call *408(%esi)
	addl $16, %esp
	movl %eax, g_results+R_SET_PS_CONST

	# SetTexture(0, texture) slot 64
	pushl g_results+R_TEXTURE
	pushl $0
	pushl %ebx
	call *256(%esi)
	addl $12, %esp
	movl %eax, g_results+R_SET_TEXTURE

	# SetSamplerState(0, MAGFILTER=5, LINEAR=2) slot 68
	pushl $2
	pushl $5
	pushl $0
	pushl %ebx
	call *272(%esi)
	addl $16, %esp
	movl %eax, g_results+R_SAMP_MAG

	# SetSamplerState(0, MINFILTER=6, LINEAR=2) slot 68
	pushl $2
	pushl $6
	pushl $0
	pushl %ebx
	call *272(%esi)
	addl $16, %esp
	movl %eax, g_results+R_SAMP_MIN

	# SetSamplerState(0, ADDRESSU=1, CLAMP=3) slot 68
	pushl $3
	pushl $1
	pushl $0
	pushl %ebx
	call *272(%esi)
	addl $16, %esp
	movl %eax, g_results+R_SAMP_U

	# SetSamplerState(0, ADDRESSV=2, CLAMP=3) slot 68
	pushl $3
	pushl $2
	pushl $0
	pushl %ebx
	call *272(%esi)
	addl $16, %esp
	movl %eax, g_results+R_SAMP_V

	# SetStreamSource(0, vb, 0, 16) slot 110
	pushl $16
	pushl $0
	pushl g_results+R_VB
	pushl $0
	pushl %ebx
	call *440(%esi)
	addl $20, %esp
	movl %eax, g_results+R_SET_STREAM

	# SetIndices(ib, 0) slot 114
	pushl $0
	pushl g_results+R_IB
	pushl %ebx
	call *456(%esi)
	addl $12, %esp
	movl %eax, g_results+R_SET_INDICES

	# DrawIndexedPrimitive(TRIANGLELIST=4, baseVertex=0, minIndex=0,
	# numVertices=3, startIndex=0, primCount=1) slot 81
	pushl $1
	pushl $0
	pushl $3
	pushl $0
	pushl $0
	pushl $4
	pushl %ebx
	call *324(%esi)
	addl $28, %esp
	movl %eax, g_results+R_DRAW

	# EndScene() slot 41
	pushl %ebx
	call *164(%esi)
	addl $4, %esp
	movl %eax, g_results+R_END_SCENE

	# Present(0, 0, 0, 0) slot 17
	pushl $0
	pushl $0
	pushl $0
	pushl $0
	pushl %ebx
	call *68(%esi)
	addl $20, %esp
	movl %eax, g_results+R_PRESENT

	# Release resources, device, and IDirect3D9 (slot 2 on each vtable).
	movl g_results+R_TEXTURE, %ebx
	testl %ebx, %ebx
	jz .Lrel_tex_done
	movl (%ebx), %esi
	pushl %ebx
	call *8(%esi)
	addl $4, %esp
	movl %eax, g_results+R_REL_TEXTURE
.Lrel_tex_done:
	movl g_results+R_VB, %ebx
	testl %ebx, %ebx
	jz .Lrel_vb_done
	movl (%ebx), %esi
	pushl %ebx
	call *8(%esi)
	addl $4, %esp
	movl %eax, g_results+R_REL_VB
.Lrel_vb_done:
	movl g_results+R_IB, %ebx
	testl %ebx, %ebx
	jz .Lrel_ib_done
	movl (%ebx), %esi
	pushl %ebx
	call *8(%esi)
	addl $4, %esp
	movl %eax, g_results+R_REL_IB
.Lrel_ib_done:
	movl g_results+R_VS, %ebx
	testl %ebx, %ebx
	jz .Lrel_vs_done
	movl (%ebx), %esi
	pushl %ebx
	call *8(%esi)
	addl $4, %esp
	movl %eax, g_results+R_REL_VS
.Lrel_vs_done:
	movl g_results+R_PS, %ebx
	testl %ebx, %ebx
	jz .Lrel_ps_done
	movl (%ebx), %esi
	pushl %ebx
	call *8(%esi)
	addl $4, %esp
	movl %eax, g_results+R_REL_PS
.Lrel_ps_done:
	movl g_results+R_DECL, %ebx
	testl %ebx, %ebx
	jz .Lrel_decl_done
	movl (%ebx), %esi
	pushl %ebx
	call *8(%esi)
	addl $4, %esp
	movl %eax, g_results+R_REL_DECL
.Lrel_decl_done:
	movl g_results+R_DEVICE, %ebx
	testl %ebx, %ebx
	jz .Lrel_device_done
	movl (%ebx), %esi
	pushl %ebx
	call *8(%esi)
	addl $4, %esp
	movl %eax, g_results+R_REL_DEVICE
.Lrel_device_done:
	movl g_results+R_D3D9, %ebx
	testl %ebx, %ebx
	jz .Lrel_d3d9_done
	movl (%ebx), %esi
	pushl %ebx
	call *8(%esi)
	addl $4, %esp
	movl %eax, g_results+R_REL_D3D9
.Lrel_d3d9_done:

.Lfinish:
	# eax magic = adapterCount * 0x100 + 0x99 (expected 0x199).
	movl g_results+R_ADAPTER_COUNT, %eax
	shll $8, %eax
	addl $0x99, %eax

	popl %edi
	popl %esi
	popl %ebx
	leave
	ret
	.size run, .-run

	.data
	.balign 4
g_viewport:                   # D3DVIEWPORT9: X,Y,Width,Height,MinZ,MaxZ
	.long 0, 0, 64, 64
	.float 0.0, 1.0

	.balign 4
g_vertex_elements:            # D3DVERTEXELEMENT9[3], POSITION0 + TEXCOORD0
	.short 0, 0
	.byte 1, 0, 0, 0          # FLOAT2, DEFAULT, POSITION, 0
	.short 0, 8
	.byte 1, 0, 5, 0          # FLOAT2, DEFAULT, TEXCOORD, 0
	.short 0xff, 0
	.byte 0, 0, 0, 0          # D3DDECL_END

	.balign 4
g_vs_bytecode:                # vs_2_0 + END token
	.long 0xfffe0200, 0x0000ffff

	.balign 4
g_ps_bytecode:                # ps_2_0 + END token
	.long 0xffff0200, 0x0000ffff

	.balign 4
g_vertex_data:                # 3 vertices, stride 16: pos.xy, uv.xy, then pad
	.float 0.0, 0.6, 0.5, 0.0
	.float -0.6, -0.5, 0.0, 1.0
	.float 0.6, -0.5, 1.0, 1.0
	.long 0, 0, 0, 0

	.balign 4
g_indices:                    # uint16 index list [0,1,2] + pad to 8 bytes
	.short 0, 1, 2, 0

	.balign 4
g_tint:                       # ps_c0 tint uniform (0.25, 0.5, 0.75, 1.0)
	.float 0.25, 0.5, 0.75, 1.0

	.balign 4
g_tex_pixels:                 # 2x2 A8R8G8B8: red, green, blue, white (BGRA bytes)
	.byte 0x00, 0x00, 0xff, 0xff
	.byte 0x00, 0xff, 0x00, 0xff
	.byte 0xff, 0x00, 0x00, 0xff
	.byte 0xff, 0xff, 0xff, 0xff

	.bss
	.balign 4
	.globl g_present_params
g_present_params:
	.space 56
	.balign 16
	.globl g_results
g_results:
	.space 256
	.section .note.GNU-stack,"",@progbits
