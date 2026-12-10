import { describe, expect, it } from 'vitest';
import { dark, light } from '../../theme';
import { highlightLine, TOK_KINDS, tokColors, type TokKind } from '../highlight';

type Run = [string, TokKind];

/** Tokens einer Zeile als [Text, Kind]-Paare. */
function runs(lang: string, line: string, state = 0): Run[] {
  const { tokens } = highlightLine(lang, line, state);
  const out: Run[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const start = tokens[i] >>> 8;
    const end = i + 1 < tokens.length ? tokens[i + 1] >>> 8 : line.length;
    out.push([line.slice(start, end), TOK_KINDS[tokens[i] & 0xff]]);
  }
  return out;
}

/** Kompakte Darstellung: `"text":kind`, durch Leerzeichen getrennt. */
function show(lang: string, line: string, state = 0): string {
  return runs(lang, line, state)
    .map(([t, k]) => `${JSON.stringify(t)}:${k}`)
    .join(' ');
}

/** Kind des Tokens, das den Offset des ersten Vorkommens von `needle` enthält. */
function kindAt(lang: string, line: string, needle: string, state = 0): TokKind | undefined {
  const idx = line.indexOf(needle);
  expect(idx, `"${needle}" fehlt in "${line}"`).toBeGreaterThanOrEqual(0);
  const { tokens } = highlightLine(lang, line, state);
  let kind: TokKind | undefined;
  for (let i = 0; i < tokens.length; i++) {
    if ((tokens[i] >>> 8) <= idx) kind = TOK_KINDS[tokens[i] & 0xff];
    else break;
  }
  return kind;
}

/** Prüft die Token-Invarianten: lückenlos, aufsteigend, erstes Token bei 0. */
function expectSane(lang: string, line: string, state = 0): void {
  const { tokens } = highlightLine(lang, line, state);
  expect(tokens.length).toBeGreaterThan(0);
  let prev = -1;
  let text = '';
  for (let i = 0; i < tokens.length; i++) {
    const start = tokens[i] >>> 8;
    const kind = tokens[i] & 0xff;
    expect(start).toBeGreaterThan(prev);
    expect(start).toBeLessThanOrEqual(line.length);
    expect(kind).toBeLessThan(TOK_KINDS.length);
    text += line.slice(prev < 0 ? 0 : prev, start);
    prev = start;
  }
  text += line.slice(prev < 0 ? 0 : prev);
  expect(text).toBe(line);
  expect(tokens[0] >>> 8).toBe(0);
}

describe('Token-Format', () => {
  it('erstes Token beginnt bei 0, Tokens sind lückenlos und aufsteigend', () => {
    const samples: [string, string][] = [
      ['js', 'const a = foo(1, "x"); // Ende'],
      ['ts', 'let x: Foo = new Bar();'],
      ['rust', 'let s = r#"a"#;'],
      ['go', 'func main() { fmt.Println("hi") }'],
      ['json', '{"a": [1, true, null]}'],
      ['python', 'def f(x): return f"{x}"'],
      ['bash', 'echo "$HOME" | grep -q foo # ok'],
      ['sql', 'SELECT id, COUNT(*) FROM t WHERE a = 1;'],
      ['html', '<div class="a">x &amp; <b>y</b></div>'],
      ['css', '.a > b:hover { color: #fff; }'],
      ['yaml', 'key: value # c'],
      ['toml', '[table]\nkey = "v"'],
      ['md', '# Titel mit [Link](http://x)'],
      ['c', '#include <stdio.h>\nint main(void) { return 0; }'],
      ['java', 'public class A { void f() {} }'],
    ];
    for (const [lang, src] of samples) {
      let state = 0;
      for (const line of src.split('\n')) {
        expectSane(lang, line, state);
        state = highlightLine(lang, line, state).endState;
      }
    }
  });

  it('leere Zeile → genau ein plain-Token bei 0', () => {
    for (const lang of ['js', 'python', 'html', 'md', 'unbekannt']) {
      const { tokens, endState } = highlightLine(lang, '', 0);
      expect(tokens.length).toBe(1);
      expect(tokens[0] >>> 8).toBe(0);
      expect(TOK_KINDS[tokens[0] & 0xff]).toBe('plain');
      expect(endState).toBe(0);
    }
  });

  it('unbekannte Sprache → ein plain-Token', () => {
    expect(show('brainfuck', '++[->+<]')).toBe('"++[->+<]":plain');
    expect(show('', 'x')).toBe('"x":plain');
  });

  it('Sprachnamen sind case-insensitiv', () => {
    expect(show('TS', 'const a: string = "x"')).toBe(show('ts', 'const a: string = "x"'));
    expect(show('Python', 'def f(): pass')).toBe(show('python', 'def f(): pass'));
  });

  it('lange Zeile mit sehr vielen Tokens (Puffer wächst)', () => {
    const line = Array.from({ length: 2000 }, (_, i) => `a${i};`).join('');
    const { tokens } = highlightLine('js', line, 0);
    expect(tokens.length).toBeGreaterThan(1000);
    expectSane('js', line);
  });
});

