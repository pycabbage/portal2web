.text
.globl a_add8
.type a_add8,@function
a_add8:
  lock addb %bl, t8
  ret
.size a_add8, .-a_add8
.globl a_add16
.type a_add16,@function
a_add16:
  lock addw %bx, t16
  ret
.size a_add16, .-a_add16
.globl a_add32
.type a_add32,@function
a_add32:
  lock addl %ebx, t32
  ret
.size a_add32, .-a_add32
.globl a_or8
.type a_or8,@function
a_or8:
  lock orb %bl, t8
  ret
.size a_or8, .-a_or8
.globl a_or16
.type a_or16,@function
a_or16:
  lock orw %bx, t16
  ret
.size a_or16, .-a_or16
.globl a_or32
.type a_or32,@function
a_or32:
  lock orl %ebx, t32
  ret
.size a_or32, .-a_or32
.globl a_and8
.type a_and8,@function
a_and8:
  lock andb %bl, t8
  ret
.size a_and8, .-a_and8
.globl a_and16
.type a_and16,@function
a_and16:
  lock andw %bx, t16
  ret
.size a_and16, .-a_and16
.globl a_and32
.type a_and32,@function
a_and32:
  lock andl %ebx, t32
  ret
.size a_and32, .-a_and32
.globl a_sub8
.type a_sub8,@function
a_sub8:
  lock subb %bl, t8
  ret
.size a_sub8, .-a_sub8
.globl a_sub16
.type a_sub16,@function
a_sub16:
  lock subw %bx, t16
  ret
.size a_sub16, .-a_sub16
.globl a_sub32
.type a_sub32,@function
a_sub32:
  lock subl %ebx, t32
  ret
.size a_sub32, .-a_sub32
.globl a_xor8
.type a_xor8,@function
a_xor8:
  lock xorb %bl, t8
  ret
.size a_xor8, .-a_xor8
.globl a_xor16
.type a_xor16,@function
a_xor16:
  lock xorw %bx, t16
  ret
.size a_xor16, .-a_xor16
.globl a_xor32
.type a_xor32,@function
a_xor32:
  lock xorl %ebx, t32
  ret
.size a_xor32, .-a_xor32
.globl a_adc8
.type a_adc8,@function
a_adc8:
  lock adcb %bl, t8
  ret
.size a_adc8, .-a_adc8
.globl a_adc16
.type a_adc16,@function
a_adc16:
  lock adcw %bx, t16
  ret
.size a_adc16, .-a_adc16
.globl a_adc32
.type a_adc32,@function
a_adc32:
  lock adcl %ebx, t32
  ret
.size a_adc32, .-a_adc32
.globl a_sbb8
.type a_sbb8,@function
a_sbb8:
  lock sbbb %bl, t8
  ret
.size a_sbb8, .-a_sbb8
.globl a_sbb16
.type a_sbb16,@function
a_sbb16:
  lock sbbw %bx, t16
  ret
.size a_sbb16, .-a_sbb16
.globl a_sbb32
.type a_sbb32,@function
a_sbb32:
  lock sbbl %ebx, t32
  ret
.size a_sbb32, .-a_sbb32
.globl a_add8_hi
.type a_add8_hi,@function
a_add8_hi:
  lock addb %bh, t8
  ret
.size a_add8_hi, .-a_add8_hi
.globl a_add32_imm
.type a_add32_imm,@function
a_add32_imm:
  lock addl $0x1234, t32
  ret
.size a_add32_imm, .-a_add32_imm
.globl a_inc8
.type a_inc8,@function
a_inc8:
  lock incb t8
  ret
.size a_inc8, .-a_inc8
.globl a_inc16
.type a_inc16,@function
a_inc16:
  lock incw t16
  ret
.size a_inc16, .-a_inc16
.globl a_inc32
.type a_inc32,@function
a_inc32:
  lock incl t32
  ret
.size a_inc32, .-a_inc32
.globl a_dec8
.type a_dec8,@function
a_dec8:
  lock decb t8
  ret
