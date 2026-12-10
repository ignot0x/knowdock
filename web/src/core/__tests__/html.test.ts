import { describe, expect, it } from 'vitest';
import { parseBlocks } from '../md/blocks';
import { dataUrlToFile, decodeEntities, domToMarkdown, htmlHasText, htmlIsSemantic, htmlToMarkdown, parseHtml } from '../md/html';

describe('htmlToMarkdown', () => {
  it('Überschriften, Absätze, Inline', () => {
    const md = htmlToMarkdown('<h1>Titel</h1><p>Ein <b>fetter</b> und <em>kursiver</em> Text mit <a href="https://x.de">Link</a> und <code>a()</code>.</p><h3>Unter</h3>');
    expect(md).toBe('# Titel\n\nEin **fetter** und *kursiver* Text mit [Link](https://x.de) und `a()`.\n\n### Unter');
  });
  it('verschachtelte Listen, nummeriert, Aufgaben', () => {
    const md = htmlToMarkdown('<ul><li>Eins<ul><li>Eins.a</li></ul></li><li><p>Zwei</p></li></ul><ol start="3"><li>Drei</li><li>Vier</li></ol><ul><li><input type="checkbox" checked> erledigt</li><li><input type="checkbox"> offen</li></ul>');
    expect(md).toBe('- Eins\n\t- Eins.a\n- Zwei\n\n3. Drei\n4. Vier\n\n- [x] erledigt\n- [ ] offen');
  });
  it('Checkboxen verschachtelter Einträge landen im richtigen Eintrag', () => {
    const md = htmlToMarkdown('<ul><li>Eltern<ul><li><input type="checkbox" checked> Kind</li></ul></li><li><label><input type="checkbox"> Eigen</label></li></ul>');
    expect(md).toBe('- Eltern\n\t- [x] Kind\n- [ ] Eigen');
  });
  it('Tabellen mit thead/tbody, Ausrichtung, Pipes', () => {
    const md = htmlToMarkdown('<table><thead><tr><th>A</th><th style="text-align:right">B</th></tr></thead><tbody><tr><td>1|2</td><td><b>3</b></td></tr><tr><td>x</td></tr></tbody></table>');
    expect(md.split('\n')).toEqual(['| A    |     B |', '| ---- | ----: |', '| 1\\|2 | **3** |', '| x    |       |']);
  });
  it('Tabellen ohne thead, mit colspan', () => {
    const md = htmlToMarkdown('<table><tr><th colspan="2">A</th></tr><tr><td>1</td><td>2</td></tr></table>');
    expect(md.split('\n')).toEqual(['| A   |     |', '| --- | --- |', '| 1   | 2   |']);
  });
  it('Codeblock mit Sprache, Zitat, HR, Bild', () => {
    const md = htmlToMarkdown('<pre><code class="language-ts">const a = 1;\nlet b = 2;</code></pre><blockquote><p>Zitat</p></blockquote><hr><img src="https://x.de/a.png" alt="Bild">');
    expect(md).toBe('```ts\nconst a = 1;\nlet b = 2;\n```\n\n> Zitat\n\n---\n\n![Bild](https://x.de/a.png)');
  });
  it('Codeblock mit Backticks im Text, verschachteltes Zitat', () => {
    expect(htmlToMarkdown('<pre><code>a ``` b\n```\n</code></pre>')).toBe('~~~\na ``` b\n```\n~~~');
    expect(htmlToMarkdown('<blockquote><p>a</p><blockquote><p>b</p></blockquote></blockquote>')).toBe('> a\n>\n> > b');
  });
  it('Google-Docs-artige Spans, Skripte, Kommentare, implizite Schlüsse', () => {
    const md = htmlToMarkdown('<meta charset="utf-8"><!-- x --><script>alert(1)</script><b style="font-weight:normal"><p><span style="font-weight:700">Fett</span> <span style="font-style:italic">kursiv</span></p><p>A&nbsp;&amp;&#x42;<p>Neu</b>');
    expect(md).toBe('**Fett** *kursiv*\n\nA &B\n\nNeu');
  });
  it('verwirft Unnötiges (Styles, Skripte, Buttons, data-Bilder)', () => {
    const md = htmlToMarkdown('<style>p{color:red}</style><p>a<button>Klick</button><svg><text>x</text></svg><img src="data:image/png;base64,AAA">b</p>');
    expect(md).toBe('ab');
  });
  it('escapet Markdown-Zeichen im Text', () => {
    expect(htmlToMarkdown('<p># kein Titel *stern*</p>')).toBe('\\# kein Titel \\*stern\\*');
    expect(htmlToMarkdown('<p>snake_case und _kursiv_ und a ~~b~~ c und [x](y) und [[w]] und 2 * 3</p>')).toBe('snake_case und \\_kursiv_ und a \\~\\~b\\~\\~ c und [x\\](y) und \\[[w]] und 2 \\* 3');
    // nur am Zeilenanfang wird ein Block-Marker entschärft
    expect(htmlToMarkdown('<p>foo <span># bar</span></p><p><b>foo</b># bar</p>')).toBe('foo # bar\n\n**foo**# bar');
    expect(htmlToMarkdown('<p>a | b<br>---|---</p>')).toBe('a | b\n\n---|---');
  });
  it('Links: Wikilinks, unsichere Schemata, relative URLs', () => {
    expect(htmlToMarkdown('<p><a data-wiki="Seite">Alias</a> <a data-wiki="Seite">Seite</a> <a href="javascript:alert(1)">x</a> <a href="/rel">y</a> <a href="https://a.b/c(d) e">z</a></p>'))
      .toBe('[[Seite|Alias]] [[Seite]] x [y](/rel) [z](https://a.b/c(d%29%20e)');
    expect(htmlToMarkdown('<a href="https://x.de"><img src="/a.png" alt="A"></a>')).toBe('![A](/a.png)');
  });
  it('unbekannte Inline-Elemente sind transparent, <br> bricht um', () => {
    expect(htmlToMarkdown('<p>a<ins>b</ins>c<br>d</p>')).toBe('abc\nd');
  });
  it('Entities / Semantik-Erkennung', () => {
    expect(decodeEntities('&lt;a&gt; &#252; &auml;')).toBe('<a> ü ä');
    expect(decodeEntities('&#0; &#xD800; &#x1F600;')).toBe('&#0; &#xD800; 😀');
    expect(htmlIsSemantic('<div style="color:red">x</div>')).toBe(false);
    expect(htmlIsSemantic('<ul><li>x</li></ul>')).toBe(true);
    expect(htmlIsSemantic('<span style="font-weight:700">x</span>')).toBe(true);
  });
  it('echter Text im HTML (Vorschaubild vs. Inhalt)', () => {
    expect(htmlHasText('<meta charset="utf-8"><img src="https://x.de/a.png" alt="">')).toBe(false);
    expect(htmlHasText('<p class="MsoNormal">Hallo</p>')).toBe(true);
    expect(htmlHasText('<table><tr><td>&nbsp;</td></tr></table>')).toBe(false);
    expect(htmlHasText('<style>p{content:"x"}</style><p>a<!-- b --></p>')).toBe(true);
    expect(htmlHasText('<p>&amp;</p>')).toBe(true);
  });
  it('Parser: lange Attribute, spitze Klammern im Text', () => {
    const long = 'x'.repeat(5000);
    expect(htmlToMarkdown(`<p title="${long}">a</p>`)).toBe('a');
    expect(htmlToMarkdown('<p>1 < 2 und a<b</p>')).toBe('1 < 2 und a<b');
    expect(parseHtml('<p><b>x</p>').children[0].children.length).toBe(1);
  });
  it('data:-URI → Datei', () => {
    const f = dataUrlToFile('data:image/png;base64,iVBORw0KGgo=', 'bild');
    expect(f?.name).toBe('bild.png');
    expect(f?.type).toBe('image/png');
    expect(f?.size).toBe(8);
    expect(dataUrlToFile('data:text/plain;base64,AAA', 'x')).toBeNull();
    expect(dataUrlToFile('kein data', 'x')).toBeNull();
  });
  it('robust gegen kaputtes HTML (Fuzz)', () => {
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
      // was als Markdown herauskommt, muss sich wieder parsen lassen
      expect(() => parseBlocks(md.split('\n'))).not.toThrow();
    }
  });
});

