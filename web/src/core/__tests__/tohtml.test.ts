import { describe, expect, it } from 'vitest';
import { htmlToMarkdown } from '../md/html';
import { escHtml, inlineToHtml, markdownToHtml } from '../md/toHtml';

describe('Markdown → HTML', () => {
  it('Inline: fett, kursiv, durchgestrichen, Code, Links, Wikilinks, Bilder', () => {
    expect(inlineToHtml('**f** *k* ~~s~~ `c` [l](https://x.de) [[Seite|Alias]] ![alt](/a.png)')).toBe(
      '<strong>f</strong> <em>k</em> <del>s</del> <code>c</code> <a href="https://x.de">l</a> <a data-wiki="Seite">Alias</a> <img src="/a.png" alt="alt">',
    );
  });
  it('Inline: Verschachtelung, Escapes, HTML-Sonderzeichen', () => {
    expect(inlineToHtml('**a *b* `c`**')).toBe('<strong>a <em>b</em> <code>c</code></strong>');
    expect(inlineToHtml('\\*x\\* & <b> "q"')).toBe('*x* &amp; &lt;b&gt; &quot;q&quot;');
    expect(inlineToHtml('`a < b & c`')).toBe('<code>a &lt; b &amp; c</code>');
    expect(inlineToHtml('[a](https://x.de) und [b](https://y.de)')).toBe('<a href="https://x.de">a</a> und <a href="https://y.de">b</a>');
    expect(escHtml('<&">')).toBe('&lt;&amp;&quot;&gt;');
  });
  it('Inline: unsichere URLs werden nicht verlinkt', () => {
    expect(inlineToHtml('[x](javascript:alert) [y](data:text/html,x) [z](file:///etc/passwd) [ok](/rel)')).toBe('x y z <a href="/rel">ok</a>');
    expect(inlineToHtml('[x](javascript:alert(1))')).toBe('x)');
    expect(inlineToHtml('![a](javascript:alert)')).toBe('a');
  });
  it('Blöcke', () => {
    const md = [
      '# Titel',
      '',
      'Absatz',
      '',
      '- eins',
      '\t- [ ] offen',
      '\t- [x] fertig',
      '- zwei',
      '',
      '3. a',
      '4. b',
      '',
      '> Zitat',
      '> weiter',
      '',
      '```ts',
      'const a = 1 < 2 && "x";',
      '```',
      '',
      '---',
      '',
      '![Bild](/api/assets/1)',
      '',
      '| a | b |',
      '| --- | :-: |',
      '| 1 | 2 |',
    ].join('\n');
    expect(markdownToHtml(md).split('\n')).toEqual([
      '<h1>Titel</h1>',
      '<p>Absatz</p>',
      '<ul><li>eins<ul><li><input type="checkbox" disabled> offen</li><li><input type="checkbox" disabled checked> fertig</li></ul></li><li>zwei</li></ul>',
      '<ol start="3"><li>a</li><li>b</li></ol>',
      '<blockquote><p>Zitat<br>weiter</p></blockquote>',
      '<pre><code class="language-ts">const a = 1 &lt; 2 &amp;&amp; &quot;x&quot;;</code></pre>',
      '<hr>',
      '<p><img src="/api/assets/1" alt="Bild"></p>',
      '<table><thead><tr><th>a</th><th align="center">b</th></tr></thead><tbody><tr><td>1</td><td align="center">2</td></tr></tbody></table>',
    ]);
  });
  it('Listen: Typwechsel auf gleicher Ebene, leere Liste, Callout', () => {
    expect(markdownToHtml('- a\n1. b')).toBe('<ul><li>a</li></ul><ol><li>b</li></ol>');
    expect(markdownToHtml('- a\n\t* b\n- c')).toBe('<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>');
    expect(markdownToHtml('> [!note] Hinweis\n> Text')).toBe('<blockquote><p><strong>NOTE</strong> Hinweis<br>Text</p></blockquote>');
    expect(markdownToHtml('')).toBe('');
  });
  it('Listen-Fragment mitten in einer Verschachtelung bleibt gültig', () => {
    expect(markdownToHtml('\t\t- a\n\t- b')).toBe('<ul><li>a</li><li>b</li></ul>');
    expect(markdownToHtml('\t- a\n\t\t- b\n\t\t\t- c')).toBe('<ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li></ul>');
    expect(markdownToHtml('- a\n\t\t- b')).toBe('<ul><li>a<ul><li>b</li></ul></li></ul>');
  });
  it('Roundtrip durch den HTML→Markdown-Konverter', () => {
    const md = [
      '# Titel',
      '',
      'Absatz mit **fett**, *kursiv*, ~~weg~~, `code`, [Link](https://x.de) und [[Seite|Alias]].',
      '',
      '- eins',
      '\t- [ ] offen',
      '\t- [x] fertig',
      '- zwei',
      '',
      '> Zitat',
      '> weiter',
      '',
      '```ts',
      'const a = 1 < 2 && "x";',
      '```',
      '',
      '---',
      '',
      '![Bild](/api/assets/1)',
      '',
      '| a   |  b  |',
      '| --- | :-: |',
      '| 1   |  2  |',
      '',
      'Text mit <html> & "quotes"',
    ].join('\n');
    expect(htmlToMarkdown(markdownToHtml(md))).toBe(md);
  });
  it('Fuzz: beliebige Markdown-Fragmente ergeben gültiges HTML', () => {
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
      // jedes öffnende Tag muss wieder geschlossen werden
      for (const [open, close] of pairs) expect(count(html, open)).toBe(count(html, close));
      expect(typeof htmlToMarkdown(html)).toBe('string');
    }
  });
});
