# CP3 D3D9 frame fixture (i386, freestanding).
# Layout: g_present_params=0x22000, g_results=0x22040.
	.include "lifter/verify/fixtures/asm_common.inc"
	.text
	.type Direct3DCreate9,@function
	.globl run
	.type run,@function
run:
	D3D_START
	VC0 160, g_results+16
	VC 168, g_results+20, 6, $0, $0x3f800000, $0xff00ff00, $1, $0, $0
	VC0 164, g_results+24
	VC 68, g_results+28, 4, $0, $0, $0, $0
.Lfinish:
	D3D_END 0x77
	.size run, .-run
	D3D_BSS 32
	.section .note.GNU-stack,"",@progbits