.size a_dec8, .-a_dec8
.globl a_dec16
.type a_dec16,@function
a_dec16:
  lock decw t16
  ret
.size a_dec16, .-a_dec16
.globl a_dec32
.type a_dec32,@function
a_dec32:
  lock decl t32
  ret
.size a_dec32, .-a_dec32
.globl a_neg8
.type a_neg8,@function
a_neg8:
  lock negb t8
  ret
.size a_neg8, .-a_neg8
.globl a_neg16
.type a_neg16,@function
a_neg16:
  lock negw t16
  ret
.size a_neg16, .-a_neg16
.globl a_neg32
.type a_neg32,@function
a_neg32:
  lock negl t32
  ret
.size a_neg32, .-a_neg32
.globl a_not8
.type a_not8,@function
a_not8:
  lock notb t8
  ret
.size a_not8, .-a_not8
.globl a_not16
.type a_not16,@function
a_not16:
  lock notw t16
  ret
.size a_not16, .-a_not16
.globl a_not32
.type a_not32,@function
a_not32:
  lock notl t32
  ret
.size a_not32, .-a_not32
.globl a_xadd8
.type a_xadd8,@function
a_xadd8:
  lock xaddb %bl, t8
  ret
.size a_xadd8, .-a_xadd8
.globl a_xchg8
.type a_xchg8,@function
a_xchg8:
  xchgb %bl, t8
  ret
.size a_xchg8, .-a_xchg8
.globl a_xchg_lock8
.type a_xchg_lock8,@function
a_xchg_lock8:
  lock xchgb %bl, t8
  ret
.size a_xchg_lock8, .-a_xchg_lock8
.globl a_cmpxchg8
.type a_cmpxchg8,@function
a_cmpxchg8:
  lock cmpxchgb %bl, t8
  ret
.size a_cmpxchg8, .-a_cmpxchg8
.globl a_xadd16
.type a_xadd16,@function
a_xadd16:
  lock xaddw %bx, t16
  ret
.size a_xadd16, .-a_xadd16
.globl a_xchg16
.type a_xchg16,@function
a_xchg16:
  xchgw %bx, t16
  ret
.size a_xchg16, .-a_xchg16
.globl a_xchg_lock16
.type a_xchg_lock16,@function
a_xchg_lock16:
  lock xchgw %bx, t16
  ret
.size a_xchg_lock16, .-a_xchg_lock16
.globl a_cmpxchg16
.type a_cmpxchg16,@function
a_cmpxchg16:
  lock cmpxchgw %bx, t16
  ret
.size a_cmpxchg16, .-a_cmpxchg16
.globl a_xadd32
.type a_xadd32,@function
a_xadd32:
  lock xaddl %ebx, t32
  ret
.size a_xadd32, .-a_xadd32
.globl a_xchg32
.type a_xchg32,@function
a_xchg32:
  xchgl %ebx, t32
  ret
.size a_xchg32, .-a_xchg32
.globl a_xchg_lock32
.type a_xchg_lock32,@function
a_xchg_lock32:
  lock xchgl %ebx, t32
  ret
.size a_xchg_lock32, .-a_xchg_lock32
.globl a_cmpxchg32
.type a_cmpxchg32,@function
a_cmpxchg32:
  lock cmpxchgl %ebx, t32
  ret
.size a_cmpxchg32, .-a_cmpxchg32
.globl a_xchg8_hi
.type a_xchg8_hi,@function
a_xchg8_hi:
  xchgb %bh, t8
  ret
.size a_xchg8_hi, .-a_xchg8_hi
.globl a_bts16_r
.type a_bts16_r,@function
a_bts16_r:
  lock btsw %cx, t16
  ret
.size a_bts16_r, .-a_bts16_r
.globl a_bts16_i
.type a_bts16_i,@function
a_bts16_i:
  lock btsw $13, t16
  ret
