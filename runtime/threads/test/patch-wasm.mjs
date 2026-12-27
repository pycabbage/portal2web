import { readFileSync, writeFileSync } from "node:fs"

const path = process.argv[2]
if (!path) throw new Error("usage: patch-wasm.mjs <wasm>")
const bytes = new Uint8Array(readFileSync(path))

function readLeb(buf, pos) {
  let value = 0
  let shift = 0
  for (;;) {
    const byte = buf[pos++]
    value |= (byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return [value >>> 0, pos]
    shift += 7
  }
}

function writeLeb(value) {
  const out = []
  let v = value >>> 0
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
  return out
}

const dec = new TextDecoder()
const sections = []
let pos = 8
let stackGlobal = -1
let hasEsp = false
while (pos < bytes.length) {
  const id = bytes[pos++]
  const [size, bodyPos] = readLeb(bytes, pos)
  const body = bytes.slice(bodyPos, bodyPos + size)
  sections.push({ id, body })
  if (id === 7) {
    let [count, p] = readLeb(body, 0)
    for (let i = 0; i < count; i++) {
      let nameLen
      ;[nameLen, p] = readLeb(body, p)
      const name = dec.decode(body.subarray(p, p + nameLen))
      p += nameLen
      const kind = body[p++]
      let index
      ;[index, p] = readLeb(body, p)
      if (name === "__stack_pointer" && kind === 3) stackGlobal = index
      if (name === "esp") hasEsp = true
    }
  }
  pos = bodyPos + size
}
if (stackGlobal < 0) throw new Error("missing __stack_pointer global")
if (!hasEsp) {
  const exp = sections.find((s) => s.id === 7)
  const [count, p] = readLeb(exp.body, 0)
  const entry = [3, 0x65, 0x73, 0x70, 3, ...writeLeb(stackGlobal)]
  exp.body = new Uint8Array([
    ...writeLeb(count + 1),
    ...exp.body.slice(p),
    ...entry,
  ])
}
const out = [...bytes.slice(0, 8)]
for (const s of sections) {
  out.push(s.id, ...writeLeb(s.body.length), ...s.body)
}
writeFileSync(path, new Uint8Array(out))
console.log("patched", path, hasEsp ? "(already)" : "+esp")
