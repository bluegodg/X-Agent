import { expect, it } from 'vitest';
import { renderQqReplyText } from '../../src/runtime/shared/qq-reply-text.js';

it('keeps fenced code character-for-character while removing surrounding display markup', () => {
  const code = '    # **literal**\r\nprint(2 ** 3)  \r\nprint("`hello`")';
  const text = ['## **结果**','', '```python', code, '```', '', '运行 `python hello.py`。'].join('\r\n');
  expect(renderQqReplyText(text, [])).toBe(['结果', '', code, '', '运行 python hello.py。'].join('\r\n'));
  expect(renderQqReplyText('~~~~text\n```\n# literal\n```\n~~~~', [])).toBe('```\n# literal\n```');
  expect(renderQqReplyText('```\n```', [])).toBe('```\n```');
});

it('renders only links pointing at the registered attachment as its filename and keeps real URLs', () => {
  const source = '**文件**：[下载](http://hello.py/) 和 [本地副本](outputs/hello.py)。\n' +
    '文档见 [API](https://example.org/docs/(api)) 或 https://example.org/hello.py。';
  expect(renderQqReplyText(source, ['outputs/hello.py'])).toBe('文件：hello.py 和 hello.py。\n' +
    '文档见 API（https://example.org/docs/(api)） 或 https://example.org/hello.py。');
  expect(renderQqReplyText('[hello.py](http://hello.py/)', [])).toBe('hello.py（http://hello.py/）');
});

it('preserves literals in commands, natural text and whitespace when there is no visible replacement', () => {
  expect(renderQqReplyText('请运行 ``echo `date` **/*.ts``。', [])).toBe('请运行 echo `date` **/*.ts。');
  const text = '你好呀！\nhttps://example.com/a_b?q=1\n';
  expect(renderQqReplyText(text, [])).toBe(text);
  expect(renderQqReplyText('#', [])).toBe('#');
});
