/**
 * Upload view selection for GPUQueue.writeBuffer/writeTexture.
 *
 * AllowSharedBufferSource is accepted by Chrome, but Firefox Nightly 139
 * rejects SAB-backed views with TypeError (V12 §7.3).  The Render Worker probes
 * the browser at startup and picks the direct SAB view (zero app copy) or a
 * one-time copy into a non-shared ArrayBuffer.
 */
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