describe('JavaScript / TypeScript', () => {
  it('Keywords, Strings, Zahlen, Funktionsaufrufe', () => {
    const line = 'const total = sum(1, 0x1f, 2.5e3, "a\\"b");';
    expect(kindAt('js', line, 'const')).toBe('keyword');
    expect(kindAt('js', line, 'sum')).toBe('func');
    expect(kindAt('js', line, '0x1f')).toBe('number');
    expect(kindAt('js', line, '2.5e3')).toBe('number');
    expect(kindAt('js', line, '"a\\"b"')).toBe('string');
    expect(kindAt('js', line, '(')).toBe('punct');
  });

  it('Regex wird nur an Ausdrucksanfang als String erkannt', () => {
    expect(kindAt('js', 'const re = /ab+c/gi;', '/ab+c/gi')).toBe('string');
    expect(kindAt('js', 'const x = a / b / c;', '/ b /')).not.toBe('string');
    expect(kindAt('js', 'return /x/.test(s);', '/x/')).toBe('string');
  });

  it('Template-Strings laufen über Zeilen, ${…} wird als Code hervorgehoben', () => {
    const a = highlightLine('js', 'const s = `a ${x + 1} b', 0);
    expect(a.endState).not.toBe(0);
    expect(kindAt('js', 'const s = `a ${x + 1} b', '`a ${')).toBe('string');
    expect(kindAt('js', 'const s = `a ${x + 1} b', 'x + 1')).toBe('plain');
    const b = highlightLine('js', 'noch ${fn(2)} Ende`;', a.endState);
    expect(b.endState).toBe(0);
    expect(kindAt('js', 'noch ${fn(2)} Ende`;', 'fn', a.endState)).toBe('func');
    expect(kindAt('js', 'noch ${fn(2)} Ende`;', '2', a.endState)).toBe('number');
    expect(kindAt('js', 'noch ${fn(2)} Ende`;', 'Ende`', a.endState)).toBe('string');
  });

  it('Template-Ausdruck, der die Zeile nicht schließt', () => {
    const a = highlightLine('js', 'const s = `a ${ { x: 1,', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('js', 'y: 2 } } c`;', a.endState);
    expect(b.endState).toBe(0);
    expect(kindAt('js', 'y: 2 } } c`;', 'y', a.endState)).toBe('plain');
    expect(kindAt('js', 'y: 2 } } c`;', '2', a.endState)).toBe('number');
    expect(kindAt('js', 'y: 2 } } c`;', 'c`', a.endState)).toBe('string');
  });

  it('mehrzeiliger Blockkommentar', () => {
    const a = highlightLine('js', 'const a = 1; /* los', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('js', ' * noch drin', a.endState);
    expect(b.endState).toBe(a.endState);
    expect(show('js', ' * noch drin', a.endState)).toBe('" * noch drin":comment');
    const c = highlightLine('js', ' Ende */ const b = 2;', b.endState);
    expect(c.endState).toBe(0);
    expect(kindAt('js', ' Ende */ const b = 2;', 'const')).toBe('keyword');
  });

  it('TS: Großgeschriebene Bezeichner sind Typen, new Foo() ebenfalls', () => {
    expect(kindAt('ts', 'let x: MyType = new Other();', 'MyType')).toBe('type');
    expect(kindAt('ts', 'let x: MyType = new Other();', 'Other')).toBe('type');
    expect(kindAt('ts', 'let x: string = "a";', 'string')).toBe('type');
    expect(kindAt('ts', 'const y = helper(1);', 'helper')).toBe('func');
    // in JS gibt es keine Typen
    expect(kindAt('js', 'let x = new Other();', 'Other')).toBe('func');
  });

  it('JSX: Tags und Attribute', () => {
    const line = 'const el = <div className="a" onClick={go}>x</div>;';
    expect(kindAt('jsx', line, 'div')).toBe('tag');
    expect(kindAt('jsx', line, 'className')).toBe('attr');
    expect(kindAt('jsx', line, '"a"')).toBe('string');
    expect(kindAt('jsx', line, 'go')).toBe('plain');
    expect(kindAt('jsx', line, '</div>')).toBe('punct');
    expect(kindAt('tsx', 'const el = <Foo bar={1} />;', 'Foo')).toBe('tag');
    // Vergleich ist kein Tag
    expect(kindAt('jsx', 'if (a < b) {}', '<')).toBe('punct');
  });

  it('JSX: Attributausdrücke und Kindtext sind Code bzw. Text', () => {
    const line = 'const el = <div onClick={() => go(1)}>Hi {name}</div>;';
    expect(kindAt('jsx', line, 'go')).toBe('func');
    expect(kindAt('jsx', line, '1')).toBe('number');
    expect(kindAt('jsx', line, 'Hi')).toBe('plain');
    expect(kindAt('jsx', line, 'name')).toBe('plain');
    // Fragment und Tags mit Punkt
    const frag = 'return <><Foo.Bar a={1} {...rest} />text</>;';
    expect(kindAt('jsx', frag, 'Foo.Bar')).toBe('tag');
    expect(kindAt('jsx', frag, 'rest')).toBe('plain');
    expect(kindAt('jsx', frag, 'text')).toBe('plain');
  });

  it('verschachteltes Template in ${…} bleibt im Ausdruck', () => {
    const line = 'const t = `a ${b ? `c${d}` : e} f`;';
    const { endState } = highlightLine('js', line, 0);
    expect(endState).toBe(0);
    expect(kindAt('js', line, '`c${d}`')).toBe('string');
    expect(kindAt('js', line, 'e}')).toBe('plain');
    expect(kindAt('js', line, 'f`')).toBe('string');
  });

  it('Aliase liefern dasselbe Ergebnis', () => {
    const line = 'const a = f(1);';
    for (const lang of ['js', 'javascript', 'mjs']) expect(show(lang, line)).toBe(show('js', line));
    for (const lang of ['ts', 'typescript']) expect(show(lang, line)).toBe(show('ts', line));
  });

  it('TS: Blockkommentar über Zeilen', () => {
    const a = highlightLine('ts', 'interface A { /* los', 0);
    expect(a.endState).not.toBe(0);
    expect(show('typescript', '  noch drin', a.endState)).toBe('"  noch drin":comment');
    const c = highlightLine('ts', '  Ende */ x: string; }', a.endState);
    expect(c.endState).toBe(0);
    expect(kindAt('ts', '  Ende */ x: string; }', 'string', a.endState)).toBe('type');
  });
});

describe('JSON', () => {
  it('Schlüssel sind attr, Werte string/number/keyword', () => {
    const line = '{"name": "x", "n": -1.5e2, "ok": true, "nil": null}';
    expect(kindAt('json', line, '"name"')).toBe('attr');
    expect(kindAt('json', line, '"x"')).toBe('string');
    expect(kindAt('json', line, '-1.5e2')).toBe('number');
    expect(kindAt('json', line, 'true')).toBe('keyword');
    expect(kindAt('json', line, 'null')).toBe('keyword');
    expect(kindAt('json', line, '{')).toBe('punct');
  });

  it('Kommentare (JSONC) inkl. mehrzeiligem Block', () => {
    const a = highlightLine('json', '{ // los', 0);
    expect(kindAt('json', '{ // los', '// los')).toBe('comment');
    expect(a.endState).toBe(0);
    const b = highlightLine('json', '{ /* los', 0);
    expect(b.endState).not.toBe(0);
    const c = highlightLine('json', '  weiter */ "a": 1 }', b.endState);
    expect(c.endState).toBe(0);
    expect(kindAt('json', '  weiter */ "a": 1 }', '"a"')).toBe('attr');
  });
});

describe('Rust', () => {
  it('Keywords, Typen, Lifetimes, Char-Literale', () => {
    const line = "fn run<'a>(x: &'a str) -> Vec<u8> { let c = 'x'; return vec![]; }";
    expect(kindAt('rust', line, 'fn')).toBe('keyword');
    // `run<…>` ist kein Aufruf → kein func
    expect(kindAt('rust', line, 'run')).toBe('plain');
    expect(kindAt('rust', line, "'a>(x")).toBe('plain');
    expect(kindAt('rust', line, 'str')).toBe('type');
    expect(kindAt('rust', line, 'Vec')).toBe('type');
    expect(kindAt('rust', line, 'u8')).toBe('type');
    expect(kindAt('rust', line, "'x'")).toBe('string');
    expect(kindAt('rust', line, 'let')).toBe('keyword');
    expect(kindAt('rust', 'fn main() {}', 'main')).toBe('func');
  });

  it('Raw-Strings laufen über Zeilen', () => {
    const a = highlightLine('rust', 'let s = r#"anfang', 0);
    expect(a.endState).not.toBe(0);
    expect(show('rust', 'mitte " und #', a.endState)).toBe('"mitte \\" und #":string');
    const c = highlightLine('rust', 'ende"#; let t = 1;', a.endState);
    expect(c.endState).toBe(0);
    expect(kindAt('rust', 'ende"#; let t = 1;', 'let', a.endState)).toBe('keyword');
  });

  it('verschachtelte Blockkommentare', () => {
    const a = highlightLine('rust', '/* a /* b */ c', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('rust', 'd */ e */ let x = 1;', a.endState);
    expect(b.endState).toBe(0);
    expect(kindAt('rust', 'd */ e */ let x = 1;', 'let')).toBe('keyword');
  });

  it('Some(x) ist ein Typ, nicht ein Funktionsaufruf', () => {
    expect(kindAt('rust', 'let v = Some(1);', 'Some')).toBe('type');
    expect(kindAt('rs', 'let v = make(1);', 'make')).toBe('func');
  });
});

describe('Python', () => {
  it('Keywords, def, Zahlen, f-Strings', () => {
    const line = 'def calc(x: int) -> float: return len(f"{x}") + 0x1f + 1_000';
    expect(kindAt('python', line, 'def')).toBe('keyword');
    expect(kindAt('python', line, 'calc')).toBe('func');
    expect(kindAt('python', line, 'return')).toBe('keyword');
    expect(kindAt('python', line, 'len')).toBe('func');
    expect(kindAt('python', line, 'f"{x}"')).toBe('string');
    expect(kindAt('python', line, '0x1f')).toBe('number');
    expect(kindAt('python', line, '1_000')).toBe('number');
  });

  it('dreifache Anführungszeichen laufen über Zeilen', () => {
    const a = highlightLine('python', 's = """anfang', 0);
    expect(a.endState).not.toBe(0);
    expect(show('python', '  # kein Kommentar', a.endState)).toBe('"  # kein Kommentar":string');
    const c = highlightLine('python', 'ende""" + 1', a.endState);
    expect(c.endState).toBe(0);
    expect(kindAt('python', 'ende""" + 1', '1', a.endState)).toBe('number');

    const d = highlightLine('python', "s = '''a", 0);
    expect(d.endState).not.toBe(0);
    expect(highlightLine('python', "b'''", d.endState).endState).toBe(0);
  });

  it('Zeilenkommentar', () => {
    expect(show('py', 'x = 1  # los')).toBe('"x ":plain "=":punct " ":plain "1":number "  ":plain "# los":comment');
  });
});

describe('Go', () => {
  it('Keywords, Typen, Funktionsaufrufe', () => {
    const line = 'func add(a int, b int) int { return a + b }';
    expect(kindAt('go', line, 'func')).toBe('keyword');
    expect(kindAt('go', line, 'add')).toBe('func');
    expect(kindAt('go', line, 'int')).toBe('type');
    expect(kindAt('go', line, 'return')).toBe('keyword');
  });

  it('Raw-Strings über Zeilen und Kommentare', () => {
    const a = highlightLine('go', 's := `anfang', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('go', 'ende` // danach', a.endState);
    expect(b.endState).toBe(0);
    expect(kindAt('go', 'ende` // danach', '// danach', a.endState)).toBe('comment');
    const c = highlightLine('go', '/* los', 0);
    expect(c.endState).not.toBe(0);
    expect(highlightLine('go', 'ende */ x := 1', c.endState).endState).toBe(0);
  });

  it('großgeschriebene Bezeichner: Aufruf bleibt func', () => {
    expect(kindAt('go', 'fmt.Println("x")', 'Println')).toBe('func');
    expect(kindAt('go', 'var v MyType', 'MyType')).toBe('type');
  });
});

describe('Bash', () => {
  it('Keywords, Variablen, Strings, Kommentar', () => {
    const line = 'if [ -n "$HOME" ]; then echo ${PATH} | grep -q x; fi # fertig';
    expect(kindAt('bash', line, 'if')).toBe('keyword');
    expect(kindAt('bash', line, 'then')).toBe('keyword');
    expect(kindAt('bash', line, 'fi')).toBe('keyword');
    expect(kindAt('bash', line, '"$HOME"')).toBe('string');
    expect(kindAt('bash', line, '${PATH}')).toBe('attr');
    expect(kindAt('bash', line, '# fertig')).toBe('comment');
  });

  it('# mitten im Wort ist kein Kommentar, Funktionen sind func', () => {
    expect(kindAt('sh', 'echo a#b', '#b')).not.toBe('comment');
    expect(kindAt('shell', 'greet() { echo hi; }', 'greet')).toBe('func');
    expect(kindAt('zsh', "x='a b'", "'a b'")).toBe('string');
  });
});

describe('SQL', () => {
  it('Keywords case-insensitiv, Typen, Funktionen', () => {
    const line = 'SELECT id, COUNT(*) FROM users WHERE name = \'x\';';
    expect(kindAt('sql', line, 'SELECT')).toBe('keyword');
    expect(kindAt('sql', line, 'FROM')).toBe('keyword');
    expect(kindAt('sql', line, 'COUNT')).toBe('func');
    expect(kindAt('sql', line, "'x'")).toBe('string');
    expect(kindAt('sql', 'CREATE TABLE t (id INTEGER)', 'INTEGER')).toBe('type');
    expect(kindAt('sql', 'select 1', 'select')).toBe('keyword');
  });

  it('Zeilen- und Blockkommentare', () => {
    expect(show('sql', 'SELECT 1 -- los')).toBe('"SELECT":keyword " ":plain "1":number " ":plain "-- los":comment');
    const a = highlightLine('sql', '/* los', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('sql', 'ende */ SELECT 2', a.endState);
    expect(b.endState).toBe(0);
    expect(kindAt('sql', 'ende */ SELECT 2', 'SELECT')).toBe('keyword');
  });
});

describe('HTML / XML', () => {
  it('Tags, Attribute, Werte, Text', () => {
    const line = '<a href="https://x.y" data-n=1>Klick</a>';
    expect(kindAt('html', line, 'a href')).toBe('tag');
    expect(kindAt('html', line, 'href')).toBe('attr');
    expect(kindAt('html', line, '"https://x.y"')).toBe('string');
    expect(kindAt('html', line, 'data-n')).toBe('attr');
    expect(kindAt('html', line, 'Klick')).toBe('plain');
    expect(kindAt('xml', '<root><x/></root>', 'root')).toBe('tag');
  });

  it('mehrzeiliger Kommentar', () => {
    const a = highlightLine('html', '<p>a</p><!-- los', 0);
    expect(a.endState).not.toBe(0);
    expect(show('html', ' noch drin', a.endState)).toBe('" noch drin":comment');
    const c = highlightLine('html', ' Ende --><p>b</p>', a.endState);
    expect(c.endState).toBe(0);
    expect(kindAt('html', ' Ende --><p>b</p>', 'p')).toBe('tag');
  });

  it('Tag über mehrere Zeilen', () => {
    const a = highlightLine('html', '<div', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('html', '  class="x" id="y">', a.endState);
    expect(b.endState).toBe(0);
    expect(kindAt('html', '  class="x" id="y">', 'class', a.endState)).toBe('attr');
    expect(kindAt('html', '  class="x" id="y">', '"y"', a.endState)).toBe('string');
  });

  it('script-Inhalt wird nicht als Tags zerlegt', () => {
    const a = highlightLine('html', '<script>if (a < b) { x(); }', 0);
    expect(a.endState).not.toBe(0);
    expect(show('html', 'if (a < b) { x(); }', a.endState)).toBe('"if (a < b) { x(); }":plain');
    const c = highlightLine('html', '</script><p>ok</p>', a.endState);
    expect(c.endState).toBe(0);
    expect(kindAt('html', '</script><p>ok</p>', 'p')).toBe('tag');
  });
});

describe('CSS / SCSS', () => {
  it('Selektoren, Eigenschaften, Werte', () => {
    const line = 'a:hover { color: #fff; width: calc(100% - 2px); }';
    expect(kindAt('css', line, 'a:hover')).toBe('tag');
    expect(kindAt('css', line, 'hover')).toBe('attr');
    expect(kindAt('css', line, 'color')).toBe('attr');
    expect(kindAt('css', line, '#fff')).toBe('number');
    expect(kindAt('css', line, 'calc')).toBe('func');
    expect(kindAt('css', line, '2px')).toBe('number');
  });

  it('Zustand über Zeilen: Block und Blockkommentar', () => {
    const a = highlightLine('css', '.a {', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('css', '  color: red; /* los', a.endState);
    expect(b.endState).not.toBe(0);
    expect(kindAt('css', '  color: red; /* los', 'color', a.endState)).toBe('attr');
    expect(show('css', '  noch drin */', b.endState)).toBe('"  noch drin */":comment');
    const c = highlightLine('css', '  noch drin */', b.endState);
    expect(c.endState).not.toBe(0); // immer noch im Block
    const d = highlightLine('css', '}', c.endState);
    expect(d.endState).toBe(0);
  });

  it('verschachtelte Selektoren in @media bleiben Selektoren', () => {
    const line = '@media (min-width: 768px) { .a > .b:hover { color: var(--x); } }';
    expect(kindAt('css', line, 'min-width')).toBe('attr');
    expect(kindAt('css', line, '.a >')).toBe('punct');
    expect(kindAt('css', line, 'a >')).toBe('tag');
    expect(kindAt('css', line, 'b:hover')).toBe('tag');
    expect(kindAt('css', line, 'hover')).toBe('attr');
    expect(kindAt('css', line, 'color')).toBe('attr');
    expect(kindAt('css', line, 'var')).toBe('func');
    expect(kindAt('css', line, '--x')).toBe('attr');
    expect(kindAt('css', 'a[href^="http"] { color: red }', 'href')).toBe('attr');
  });

  it('SCSS: //-Kommentar, $var, @mixin', () => {
    expect(kindAt('scss', '$c: red; // los', '$c')).toBe('attr');
    expect(kindAt('scss', '$c: red; // los', '// los')).toBe('comment');
    expect(kindAt('scss', '@mixin m { }', 'mixin')).toBe('keyword');
    expect(kindAt('css', 'a { b: c; } // x', '// x')).not.toBe('comment');
  });
});

describe('YAML', () => {
  it('Schlüssel, Werte, Kommentar', () => {
    const line = 'name: "knowdock"  # Titel';
    expect(kindAt('yaml', line, 'name')).toBe('attr');
    expect(kindAt('yaml', line, '"knowdock"')).toBe('string');
    expect(kindAt('yaml', line, '# Titel')).toBe('comment');
  });

  it('Skalare, Anker, Listen', () => {
    const line = '- enabled: true';
    expect(kindAt('yaml', line, '-')).toBe('punct');
    expect(kindAt('yaml', line, 'enabled')).toBe('attr');
    expect(kindAt('yaml', line, 'true')).toBe('keyword');
    expect(kindAt('yml', 'port: 8080', '8080')).toBe('number');
    expect(kindAt('yaml', 'base: &b x', '&b')).toBe('type');
    expect(kindAt('yaml', 'use: *b', '*b')).toBe('type');
  });

  it('# mitten im Wort ist kein Kommentar', () => {
    expect(kindAt('yaml', 'url: http://x#y', '#y')).not.toBe('comment');
  });

  it('Block-Skalar: tiefer eingerückte Zeilen sind reiner Text', () => {
    const a = highlightLine('yaml', 'script: |', 0);
    expect(a.endState).not.toBe(0);
    expect(show('yaml', '  #!/bin/sh', a.endState)).toBe('"  #!/bin/sh":plain');
    const c = highlightLine('yaml', '  echo "hi" | grep x', a.endState);
    expect(c.endState).toBe(a.endState);
    // Leerzeilen gehören zum Block
    expect(highlightLine('yaml', '', a.endState).endState).toBe(a.endState);
    const d = highlightLine('yaml', 'after: 1', a.endState);
    expect(d.endState).toBe(0);
    expect(kindAt('yaml', 'after: 1', 'after', a.endState)).toBe('attr');
  });
});

describe('TOML', () => {
  it('Tabellen, Schlüssel, Werte', () => {
    const line = 'name = "knowdock"';
    expect(kindAt('toml', line, 'name')).toBe('attr');
    expect(kindAt('toml', line, '"knowdock"')).toBe('string');
    expect(kindAt('toml', '[package]', 'package')).toBe('type');
    expect(kindAt('toml', 'port = 8080 # c', '8080')).toBe('number');
    expect(kindAt('toml', 'port = 8080 # c', '# c')).toBe('comment');
    expect(kindAt('toml', 'debug = false', 'false')).toBe('keyword');
  });

  it('mehrzeilige Strings', () => {
    const a = highlightLine('toml', 'text = """anfang', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('toml', 'ende"""', a.endState);
    expect(b.endState).toBe(0);
    const c = highlightLine('toml', "text = '''a", 0);
    expect(c.endState).not.toBe(0);
    expect(highlightLine('toml', "b'''", c.endState).endState).toBe(0);
  });
});

describe('Markdown', () => {
  it('Überschrift, Inline-Code, Link', () => {
    expect(show('md', '# Titel')).toBe('"#":punct " Titel":keyword');
    expect(kindAt('md', 'Text mit `code` drin', '`code`')).toBe('string');
    const line = 'siehe [Doku](https://x.y) und [[Seite]]';
    expect(kindAt('md', line, 'Doku')).toBe('type');
    expect(kindAt('md', line, 'https://x.y')).toBe('string');
    expect(kindAt('md', line, 'Seite')).toBe('type');
  });

  it('Codeblock über Zeilen', () => {
    const a = highlightLine('md', '```ts', 0);
    expect(a.endState).not.toBe(0);
    expect(show('md', 'const a = 1;', a.endState)).toBe('"const a = 1;":plain');
    const c = highlightLine('md', '```', a.endState);
    expect(c.endState).toBe(0);
  });
});

describe('C / C++ / Java', () => {
  it('C: Präprozessor, Typen, Keywords', () => {
    const line = '#include <stdio.h>';
    expect(kindAt('c', line, '#')).toBe('punct');
    expect(kindAt('c', line, 'include')).toBe('keyword');
    expect(kindAt('c', line, '<stdio.h>')).toBe('string');
    const code = 'int main(void) { unsigned long x = sizeof(int); return 0; }';
    expect(kindAt('c', code, 'int main')).toBe('type');
    expect(kindAt('c', code, 'main')).toBe('func');
    expect(kindAt('c', code, 'return')).toBe('keyword');
    expect(kindAt('c', code, 'sizeof')).toBe('keyword');
  });

  it('C: Blockkommentar über Zeilen', () => {
    const a = highlightLine('c', '/* los', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('h', 'ende */ int x;', a.endState);
    expect(b.endState).toBe(0);
    expect(kindAt('h', 'ende */ int x;', 'int')).toBe('type');
  });

  it('C++: Klassen, new, Templates', () => {
    const line = 'std::vector<int> v;';
    expect(kindAt('cpp', line, 'vector')).toBe('type');
    expect(kindAt('cpp', line, 'int')).toBe('type');
    const cls = 'class Widget : public Base { Widget() { p = new Item(1); } };';
    expect(kindAt('cpp', cls, 'class')).toBe('keyword');
    expect(kindAt('cpp', cls, 'Widget :')).toBe('type');
    expect(kindAt('cpp', cls, 'Base')).toBe('type');
    expect(kindAt('cpp', cls, 'new')).toBe('keyword');
    // nach `new` ist auch ein Bezeichner vor `(` ein Typ
    expect(kindAt('cpp', cls, 'Item(1)')).toBe('type');
    expect(kindAt('c++', cls, 'new')).toBe('keyword');
  });

  it('C++: Blockkommentar über Zeilen', () => {
    const a = highlightLine('cpp', '/* los', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('hpp', 'ende */ int x;', a.endState);
    expect(b.endState).toBe(0);
    expect(kindAt('hpp', 'ende */ int x;', 'int', a.endState)).toBe('type');
  });

  it('Java: Keywords, Typen, new', () => {
    const line = 'public class App { private int n = new Counter(1); }';
    expect(kindAt('java', line, 'public')).toBe('keyword');
    expect(kindAt('java', line, 'class')).toBe('keyword');
    expect(kindAt('java', line, 'App')).toBe('type');
    expect(kindAt('java', line, 'int')).toBe('type');
    expect(kindAt('java', line, 'Counter')).toBe('type');
  });

  it('Java: Blockkommentar über Zeilen', () => {
    const a = highlightLine('java', '/** los', 0);
    expect(a.endState).not.toBe(0);
    expect(show('java', ' * @param x', a.endState)).toBe('" * @param x":comment');
    const c = highlightLine('java', ' */ public void f() {}', a.endState);
    expect(c.endState).toBe(0);
    expect(kindAt('java', ' */ public void f() {}', 'public', a.endState)).toBe('keyword');
  });
});

describe('tokColors', () => {
  it('Kommentare = textFaint, Keywords = Akzent, plain = text', () => {
    for (const theme of [dark, light]) {
      const c = tokColors(theme);
      expect(c.comment).toBe(theme.textFaint);
      expect(c.keyword).toBe(theme.accent);
      expect(c.plain).toBe(theme.text);
      expect(c.punct).toBe(theme.textMuted);
    }
  });

  it('alle Arten vorhanden, deckend und je Theme verschieden', () => {
    for (const theme of [dark, light]) {
      const c = tokColors(theme);
      for (const k of TOK_KINDS) {
        expect(typeof c[k]).toBe('number');
        expect(c[k]).toBeGreaterThanOrEqual(0); // vorzeichenlos wie in theme.ts
        expect(c[k] & 0xff).toBe(0xff);
      }
      // Akzent sparsam: nur Keywords
      const accent = theme.accent >>> 8;
      const withAccent = TOK_KINDS.filter((k) => c[k] >>> 8 === accent);
      expect(withAccent).toEqual(['keyword']);
    }
    const d = tokColors(dark);
    const l = tokColors(light);
    for (const k of TOK_KINDS) expect(d[k]).not.toBe(l[k]);
  });

  it('Ergebnis wird pro Theme zwischengespeichert', () => {
    expect(tokColors(dark)).toBe(tokColors(dark));
    expect(tokColors(light)).toBe(tokColors(light));
  });

  it('alle Arten außer Kommentar sind auf codeBg gut lesbar (≥ 4,5:1)', () => {
    const lin = (c: number) => {
      c /= 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    // Farben sind 0xRRGGBBAA
    const lum = (hex: number) =>
      0.2126 * lin((hex >>> 24) & 255) + 0.7152 * lin((hex >>> 16) & 255) + 0.0722 * lin((hex >>> 8) & 255);
    const ratio = (a: number, b: number) => {
      const l1 = lum(a);
      const l2 = lum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    for (const theme of [dark, light]) {
      const c = tokColors(theme);
      for (const k of TOK_KINDS) {
        if (k === 'comment') continue; // bewusst gedämpft (textFaint)
        expect(ratio(c[k], theme.codeBg), `${theme.name}/${k}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
