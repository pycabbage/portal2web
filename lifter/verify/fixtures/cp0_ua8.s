.text
.globl ua_cmpxchg8b
.type ua_cmpxchg8b,@function
ua_cmpxchg8b:
  push %ebx
  push %esi
  push %edi
  movl 16(%esp), %esi
  movl 20(%esp), %eax
  movl 24(%esp), %edx
  movl 28(%esp), %ebx
  movl 32(%esp), %ecx
  lock cmpxchg8b (%esi)
  sete %al
  movzbl %al, %eax
  pop %edi
  pop %esi
  pop %ebx
  ret
.size ua_cmpxchg8b, .-ua_cmpxchg8b
