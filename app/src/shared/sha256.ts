const K = new Uint32Array([
  0x42_8a_2f_98, 0x71_37_44_91, 0xb5_c0_fb_cf, 0xe9_b5_db_a5, 0x39_56_c2_5b,
  0x59_f1_11_f1, 0x92_3f_82_a4, 0xab_1c_5e_d5, 0xd8_07_aa_98, 0x12_83_5b_01,
  0x24_31_85_be, 0x55_0c_7d_c3, 0x72_be_5d_74, 0x80_de_b1_fe, 0x9b_dc_06_a7,
  0xc1_9b_f1_74, 0xe4_9b_69_c1, 0xef_be_47_86, 0x0f_c1_9d_c6, 0x24_0c_a1_cc,
  0x2d_e9_2c_6f, 0x4a_74_84_aa, 0x5c_b0_a9_dc, 0x76_f9_88_da, 0x98_3e_51_52,
  0xa8_31_c6_6d, 0xb0_03_27_c8, 0xbf_59_7f_c7, 0xc6_e0_0b_f3, 0xd5_a7_91_47,
  0x06_ca_63_51, 0x14_29_29_67, 0x27_b7_0a_85, 0x2e_1b_21_38, 0x4d_2c_6d_fc,
  0x53_38_0d_13, 0x65_0a_73_54, 0x76_6a_0a_bb, 0x81_c2_c9_2e, 0x92_72_2c_85,
  0xa2_bf_e8_a1, 0xa8_1a_66_4b, 0xc2_4b_8b_70, 0xc7_6c_51_a3, 0xd1_92_e8_19,
  0xd6_99_06_24, 0xf4_0e_35_85, 0x10_6a_a0_70, 0x19_a4_c1_16, 0x1e_37_6c_08,
  0x27_48_77_4c, 0x34_b0_bc_b5, 0x39_1c_0c_b3, 0x4e_d8_aa_4a, 0x5b_9c_ca_4f,
  0x68_2e_6f_f3, 0x74_8f_82_ee, 0x78_a5_63_6f, 0x84_c8_78_14, 0x8c_c7_02_08,
  0x90_be_ff_fa, 0xa4_50_6c_eb, 0xbe_f9_a3_f7, 0xc6_71_78_f2,
])

function rotr(v: number, n: number): number {
  return (v >>> n) | (v << (32 - n))
}

export class Sha256 {
  private readonly state = new Uint32Array([
    0x6a_09_e6_67, 0xbb_67_ae_85, 0x3c_6e_f3_72, 0xa5_4f_f5_3a, 0x51_0e_52_7f,
    0x9b_05_68_8c, 0x1f_83_d9_ab, 0x5b_e0_cd_19,
  ])
  private readonly block = new Uint8Array(64)
  private readonly words = new Uint32Array(64)
  private blockLen = 0
  private total = 0

  update(data: Uint8Array): this {
    this.total += data.byteLength
    for (let off = 0; off < data.byteLength;) {
      const take = Math.min(64 - this.blockLen, data.byteLength - off)
      this.block.set(data.subarray(off, off + take), this.blockLen)
      this.blockLen += take
      off += take
      if (this.blockLen === 64) {
        this.compress(this.block)
        this.blockLen = 0
      }
    }
    return this
  }

  digestHex(): string {
    const copy = new Sha256()
    copy.state.set(this.state)
    copy.block.set(this.block)
    copy.blockLen = this.blockLen
    copy.total = this.total
    return copy.finalize()
  }

  private finalize(): string {
    const bits = this.total * 8
    this.block[this.blockLen++] = 0x80
    if (this.blockLen > 56) {
      this.block.fill(0, this.blockLen)
      this.compress(this.block)
      this.blockLen = 0
    }
    this.block.fill(0, this.blockLen, 56)
    const dv = new DataView(this.block.buffer, this.block.byteOffset, 64)
    dv.setUint32(56, Math.floor(bits / 0x1_00_00_00_00), false)
    dv.setUint32(60, bits >>> 0, false)
    this.compress(this.block)
    return Array.from(this.state, (w) => w.toString(16).padStart(8, "0")).join(
      ""
    )
  }

  private compress(b: Uint8Array): void {
    const w = this.words
    for (let i = 0; i < 16; i += 1) {
      const k = i * 4
      w[i] = (b[k] << 24) | (b[k + 1] << 16) | (b[k + 2] << 8) | b[k + 3]
    }
    for (let i = 16; i < 64; i += 1) {
      const [p, q] = [w[i - 15], w[i - 2]]
      const s0 = rotr(p, 7) ^ rotr(p, 18) ^ (p >>> 3)
      const s1 = rotr(q, 17) ^ rotr(q, 19) ^ (q >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let [a, b0, c, d, e, f, g, h] = this.state
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const t1 = (h + s1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const t2 = (s0 + ((a & b0) ^ (a & c) ^ (b0 & c))) >>> 0
      ;[h, g, f, e, d, c, b0, a] = [
        g,
        f,
        e,
        (d + t1) >>> 0,
        c,
        b0,
        a,
        (t1 + t2) >>> 0,
      ]
    }
    const vals = [a, b0, c, d, e, f, g, h]
    for (let i = 0; i < 8; i += 1) {
      this.state[i] = (this.state[i] + vals[i]) >>> 0
    }
  }
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  return new Sha256().update(data).digestHex()
}