.size a_bts16_i, .-a_bts16_i
.globl a_btr16_r
.type a_btr16_r,@function
a_btr16_r:
  lock btrw %cx, t16
  ret
.size a_btr16_r, .-a_btr16_r
.globl a_btr16_i
.type a_btr16_i,@function
a_btr16_i:
  lock btrw $5, t16
  ret
.size a_btr16_i, .-a_btr16_i
.globl a_btc16_r
.type a_btc16_r,@function
a_btc16_r:
  lock btcw %cx, t16
  ret
.size a_btc16_r, .-a_btc16_r
.globl a_btc16_i
.type a_btc16_i,@function
a_btc16_i:
  lock btcw $31, t16
  ret
.size a_btc16_i, .-a_btc16_i
.globl a_bts32_r
.type a_bts32_r,@function
a_bts32_r:
  lock btsl %ecx, t32
  ret
.size a_bts32_r, .-a_bts32_r
.globl a_bts32_i
.type a_bts32_i,@function
a_bts32_i:
  lock btsl $13, t32
  ret
.size a_bts32_i, .-a_bts32_i
.globl a_btr32_r
.type a_btr32_r,@function
a_btr32_r:
  lock btrl %ecx, t32
  ret
.size a_btr32_r, .-a_btr32_r
.globl a_btr32_i
.type a_btr32_i,@function
a_btr32_i:
  lock btrl $5, t32
  ret
.size a_btr32_i, .-a_btr32_i
.globl a_btc32_r
.type a_btc32_r,@function
a_btc32_r:
  lock btcl %ecx, t32
  ret
.size a_btc32_r, .-a_btc32_r
.globl a_btc32_i
.type a_btc32_i,@function
a_btc32_i:
  lock btcl $31, t32
  ret
.size a_btc32_i, .-a_btc32_i
.globl a_bt32_r
.type a_bt32_r,@function
a_bt32_r:
  btl %ecx, t32
  ret
.size a_bt32_r, .-a_bt32_r
.globl a_cmpxchg8b
.type a_cmpxchg8b,@function
a_cmpxchg8b:
  lock cmpxchg8b t64
  ret
.size a_cmpxchg8b, .-a_cmpxchg8b
.globl a_cmpxchg8b_nolock
.type a_cmpxchg8b_nolock,@function
a_cmpxchg8b_nolock:
  cmpxchg8b t64
  ret
.size a_cmpxchg8b_nolock, .-a_cmpxchg8b_nolock
.globl r_xadd8
.type r_xadd8,@function
r_xadd8:
  xaddb %bl, %cl
  ret
.size r_xadd8, .-r_xadd8
.globl r_cmpxchg8
.type r_cmpxchg8,@function
r_cmpxchg8:
  cmpxchgb %bl, %cl
  ret
.size r_cmpxchg8, .-r_cmpxchg8
.globl r_xadd16
.type r_xadd16,@function
r_xadd16:
  xaddw %bx, %cx
  ret
.size r_xadd16, .-r_xadd16
.globl r_cmpxchg16
.type r_cmpxchg16,@function
r_cmpxchg16:
  cmpxchgw %bx, %cx
  ret
.size r_cmpxchg16, .-r_cmpxchg16
.globl r_xadd32
.type r_xadd32,@function
r_xadd32:
  xaddl %ebx, %ecx
  ret
.size r_xadd32, .-r_xadd32
.globl r_cmpxchg32
.type r_cmpxchg32,@function
r_cmpxchg32:
  cmpxchgl %ebx, %ecx
  ret
.size r_cmpxchg32, .-r_cmpxchg32
.globl r_cmpxchg32_eq
.type r_cmpxchg32_eq,@function
r_cmpxchg32_eq:
  movl $0x12345678, %eax
  movl $0x12345678, %ecx
  movl $0x9abcdef0, %ebx
  cmpxchgl %ebx, %ecx
  ret
