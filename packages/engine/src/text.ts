/**
 * UTF-8 文本的无损解码。
 *
 * `Buffer.toString("utf8")` 会把非法字节替换成 U+FFFD，重新编码写回就会悄悄改坏文件
 * （例如 `61 ff` 读成 `a\uFFFD`，写回变成 `61 ef bf bd`）。这里用 fatal 解码拒绝非法序列，
 * 并显式校验「解码后再编码」的字节与原件完全一致：
 * - 合法 UTF-8 里的 U+FFFD（`ef bf bd`）可以正常往返，不会被误判为非法；
 * - UTF-8 BOM（`ef bb bf`）必须保留（`ignoreBOM: true`，否则 TextDecoder 会吞掉它）。
 * 只有返回非 null 的文本才允许用于编辑、覆盖与撤销，保证写回时字节等价。
 */
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** 无损解码 UTF-8；遇到非法字节或无法逐字节往返的编码时返回 null。 */
export function decodeUtf8Lossless(bytes: Buffer): string | null {
  let text: string;
  try {
    text = STRICT_UTF8.decode(bytes);
  } catch {
    return null;
  }
  return Buffer.from(text, "utf8").equals(bytes) ? text : null;
}
