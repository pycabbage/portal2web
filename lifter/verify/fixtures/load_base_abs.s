	.include "lifter/verify/fixtures/asm_common.inc"
	.text
FN lb_abs_const
	movl $g_value, %eax
	ret
	.size lb_abs_const, .-lb_abs_const
FN lb_abs_load
	movl g_value, %eax
	ret
	.size lb_abs_load, .-lb_abs_load
FN lb_abs_store
	movl 4(%esp), %eax
	movl %eax, g_value
	ret
	.size lb_abs_store, .-lb_abs_store
FN lb_rel_call
	push %ebp
	mov %esp, %ebp
	push 8(%ebp)
	call lb_add
	add $1, %eax
	leave
	ret
	.size lb_rel_call, .-lb_rel_call
FN lb_branch
	movl 4(%esp), %eax
	test %eax, %eax
	jle .Lb_else
	movl $10, %eax
	jmp .Lb_end
.Lb_else:
	movl $20, %eax
.Lb_end:
	ret
	.size lb_branch, .-lb_branch
FN lb_jmp_tab
	movl 4(%esp), %eax
	cmpl $2, %eax
	ja .Lt_def
	jmp *tab(,%eax,4)
.Lt_0: movl $100, %eax
	ret
.Lt_1: movl $101, %eax
	ret
.Lt_2: movl $102, %eax
	ret
.Lt_def: movl $200, %eax
	ret
	.size lb_jmp_tab, .-lb_jmp_tab
	.section .data.rel.ro,"aw",@progbits
	.align 4
tab:
	.long .Lt_0, .Lt_1, .Lt_2
	.section .note.GNU-stack,"",@progbits
