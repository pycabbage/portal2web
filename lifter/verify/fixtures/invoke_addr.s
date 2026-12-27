	.type call_host,@function
	.text
	.globl add_arg
	.type add_arg,@function
add_arg:
	movl 4(%esp), %eax
	addl $0x1234, %eax
	ret
	.size add_arg, .-add_arg

	.globl helper_add
	.type helper_add,@function
helper_add:
	movl 4(%esp), %eax
	addl $0x10, %eax
	ret
	.size helper_add, .-helper_add

	.globl stack_calc
	.type stack_calc,@function
stack_calc:
	pushl %ebp
	movl %esp, %ebp
	subl $16, %esp
	movl 8(%ebp), %eax
	movl %eax, -4(%ebp)
	addl $3, -4(%ebp)
	pushl -4(%ebp)
	call helper_add
	addl $4, %esp
	movl %eax, -8(%ebp)
	addl $5, -8(%ebp)
	movl -8(%ebp), %eax
	leave
	ret
	.size stack_calc, .-stack_calc

	.globl root
	.type root,@function
root:
	pushl %ebp
	movl %esp, %ebp
	cmpl $1, g_skip_calls
	je .Lskip_calls
	# Dead at runtime (g_skip_calls=1) but still lifted so add_arg,
	# stack_calc and helper_add are reachable from root in the BFS.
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
	.globl g_skip_calls
g_skip_calls:
	.long 1
	.globl g_root_result
g_root_result:
	.long 0
	.section .note.GNU-stack,"",@progbits