.size r_cmpxchg32_eq, .-r_cmpxchg32_eq
.globl r_cmpxchg32_ne
.type r_cmpxchg32_ne,@function
r_cmpxchg32_ne:
  movl $0x12345678, %eax
  movl $0x11111111, %ecx
  movl $0x9abcdef0, %ebx
  cmpxchgl %ebx, %ecx
  ret
.size r_cmpxchg32_ne, .-r_cmpxchg32_ne
.globl r_bt16
.type r_bt16,@function
r_bt16:
  btw %bx, %cx
  ret
.size r_bt16, .-r_bt16
.globl r_bt16_i
.type r_bt16_i,@function
r_bt16_i:
  btw $13, %cx
  ret
.size r_bt16_i, .-r_bt16_i
.globl r_bts16
.type r_bts16,@function
r_bts16:
  btsw %bx, %cx
  ret
.size r_bts16, .-r_bts16
.globl r_btr16
.type r_btr16,@function
r_btr16:
  btrw %bx, %cx
  ret
.size r_btr16, .-r_btr16
.globl r_btc16
.type r_btc16,@function
r_btc16:
  btcw %bx, %cx
  ret
.size r_btc16, .-r_btc16
.globl r_bt32
.type r_bt32,@function
r_bt32:
  btl %ebx, %ecx
  ret
.size r_bt32, .-r_bt32
.globl r_bt32_i
.type r_bt32_i,@function
r_bt32_i:
  btl $13, %ecx
  ret
.size r_bt32_i, .-r_bt32_i
.globl r_bts32
.type r_bts32,@function
r_bts32:
  btsl %ebx, %ecx
  ret
.size r_bts32, .-r_bts32
.globl r_btr32
.type r_btr32,@function
r_btr32:
  btrl %ebx, %ecx
  ret
.size r_btr32, .-r_btr32
.globl r_btc32
.type r_btc32,@function
r_btc32:
  btcl %ebx, %ecx
  ret
.size r_btc32, .-r_btc32
.globl a_u_add16
.type a_u_add16,@function
a_u_add16:
  lock addw %bx, t16+1
  ret
.size a_u_add16, .-a_u_add16
.globl a_u_add32
.type a_u_add32,@function
a_u_add32:
  lock addl %ebx, t32+1
  ret
.size a_u_add32, .-a_u_add32
.globl a_u_cmpxchg32
.type a_u_cmpxchg32,@function
a_u_cmpxchg32:
  lock cmpxchgl %ebx, t32+1
  ret
.size a_u_cmpxchg32, .-a_u_cmpxchg32
.globl a_u_xadd32
.type a_u_xadd32,@function
a_u_xadd32:
  lock xaddl %ebx, t32+1
  ret
.size a_u_xadd32, .-a_u_xadd32
.globl a_u_adc32
.type a_u_adc32,@function
a_u_adc32:
  lock adcl %ebx, t32+1
  ret
.size a_u_adc32, .-a_u_adc32
.globl a_u_bts32
.type a_u_bts32,@function
a_u_bts32:
  lock btsl $7, t32+1
  ret
.size a_u_bts32, .-a_u_bts32
.globl a_u_cmpxchg8b
.type a_u_cmpxchg8b,@function
a_u_cmpxchg8b:
  lock cmpxchg8b t64+1
  ret
.size a_u_cmpxchg8b, .-a_u_cmpxchg8b
.globl a_u_inc32
.type a_u_inc32,@function
a_u_inc32:
  lock incl t32+1
  ret
.size a_u_inc32, .-a_u_inc32
.globl a_mfence
.type a_mfence,@function
a_mfence:
  mfence
  ret
.size a_mfence, .-a_mfence
.globl a_lfence
.type a_lfence,@function
a_lfence:
  lfence
  ret
.size a_lfence, .-a_lfence
.globl a_sfence
.type a_sfence,@function
a_sfence:
  sfence
  ret
.size a_sfence, .-a_sfence
.bss
.align 8
t8: .space 8
.align 8
t16: .space 8
.align 8
t32: .space 16
.align 8
t64: .space 16
