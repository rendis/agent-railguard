/** Orders strings by their UTF-8 bytes, so every platform and locale sorts them the same way. */
export function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}
