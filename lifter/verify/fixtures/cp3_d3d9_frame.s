# CP3 end-to-end D3D9 fixture: Direct3DCreate9(32) -> GetAdapterCount ->
# CreateDevice -> BeginScene -> Clear -> EndScene -> Present through the
# D3D9 COM shim's lifter imports. i386, freestanding, no libc.
#
# Linked with -Ttext=0x10000 -Tdata=0x20000 -Tbss=0x22000 so the shared
# fixture test can read the .bss results block at the fixed addresses below:
#   g_present_params = 0x22000 (56 bytes, D3DPRESENT_PARAMETERS)
#   g_results        = 0x22040 (8 dwords)
#     +0  Direct3DCreate9 result (IDirect3D9*)
#     +4  GetAdapterCount result
#     +8  CreateDevice HRESULT
#     +12 IDirect3DDevice9* out
#     +16 BeginScene HRESULT
#     +20 Clear HRESULT
#     +24 EndScene HRESULT
#     +28 Present HRESULT
	.text
	.type Direct3DCreate9,@function
	.globl run
	.type run,@function
run:
	pushl %ebp
	movl %esp, %ebp
	pushl %ebx
	pushl %esi

	# Zeroed .bss present params; initialize the fields the shim reads.
	leal g_present_params, %ecx
	movl $64, 0(%ecx)          # BackBufferWidth
	movl $64, 4(%ecx)          # BackBufferHeight
	movl $21, 8(%ecx)          # BackBufferFormat = D3DFMT_A8R8G8B8
	movl $1, 12(%ecx)          # BackBufferCount
	movl $1, 24(%ecx)          # SwapEffect = D3DSWAPEFFECT_DISCARD
	movl $1, 32(%ecx)          # Windowed

	# IDirect3D9* Direct3DCreate9(UINT SDKVersion=32); standard cdecl import.
	pushl $32
	call Direct3DCreate9@PLT
	addl $4, %esp
	movl %eax, g_results+0
	testl %eax, %eax
	jz .Lfinish

	movl %eax, %ebx            # ebx = IDirect3D9*
	movl (%ebx), %esi          # esi = IDirect3D9 vtable

	# IDirect3D9::GetAdapterCount() slot 4
	pushl %ebx
	call *16(%esi)
	addl $4, %esp
	movl %eax, g_results+4

	# IDirect3D9::CreateDevice(Adapter=0, DeviceType=HAL(1), hFocusWindow=0,
	#   BehaviorFlags=0x20, pPresentationParameters, ppDevice) slot 15
	leal g_results+12, %eax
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
	movl %eax, g_results+8

	movl g_results+12, %eax    # IDirect3DDevice9*
	testl %eax, %eax
	jz .Lfinish
	movl %eax, %ebx            # ebx = IDirect3DDevice9*
	movl (%ebx), %esi          # esi = IDirect3DDevice9 vtable

	# IDirect3DDevice9::BeginScene() slot 40
	pushl %ebx
	call *160(%esi)
	addl $4, %esp
	movl %eax, g_results+16

	# IDirect3DDevice9::Clear(0, 0, D3DCLEAR_TARGET(1), 0xff00ff00,
	#   1.0f=0x3f800000, 0) slot 42
	pushl $0                   # Stencil
	pushl $0x3f800000          # Z
	pushl $0xff00ff00          # Color (ARGB)
	pushl $1                   # Flags = D3DCLEAR_TARGET
	pushl $0                   # pRects
	pushl $0                   # Count
	pushl %ebx                 # this
	call *168(%esi)
	addl $28, %esp
	movl %eax, g_results+20

	# IDirect3DDevice9::EndScene() slot 41
	pushl %ebx
	call *164(%esi)
	addl $4, %esp
	movl %eax, g_results+24

	# IDirect3DDevice9::Present(0, 0, 0, 0) slot 17
	pushl $0                   # pDirtyRegion
	pushl $0                   # hDestWindowOverride
	pushl $0                   # pDestRect
	pushl $0                   # pSourceRect
	pushl %ebx                 # this
	call *68(%esi)
	addl $20, %esp
	movl %eax, g_results+28

.Lfinish:
	# eax magic = adapterCount * 0x100 + 0x77 (expected 0x177).
	movl g_results+4, %eax
	shll $8, %eax
	addl $0x77, %eax

	popl %esi
	popl %ebx
	leave
	ret
	.size run, .-run

	.bss
	.balign 4
	.globl g_present_params
g_present_params:
	.space 56
	.balign 16
	.globl g_results
g_results:
	.space 32
	.section .note.GNU-stack,"",@progbits
