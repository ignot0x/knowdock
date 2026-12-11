import { describe, expect, it } from 'vitest';
import { parseBlocks } from '../md/blocks';
import { dataUrlToFile, decodeEntities, domToMarkdown, htmlHasText, htmlIsSemantic, htmlToMarkdown, parseHtml } from '../md/html';

describe('htmlToMarkdown', () => {
  it('headings, paragraphs, inline', () => {
    const md = htmlToMarkdown('<h1>Title</h1><p>A <b>bold</b> and <em>italic</em> text with a <a href="https://x.de">link</a> and <code>a()</code>.</p><h3>Sub</h3>');
    expect(md).toBe('# Title\n\nA **bold** and *italic* text with a [link](https://x.de) and `a()`.\n\n### Sub');
  });
  it('nested lists, numbered, tasks', () => {
    const md = htmlToMarkdown('<ul><li>One<ul><li>One.a</li></ul></li><li><p>Two</p></li></ul><ol start="3"><li>Three</li><li>Four</li></ol><ul><li><input type="checkbox" checked> done</li><li><input type="checkbox"> open</li></ul>');
    expect(md).toBe('- One\n\t- One.a\n- Two\n\n3. Three\n4. Four\n\n- [x] done\n- [ ] open');
  });
  it('checkboxes of nested items end up in the right item', () => {
    const md = htmlToMarkdown('<ul><li>Parent<ul><li><input type="checkbox" checked> Child</li></ul></li><li><label><input type="checkbox"> Own</label></li></ul>');
    expect(md).toBe('- Parent\n\t- [x] Child\n- [ ] Own');
  });
  it('tables with thead/tbody, alignment, pipes', () => {
    const md = htmlToMarkdown('<table><thead><tr><th>A</th><th style="text-align:right">B</th></tr></thead><tbody><tr><td>1|2</td><td><b>3</b></td></tr><tr><td>x</td></tr></tbody></table>');
    expect(md.split('\n')).toEqual(['| A    |     B |', '| ---- | ----: |', '| 1\\|2 | **3** |', '| x    |       |']);
  });
  it('tables without thead, with colspan', () => {
    const md = htmlToMarkdown('<table><tr><th colspan="2">A</th></tr><tr><td>1</td><td>2</td></tr></table>');
    expect(md.split('\n')).toEqual(['| A   |     |', '| --- | --- |', '| 1   | 2   |']);
  });
  it('code block with language, quote, HR, image', () => {
    const md = htmlToMarkdown('<pre><code class="language-ts">const a = 1;\nlet b = 2;</code></pre><blockquote><p>Quote</p></blockquote><hr><img src="https://x.de/a.png" alt="Image">');
    expect(md).toBe('```ts\nconst a = 1;\nlet b = 2;\n```\n\n> Quote\n\n---\n\n![Image](https://x.de/a.png)');
  });
  it('code block with backticks in the text, nested quote', () => {
    expect(htmlToMarkdown('<pre><code>a ``` b\n```\n</code></pre>')).toBe('~~~\na ``` b\n```\n~~~');
    expect(htmlToMarkdown('<blockquote><p>a</p><blockquote><p>b</p></blockquote></blockquote>')).toBe('> a\n>\n> > b');
  });
  it('Google Docs style spans, scripts, comments, implicit closes', () => {
    const md = htmlToMarkdown('<meta charset="utf-8"><!-- x --><script>alert(1)</script><b style="font-weight:normal"><p><span style="font-weight:700">Bold</span> <span style="font-style:italic">italic</span></p><p>A&nbsp;&amp;&#x42;<p>New</b>');
    expect(md).toBe('**Bold** *italic*\n\nA &B\n\nNew');
  });
  it('discards unnecessary things (styles, scripts, buttons, data images)', () => {
    const md = htmlToMarkdown('<style>p{color:red}</style><p>a<button>Click</button><svg><text>x</text></svg><img src="data:image/png;base64,AAA">b</p>');
    expect(md).toBe('ab');
  });
  it('escapes Markdown characters in the text', () => {
    expect(htmlToMarkdown('<p># not a heading *star*</p>')).toBe('\\# not a heading \\*star\\*');
    expect(htmlToMarkdown('<p>snake_case and _italic_ and a ~~b~~ c and [x](y) and [[w]] and 2 * 3</p>')).toBe('snake_case and \\_italic_ and a \\~\\~b\\~\\~ c and [x\\](y) and \\[[w]] and 2 \\* 3');
    // a block marker is only escaped at the start of a line
    expect(htmlToMarkdown('<p>foo <span># bar</span></p><p><b>foo</b># bar</p>')).toBe('foo # bar\n\n**foo**# bar');
    expect(htmlToMarkdown('<p>a | b<br>---|---</p>')).toBe('a | b\n\n---|---');
  });
  it('links: wikilinks, unsafe schemes, relative URLs', () => {
    expect(htmlToMarkdown('<p><a data-wiki="Page">Alias</a> <a data-wiki="Page">Page</a> <a href="javascript:alert(1)">x</a> <a href="/rel">y</a> <a href="https://a.b/c(d) e">z</a></p>'))
      .toBe('[[Page|Alias]] [[Page]] x [y](/rel) [z](https://a.b/c(d%29%20e)');
    expect(htmlToMarkdown('<a href="https://x.de"><img src="/a.png" alt="A"></a>')).toBe('![A](/a.png)');
  });
  it('unknown inline elements are transparent, <br> breaks the line', () => {
    expect(htmlToMarkdown('<p>a<ins>b</ins>c<br>d</p>')).toBe('abc\nd');
  });
  it('entities / semantic detection', () => {
    expect(decodeEntities('&lt;a&gt; &#252; &auml;')).toBe('<a> ü ä');
    expect(decodeEntities('&#0; &#xD800; &#x1F600;')).toBe('&#0; &#xD800; 😀');
    expect(htmlIsSemantic('<div style="color:red">x</div>')).toBe(false);
    expect(htmlIsSemantic('<ul><li>x</li></ul>')).toBe(true);
    expect(htmlIsSemantic('<span style="font-weight:700">x</span>')).toBe(true);
  });
  it('real text in the HTML (preview image vs. content)', () => {
    expect(htmlHasText('<meta charset="utf-8"><img src="https://x.de/a.png" alt="">')).toBe(false);
    expect(htmlHasText('<p class="MsoNormal">Hello</p>')).toBe(true);
    expect(htmlHasText('<table><tr><td>&nbsp;</td></tr></table>')).toBe(false);
    expect(htmlHasText('<style>p{content:"x"}</style><p>a<!-- b --></p>')).toBe(true);
    expect(htmlHasText('<p>&amp;</p>')).toBe(true);
  });
  it('parser: long attributes, angle brackets in the text', () => {
    const long = 'x'.repeat(5000);
    expect(htmlToMarkdown(`<p title="${long}">a</p>`)).toBe('a');
    expect(htmlToMarkdown('<p>1 < 2 and a<b</p>')).toBe('1 < 2 and a<b');
    expect(parseHtml('<p><b>x</p>').children[0].children.length).toBe(1);
  });
  it('data: URI → file', () => {
    const f = dataUrlToFile('data:image/png;base64,iVBORw0KGgo=', 'image');
    expect(f?.name).toBe('image.png');
    expect(f?.type).toBe('image/png');
    expect(f?.size).toBe(8);
    expect(dataUrlToFile('data:text/plain;base64,AAA', 'x')).toBeNull();
    expect(dataUrlToFile('not data', 'x')).toBeNull();
  });
  it('robust against broken HTML (fuzz)', () => {
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const frags = ['<p>', '</p>', '<b>', '</b>', '<ul>', '<li>', '</ul>', '<table>', '<tr>', '<td>', '</table>', '<pre>', '<code>', '<img src="x" alt="y">',
      '<a href="', '">', '</a>', '<script>', '</script>', '<!--', '-->', '&amp;', '&#x41;', '&', '<', '>', '"', "'", 'text', ' ', '\n',
      '<input type="checkbox" checked>', '<br>', '<span style="font-weight:700">', '</span>', '<h2>', '</h2>', '<blockquote>', '</blockquote>', '<img src="data:image/png;base64,AAA">'];
    for (let i = 0; i < 400; i++) {
      const n = 2 + rnd(14);
      let s = '';
      for (let k = 0; k < n; k++) s += frags[rnd(frags.length)];
      const md = htmlToMarkdown(s);
      expect(typeof md).toBe('string');
      expect(md).not.toMatch(/[\u0000\u0001]/);
      // what comes out as Markdown must be parsable again
      expect(() => parseBlocks(md.split('\n'))).not.toThrow();
    }
  });
});

