	.include "lifter/verify/fixtures/asm_common.inc"
	.text
FN ext_call
	push %ebp
	mov %esp, %ebp
	push %ebx
	mov 8(%ebp), %eax
	push 16(%ebp)
	push 12(%ebp)
	push %eax
	call *g_ext_fnptr
FN ext_after_call
	add $12, %esp
	mov %esp, g_esp_after_call
	add 8(%ebp), %eax
	add 12(%ebp), %eax
	add 16(%ebp), %eax
	mov %eax, g_result
	pop %ebx
	pop %ebp
	ret
	.size ext_call, .-ext_call
FN internal_target
	mov 4(%esp), %eax
	add $0x55, %eax
	ret
	.size internal_target, .-internal_target
FN internal_ptr_call
	push %ebp
	mov %esp, %ebp
	push 8(%ebp)
	call *g_internal_fnptr
	add $4, %esp
	push %eax
	push 8(%ebp)
	call internal_target
	add $4, %esp
	add (%esp), %eax
	add $4, %esp
	leave
	ret
	.size internal_ptr_call, .-internal_ptr_call
FN direct_ext_call
	push %ebp
	mov %esp, %ebp
	push 12(%ebp)
	push 8(%ebp)
	call ext_direct_target
FN direct_after_call
	add $8, %esp
	add 8(%ebp), %eax
	leave
	ret
	.size direct_ext_call, .-direct_ext_call
	.set ext_direct_target, 0x6d000020
	.data
	.align 4
PTR g_ext_fnptr, 0x6d000010
PTR g_internal_fnptr, internal_target
PTR g_result, 0
PTR g_esp_after_call, 0
	.section .note.GNU-stack,"",@progbits
