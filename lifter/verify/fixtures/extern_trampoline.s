	.text
	.globl ext_call
	.type ext_call,@function
ext_call:
	push %ebp
	mov %esp, %ebp
	push %ebx
	mov 8(%ebp), %eax
	mov 12(%ebp), %ecx
	mov 16(%ebp), %edx
	push %edx
	push %ecx
	push %eax
	call *g_ext_fnptr
	.globl ext_after_call
	.type ext_after_call,@function
ext_after_call:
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

	.globl internal_target
	.type internal_target,@function
internal_target:
	mov 4(%esp), %eax
	add $0x55, %eax
	ret
	.size internal_target, .-internal_target

	.globl internal_ptr_call
	.type internal_ptr_call,@function
internal_ptr_call:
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

	.globl direct_ext_call
	.type direct_ext_call,@function
direct_ext_call:
	push %ebp
	mov %esp, %ebp
	push 12(%ebp)
	push 8(%ebp)
	call ext_direct_target
	.globl direct_after_call
	.type direct_after_call,@function
direct_after_call:
	add $8, %esp
	add 8(%ebp), %eax
	leave
	ret
	.size direct_ext_call, .-direct_ext_call
	.set ext_direct_target, 0x6d000020

	.data
	.align 4
	.globl g_ext_fnptr
g_ext_fnptr:
	.long 0x6d000010
	.globl g_internal_fnptr
g_internal_fnptr:
	.long internal_target
	.globl g_result
g_result:
	.long 0
	.globl g_esp_after_call
g_esp_after_call:
	.long 0
	.section .note.GNU-stack,"",@progbits
