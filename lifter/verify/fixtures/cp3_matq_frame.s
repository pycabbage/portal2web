# CP3 MatQueue lifted pthread fixture (i386, freestanding).
# Layout: g_present_params=0x22000, g_results=0x22040.
	.include "lifter/verify/fixtures/asm_common.inc"
	.text
	.type Direct3DCreate9,@function
	.type pthread_create,@function
	.type pthread_join,@function
	.type pthread_self,@function
	.globl run
	.type run,@function
run:
	D3D_START
	movl %eax, g_device
	movl $1, g_skip_dummy
	cmpl $1, g_skip_dummy
	je .Lskip_dummy
	pushl $0
	call matq_entry
	addl $4, %esp
.Lskip_dummy:
	call pthread_self@PLT
	movl %eax, g_main_tid
	movl %eax, g_results+32
	leal g_tid, %eax
	leal matq_entry, %ecx
	pushl $0x1234
	pushl %ecx
	pushl $0
	pushl %eax
	call pthread_create@PLT
	addl $16, %esp
	movl %eax, g_results+16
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
	movl g_device, %ebx
	testl %ebx, %ebx
	jz .Lfinish
	movl (%ebx), %esi
	VC 68, g_results+48, 4, $0, $0, $0, $0
.Lfinish:
	D3D_END 0x77
	.size run, .-run
	.globl matq_entry
	.hidden matq_entry
	.type matq_entry,@function
matq_entry:
	pushl %ebp
	movl %esp, %ebp
	pushl %ebx
	pushl %esi
	pushl %edi
	movl 8(%ebp), %edi
	movl %edi, g_matq_arg
	call pthread_self@PLT
	movl %eax, g_matq_tid
	movl g_device, %ebx
	testl %ebx, %ebx
	jz .Lmatq_finish
	movl (%ebx), %esi
	VC0 160, g_results+36
	VC 168, g_results+40, 6, $0, $0x3f800000, $0xff0000ff, $1, $0, $0
	VC0 164, g_results+44
.Lmatq_finish:
	movl %edi, %eax
	addl $0x30, %eax
	popl %edi
	popl %esi
	popl %ebx
	leave
	ret
	.size matq_entry, .-matq_entry
	MATQ_BSS
	.section .note.GNU-stack,"",@progbits
