import { describe, expect, it } from 'vitest';
import { dark, light } from '../../theme';
import { highlightLine, TOK_KINDS, tokColors, type TokKind } from '../highlight';

type Run = [string, TokKind];

/** Tokens of a line as [text, kind] pairs. */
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

/** Compact form: `"text":kind`, separated by spaces. */
function show(lang: string, line: string, state = 0): string {
  return runs(lang, line, state)
    .map(([t, k]) => `${JSON.stringify(t)}:${k}`)
    .join(' ');
}

/** Kind of the token that contains the offset of the first occurrence of `needle`. */
function kindAt(lang: string, line: string, needle: string, state = 0): TokKind | undefined {
  const idx = line.indexOf(needle);
  expect(idx, `"${needle}" is missing in "${line}"`).toBeGreaterThanOrEqual(0);
  const { tokens } = highlightLine(lang, line, state);
  let kind: TokKind | undefined;
  for (let i = 0; i < tokens.length; i++) {
    if ((tokens[i] >>> 8) <= idx) kind = TOK_KINDS[tokens[i] & 0xff];
    else break;
  }
  return kind;
}

/** Checks the token invariants: gap-free, ascending, first token at 0. */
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

describe('Token format', () => {
  it('first token starts at 0, tokens are gap-free and ascending', () => {
    const samples: [string, string][] = [
      ['js', 'const a = foo(1, "x"); // end'],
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
      ['md', '# Title with [Link](http://x)'],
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

  it('empty line → exactly one plain token at 0', () => {
    for (const lang of ['js', 'python', 'html', 'md', 'unknown']) {
      const { tokens, endState } = highlightLine(lang, '', 0);
      expect(tokens.length).toBe(1);
      expect(tokens[0] >>> 8).toBe(0);
      expect(TOK_KINDS[tokens[0] & 0xff]).toBe('plain');
      expect(endState).toBe(0);
    }
  });

  it('unknown language → one plain token', () => {
    expect(show('brainfuck', '++[->+<]')).toBe('"++[->+<]":plain');
    expect(show('', 'x')).toBe('"x":plain');
  });

  it('language names are case-insensitive', () => {
    expect(show('TS', 'const a: string = "x"')).toBe(show('ts', 'const a: string = "x"'));
    expect(show('Python', 'def f(): pass')).toBe(show('python', 'def f(): pass'));
  });

  it('long line with very many tokens (buffer grows)', () => {
    const line = Array.from({ length: 2000 }, (_, i) => `a${i};`).join('');
    const { tokens } = highlightLine('js', line, 0);
    expect(tokens.length).toBeGreaterThan(1000);
    expectSane('js', line);
  });
});

describe('JavaScript / TypeScript', () => {
  it('Keywords, strings, numbers, function calls', () => {
    const line = 'const total = sum(1, 0x1f, 2.5e3, "a\\"b");';
    expect(kindAt('js', line, 'const')).toBe('keyword');
    expect(kindAt('js', line, 'sum')).toBe('func');
    expect(kindAt('js', line, '0x1f')).toBe('number');
    expect(kindAt('js', line, '2.5e3')).toBe('number');
    expect(kindAt('js', line, '"a\\"b"')).toBe('string');
    expect(kindAt('js', line, '(')).toBe('punct');
  });

  it('regex is only recognized as a string at the start of an expression', () => {
    expect(kindAt('js', 'const re = /ab+c/gi;', '/ab+c/gi')).toBe('string');
    expect(kindAt('js', 'const x = a / b / c;', '/ b /')).not.toBe('string');
    expect(kindAt('js', 'return /x/.test(s);', '/x/')).toBe('string');
  });

  it('template strings span lines, ${…} is highlighted as code', () => {
    const a = highlightLine('js', 'const s = `a ${x + 1} b', 0);
    expect(a.endState).not.toBe(0);
    expect(kindAt('js', 'const s = `a ${x + 1} b', '`a ${')).toBe('string');
    expect(kindAt('js', 'const s = `a ${x + 1} b', 'x + 1')).toBe('plain');
    const b = highlightLine('js', 'still ${fn(2)} end`;', a.endState);
    expect(b.endState).toBe(0);
    expect(kindAt('js', 'still ${fn(2)} end`;', 'fn', a.endState)).toBe('func');
    expect(kindAt('js', 'still ${fn(2)} end`;', '2', a.endState)).toBe('number');
    expect(kindAt('js', 'still ${fn(2)} end`;', 'end`', a.endState)).toBe('string');
  });

  it('template expression that does not close on the line', () => {
    const a = highlightLine('js', 'const s = `a ${ { x: 1,', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('js', 'y: 2 } } c`;', a.endState);
    expect(b.endState).toBe(0);
    expect(kindAt('js', 'y: 2 } } c`;', 'y', a.endState)).toBe('plain');
    expect(kindAt('js', 'y: 2 } } c`;', '2', a.endState)).toBe('number');
    expect(kindAt('js', 'y: 2 } } c`;', 'c`', a.endState)).toBe('string');
  });

  it('multi-line block comment', () => {
    const a = highlightLine('js', 'const a = 1; /* start', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('js', ' * still inside', a.endState);
    expect(b.endState).toBe(a.endState);
    expect(show('js', ' * still inside', a.endState)).toBe('" * still inside":comment');
    const c = highlightLine('js', ' end */ const b = 2;', b.endState);
    expect(c.endState).toBe(0);
    expect(kindAt('js', ' end */ const b = 2;', 'const')).toBe('keyword');
  });

  it('TS: capitalized identifiers are types, new Foo() as well', () => {
    expect(kindAt('ts', 'let x: MyType = new Other();', 'MyType')).toBe('type');
    expect(kindAt('ts', 'let x: MyType = new Other();', 'Other')).toBe('type');
    expect(kindAt('ts', 'let x: string = "a";', 'string')).toBe('type');
    expect(kindAt('ts', 'const y = helper(1);', 'helper')).toBe('func');
    // JS has no types
    expect(kindAt('js', 'let x = new Other();', 'Other')).toBe('func');
  });

  it('JSX: tags and attributes', () => {
    const line = 'const el = <div className="a" onClick={go}>x</div>;';
    expect(kindAt('jsx', line, 'div')).toBe('tag');
    expect(kindAt('jsx', line, 'className')).toBe('attr');
    expect(kindAt('jsx', line, '"a"')).toBe('string');
    expect(kindAt('jsx', line, 'go')).toBe('plain');
    expect(kindAt('jsx', line, '</div>')).toBe('punct');
    expect(kindAt('tsx', 'const el = <Foo bar={1} />;', 'Foo')).toBe('tag');
    // a comparison is not a tag
    expect(kindAt('jsx', 'if (a < b) {}', '<')).toBe('punct');
  });

  it('JSX: attribute expressions and child text are code and text', () => {
    const line = 'const el = <div onClick={() => go(1)}>Hi {name}</div>;';
    expect(kindAt('jsx', line, 'go')).toBe('func');
    expect(kindAt('jsx', line, '1')).toBe('number');
    expect(kindAt('jsx', line, 'Hi')).toBe('plain');
    expect(kindAt('jsx', line, 'name')).toBe('plain');
    // fragment and tags with a dot
    const frag = 'return <><Foo.Bar a={1} {...rest} />text</>;';
    expect(kindAt('jsx', frag, 'Foo.Bar')).toBe('tag');
    expect(kindAt('jsx', frag, 'rest')).toBe('plain');
    expect(kindAt('jsx', frag, 'text')).toBe('plain');
  });

  it('nested template in ${…} stays in the expression', () => {
    const line = 'const t = `a ${b ? `c${d}` : e} f`;';
    const { endState } = highlightLine('js', line, 0);
    expect(endState).toBe(0);
    expect(kindAt('js', line, '`c${d}`')).toBe('string');
    expect(kindAt('js', line, 'e}')).toBe('plain');
    expect(kindAt('js', line, 'f`')).toBe('string');
  });

  it('aliases give the same result', () => {
    const line = 'const a = f(1);';
    for (const lang of ['js', 'javascript', 'mjs']) expect(show(lang, line)).toBe(show('js', line));
    for (const lang of ['ts', 'typescript']) expect(show(lang, line)).toBe(show('ts', line));
  });

  it('TS: block comment across lines', () => {
    const a = highlightLine('ts', 'interface A { /* start', 0);
    expect(a.endState).not.toBe(0);
    expect(show('typescript', '  still inside', a.endState)).toBe('"  still inside":comment');
    const c = highlightLine('ts', '  end */ x: string; }', a.endState);
    expect(c.endState).toBe(0);
    expect(kindAt('ts', '  end */ x: string; }', 'string', a.endState)).toBe('type');
  });
});

describe('JSON', () => {
  it('keys are attr, values string/number/keyword', () => {
    const line = '{"name": "x", "n": -1.5e2, "ok": true, "nil": null}';
    expect(kindAt('json', line, '"name"')).toBe('attr');
    expect(kindAt('json', line, '"x"')).toBe('string');
    expect(kindAt('json', line, '-1.5e2')).toBe('number');
    expect(kindAt('json', line, 'true')).toBe('keyword');
    expect(kindAt('json', line, 'null')).toBe('keyword');
    expect(kindAt('json', line, '{')).toBe('punct');
  });

  it('comments (JSONC) incl. multi-line block', () => {
    const a = highlightLine('json', '{ // start', 0);
    expect(kindAt('json', '{ // start', '// start')).toBe('comment');
    expect(a.endState).toBe(0);
    const b = highlightLine('json', '{ /* start', 0);
    expect(b.endState).not.toBe(0);
    const c = highlightLine('json', '  more */ "a": 1 }', b.endState);
    expect(c.endState).toBe(0);
    expect(kindAt('json', '  more */ "a": 1 }', '"a"')).toBe('attr');
  });
});

describe('Rust', () => {
  it('Keywords, types, lifetimes, char literals', () => {
    const line = "fn run<'a>(x: &'a str) -> Vec<u8> { let c = 'x'; return vec![]; }";
    expect(kindAt('rust', line, 'fn')).toBe('keyword');
    // `run<…>` is not a call → no func
    expect(kindAt('rust', line, 'run')).toBe('plain');
    expect(kindAt('rust', line, "'a>(x")).toBe('plain');
    expect(kindAt('rust', line, 'str')).toBe('type');
    expect(kindAt('rust', line, 'Vec')).toBe('type');
    expect(kindAt('rust', line, 'u8')).toBe('type');
    expect(kindAt('rust', line, "'x'")).toBe('string');
    expect(kindAt('rust', line, 'let')).toBe('keyword');
    expect(kindAt('rust', 'fn main() {}', 'main')).toBe('func');
  });

  it('raw strings span lines', () => {
    const a = highlightLine('rust', 'let s = r#"start', 0);
    expect(a.endState).not.toBe(0);
    expect(show('rust', 'middle " and #', a.endState)).toBe('"middle \\" and #":string');
    const c = highlightLine('rust', 'end"#; let t = 1;', a.endState);
    expect(c.endState).toBe(0);
    expect(kindAt('rust', 'end"#; let t = 1;', 'let', a.endState)).toBe('keyword');
  });

  it('nested block comments', () => {
    const a = highlightLine('rust', '/* a /* b */ c', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('rust', 'd */ e */ let x = 1;', a.endState);
    expect(b.endState).toBe(0);
    expect(kindAt('rust', 'd */ e */ let x = 1;', 'let')).toBe('keyword');
  });

  it('Some(x) is a type, not a function call', () => {
    expect(kindAt('rust', 'let v = Some(1);', 'Some')).toBe('type');
    expect(kindAt('rs', 'let v = make(1);', 'make')).toBe('func');
  });
});

describe('Python', () => {
  it('Keywords, def, numbers, f-strings', () => {
    const line = 'def calc(x: int) -> float: return len(f"{x}") + 0x1f + 1_000';
    expect(kindAt('python', line, 'def')).toBe('keyword');
    expect(kindAt('python', line, 'calc')).toBe('func');
    expect(kindAt('python', line, 'return')).toBe('keyword');
    expect(kindAt('python', line, 'len')).toBe('func');
    expect(kindAt('python', line, 'f"{x}"')).toBe('string');
    expect(kindAt('python', line, '0x1f')).toBe('number');
    expect(kindAt('python', line, '1_000')).toBe('number');
  });

  it('triple quotes span lines', () => {
    const a = highlightLine('python', 's = """start', 0);
    expect(a.endState).not.toBe(0);
    expect(show('python', '  # not a comment', a.endState)).toBe('"  # not a comment":string');
    const c = highlightLine('python', 'end""" + 1', a.endState);
    expect(c.endState).toBe(0);
    expect(kindAt('python', 'end""" + 1', '1', a.endState)).toBe('number');

    const d = highlightLine('python', "s = '''a", 0);
    expect(d.endState).not.toBe(0);
    expect(highlightLine('python', "b'''", d.endState).endState).toBe(0);
  });

  it('Zeilenkommentar', () => {
    expect(show('py', 'x = 1  # start')).toBe('"x ":plain "=":punct " ":plain "1":number "  ":plain "# start":comment');
  });
});

describe('Go', () => {
  it('Keywords, types, function calls', () => {
    const line = 'func add(a int, b int) int { return a + b }';
    expect(kindAt('go', line, 'func')).toBe('keyword');
    expect(kindAt('go', line, 'add')).toBe('func');
    expect(kindAt('go', line, 'int')).toBe('type');
    expect(kindAt('go', line, 'return')).toBe('keyword');
  });

  it('raw strings across lines and comments', () => {
    const a = highlightLine('go', 's := `start', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('go', 'end` // after', a.endState);
    expect(b.endState).toBe(0);
    expect(kindAt('go', 'end` // after', '// after', a.endState)).toBe('comment');
    const c = highlightLine('go', '/* start', 0);
    expect(c.endState).not.toBe(0);
    expect(highlightLine('go', 'end */ x := 1', c.endState).endState).toBe(0);
  });

  it('capitalized identifiers: a call stays func', () => {
    expect(kindAt('go', 'fmt.Println("x")', 'Println')).toBe('func');
    expect(kindAt('go', 'var v MyType', 'MyType')).toBe('type');
  });
});

describe('Bash', () => {
  it('Keywords, variables, strings, comment', () => {
    const line = 'if [ -n "$HOME" ]; then echo ${PATH} | grep -q x; fi # done';
    expect(kindAt('bash', line, 'if')).toBe('keyword');
    expect(kindAt('bash', line, 'then')).toBe('keyword');
    expect(kindAt('bash', line, 'fi')).toBe('keyword');
    expect(kindAt('bash', line, '"$HOME"')).toBe('string');
    expect(kindAt('bash', line, '${PATH}')).toBe('attr');
    expect(kindAt('bash', line, '# done')).toBe('comment');
  });

  it('# inside a word is not a comment, functions are func', () => {
    expect(kindAt('sh', 'echo a#b', '#b')).not.toBe('comment');
    expect(kindAt('shell', 'greet() { echo hi; }', 'greet')).toBe('func');
    expect(kindAt('zsh', "x='a b'", "'a b'")).toBe('string');
  });
});

describe('SQL', () => {
  it('keywords case-insensitive, types, functions', () => {
    const line = 'SELECT id, COUNT(*) FROM users WHERE name = \'x\';';
    expect(kindAt('sql', line, 'SELECT')).toBe('keyword');
    expect(kindAt('sql', line, 'FROM')).toBe('keyword');
    expect(kindAt('sql', line, 'COUNT')).toBe('func');
    expect(kindAt('sql', line, "'x'")).toBe('string');
    expect(kindAt('sql', 'CREATE TABLE t (id INTEGER)', 'INTEGER')).toBe('type');
    expect(kindAt('sql', 'select 1', 'select')).toBe('keyword');
  });

  it('line and block comments', () => {
    expect(show('sql', 'SELECT 1 -- start')).toBe('"SELECT":keyword " ":plain "1":number " ":plain "-- start":comment');
    const a = highlightLine('sql', '/* start', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('sql', 'end */ SELECT 2', a.endState);
    expect(b.endState).toBe(0);
    expect(kindAt('sql', 'end */ SELECT 2', 'SELECT')).toBe('keyword');
  });
});

describe('HTML / XML', () => {
  it('Tags, attributes, values, text', () => {
    const line = '<a href="https://x.y" data-n=1>Click</a>';
    expect(kindAt('html', line, 'a href')).toBe('tag');
    expect(kindAt('html', line, 'href')).toBe('attr');
    expect(kindAt('html', line, '"https://x.y"')).toBe('string');
    expect(kindAt('html', line, 'data-n')).toBe('attr');
    expect(kindAt('html', line, 'Click')).toBe('plain');
    expect(kindAt('xml', '<root><x/></root>', 'root')).toBe('tag');
  });

  it('multi-line comment', () => {
    const a = highlightLine('html', '<p>a</p><!-- start', 0);
    expect(a.endState).not.toBe(0);
    expect(show('html', ' still inside', a.endState)).toBe('" still inside":comment');
    const c = highlightLine('html', ' end --><p>b</p>', a.endState);
    expect(c.endState).toBe(0);
    expect(kindAt('html', ' end --><p>b</p>', 'p')).toBe('tag');
  });

  it('tag across several lines', () => {
    const a = highlightLine('html', '<div', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('html', '  class="x" id="y">', a.endState);
    expect(b.endState).toBe(0);
    expect(kindAt('html', '  class="x" id="y">', 'class', a.endState)).toBe('attr');
    expect(kindAt('html', '  class="x" id="y">', '"y"', a.endState)).toBe('string');
  });

  it('script content is not split into tags', () => {
    const a = highlightLine('html', '<script>if (a < b) { x(); }', 0);
    expect(a.endState).not.toBe(0);
    expect(show('html', 'if (a < b) { x(); }', a.endState)).toBe('"if (a < b) { x(); }":plain');
    const c = highlightLine('html', '</script><p>ok</p>', a.endState);
    expect(c.endState).toBe(0);
    expect(kindAt('html', '</script><p>ok</p>', 'p')).toBe('tag');
  });
});

describe('CSS / SCSS', () => {
  it('Selectors, properties, values', () => {
    const line = 'a:hover { color: #fff; width: calc(100% - 2px); }';
    expect(kindAt('css', line, 'a:hover')).toBe('tag');
    expect(kindAt('css', line, 'hover')).toBe('attr');
    expect(kindAt('css', line, 'color')).toBe('attr');
    expect(kindAt('css', line, '#fff')).toBe('number');
    expect(kindAt('css', line, 'calc')).toBe('func');
    expect(kindAt('css', line, '2px')).toBe('number');
  });

  it('state across lines: block and block comment', () => {
    const a = highlightLine('css', '.a {', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('css', '  color: red; /* start', a.endState);
    expect(b.endState).not.toBe(0);
    expect(kindAt('css', '  color: red; /* start', 'color', a.endState)).toBe('attr');
    expect(show('css', '  still inside */', b.endState)).toBe('"  still inside */":comment');
    const c = highlightLine('css', '  still inside */', b.endState);
    expect(c.endState).not.toBe(0); // still inside the block
    const d = highlightLine('css', '}', c.endState);
    expect(d.endState).toBe(0);
  });

  it('nested selectors in @media stay selectors', () => {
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

  it('SCSS: // comment, $var, @mixin', () => {
    expect(kindAt('scss', '$c: red; // start', '$c')).toBe('attr');
    expect(kindAt('scss', '$c: red; // start', '// start')).toBe('comment');
    expect(kindAt('scss', '@mixin m { }', 'mixin')).toBe('keyword');
    expect(kindAt('css', 'a { b: c; } // x', '// x')).not.toBe('comment');
  });
});

describe('YAML', () => {
  it('keys, values, comment', () => {
    const line = 'name: "knowdock"  # Title';
    expect(kindAt('yaml', line, 'name')).toBe('attr');
    expect(kindAt('yaml', line, '"knowdock"')).toBe('string');
    expect(kindAt('yaml', line, '# Title')).toBe('comment');
  });

  it('Scalars, anchors, lists', () => {
    const line = '- enabled: true';
    expect(kindAt('yaml', line, '-')).toBe('punct');
    expect(kindAt('yaml', line, 'enabled')).toBe('attr');
    expect(kindAt('yaml', line, 'true')).toBe('keyword');
    expect(kindAt('yml', 'port: 8080', '8080')).toBe('number');
    expect(kindAt('yaml', 'base: &b x', '&b')).toBe('type');
    expect(kindAt('yaml', 'use: *b', '*b')).toBe('type');
  });

  it('# inside a word is not a comment', () => {
    expect(kindAt('yaml', 'url: http://x#y', '#y')).not.toBe('comment');
  });

  it('block scalar: more deeply indented lines are plain text', () => {
    const a = highlightLine('yaml', 'script: |', 0);
    expect(a.endState).not.toBe(0);
    expect(show('yaml', '  #!/bin/sh', a.endState)).toBe('"  #!/bin/sh":plain');
    const c = highlightLine('yaml', '  echo "hi" | grep x', a.endState);
    expect(c.endState).toBe(a.endState);
    // empty lines belong to the block
    expect(highlightLine('yaml', '', a.endState).endState).toBe(a.endState);
    const d = highlightLine('yaml', 'after: 1', a.endState);
    expect(d.endState).toBe(0);
    expect(kindAt('yaml', 'after: 1', 'after', a.endState)).toBe('attr');
  });
});

describe('TOML', () => {
  it('tables, keys, values', () => {
    const line = 'name = "knowdock"';
    expect(kindAt('toml', line, 'name')).toBe('attr');
    expect(kindAt('toml', line, '"knowdock"')).toBe('string');
    expect(kindAt('toml', '[package]', 'package')).toBe('type');
    expect(kindAt('toml', 'port = 8080 # c', '8080')).toBe('number');
    expect(kindAt('toml', 'port = 8080 # c', '# c')).toBe('comment');
    expect(kindAt('toml', 'debug = false', 'false')).toBe('keyword');
  });

  it('multi-line strings', () => {
    const a = highlightLine('toml', 'text = """start', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('toml', 'end"""', a.endState);
    expect(b.endState).toBe(0);
    const c = highlightLine('toml', "text = '''a", 0);
    expect(c.endState).not.toBe(0);
    expect(highlightLine('toml', "b'''", c.endState).endState).toBe(0);
  });
});

describe('Markdown', () => {
  it('heading, inline code, link', () => {
    expect(show('md', '# Title')).toBe('"#":punct " Title":keyword');
    expect(kindAt('md', 'Text with `code` inside', '`code`')).toBe('string');
    const line = 'see [Docs](https://x.y) and [[Page]]';
    expect(kindAt('md', line, 'Docs')).toBe('type');
    expect(kindAt('md', line, 'https://x.y')).toBe('string');
    expect(kindAt('md', line, 'Page')).toBe('type');
  });

  it('code block across lines', () => {
    const a = highlightLine('md', '```ts', 0);
    expect(a.endState).not.toBe(0);
    expect(show('md', 'const a = 1;', a.endState)).toBe('"const a = 1;":plain');
    const c = highlightLine('md', '```', a.endState);
    expect(c.endState).toBe(0);
  });
});

describe('C / C++ / Java', () => {
  it('C: preprocessor, types, keywords', () => {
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

  it('C: block comment across lines', () => {
    const a = highlightLine('c', '/* start', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('h', 'end */ int x;', a.endState);
    expect(b.endState).toBe(0);
    expect(kindAt('h', 'end */ int x;', 'int')).toBe('type');
  });

  it('C++: classes, new, templates', () => {
    const line = 'std::vector<int> v;';
    expect(kindAt('cpp', line, 'vector')).toBe('type');
    expect(kindAt('cpp', line, 'int')).toBe('type');
    const cls = 'class Widget : public Base { Widget() { p = new Item(1); } };';
    expect(kindAt('cpp', cls, 'class')).toBe('keyword');
    expect(kindAt('cpp', cls, 'Widget :')).toBe('type');
    expect(kindAt('cpp', cls, 'Base')).toBe('type');
    expect(kindAt('cpp', cls, 'new')).toBe('keyword');
    // after `new`, an identifier before `(` is a type too
    expect(kindAt('cpp', cls, 'Item(1)')).toBe('type');
    expect(kindAt('c++', cls, 'new')).toBe('keyword');
  });

  it('C++: block comment across lines', () => {
    const a = highlightLine('cpp', '/* start', 0);
    expect(a.endState).not.toBe(0);
    const b = highlightLine('hpp', 'end */ int x;', a.endState);
    expect(b.endState).toBe(0);
    expect(kindAt('hpp', 'end */ int x;', 'int', a.endState)).toBe('type');
  });

  it('Java: keywords, types, new', () => {
    const line = 'public class App { private int n = new Counter(1); }';
    expect(kindAt('java', line, 'public')).toBe('keyword');
    expect(kindAt('java', line, 'class')).toBe('keyword');
    expect(kindAt('java', line, 'App')).toBe('type');
    expect(kindAt('java', line, 'int')).toBe('type');
    expect(kindAt('java', line, 'Counter')).toBe('type');
  });

  it('Java: block comment across lines', () => {
    const a = highlightLine('java', '/** start', 0);
    expect(a.endState).not.toBe(0);
    expect(show('java', ' * @param x', a.endState)).toBe('" * @param x":comment');
    const c = highlightLine('java', ' */ public void f() {}', a.endState);
    expect(c.endState).toBe(0);
    expect(kindAt('java', ' */ public void f() {}', 'public', a.endState)).toBe('keyword');
  });
});

describe('tokColors', () => {
  it('Comments = textFaint, keywords = accent, plain = text', () => {
    for (const theme of [dark, light]) {
      const c = tokColors(theme);
      expect(c.comment).toBe(theme.textFaint);
      expect(c.keyword).toBe(theme.accent);
      expect(c.plain).toBe(theme.text);
      expect(c.punct).toBe(theme.textMuted);
    }
  });

  it('all kinds present, opaque and different per theme', () => {
    for (const theme of [dark, light]) {
      const c = tokColors(theme);
      for (const k of TOK_KINDS) {
        expect(typeof c[k]).toBe('number');
        expect(c[k]).toBeGreaterThanOrEqual(0); // unsigned as in theme.ts
        expect(c[k] & 0xff).toBe(0xff);
      }
      // accent used sparingly: keywords only
      const accent = theme.accent >>> 8;
      const withAccent = TOK_KINDS.filter((k) => c[k] >>> 8 === accent);
      expect(withAccent).toEqual(['keyword']);
    }
    const d = tokColors(dark);
    const l = tokColors(light);
    for (const k of TOK_KINDS) expect(d[k]).not.toBe(l[k]);
  });

  it('result is cached per theme', () => {
    expect(tokColors(dark)).toBe(tokColors(dark));
    expect(tokColors(light)).toBe(tokColors(light));
  });

  it('all kinds except comment are clearly readable on codeBg (≥ 4.5:1)', () => {
    const lin = (c: number) => {
      c /= 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    // colours are 0xRRGGBBAA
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
        if (k === 'comment') continue; // deliberately muted (textFaint)
        expect(ratio(c[k], theme.codeBg), `${theme.name}/${k}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
