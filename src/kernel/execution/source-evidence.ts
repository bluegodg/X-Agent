export function boundedUtf8(text: string, maximum: number): string {
  let prefix = text.slice(0, maximum);
  while (Buffer.byteLength(prefix) > maximum) {
    prefix = prefix.slice(
      0,
      Math.max(0, Math.floor((prefix.length * maximum) / Buffer.byteLength(prefix)) - 1),
    );
  }
  if (prefix.length && /[\uD800-\uDBFF]/.test(prefix.at(-1)!)) prefix = prefix.slice(0, -1);
  return prefix;
}

export function sourceExcerptSuffix(resource: string, contentHash: string, bytes: number) {
  return `\n[Evidence snapshot excerpt. Full content was returned by the read tool. Source: ${boundedUtf8(resource, 160)}; full sha256: ${contentHash}; bytes: ${bytes}.]`;
}
