# CP3 D3D9 indexed-draw fixture (i386, freestanding).
# Layout: g_present_params=0x22000, g_results=0x22040.
	.include "lifter/verify/fixtures/asm_common.inc"
	.text
	.type Direct3DCreate9,@function
	.globl run
	.type run,@function
run:
	D3D_START
	VC0 160, g_results+16
	VC 168, g_results+20, 6, $0, $0x3f800000, $0xff1a2b4a, $1, $0, $0
	leal g_results+28, %eax
	leal g_vs_bytecode, %ecx
	VC 360, g_results+24, 2, %eax, %ecx
	CHK 28
	leal g_results+36, %eax
	leal g_ps_bytecode, %ecx
	VC 396, g_results+32, 2, %eax, %ecx
	CHK 36
	leal g_results+44, %eax
	VC 104, g_results+40, 6, $0, %eax, $0, $0, $0, $64
	CHK 44
	LOCKED 44, 212, 48, 52, g_vertex_data, 16
	LOAD 12
	leal g_results+60, %eax
	VC 108, g_results+56, 6, $0, %eax, $0, $101, $0, $8
	CHK 60
	LOCKED 60, 216, 64, 68, g_indices, 2
	LOAD 12
	leal g_results+76, %eax
	VC 92, g_results+72, 8, $0, %eax, $1, $21, $0, $1, $2, $2
	CHK 76
	LOAD 76
	leal g_results+84, %eax
	VC 72, g_results+80, 2, %eax, $0
	CHK 84
	LOAD 84
	leal g_results+220, %eax
	VC 52, g_results+88, 3, $0, $0, %eax
	testl %eax, %eax
	jnz .Ltex_done
	CPY 224, g_tex_pixels, 4
.Ltex_done:
	LOAD 84
	VC0 56, g_results+92
	VC0 8, g_results+96
	LOAD 12
	leal g_results+104, %eax
	leal g_vertex_elements, %ecx
	VC 340, g_results+100, 2, %eax, %ecx
	CHK 104
	VC 344, g_results+108, 1, g_results+104
	VC 224, g_results+112, 2, $1, $22
	VC 224, g_results+116, 2, $0, $7
	VC 224, g_results+120, 2, $0, $27
	leal g_viewport, %ecx
	VC 184, g_results+124, 1, %ecx
	VC 364, g_results+128, 1, g_results+28
	VC 400, g_results+132, 1, g_results+36
	leal g_tint, %ecx
	VC 408, g_results+136, 3, $1, %ecx, $0
	VC 256, g_results+140, 2, g_results+76, $0
	VC 272, g_results+144, 3, $2, $5, $0
	VC 272, g_results+148, 3, $2, $6, $0
	VC 272, g_results+152, 3, $3, $1, $0
	VC 272, g_results+156, 3, $3, $2, $0
	VC 440, g_results+160, 4, $16, $0, g_results+44, $0
	VC 456, g_results+164, 2, $0, g_results+60
	VC 324, g_results+168, 6, $1, $0, $3, $0, $0, $4
	VC0 164, g_results+172
	VC 68, g_results+176, 4, $0, $0, $0, $0
	REL 76, 180
	REL 44, 184
	REL 60, 188
	REL 28, 192
	REL 36, 196
	REL 104, 200
	REL 12, 204
	REL 0, 208
.Lfinish:
	D3D_END 0x99
	.size run, .-run
	DRAW_DATA
	D3D_BSS 256
	.section .note.GNU-stack,"",@progbits
