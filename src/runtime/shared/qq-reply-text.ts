import { win32 } from 'node:path';
import { fromMarkdown, type CompileContext } from 'mdast-util-from-markdown';

type MarkdownNode = Parameters<CompileContext['enter']>[0];

export const isQqPeer = (id: string) => /^im:(qqbot|onebot):/.test(id);

/** QQ 文本消息不渲染 Markdown。只改显示标记，代码及段落间的原文从源位置取回。 */
export function renderQqReplyText(text: string, fileNames: readonly string[]): string {
  const files = fileNames.map(file => ({ path: file.replaceAll('\\', '/'), name: win32.basename(file) }));

  function render(node: MarkdownNode): string {
    const start = node.position!.start.offset!;
    const end = node.position!.end.offset!;
    const raw = text.slice(start, end);
    if (node.type === 'code') {
      const fence = /^ {0,3}(`{3,}|~{3,})[^\r\n]*(?:\r\n|\r|\n|$)/.exec(raw);
      if (!fence) return raw;
      const body = raw.slice(fence[0].length);
      const close = /(?:^|\r\n|\n|\r) {0,3}(`{3,}|~{3,})[ \t]*$/.exec(body);
      return close && close[1]!.startsWith(fence[1]!) ? body.slice(0, close.index) : body;
    }
    if (node.type === 'inlineCode') return node.value;
    if (!('children' in node)) return raw;

    const first = node.children.at(0), last = node.children.at(-1);
    const unwrap = ['heading', 'strong', 'emphasis', 'link'].includes(node.type);
    if (unwrap && (!first || !last)) return '';
    let cursor = unwrap ? first!.position!.start.offset! : start;
    let value = '';
    for (const child of node.children) {
      value += text.slice(cursor, child.position!.start.offset!) + render(child);
      cursor = child.position!.end.offset!;
    }
    if (!unwrap) value += text.slice(cursor, end);
    if (node.type !== 'link') return value;

    const url = node.url;
    const hostOnly = /^https?:\/\/([^/?#:@]+)\/?$/i.exec(url)?.[1];
    const relative = url.replace(/^\.\//, '');
    const file = files.find(item => item.name === relative || item.path === relative ||
      item.name.toLowerCase() === hostOnly?.toLowerCase());
    if (file) return file.name;
    return value === url || !value ? url : `${value}（${url}）`;
  }

  const rendered = render(fromMarkdown(text));
  return rendered.trim() ? rendered : text;
}
