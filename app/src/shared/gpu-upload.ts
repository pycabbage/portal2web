export interface UploadView {
  readonly bytes: Uint8Array
  readonly copied: boolean
}

export function prepareUploadView(
  source: Uint8Array,
  sharedBufferSourceSupported: boolean
): UploadView {
  if (sharedBufferSourceSupported) {
    return { bytes: source, copied: false }
  }
  const copy = new Uint8Array(source.byteLength)
  copy.set(source)
  return { bytes: copy, copied: true }
}
