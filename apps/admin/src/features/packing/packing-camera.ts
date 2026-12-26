export type PackingTab = 'scan' | 'packed' | 'held' | 'queue'

/**
 * Is the packing camera session supposed to be live?
 *
 * Root cause this encodes: the session used to be torn down the moment an
 * order was selected (`!selectedOrderId` in the start condition) while the
 * viewport chrome kept painting. The operator saw a "live" frame with no
 * video in it (a solid dark disc), the camera could not verify product
 * barcodes at all, and the dead disc covered the packed counter and the
 * verify row.
 *
 * The session is bound to the SCAN TAB, not to the order: it must survive the
 * order → item transition (that is when products are verified with the
 * camera) and it is released when the operator leaves the tab or pauses it.
 */
export function packingCameraActive(opts: {
  activeTab: PackingTab
  scannerActive: boolean
  cameraId: string
}): boolean {
  // No cameraId gate: when permission is not yet granted getCameras()
  // rejects and no device id exists — gating on it made "Start Camera"
  // a dead button. The session falls back to facingMode:'environment',
  // which is what actually triggers the permission prompt.
  return opts.activeTab === 'scan' && opts.scannerActive
}
