# CP3 MatQueue lifted pthread fixture: Worker Pool thread dispatch via
# p2w_has_addr/p2w_invoke. Root run() creates a D3D9 device on thread 0, spawns
# pthread matq_entry(arg=0x1234), joins it, then calls Present(). matq_entry()
# calls pthread_self and issues BeginScene/Clear/EndScene through the D3D9 COM
# vtable/external trampoline range, returning arg + 0x30 (0x1264). i386,
# freestanding, no libc.
#
# Linked with -Ttext=0x10000 -Tdata=0x20000 -Tbss=0x22000 so the shared
# fixture test can read the fixed .bss control/results block:
#   g_present_params = 0x22000 (56 bytes, D3DPRESENT_PARAMETERS)
#   g_results        = 0x22040 (16 dwords)
#     +0  Direct3DCreate9 result (IDirect3D9*)
#     +4  GetAdapterCount result
#     +8  CreateDevice HRESULT
#     +12 IDirect3DDevice9* out
#     +16 pthread_create HRESULT
#     +20 pthread_join HRESULT
#     +24 thread result (g_thread_result, expected 0x1264)
#     +28 matq pthread_self tid
#     +32 main pthread_self tid
#     +36 matq BeginScene HRESULT
#     +40 matq Clear HRESULT
#     +44 matq EndScene HRESULT
#     +48 Present HRESULT
#   g_device         = 0x22080 (also g_results+12)
#   g_tid            = 0x22084
#   g_thread_result  = 0x22088 (also g_results+24)
#   g_matq_tid       = 0x2208c (also g_results+28)
#   g_main_tid       = 0x22090 (also g_results+32)
#   g_matq_arg       = 0x22094
#   g_skip_dummy     = 0x22098
	.text
	.type Direct3DCreate9,@function
	.type pthread_create,@function
	.type pthread_join,@function
	.type pthread_self,@function
	.globl run
	.type run,@function
run:
	pushl %ebp
	movl %esp, %ebp
	pushl %ebx
	pushl %esi
	pushl %edi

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
	movl %eax, g_device

	# Dead-but-lifted direct reference to matq_entry so the lifter's call BFS
	# includes matq_entry in the lifted function set (p2w_has_addr==1), while
	# runtime execution skips the direct call via the conditional jump.
	movl $1, g_skip_dummy
	cmpl $1, g_skip_dummy
	je .Lskip_dummy
	pushl $0
	call matq_entry
	addl $4, %esp
.Lskip_dummy:

	# Main thread pthread_self() for tid comparison.
	call pthread_self@PLT
	movl %eax, g_main_tid
	movl %eax, g_results+32

	# pthread_create(&g_tid, 0, matq_entry, 0x1234)
	leal g_tid, %eax
	leal matq_entry, %ecx
	pushl $0x1234
	pushl %ecx
	pushl $0
	pushl %eax
	call pthread_create@PLT
	addl $16, %esp
	movl %eax, g_results+16

	# pthread_join(g_tid, &g_thread_result)
	leal g_thread_result, %eax
	movl g_tid, %ecx
	pushl %eax
	pushl %ecx
	call pthread_join@PLT
	addl $8, %esp
	movl %eax, g_results+20
	movl g_thread_result, %eax
	movl %eax, g_results+24
	movl g_matq_tid, %eax
	movl %eax, g_results+28

	# IDirect3DDevice9::Present(0, 0, 0, 0) slot 17
	movl g_device, %ebx
	testl %ebx, %ebx
	jz .Lfinish
	movl (%ebx), %esi
	pushl $0                   # pDirtyRegion
	pushl $0                   # hDestWindowOverride
	pushl $0                   # pDestRect
	pushl $0                   # pSourceRect
	pushl %ebx                 # this
	call *68(%esi)
	addl $20, %esp
	movl %eax, g_results+48

.Lfinish:
	# eax magic = adapterCount * 0x100 + 0x77 (expected 0x177).
	movl g_results+4, %eax
	shll $8, %eax
	addl $0x77, %eax

	popl %edi
	popl %esi
	popl %ebx
	leave
	ret
	.size run, .-run

	# Worker thread entry: pthread_create start routine, invoked through the
	# lifted p2w_invoke(entry_addr, arg) dispatch in the Worker Pool.
	.globl matq_entry
	.hidden matq_entry
	.type matq_entry,@function
matq_entry:
	pushl %ebp
	movl %esp, %ebp
	pushl %ebx
	pushl %esi
	pushl %edi
	movl 8(%ebp), %edi         # void* arg
	movl %edi, g_matq_arg

	call pthread_self@PLT
	movl %eax, g_matq_tid

	movl g_device, %ebx
	testl %ebx, %ebx
	jz .Lmatq_finish
	movl (%ebx), %esi          # esi = IDirect3DDevice9 vtable

	# IDirect3DDevice9::BeginScene() slot 40
	pushl %ebx
	call *160(%esi)
	addl $4, %esp
	movl %eax, g_results+36

	# IDirect3DDevice9::Clear(0, 0, D3DCLEAR_TARGET(1), 0xff0000ff,
	#   1.0f=0x3f800000, 0) slot 42
	pushl $0                   # Stencil
	pushl $0x3f800000          # Z
	pushl $0xff0000ff          # Color (ARGB blue)
	pushl $1                   # Flags = D3DCLEAR_TARGET
	pushl $0                   # pRects
	pushl $0                   # Count
	pushl %ebx                 # this
	call *168(%esi)
	addl $28, %esp
	movl %eax, g_results+40

	# IDirect3DDevice9::EndScene() slot 41
	pushl %ebx
	call *164(%esi)
	addl $4, %esp
	movl %eax, g_results+44

.Lmatq_finish:
	# Deterministic thread result: arg (0x1234) + 0x30 = 0x1264.
	movl %edi, %eax
	addl $0x30, %eax
	popl %edi
	popl %esi
	popl %ebx
	leave
	ret
	.size matq_entry, .-matq_entry

	.bss
	.balign 4
	.globl g_present_params
g_present_params:
	.space 56
	.balign 16
	.globl g_results
g_results:
	.space 64
	.globl g_device
g_device:
	.space 4
	.globl g_tid
g_tid:
	.space 4
	.globl g_thread_result
g_thread_result:
	.space 4
	.globl g_matq_tid
g_matq_tid:
	.space 4
	.globl g_main_tid
g_main_tid:
	.space 4
	.globl g_matq_arg
g_matq_arg:
	.space 4
	.globl g_skip_dummy
g_skip_dummy:
	.space 4
	.section .note.GNU-stack,"",@progbits
