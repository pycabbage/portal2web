.text
.globl big_read
.type big_read,@function
big_read:
  movl big_magic, %eax
  ret
.size big_read, .-big_read
.section .rodata
.space 0x1100000, 0x5a
.section .data
.align 4
.globl big_magic
big_magic:
  .long 0x1234abcd
.section .note.GNU-stack,"",@progbits
