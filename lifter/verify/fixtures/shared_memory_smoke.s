.text
.globl smoke_inc
.type smoke_inc,@function
smoke_inc:
  lock incl target_init
  movl target_init, %eax
  ret
.size smoke_inc, .-smoke_inc
.data
.globl target_init
target_init: .long 41
