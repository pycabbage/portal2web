.macro FN name
	.globl \name
	.type \name,@function
\name:
.endm
.macro PTR name, val
	.globl \name
\name:
	.long \val
.endm
.macro VC off, res, n, args:vararg
	.irp a, \args
	pushl \a
	.endr
	pushl %ebx
	call *\off(%esi)
	addl $(4+4*\n), %esp
	movl %eax, \res
.endm
.macro VC0 off, res
	pushl %ebx
	call *\off(%esi)
	addl $4, %esp
	movl %eax, \res
.endm
.macro CHK off
	cmpl $0, g_results+\off
	je .Lfinish
.endm
.macro LOAD off
	movl g_results+\off, %ebx
	movl (%ebx), %esi
.endm
.macro CPY ptr, src, n
	movl g_results+\ptr, %edi
	leal \src, %esi
	.set o\@, 0
	.rept \n
	movl o\@(%esi), %eax
	movl %eax, o\@(%edi)
	.set o\@, o\@+4
	.endr
.endm
.macro REL poff, roff
	LOAD \poff
	pushl %ebx
	call *8(%esi)
	addl $4, %esp
	movl %eax, g_results+\roff
.endm
.macro LOCKED obj, pp, lr, ur, src, n
	LOAD \obj
	leal g_results+\pp, %eax
	VC 44, g_results+\lr, 4, $0, %eax, $0, $0
	testl %eax, %eax
	jnz .Llk\@
	CPY \pp, \src, \n
.Llk\@:
	LOAD \obj
	VC0 48, g_results+\ur
.endm
.macro D3D_START
	pushl %ebp
	movl %esp, %ebp
	pushl %ebx
	pushl %esi
	pushl %edi
	leal g_present_params, %ecx
	movl $64, 0(%ecx)
	movl $64, 4(%ecx)
	movl $21, 8(%ecx)
	movl $1, 12(%ecx)
	movl $1, 24(%ecx)
	movl $1, 32(%ecx)
	pushl $32
	call Direct3DCreate9@PLT
	addl $4, %esp
	movl %eax, g_results+0
	testl %eax, %eax
	jz .Lfinish
	movl %eax, %ebx
	movl (%ebx), %esi
	VC0 16, g_results+4
	leal g_results+12, %eax
	leal g_present_params, %ecx
	VC 60, g_results+8, 6, %eax, %ecx, $0x20, $0, $1, $0
	movl g_results+12, %eax
	testl %eax, %eax
	jz .Lfinish
	movl %eax, %ebx
	movl (%ebx), %esi
.endm
.macro D3D_END magic
	movl g_results+4, %eax
	shll $8, %eax
	addl $\magic, %eax
	popl %edi
	popl %esi
	popl %ebx
	leave
	ret
.endm
.macro D3D_BSS rsize
	.bss
	.balign 4
	.globl g_present_params
g_present_params:
	.space 56
	.balign 16
	.globl g_results
g_results:
	.space \rsize
.endm
.macro GLB name, size
	.globl \name
\name:
	.space \size
.endm
.macro DRAW_DATA
	.data
	.balign 4
g_viewport:
	.long 0, 0, 64, 64
	.float 0.0, 1.0
g_vertex_elements:
	.quad 0x0000000100000000
	.quad 0x0005000100080000
	.quad 0x00000000000000ff
g_vs_bytecode:
	.long 0xfffe0200, 0x0000ffff
g_ps_bytecode:
	.long 0xffff0200, 0x0000ffff
g_vertex_data:
	.float 0.0, 0.6, 0.5, 0.0
	.float -0.6, -0.5, 0.0, 1.0
	.float 0.6, -0.5, 1.0, 1.0
	.long 0, 0, 0, 0
g_indices:
	.short 0, 1, 2, 0
g_tint:
	.float 0.25, 0.5, 0.75, 1.0
g_tex_pixels:
	.byte 0, 0, 255, 255, 0, 255, 0, 255
	.byte 255, 0, 0, 255, 255, 255, 255, 255
.endm
.macro MATQ_BSS
	D3D_BSS 64
	GLB g_device, 4
	GLB g_tid, 4
	GLB g_thread_result, 4
	GLB g_matq_tid, 4
	GLB g_main_tid, 4
	GLB g_matq_arg, 4
	GLB g_skip_dummy, 4
.endm
