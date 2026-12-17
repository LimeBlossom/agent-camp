// Main side of the hive host's image rpcs (card task-20261214142448-866). The host process has no clipboard or
// nativeImage, so it asks main; a NativeImage cannot cross the port, so PNG bytes and data URLs do.
interface ImageLike { isEmpty(): boolean; toPNG(): Buffer; toDataURL(): string; resize(o: { width: number }): ImageLike }
export interface ImageElectron {
  clipboard: { readImage(): ImageLike };
  nativeImage: { createFromPath(p: string): ImageLike };
}

/** Handles 'clipboard.readImage' (PNG bytes, null when the clipboard holds no image) and 'nativeImage.thumbDataUrl'. */
export function imageRpc(e: ImageElectron, key: string, args: unknown[]): unknown {
  if (key === 'clipboard.readImage') {
    const img = e.clipboard.readImage();
    return img.isEmpty() ? null : new Uint8Array(img.toPNG());
  }
  if (key === 'nativeImage.thumbDataUrl') return e.nativeImage.createFromPath(String(args[0])).resize({ width: Number(args[1]) }).toDataURL();
  throw new Error('image rpc not handled: ' + key);
}
