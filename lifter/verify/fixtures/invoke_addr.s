	.include "lifter/verify/fixtures/asm_common.inc"
	.text
	.type call_host,@function
FN add_arg
	movl 4(%esp), %eax
	addl $0x1234, %eax
	ret
	.size add_arg, .-add_arg
FN helper_add
	movl 4(%esp), %eax
	addl $0x10, %eax
	ret
	.size helper_add, .-helper_add
FN stack_calc
	pushl %ebp
	movl %esp, %ebp
	subl $16, %esp
	movl 8(%ebp), %eax
	movl %eax, -4(%ebp)
	addl $3, -4(%ebp)
	pushl -4(%ebp)
	call helper_add
	movl %eax, -8(%ebp)
	addl $5, -8(%ebp)
	movl -8(%ebp), %eax
	leave
	ret
	.size stack_calc, .-stack_calc
FN root
	pushl %ebp
	movl %esp, %ebp
	cmpl $1, g_skip_calls
	je .Lskip_calls
	pushl $0
	call add_arg
	addl $4, %esp
	pushl $0
	call stack_calc
	addl $4, %esp
.Lskip_calls:
	pushl $0x40
	call call_host
	addl $4, %esp
	addl 8(%ebp), %eax
	movl %eax, g_root_result
	leave
	ret
	.size root, .-root
	.data
	.align 4
PTR g_skip_calls, 1
PTR g_root_result, 0
	.section .note.GNU-stack,"",@progbits
