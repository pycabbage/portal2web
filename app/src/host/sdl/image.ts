export interface DecodedSurface {
  readonly width: number
  readonly height: number
  readonly pixels: Uint8Array
}

export const SYSTEM_CURSOR_CSS: ReadonlyArray<string> = [
  "default",
  "text",
  "wait",
  "crosshair",
  "progress",
  "nwse-resize",
  "nesw-resize",
  "ew-resize",
  "ns-resize",
  "all-scroll",
  "not-allowed",
  "pointer",
]

function u16(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8)
}

function u32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  )
}

/** Minimal uncompressed 24/32-bit BMP decoder for cursor and window icons. */
export function decodeBmp(bytes: Uint8Array): DecodedSurface | null {
  if (bytes.byteLength < 54 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) {
    return null
  }
  const pixelOffset = u32(bytes, 10)
  const headerSize = u32(bytes, 14)
  if (headerSize < 40 || bytes.byteLength < 14 + headerSize) {
    return null
  }
  const width = u32(bytes, 18) | 0
  const heightRaw = u32(bytes, 22) | 0
  const topDown = heightRaw < 0
  const height = Math.abs(heightRaw)
  const bpp = u16(bytes, 28)
  const compression = u32(bytes, 30)
  if (width <= 0 || height <= 0 || (bpp !== 24 && bpp !== 32)) {
    return null
  }
  if (compression !== 0 && !(bpp === 32 && compression === 3)) {
    return null
  }
  const rowStride = Math.ceil((width * bpp) / 32) * 4
  if (pixelOffset + rowStride * height > bytes.byteLength) {
    return null
  }
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    const srcRow = pixelOffset + (topDown ? y : height - 1 - y) * rowStride
    for (let x = 0; x < width; x += 1) {
      const src = srcRow + x * (bpp / 8)
      const dst = (y * width + x) * 4
      pixels[dst] = bytes[src + 2]
      pixels[dst + 1] = bytes[src + 1]
      pixels[dst + 2] = bytes[src]
      pixels[dst + 3] = bpp === 32 ? bytes[src + 3] : 255
    }
  }
  return { width, height, pixels }
}
