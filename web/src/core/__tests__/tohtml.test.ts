import { describe, expect, it } from 'vitest';
import { htmlToMarkdown } from '../md/html';
import { escHtml, inlineToHtml, markdownToHtml } from '../md/toHtml';

describe('Markdown → HTML', () => {
  it('inline: bold, italic, strikethrough, code, links, wikilinks, images', () => {
    expect(inlineToHtml('**f** *k* ~~s~~ `c` [l](https://x.de) [[Page|Alias]] ![alt](/a.png)')).toBe(
      '<strong>f</strong> <em>k</em> <del>s</del> <code>c</code> <a href="https://x.de">l</a> <a data-wiki="Page">Alias</a> <img src="/a.png" alt="alt">',
    );
  });
  it('inline: nesting, escapes, HTML special characters', () => {
    expect(inlineToHtml('**a *b* `c`**')).toBe('<strong>a <em>b</em> <code>c</code></strong>');
    expect(inlineToHtml('\\*x\\* & <b> "q"')).toBe('*x* &amp; &lt;b&gt; &quot;q&quot;');
    expect(inlineToHtml('`a < b & c`')).toBe('<code>a &lt; b &amp; c</code>');
    expect(inlineToHtml('[a](https://x.de) and [b](https://y.de)')).toBe('<a href="https://x.de">a</a> and <a href="https://y.de">b</a>');
    expect(escHtml('<&">')).toBe('&lt;&amp;&quot;&gt;');
  });
  it('inline: unsafe URLs are not linked', () => {
    expect(inlineToHtml('[x](javascript:alert) [y](data:text/html,x) [z](file:///etc/passwd) [ok](/rel)')).toBe('x y z <a href="/rel">ok</a>');
    expect(inlineToHtml('[x](javascript:alert(1))')).toBe('x)');
    expect(inlineToHtml('![a](javascript:alert)')).toBe('a');
  });
  it('blocks', () => {
    const md = [
      '# Title',
      '',
      'Paragraph',
      '',
      '- one',
      '\t- [ ] open',
      '\t- [x] done',
      '- two',
      '',
      '3. a',
      '4. b',
      '',
      '> Quote',
      '> more',
      '',
      '```ts',
      'const a = 1 < 2 && "x";',
      '```',
      '',
      '---',
      '',
      '![Image](/api/assets/1)',
      '',
      '| a | b |',
      '| --- | :-: |',
      '| 1 | 2 |',
    ].join('\n');
    expect(markdownToHtml(md).split('\n')).toEqual([
      '<h1>Title</h1>',
      '<p>Paragraph</p>',
      '<ul><li>one<ul><li><input type="checkbox" disabled> open</li><li><input type="checkbox" disabled checked> done</li></ul></li><li>two</li></ul>',
      '<ol start="3"><li>a</li><li>b</li></ol>',
      '<blockquote><p>Quote<br>more</p></blockquote>',
      '<pre><code class="language-ts">const a = 1 &lt; 2 &amp;&amp; &quot;x&quot;;</code></pre>',
      '<hr>',
      '<p><img src="/api/assets/1" alt="Image"></p>',
      '<table><thead><tr><th>a</th><th align="center">b</th></tr></thead><tbody><tr><td>1</td><td align="center">2</td></tr></tbody></table>',
    ]);
  });
  it('lists: type change on the same level, empty list, callout', () => {
    expect(markdownToHtml('- a\n1. b')).toBe('<ul><li>a</li></ul><ol><li>b</li></ol>');
    expect(markdownToHtml('- a\n\t* b\n- c')).toBe('<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>');
    expect(markdownToHtml('> [!note] Note\n> Text')).toBe('<blockquote><p><strong>NOTE</strong> Note<br>Text</p></blockquote>');
    expect(markdownToHtml('')).toBe('');
  });
  it('list fragment in the middle of a nesting stays valid', () => {
    expect(markdownToHtml('\t\t- a\n\t- b')).toBe('<ul><li>a</li><li>b</li></ul>');
    expect(markdownToHtml('\t- a\n\t\t- b\n\t\t\t- c')).toBe('<ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li></ul>');
    expect(markdownToHtml('- a\n\t\t- b')).toBe('<ul><li>a<ul><li>b</li></ul></li></ul>');
  });
  it('roundtrip through the HTML→Markdown converter', () => {
    const md = [
      '# Title',
      '',
      'Paragraph with **bold**, *italic*, ~~gone~~, `code`, [link](https://x.de) and [[Page|Alias]].',
      '',
      '- one',
      '\t- [ ] open',
      '\t- [x] done',
      '- two',
      '',
      '> Quote',
      '> more',
      '',
      '```ts',
      'const a = 1 < 2 && "x";',
      '```',
      '',
      '---',
      '',
      '![Image](/api/assets/1)',
      '',
      '| a   |  b  |',
      '| --- | :-: |',
      '| 1   |  2  |',
      '',
      'Text with <html> & "quotes"',
    ].join('\n');
    expect(htmlToMarkdown(markdownToHtml(md))).toBe(md);
  });
  it('fuzz: arbitrary Markdown fragments produce valid HTML', () => {
    let seed = 11;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const frags = ['# h', '## h', 'text', '', '- a', '\t- b', '  - c', '1. x', '2) y', '- [ ] t', '- [x] t', '> q', '> [!note] c', '```', '```ts', 'code', '---', '***',
      '![i](u)', '| a | b |', '|---|---|', '|:-:|', '| 1 | 2 |', '**b**', '*i*', '~~s~~', '`c`', '[l](https://x.de)', '[[w]]', '<b>&amp;</b>', '\\*', '  ', '\t', 'a | b'];
    const pairs: [RegExp, string][] = [[/<p>/g, '</p>'], [/<ul>/g, '</ul>'], [/<ol[ >]/g, '</ol>'], [/<li>/g, '</li>'], [/<table>/g, '</table>'], [/<tr>/g, '</tr>'],
      [/<td[ >]/g, '</td>'], [/<th[ >]/g, '</th>'], [/<thead>/g, '</thead>'], [/<tbody>/g, '</tbody>'], [/<blockquote>/g, '</blockquote>'], [/<pre>/g, '</pre>'],
      [/<code[ >]/g, '</code>'], [/<strong>/g, '</strong>'], [/<em>/g, '</em>'], [/<del>/g, '</del>'], [/<a /g, '</a>'], [/<h1>/g, '</h1>'], [/<h2>/g, '</h2>']];
    const count = (s: string, re: RegExp | string) => (typeof re === 'string' ? s.split(re).length - 1 : (s.match(re) ?? []).length);
    for (let i = 0; i < 300; i++) {
      const n = 1 + rnd(8);
      const lines: string[] = [];
      for (let k = 0; k < n; k++) lines.push(frags[rnd(frags.length)]);
      const html = markdownToHtml(lines.join('\n'));
      // every opening tag must be closed again
      for (const [open, close] of pairs) expect(count(html, open)).toBe(count(html, close));
      expect(typeof htmlToMarkdown(html)).toBe('string');
    }
  });
});