// Browser-Variante (DOMParser) muss dasselbe liefern wie die reine – läuft nur mit DOM.
describe.runIf(typeof DOMParser !== 'undefined')('domToMarkdown', () => {
  const cases = [
    '<h1>Titel</h1><p>Ein <b>fetter</b> und <em>kursiver</em> Text mit <a href="https://x.de">Link</a> und <code>a()</code>.</p>',
    '<ul><li>Eins<ul><li>Eins.a</li></ul></li><li><p>Zwei</p></li></ul><ol start="3"><li>Drei</li></ol><ul><li><input type="checkbox" checked> erledigt</li></ul>',
    '<table><thead><tr><th>A</th><th style="text-align:right">B</th></tr></thead><tbody><tr><td>1|2</td><td><b>3</b></td></tr></tbody></table>',
    '<pre><code class="language-ts">const a = 1;\nlet b = 2;</code></pre><blockquote><p>Zitat</p></blockquote><hr><img src="https://x.de/a.png" alt="Bild">',
    '<meta charset="utf-8"><script>alert(1)</script><b style="font-weight:normal"><p><span style="font-weight:700">Fett</span></p><p>A&nbsp;&amp;&#x42;</b>',
    '<p>a<p>b<ul><li>x<li>y</ul>',
  ];
  it('entspricht der reinen Variante', () => {
    for (const c of cases) expect(domToMarkdown(c)).toBe(htmlToMarkdown(c));
  });
});