// The browser variant (DOMParser) must deliver the same as the pure one – only runs with DOM.
describe.runIf(typeof DOMParser !== 'undefined')('domToMarkdown', () => {
  const cases = [
    '<h1>Title</h1><p>A <b>bold</b> and <em>italic</em> text with a <a href="https://x.de">link</a> and <code>a()</code>.</p>',
    '<ul><li>One<ul><li>One.a</li></ul></li><li><p>Two</p></li></ul><ol start="3"><li>Three</li></ol><ul><li><input type="checkbox" checked> done</li></ul>',
    '<table><thead><tr><th>A</th><th style="text-align:right">B</th></tr></thead><tbody><tr><td>1|2</td><td><b>3</b></td></tr></tbody></table>',
    '<pre><code class="language-ts">const a = 1;\nlet b = 2;</code></pre><blockquote><p>Quote</p></blockquote><hr><img src="https://x.de/a.png" alt="Image">',
    '<meta charset="utf-8"><script>alert(1)</script><b style="font-weight:normal"><p><span style="font-weight:700">Bold</span></p><p>A&nbsp;&amp;&#x42;</b>',
    '<p>a<p>b<ul><li>x<li>y</ul>',
  ];
  it('matches the pure variant', () => {
    for (const c of cases) expect(domToMarkdown(c)).toBe(htmlToMarkdown(c));
  });
});
