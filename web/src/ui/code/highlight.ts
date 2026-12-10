/**
 * Syntax-Highlighting für Codeblöcke.
 *
 * Zeilenweise und zustandsbehaftet (mehrzeilige Kommentare, Strings, Template-Strings …).
 * Bewusst handgeschrieben: `charCodeAt`-Scanner, Keyword-Lookup über eine kleine
 * Hash-Tabelle ohne String-Allokation, keine RegExp. Pro Aufruf wird nur das Ergebnis
 * alloziert (`Uint32Array` + Rückgabeobjekt) – der Scanner schreibt in einen
 * wiederverwendeten Modul-Puffer.
 *
 * Token: `(start << 8) | kindIndex`, `start` = UTF-16-Offset. Ein Token läuft bis zum
 * nächsten Token-Start bzw. bis zum Zeilenende. Tokens sind lückenlos und aufsteigend,
 * das erste beginnt immer bei 0 (auch bei leerer Zeile). Gleiche Nachbar-Tokens werden
 * verschmolzen.
 *
 * Zustand: 0 = Start. Alles andere ist opak und wird nur an `highlightLine` zurückgegeben
 * und wieder hineingereicht (siehe S_*-Konstanten).
 */
import type { Color } from '../../contracts';
import type { Theme } from '../theme';

export type TokKind = 'plain' | 'keyword' | 'string' | 'number' | 'comment' | 'type' | 'func' | 'punct' | 'tag' | 'attr';

/** Index = kindIndex in den Tokens */
export const TOK_KINDS: TokKind[] = ['plain', 'keyword', 'string', 'number', 'comment', 'type', 'func', 'punct', 'tag', 'attr'];

const K_PLAIN = 0;
const K_KEYWORD = 1;
const K_STRING = 2;
const K_NUMBER = 3;
const K_COMMENT = 4;
const K_TYPE = 5;
const K_FUNC = 6;
const K_PUNCT = 7;
const K_TAG = 8;
const K_ATTR = 9;

// ---------------------------------------------------------------------------
// Zustände
// ---------------------------------------------------------------------------
const S_NONE = 0;
const S_BLOCK = 1; // /* … */
const S_HTML_COMMENT = 2; // <!-- … -->
const S_TDQ = 3; // """ … (Python, TOML)
const S_TSQ = 4; // ''' … (Python, TOML)
const S_TPL = 5; // ` … (JS/TS-Template-String, Go-Raw-String)
const S_TPL_EXPR = 6; // 6 + Tiefe (1..9): ${ … } innerhalb eines Template-Strings
const S_RAW = 16; // 16 + Anzahl # (0..15): Rust r#"…"#
const S_RBLOCK = 32; // 32 + Tiefe (1..63): verschachtelter Rust-Blockkommentar
const S_HTML_TAG = 96; // innerhalb <tag … >
const S_CSS_BLOCK = 97; // innerhalb { … }, Deklarationen
const S_CSS_BCMT = 98; // /* … */ innerhalb { … }, Deklarationen
const S_MD_FENCE = 99; // innerhalb ``` … ```
const S_HTML_SCRIPT = 100; // innerhalb <script> … </script>
const S_HTML_STYLE = 101; // innerhalb <style> … </style>
const S_CSS_SEL = 102; // innerhalb { … }, Selektor-Kontext (nach `{`)
const S_CSS_BCMT_SEL = 103; // /* … */ innerhalb { … }, Selektor-Kontext
const S_YAML_BLOCK = 104; // 104 + Einrückung des Schlüssels (0..31): Block-Skalar | / >

const YAML_INDENT_MAX = 31;

const TPL_DEPTH_MAX = 9;
const RAW_HASH_MAX = 15;
const RBLOCK_DEPTH_MAX = 63;

// ---------------------------------------------------------------------------
// Zeichen
// ---------------------------------------------------------------------------
const CH_TAB = 9;
const CH_LF = 10;
const CH_CR = 13;
const CH_SPACE = 32;
const CH_BANG = 33; // !
const CH_QUOTE = 34; // "
const CH_HASH = 35; // #
const CH_DOLLAR = 36; // $
const CH_AMP = 38; // &
const CH_APOS = 39; // '
const CH_LPAR = 40; // (
const CH_RPAR = 41; // )
const CH_STAR = 42; // *
const CH_PLUS = 43; // +
const CH_COMMA = 44; // ,
const CH_MINUS = 45; // -
const CH_DOT = 46; // .
const CH_SLASH = 47; // /
const CH_0 = 48;
const CH_1 = 49;
const CH_9 = 57;
const CH_COLON = 58; // :
const CH_SEMI = 59; // ;
const CH_LT = 60; // <
const CH_EQ = 61; // =
const CH_GT = 62; // >
const CH_QUESTION = 63; // ?
const CH_AT = 64; // @
const CH_A = 65;
const CH_T = 84;
const CH_Z = 90;
const CH_LBRACK = 91; // [
const CH_BSLASH = 92; // \
const CH_RBRACK = 93; // ]
const CH_CARET = 94; // ^
const CH_UNDERSCORE = 95; // _
const CH_BACKTICK = 96; // `
const CH_a = 97;
const CH_z = 122;
const CH_LBRACE = 123; // {
const CH_PIPE = 124; // |
const CH_RBRACE = 125; // }
const CH_TILDE = 126; // ~

function isSpace(c: number): boolean {
  return c === CH_SPACE || c === CH_TAB || c === CH_LF || c === CH_CR;
}

function isDigit(c: number): boolean {
  return c >= CH_0 && c <= CH_9;
}

function isHexDigit(c: number): boolean {
  return (c >= CH_0 && c <= CH_9) || ((c | 32) >= CH_a && (c | 32) <= 102);
}

/** Buchstabe, `_`, `$` oder alles jenseits von ASCII (Unicode-Bezeichner) */
function isIdentStart(c: number): boolean {
  return (c >= CH_a && c <= CH_z) || (c >= CH_A && c <= CH_Z) || c === CH_UNDERSCORE || c === CH_DOLLAR || c > 127;
}

function isIdentPart(c: number): boolean {
  return (
    (c >= CH_a && c <= CH_z) || (c >= CH_A && c <= CH_Z) || (c >= CH_0 && c <= CH_9) ||
    c === CH_UNDERSCORE || c === CH_DOLLAR || c > 127
  );
}

/** Zeichen, die in einem Tag-Namen vorkommen dürfen (HTML, JSX) */
function isTagPart(c: number): boolean {
  return isIdentPart(c) || c === CH_DOT || c === CH_MINUS || c === CH_COLON;
}

// ---------------------------------------------------------------------------
// Token-Puffer (wiederverwendet, damit pro Zeile nur das Ergebnis alloziert wird)
// ---------------------------------------------------------------------------
let buf = new Uint32Array(256);
let n = 0;
/** Kind des zuletzt emittierten Tokens (gleiche Nachbarn werden verschmolzen) */
let last = -1;

/** Hängt ein Token an; gleiche Kind-Folge wie zuvor wird nicht erneut emittiert. */
function push(start: number, kind: number): void {
  if (kind === last) return;
  if (n === buf.length) {
    const b = new Uint32Array(n * 2);
    b.set(buf);
    buf = b;
  }
  buf[n++] = (start << 8) | kind;
  last = kind;
}

// ---------------------------------------------------------------------------
// Keyword-Tabellen: FNV-1a über charCodes, offene Adressierung, keine Allokation
// ---------------------------------------------------------------------------
function hashWord(s: string, from: number, to: number, ci: boolean): number {
  let h = 0x811c9dc5 | 0;
  for (let i = from; i < to; i++) {
    let c = s.charCodeAt(i);
    if (ci && c >= CH_A && c <= CH_Z) c += 32;
    h = Math.imul(h ^ c, 16777619);
  }
  return h;
}

function sameChars(word: string, line: string, from: number, ci: boolean): boolean {
  for (let i = 0; i < word.length; i++) {
    let c = line.charCodeAt(from + i);
    if (ci && c >= CH_A && c <= CH_Z) c += 32;
    if (c !== word.charCodeAt(i)) return false;
  }
  return true;
}

class WordTable {
  private readonly mask: number;
  /** Index in `words`, -1 = leer */
  private readonly slots: Int32Array;
  private readonly hashes: Int32Array;
  private readonly words: string[];
  private readonly ci: boolean;

  constructor(words: readonly string[], ci = false) {
    const list: string[] = [];
    for (const w of words) list.push(ci ? w.toLowerCase() : w);
    let size = 8;
    while (size < list.length * 2) size <<= 1;
    this.mask = size - 1;
    this.slots = new Int32Array(size).fill(-1);
    this.hashes = new Int32Array(list.length);
    this.words = list;
    this.ci = ci;
    for (let w = 0; w < list.length; w++) {
      const h = hashWord(list[w], 0, list[w].length, false);
      this.hashes[w] = h;
      let s = h & this.mask;
      while (this.slots[s] !== -1) s = (s + 1) & this.mask;
      this.slots[s] = w;
    }
  }

  /** Kanonisches Wort, wenn [from, to) ein Eintrag ist, sonst null. */
  match(line: string, from: number, to: number): string | null {
    const h = hashWord(line, from, to, this.ci);
    let s = h & this.mask;
    for (;;) {
      const w = this.slots[s];
      if (w === -1) return null;
      if (this.hashes[w] === h) {
        const word = this.words[w];
        if (word.length === to - from && sameChars(word, line, from, this.ci)) return word;
      }
      s = (s + 1) & this.mask;
    }
  }
}

const words = (s: string): string[] => s.split(' ');

const JS_KW = new WordTable(words(
  'break case catch class const continue debugger default delete do else export extends finally for function if ' +
  'import in instanceof new return super switch this throw try typeof var void while with yield let static get set ' +
  'of async await from as enum implements interface package private protected public null true false undefined ' +
  'NaN Infinity',
));
const TS_KW = new WordTable(words(
  'break case catch class const continue debugger default delete do else export extends finally for function if ' +
  'import in instanceof new return super switch this throw try typeof var void while with yield let static get set ' +
  'of async await from as enum implements interface package private protected public null true false undefined ' +
  'NaN Infinity type namespace declare abstract readonly keyof infer satisfies is asserts override out unique ' +
  'accessor module require global',
));
const TS_TY = new WordTable(words('string number boolean any unknown never object bigint symbol'));
/** Keywords, nach denen ein `/` einen Regex einleitet (statt Division) */
const REGEX_KW = new WordTable(words(
  'return typeof instanceof in of new delete void throw case do else yield await',
));
const RUST_KW = new WordTable(words(
  'as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod ' +
  'move mut pub ref return self Self static struct super trait true type unsafe use where while union macro_rules',
));
const RUST_TY = new WordTable(words(
  'bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize String Vec Option Result Box Rc Arc ' +
  'Cell RefCell Mutex RwLock HashMap HashSet BTreeMap BTreeSet Cow Path PathBuf Some None Ok Err',
));
const GO_KW = new WordTable(words(
  'break case chan const continue default defer else fallthrough for func go goto if import interface map package ' +
  'range return select struct switch type var true false nil iota',
));
const GO_TY = new WordTable(words(
  'bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 ' +
  'uint32 uint64 uintptr any comparable',
));
const C_KW = new WordTable(words(
  'auto break case const continue default do else enum extern for goto if inline register restrict return sizeof ' +
  'static struct switch typedef union volatile while _Alignas _Alignof _Atomic _Bool _Complex _Generic _Imaginary ' +
  '_Noreturn _Static_assert _Thread_local',
));
const C_TY = new WordTable(words(
  'int char float double void long short unsigned signed bool size_t ssize_t ptrdiff_t wchar_t int8_t int16_t ' +
  'int32_t int64_t uint8_t uint16_t uint32_t uint64_t FILE',
));
const CPP_KW = new WordTable(words(
  'auto break case const continue default do else enum extern for goto if inline register restrict return sizeof ' +
  'static struct switch typedef union volatile while _Alignas _Alignof _Atomic _Bool _Complex _Generic _Imaginary ' +
  '_Noreturn _Static_assert _Thread_local asm bool catch class concept consteval constexpr constinit const_cast ' +
  'decltype delete dynamic_cast explicit export false friend mutable namespace new noexcept nullptr operator ' +
  'private protected public reinterpret_cast requires static_assert static_cast template this thread_local throw ' +
  'true try typeid typename using virtual',
));
const CPP_TY = new WordTable(words(
  'int char float double void long short unsigned signed bool size_t ssize_t ptrdiff_t wchar_t char8_t char16_t ' +
  'char32_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t FILE string wstring string_view ' +
  'vector map set pair tuple unordered_map unordered_set shared_ptr unique_ptr weak_ptr ostream istream',
));
const JAVA_KW = new WordTable(words(
  'abstract assert break case catch class const continue default do else enum extends final finally for goto if ' +
  'implements import instanceof interface native new package private protected public return static strictfp ' +
  'super switch synchronized this throw throws transient try volatile while true false null',
));
const JAVA_TY = new WordTable(words(
  'boolean byte char double float int long short void var',
));
const PY_KW = new WordTable(words(
  'and as assert async await break class continue def del elif else except finally for from global if import in ' +
  'is lambda match case nonlocal not or pass raise return try while with yield True False None',
));
const BASH_KW = new WordTable(words(
  'if then else elif fi for while until do done case esac in function select time coproc return break continue ' +
  'local declare typeset readonly export unset shift eval exec source alias trap set shopt let',
));
const SQL_KW = new WordTable(words(
  'select from where insert into update delete create table drop alter add column primary key foreign references ' +
  'index view join inner left right full outer on group by order having limit offset union all distinct as and or ' +
  'not null is in between like ilike exists case when then else end with recursive returning set values default ' +
  'constraint unique check cascade restrict grant revoke begin commit rollback transaction savepoint explain ' +
  'analyze vacuum truncate temp temporary if replace using natural cross asc desc over partition window fetch ' +
  'first rows only last next',
), true);
const SQL_TY = new WordTable(words(
  'int integer smallint bigint decimal numeric float real double precision varchar char text boolean date time ' +
  'timestamp timestamptz interval uuid json jsonb serial bigserial blob bytea money bit',
), true);
const JSON_KW = new WordTable(words('true false null'));
const YAML_KW = new WordTable(words('true false null yes no on off'), true);
const TOML_KW = new WordTable(words('true false inf nan'));

// ---------------------------------------------------------------------------
// Bausteine
// ---------------------------------------------------------------------------
/** Resttiefe eines nicht geschlossenen Blockkommentars (Rückgabe von scanBlock) */
let mDepth = 0;

/**
 * Überspringt einen Blockkommentar ab `i` (hinter dem öffnenden Slash-Stern).
 * Liefert den Index hinter dem schließenden Stern-Slash oder -1, wenn die Zeile vorher
 * endet (dann steht die Resttiefe in `mDepth`).
 */
function scanBlock(line: string, i: number, len: number, depth: number, nested: boolean): number {
  let d = depth;
  while (i < len) {
    const c = line.charCodeAt(i);
    if (c === CH_STAR && i + 1 < len && line.charCodeAt(i + 1) === CH_SLASH) {
      i += 2;
      if (--d === 0) return i;
      continue;
    }
    if (nested && c === CH_SLASH && i + 1 < len && line.charCodeAt(i + 1) === CH_STAR) {
      d++;
      i += 2;
      continue;
    }
    i++;
  }
  mDepth = d;
  return -1;
}

/** String ab `i` (hinter dem öffnenden Quote) bis hinter den schließenden Quote bzw. Zeilenende. */
function scanQuoted(line: string, i: number, len: number, q: number): number {
  while (i < len) {
    const c = line.charCodeAt(i);
    if (c === CH_BSLASH) {
      i += 2;
      continue;
    }
    if (c === q) return i + 1;
    i++;
  }
  return len;
}

/** Sucht `"""` bzw. `'''` ab `i`; liefert den Index dahinter oder -1. */
function findTriple(line: string, i: number, len: number, q: number): number {
  while (i + 2 < len) {
    const c = line.charCodeAt(i);
    if (c === CH_BSLASH) {
      i += 2;
      continue;
    }
    if (c === q && line.charCodeAt(i + 1) === q && line.charCodeAt(i + 2) === q) return i + 3;
    i++;
  }
  return -1;
}

/** Rust-Raw-String: sucht `"` + `hashes` mal `#` ab `i`; liefert den Index dahinter oder -1. */
function findRawEnd(line: string, i: number, len: number, hashes: number): number {
  while (i < len) {
    if (line.charCodeAt(i) === CH_QUOTE) {
      let k = i + 1;
      let h = 0;
      while (h < hashes && k < len && line.charCodeAt(k) === CH_HASH) {
        h++;
        k++;
      }
      if (h === hashes) return k;
      i = k;
      continue;
    }
    i++;
  }
  return -1;
}

/** Template-String-Teil ab `i`; liefert den Index von `` ` `` bzw. `${` oder `len`. */
function scanTplPart(line: string, i: number, len: number, interp: boolean): number {
  while (i < len) {
    const c = line.charCodeAt(i);
    if (c === CH_BSLASH) {
      i += 2;
      continue;
    }
    if (c === CH_BACKTICK) return i;
    if (interp && c === CH_DOLLAR && i + 1 < len && line.charCodeAt(i + 1) === CH_LBRACE) return i;
    i++;
  }
  return len;
}

/**
 * Verschachteltes Template innerhalb eines `${…}`-Ausdrucks: wird komplett als String
 * gelesen (inkl. seiner eigenen `${…}`), damit die Klammertiefe des äußeren Ausdrucks
 * erhalten bleibt. `i` steht hinter dem öffnenden Backtick.
 */
function scanNestedTpl(line: string, i: number, len: number, interp: boolean): number {
  let depth = 0;
  while (i < len) {
    const c = line.charCodeAt(i);
    if (c === CH_BSLASH) {
      i += 2;
      continue;
    }
    if (depth === 0) {
      if (c === CH_BACKTICK) return i + 1;
      if (interp && c === CH_DOLLAR && i + 1 < len && line.charCodeAt(i + 1) === CH_LBRACE) {
        depth = 1;
        i += 2;
        continue;
      }
    } else if (c === CH_LBRACE) {
      depth++;
    } else if (c === CH_RBRACE) {
      depth--;
    } else if (c === CH_QUOTE || c === CH_APOS) {
      i = scanQuoted(line, i + 1, len, c);
      continue;
    }
    i++;
  }
  return len;
}

/**
 * JS-Regex ab `i` (hinter `/`). Konservativ: kein Leerzeichen im Rumpf, schließendes `/`
 * muss auf derselben Zeile stehen. Liefert den Index dahinter oder -1.
 */
function scanRegex(line: string, i: number, len: number): number {
  if (i >= len) return -1;
  const first = line.charCodeAt(i);
  if (first === CH_SPACE || first === CH_TAB || first === CH_EQ || first === CH_SLASH) return -1;
  let cls = false;
  while (i < len) {
    const c = line.charCodeAt(i);
    if (c === CH_BSLASH) {
      i += 2;
      continue;
    }
    if (c === CH_SPACE || c === CH_TAB) return -1;
    if (c === CH_LBRACK) cls = true;
    else if (c === CH_RBRACK) cls = false;
    else if (c === CH_SLASH && !cls) {
      i++;
      while (i < len && isIdentPart(line.charCodeAt(i))) i++;
      return i;
    }
    i++;
  }
  return -1;
}

/** Zahl ab `i` (Ziffer oder `.` + Ziffer): Hex/Bin/Okta, Bruch, Exponent, Suffix (1u32, 10n, 12px). */
function scanNumber(line: string, i: number, len: number): number {
  let j = i;
  if (line.charCodeAt(j) === CH_DOT) {
    j++;
    while (j < len && (isDigit(line.charCodeAt(j)) || line.charCodeAt(j) === CH_UNDERSCORE)) j++;
  } else {
    if (line.charCodeAt(j) === CH_0 && j + 1 < len) {
      const c1 = line.charCodeAt(j + 1) | 32;
      if (c1 === 120) {
        j += 2;
        while (j < len && (isHexDigit(line.charCodeAt(j)) || line.charCodeAt(j) === CH_UNDERSCORE)) j++;
        return suffixEnd(line, j, len);
      }
      if (c1 === 98) {
        j += 2;
        while (j < len && (line.charCodeAt(j) === CH_0 || line.charCodeAt(j) === CH_1 || line.charCodeAt(j) === CH_UNDERSCORE)) j++;
        return suffixEnd(line, j, len);
      }
      if (c1 === 111) {
        j += 2;
        while (j < len && ((line.charCodeAt(j) >= CH_0 && line.charCodeAt(j) <= 55) || line.charCodeAt(j) === CH_UNDERSCORE)) j++;
        return suffixEnd(line, j, len);
      }
    }
    while (j < len && (isDigit(line.charCodeAt(j)) || line.charCodeAt(j) === CH_UNDERSCORE)) j++;
    if (j < len && line.charCodeAt(j) === CH_DOT && j + 1 < len && isDigit(line.charCodeAt(j + 1))) {
      j += 2;
      while (j < len && (isDigit(line.charCodeAt(j)) || line.charCodeAt(j) === CH_UNDERSCORE)) j++;
    }
  }
  if (j < len && (line.charCodeAt(j) | 32) === 101) {
    let k = j + 1;
    if (k < len && (line.charCodeAt(k) === CH_PLUS || line.charCodeAt(k) === CH_MINUS)) k++;
    if (k < len && isDigit(line.charCodeAt(k))) {
      j = k + 1;
      while (j < len && (isDigit(line.charCodeAt(j)) || line.charCodeAt(j) === CH_UNDERSCORE)) j++;
    }
  }
  return suffixEnd(line, j, len);
}

function suffixEnd(line: string, j: number, len: number): number {
  while (j < len && isIdentPart(line.charCodeAt(j))) j++;
  return j;
}

/** Letztes Zeichen vor `i`, das kein Leerzeichen ist (0 am Zeilenanfang). */
function prevSig(line: string, i: number): number {
  for (let k = i - 1; k >= 0; k--) {
    const c = line.charCodeAt(k);
    if (!isSpace(c)) return c;
  }
  return 0;
}

/** `</name` (case-insensitiv) ab `from`; liefert den Index von `<` oder -1. */
function findCloseTag(line: string, from: number, name: string): number {
  const len = line.length;
  const nl = name.length;
  let i = from;
  while (i + 1 + nl <= len) {
    if (line.charCodeAt(i) === CH_LT && line.charCodeAt(i + 1) === CH_SLASH) {
      let k = 0;
      while (k < nl) {
        let c = line.charCodeAt(i + 2 + k);
        if (c >= CH_A && c <= CH_Z) c += 32;
        if (c !== name.charCodeAt(k)) break;
        k++;
      }
      if (k === nl) return i;
    }
    i++;
  }
  return -1;
}

/** Tag-Name [s, e) case-insensitiv gleich `name`? */
function isTagName(line: string, s: number, e: number, name: string): boolean {
  if (e - s !== name.length) return false;
  for (let k = 0; k < name.length; k++) {
    let c = line.charCodeAt(s + k);
    if (c >= CH_A && c <= CH_Z) c += 32;
    if (c !== name.charCodeAt(k)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Attribute (HTML, XML, SVG, JSX)
// ---------------------------------------------------------------------------
/** true, wenn `scanAttrs` das Tag nicht mehr auf dieser Zeile schließen konnte */
let mTagOpen = false;
/** true, wenn `scanAttrs` das Tag mit `/>` geschlossen hat */
let mSelfClose = false;
/** true, wenn `scanAttrs` bei einem JSX-Ausdruck `{` abgebrochen hat (Aufrufer scannt weiter) */
let mExpr = false;

/**
 * Attribute ab `i` bis `>` bzw. `/>`; setzt `mTagOpen`, wenn das Tag offen bleibt.
 * In JSX bricht die Funktion bei `{` ab (`mExpr`), damit der Aufrufer den Ausdruck
 * als Code scannen kann.
 */
function scanAttrs(line: string, i: number, len: number, jsx: boolean): number {
  mTagOpen = true;
  mSelfClose = false;
  mExpr = false;
  while (i < len) {
    const c = line.charCodeAt(i);
    if (isSpace(c)) {
      push(i, K_PLAIN);
      i++;
      continue;
    }
    if (c === CH_GT) {
      push(i, K_PUNCT);
      mTagOpen = false;
      return i + 1;
    }
    if (c === CH_SLASH && i + 1 < len && line.charCodeAt(i + 1) === CH_GT) {
      push(i, K_PUNCT);
      mTagOpen = false;
      mSelfClose = true;
      return i + 2;
    }
    if (c === CH_QUOTE || c === CH_APOS) {
      push(i, K_STRING);
      i = scanQuoted(line, i + 1, len, c);
      continue;
    }
    if (c === CH_LBRACE && jsx) {
      push(i, K_PUNCT);
      mExpr = true;
      mTagOpen = false;
      return i + 1;
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < len && (isIdentPart(line.charCodeAt(j)) || line.charCodeAt(j) === CH_MINUS || line.charCodeAt(j) === CH_COLON)) j++;
      push(i, K_ATTR);
      i = j;
      let k = i;
      while (k < len && isSpace(line.charCodeAt(k))) k++;
      if (k >= len || line.charCodeAt(k) !== CH_EQ) continue;
      push(k, K_PUNCT);
      k++;
      while (k < len && isSpace(line.charCodeAt(k))) k++;
      if (k >= len) {
        i = k;
        continue;
      }
      const v = line.charCodeAt(k);
      if (v === CH_QUOTE || v === CH_APOS) {
        push(k, K_STRING);
        i = scanQuoted(line, k + 1, len, v);
      } else if (v === CH_LBRACE && jsx) {
        push(k, K_PUNCT);
        mExpr = true;
        mTagOpen = false;
        return k + 1;
      } else {
        let e = k;
        while (e < len && !isSpace(line.charCodeAt(e)) && line.charCodeAt(e) !== CH_GT) {
          // `/>` beendet den Wert, ein `/` im Wert (URL) nicht
          if (line.charCodeAt(e) === CH_SLASH && e + 1 < len && line.charCodeAt(e + 1) === CH_GT) break;
          e++;
        }
        if (e > k) push(k, K_STRING);
        i = e;
      }
      continue;
    }
    push(i, K_PUNCT);
    i++;
  }
  return i;
}

// ---------------------------------------------------------------------------
// C-artige Sprachen: JS, TS, Rust, Go, C, C++, Java
// ---------------------------------------------------------------------------
interface CLike {
  kw: WordTable;
  /** eingebaute Typnamen → `type` */
  ty: WordTable | null;
  /** `…` ist ein (Template-)String */
  tpl: boolean;
  /** `${…}` innerhalb von `…` wird als Code hervorgehoben */
  tplInterp: boolean;
  /** Rust: Raw-Strings, verschachtelte Blockkommentare, Lifetimes */
  rust: boolean;
  /** Großgeschriebene Bezeichner → `type` */
  capType: boolean;
  /** C/C++: `#include <…>` */
  cpp: boolean;
  /** JSX: `<Tag attr="x" />` */
  jsx: boolean;
  /** `/…/` Regex-Heuristik */
  regex: boolean;
}

const JS_CFG: CLike = { kw: JS_KW, ty: null, tpl: true, tplInterp: true, rust: false, capType: false, cpp: false, jsx: false, regex: true };
const JSX_CFG: CLike = { kw: JS_KW, ty: null, tpl: true, tplInterp: true, rust: false, capType: false, cpp: false, jsx: true, regex: true };
const TS_CFG: CLike = { kw: TS_KW, ty: TS_TY, tpl: true, tplInterp: true, rust: false, capType: true, cpp: false, jsx: false, regex: true };
const TSX_CFG: CLike = { kw: TS_KW, ty: TS_TY, tpl: true, tplInterp: true, rust: false, capType: true, cpp: false, jsx: true, regex: true };
const RUST_CFG: CLike = { kw: RUST_KW, ty: RUST_TY, tpl: false, tplInterp: false, rust: true, capType: true, cpp: false, jsx: false, regex: false };
const GO_CFG: CLike = { kw: GO_KW, ty: GO_TY, tpl: true, tplInterp: false, rust: false, capType: true, cpp: false, jsx: false, regex: false };
const C_CFG: CLike = { kw: C_KW, ty: C_TY, tpl: false, tplInterp: false, rust: false, capType: true, cpp: true, jsx: false, regex: false };
const CPP_CFG: CLike = { kw: CPP_KW, ty: CPP_TY, tpl: false, tplInterp: false, rust: false, capType: true, cpp: true, jsx: false, regex: false };
const JAVA_CFG: CLike = { kw: JAVA_KW, ty: JAVA_TY, tpl: false, tplInterp: false, rust: false, capType: true, cpp: false, jsx: false, regex: false };

function tplState(depth: number): number {
  return depth > 0 ? S_TPL_EXPR + (depth > TPL_DEPTH_MAX ? TPL_DEPTH_MAX : depth) : S_NONE;
}

function isRawPrefix(line: string, i: number, j: number): boolean {
  const c0 = line.charCodeAt(i);
  if (j - i === 1) return c0 === 114; // r
  return (c0 === 98 || c0 === 99) && line.charCodeAt(i + 1) === 114; // br / cr
}

/** Zeichen, nach denen in JSX ein `<` ein Tag einleitet */
function jsxCtx(c: number): boolean {
  return (
    c === 0 || c === CH_EQ || c === CH_LPAR || c === CH_COMMA || c === CH_LBRACE || c === CH_LBRACK ||
    c === CH_COLON || c === CH_SEMI || c === CH_QUESTION || c === CH_AMP || c === CH_PIPE || c === CH_BANG ||
    c === CH_PLUS || c === CH_MINUS || c === CH_STAR || c === CH_TILDE || c === CH_CARET || c === CH_LT || c === CH_GT
  );
}

function scanCLike(line: string, state: number, cfg: CLike): number {
  const len = line.length;
  let i = 0;
  let tplDepth = 0;
  let resumeTpl = false;
  let regexOk = true;
  let prevKw = false;
  let prevNew = false;
  /** JSX: Kindtext zwischen Tags (nur innerhalb der Zeile) */
  let jsxText = false;
  /** JSX: Klammertiefe eines `{…}`-Ausdrucks (Kindtext oder Attribut) */
  let jsxBrace = 0;
  /** JSX: der aktuelle Ausdruck ist ein Attributwert – danach geht es im Tag weiter */
  let jsxAttr = false;

  if (state !== S_NONE) {
    if (state === S_BLOCK) {
      push(0, K_COMMENT);
      const e = scanBlock(line, 0, len, 1, false);
      if (e < 0) return S_BLOCK;
      i = e;
    } else if (state > S_RBLOCK && state <= S_RBLOCK + RBLOCK_DEPTH_MAX) {
      push(0, K_COMMENT);
      const e = scanBlock(line, 0, len, state - S_RBLOCK, true);
      if (e < 0) return S_RBLOCK + (mDepth > RBLOCK_DEPTH_MAX ? RBLOCK_DEPTH_MAX : mDepth);
      i = e;
    } else if (state >= S_RAW && state <= S_RAW + RAW_HASH_MAX) {
      push(0, K_STRING);
      const e = findRawEnd(line, 0, len, state - S_RAW);
      if (e < 0) return state;
      i = e;
    } else if (state === S_TPL) {
      push(0, K_STRING);
      resumeTpl = true;
    } else if (state > S_TPL_EXPR && state <= S_TPL_EXPR + TPL_DEPTH_MAX) {
      tplDepth = state - S_TPL_EXPR;
    }
  }

  for (;;) {
    if (resumeTpl) {
      resumeTpl = false;
      if (i < len) push(i, K_STRING);
      const j = scanTplPart(line, i, len, cfg.tplInterp);
      if (j >= len) return S_TPL;
      if (line.charCodeAt(j) === CH_BACKTICK) {
        i = j + 1;
        regexOk = false;
      } else {
        i = j + 2;
        tplDepth = 1;
        regexOk = true;
      }
      prevKw = false;
      prevNew = false;
      continue;
    }
    if (i >= len) break;
    const c = line.charCodeAt(i);

    if (jsxText) {
      if (c !== CH_LT && c !== CH_LBRACE) {
        // Kindtext bis zum nächsten `<` oder `{`
        push(i, K_PLAIN);
        let j = i + 1;
        while (j < len && line.charCodeAt(j) !== CH_LT && line.charCodeAt(j) !== CH_LBRACE) j++;
        i = j;
        continue;
      }
      if (c === CH_LBRACE) {
        jsxText = false;
        jsxBrace = 1;
        push(i, K_PUNCT);
        i++;
        regexOk = true;
        prevKw = false;
        prevNew = false;
        continue;
      }
      // `<` wird unten im JSX-Zweig behandelt
    }

    if (isSpace(c)) {
      push(i, K_PLAIN);
      i++;
      continue;
    }

    if (c === CH_SLASH) {
      const c1 = i + 1 < len ? line.charCodeAt(i + 1) : 0;
      if (c1 === CH_SLASH) {
        push(i, K_COMMENT);
        return tplState(tplDepth);
      }
      if (c1 === CH_STAR) {
        push(i, K_COMMENT);
        const e = scanBlock(line, i + 2, len, 1, cfg.rust);
        if (e < 0) return cfg.rust ? S_RBLOCK + (mDepth > RBLOCK_DEPTH_MAX ? RBLOCK_DEPTH_MAX : mDepth) : S_BLOCK;
        i = e;
        regexOk = true;
        prevKw = false;
        prevNew = false;
        continue;
      }
      if (cfg.regex && regexOk) {
        const e = scanRegex(line, i + 1, len);
        if (e > 0) {
          push(i, K_STRING);
          i = e;
          regexOk = false;
          prevKw = false;
          prevNew = false;
          continue;
        }
      }
      push(i, K_PUNCT);
      i++;
      regexOk = true;
      prevKw = false;
      prevNew = false;
      continue;
    }

    if (c === CH_QUOTE) {
      push(i, K_STRING);
      i = scanQuoted(line, i + 1, len, CH_QUOTE);
      regexOk = false;
      prevKw = false;
      prevNew = false;
      continue;
    }

    if (c === CH_APOS) {
      if (cfg.rust) {
        // Lifetime ('a, 'static) ist kein String; 'x' und '\n' schon
        const c1 = i + 1 < len ? line.charCodeAt(i + 1) : 0;
        if (c1 !== CH_BSLASH && !(i + 2 < len && line.charCodeAt(i + 2) === CH_APOS)) {
          let j = i + 1;
          while (j < len && isIdentPart(line.charCodeAt(j))) j++;
          push(i, K_PLAIN);
          i = j;
          continue;
        }
      }
      push(i, K_STRING);
      i = scanQuoted(line, i + 1, len, CH_APOS);
      regexOk = false;
      prevKw = false;
      prevNew = false;
      continue;
    }

    if (c === CH_BACKTICK && cfg.tpl) {
      push(i, K_STRING);
      if (tplDepth > 0 || jsxBrace > 0) {
        // verschachteltes Template in einem Ausdruck: komplett als String, damit die
        // Klammertiefe des äußeren Ausdrucks nicht verloren geht
        i = scanNestedTpl(line, i + 1, len, cfg.tplInterp);
        if (i >= len) return S_TPL;
      } else {
        i++;
        resumeTpl = true;
      }
      regexOk = false;
      prevKw = false;
      prevNew = false;
      continue;
    }

    if (isDigit(c) || (c === CH_DOT && i + 1 < len && isDigit(line.charCodeAt(i + 1)))) {
      push(i, K_NUMBER);
      i = scanNumber(line, i, len);
      regexOk = false;
      prevKw = false;
      prevNew = false;
      continue;
    }

    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < len && isIdentPart(line.charCodeAt(j))) j++;

      if (cfg.rust && (j - i === 1 || j - i === 2) && isRawPrefix(line, i, j)) {
        let k = j;
        let hashes = 0;
        while (k < len && line.charCodeAt(k) === CH_HASH) {
          hashes++;
          k++;
        }
        if (k < len && line.charCodeAt(k) === CH_QUOTE) {
          push(i, K_STRING);
          const e = findRawEnd(line, k + 1, len, hashes);
          if (e < 0) return S_RAW + (hashes > RAW_HASH_MAX ? RAW_HASH_MAX : hashes);
          i = e;
          regexOk = false;
          prevKw = false;
          prevNew = false;
          continue;
        }
      }

      let kind = K_PLAIN;
      const w = cfg.kw.match(line, i, j);
      if (w !== null) {
        kind = K_KEYWORD;
        regexOk = cfg.regex && REGEX_KW.match(line, i, j) !== null;
        prevKw = true;
        prevNew = w === 'new';
      } else {
        if (cfg.ty !== null && cfg.ty.match(line, i, j) !== null) {
          kind = K_TYPE;
        } else {
          let k = j;
          while (k < len && isSpace(line.charCodeAt(k))) k++;
          const call = k < len && line.charCodeAt(k) === CH_LPAR;
          const cap = cfg.capType && c >= CH_A && c <= CH_Z;
          // `new Foo()` → type; `foo(` → func; `Foo` ohne Aufruf → type
          if (cap && (!call || prevNew)) kind = K_TYPE;
          else if (call) kind = K_FUNC;
        }
        regexOk = false;
        prevKw = false;
        prevNew = false;
      }
      push(i, kind);
      i = j;
      continue;
    }

    if (c === CH_LT && cfg.jsx) {
      const c1 = i + 1 < len ? line.charCodeAt(i + 1) : 0;
      const closing = c1 === CH_SLASH && i + 2 < len && isIdentStart(line.charCodeAt(i + 2));
      const opening = !closing && (isIdentStart(c1) || c1 === CH_GT) && (jsxText || prevKw || jsxCtx(prevSig(line, i)));
      if (closing || opening) {
        const inExpr = jsxBrace > 0;
        jsxText = false;
        jsxBrace = 0;
        jsxAttr = false;
        push(i, K_PUNCT);
        let j = closing ? i + 2 : i + 1;
        const s = j;
        while (j < len && isTagPart(line.charCodeAt(j))) j++;
        if (j > s) push(s, K_TAG);
        if (closing) {
          i = j;
        } else {
          i = scanAttrs(line, j, len, true);
          if (mExpr) {
            mExpr = false;
            jsxBrace = 1;
            jsxAttr = true;
          } else if (!mSelfClose && !inExpr) {
            // Kindtext folgt nur, wenn das Tag nicht selbst in einem Ausdruck steckt
            jsxText = true;
          }
        }
        regexOk = true;
        prevKw = false;
        prevNew = false;
        continue;
      }
    }

    if (c === CH_HASH && cfg.cpp && prevSig(line, i) === 0) {
      let k = i + 1;
      while (k < len && isSpace(line.charCodeAt(k))) k++;
      let j = k;
      while (j < len && isIdentPart(line.charCodeAt(j))) j++;
      if (j > k) {
        push(i, K_PUNCT);
        push(k, K_KEYWORD);
        i = j;
        if (line.startsWith('include', k) || line.startsWith('import', k)) {
          let m = i;
          while (m < len && isSpace(line.charCodeAt(m))) m++;
          if (m < len && line.charCodeAt(m) === CH_LT) {
            const e = line.indexOf('>', m + 1);
            if (e > 0) {
              if (m > i) push(i, K_PLAIN);
              push(m, K_STRING);
              i = e + 1;
            }
          }
        }
        regexOk = true;
        prevKw = false;
        prevNew = false;
        continue;
      }
    }

    if (c === CH_LBRACE) {
      if (tplDepth > 0) tplDepth++;
      else if (jsxBrace > 0) jsxBrace++;
      push(i, K_PUNCT);
      i++;
      regexOk = true;
      prevKw = false;
      prevNew = false;
      continue;
    }

    if (c === CH_RBRACE && (tplDepth > 0 || jsxBrace > 0)) {
      push(i, K_PUNCT);
      i++;
      if (tplDepth > 0) {
        tplDepth--;
        if (tplDepth === 0) resumeTpl = true;
      } else {
        jsxBrace--;
        if (jsxBrace === 0) {
          if (jsxAttr) {
            // Ausdruck im Attribut war zu Ende → restliche Attribute des Tags
            jsxAttr = false;
            i = scanAttrs(line, i, len, true);
            if (mExpr) {
              mExpr = false;
              jsxBrace = 1;
              jsxAttr = true;
            } else if (!mSelfClose) {
              jsxText = true;
            }
          } else {
            jsxText = true;
          }
        }
      }
      regexOk = true;
      prevKw = false;
      prevNew = false;
      continue;
    }

    push(i, K_PUNCT);
    i++;
    regexOk = c !== CH_RPAR && c !== CH_RBRACK && c !== CH_RBRACE;
    prevKw = false;
    prevNew = false;
  }
  return tplState(tplDepth);
}

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------
function scanJson(line: string, state: number): number {
  const len = line.length;
  let i = 0;
  if (state === S_BLOCK) {
    push(0, K_COMMENT);
    const e = line.indexOf('*/', 0);
    if (e < 0) return S_BLOCK;
    i = e + 2;
  }
  while (i < len) {
    const c = line.charCodeAt(i);
    if (isSpace(c)) {
      push(i, K_PLAIN);
      i++;
      continue;
    }
    if (c === CH_SLASH && i + 1 < len) {
      const c1 = line.charCodeAt(i + 1);
      if (c1 === CH_SLASH) {
        push(i, K_COMMENT);
        return S_NONE;
      }
      if (c1 === CH_STAR) {
        push(i, K_COMMENT);
        const e = line.indexOf('*/', i + 2);
        if (e < 0) return S_BLOCK;
        i = e + 2;
        continue;
      }
    }
    if (c === CH_QUOTE) {
      const e = scanQuoted(line, i + 1, len, CH_QUOTE);
      let k = e;
      while (k < len && isSpace(line.charCodeAt(k))) k++;
      push(i, k < len && line.charCodeAt(k) === CH_COLON ? K_ATTR : K_STRING);
      i = e;
      continue;
    }
    if (isDigit(c) || (c === CH_MINUS && i + 1 < len && isDigit(line.charCodeAt(i + 1)))) {
      push(i, K_NUMBER);
      i = scanNumber(line, c === CH_MINUS ? i + 1 : i, len);
      continue;
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < len && isIdentPart(line.charCodeAt(j))) j++;
      push(i, JSON_KW.match(line, i, j) !== null ? K_KEYWORD : K_PLAIN);
      i = j;
      continue;
    }
    push(i, K_PUNCT);
    i++;
  }
  return S_NONE;
}

// ---------------------------------------------------------------------------
// Python
// ---------------------------------------------------------------------------
/** r, b, u, f in beliebiger Kombination (max. 2) direkt vor einem Quote */
function isStrPrefix(line: string, s: number, e: number): boolean {
  for (let k = s; k < e; k++) {
    const c = line.charCodeAt(k) | 32;
    if (c !== 114 && c !== 98 && c !== 117 && c !== 102) return false;
  }
  return true;
}

function scanPython(line: string, state: number): number {
  const len = line.length;
  let i = 0;
  if (state === S_TDQ || state === S_TSQ) {
    push(0, K_STRING);
    const e = findTriple(line, 0, len, state === S_TDQ ? CH_QUOTE : CH_APOS);
    if (e < 0) return state;
    i = e;
  }
  while (i < len) {
    const c = line.charCodeAt(i);
    if (isSpace(c)) {
      push(i, K_PLAIN);
      i++;
      continue;
    }
    if (c === CH_HASH) {
      push(i, K_COMMENT);
      return S_NONE;
    }
    if (c === CH_QUOTE || c === CH_APOS) {
      push(i, K_STRING);
      if (i + 2 < len && line.charCodeAt(i + 1) === c && line.charCodeAt(i + 2) === c) {
        const e = findTriple(line, i + 3, len, c);
        if (e < 0) return c === CH_QUOTE ? S_TDQ : S_TSQ;
        i = e;
      } else {
        i = scanQuoted(line, i + 1, len, c);
      }
      continue;
    }
    if (isDigit(c)) {
      push(i, K_NUMBER);
      i = scanNumber(line, i, len);
      continue;
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < len && isIdentPart(line.charCodeAt(j))) j++;
      if (j < len && (line.charCodeAt(j) === CH_QUOTE || line.charCodeAt(j) === CH_APOS) && j - i <= 2 && isStrPrefix(line, i, j)) {
        const q = line.charCodeAt(j);
        push(i, K_STRING);
        if (j + 2 < len && line.charCodeAt(j + 1) === q && line.charCodeAt(j + 2) === q) {
          const e = findTriple(line, j + 3, len, q);
          if (e < 0) return q === CH_QUOTE ? S_TDQ : S_TSQ;
          i = e;
        } else {
          i = scanQuoted(line, j + 1, len, q);
        }
        continue;
      }
      let kind = K_PLAIN;
      if (PY_KW.match(line, i, j) !== null) {
        kind = K_KEYWORD;
      } else {
        let k = j;
        while (k < len && isSpace(line.charCodeAt(k))) k++;
        if (k < len && line.charCodeAt(k) === CH_LPAR) kind = K_FUNC;
      }
      push(i, kind);
      i = j;
      continue;
    }
    push(i, K_PUNCT);
    i++;
  }
  return S_NONE;
}

// ---------------------------------------------------------------------------
// Bash / sh / zsh
// ---------------------------------------------------------------------------
function scanBash(line: string): number {
  const len = line.length;
  let i = 0;
  while (i < len) {
    const c = line.charCodeAt(i);
    if (isSpace(c)) {
      push(i, K_PLAIN);
      i++;
      continue;
    }
    if (c === CH_HASH) {
      // Kommentar nur am Wortanfang: `echo a#b` und `${#x}` sind keine Kommentare
      const p = i > 0 ? line.charCodeAt(i - 1) : 0;
      if (p === 0 || isSpace(p) || p === CH_SEMI || p === CH_PIPE || p === CH_AMP || p === CH_LPAR) {
        push(i, K_COMMENT);
        return S_NONE;
      }
    }
    if (c === CH_APOS) {
      push(i, K_STRING);
      const e = line.indexOf("'", i + 1);
      i = e < 0 ? len : e + 1;
      continue;
    }
    if (c === CH_QUOTE) {
      push(i, K_STRING);
      i = scanQuoted(line, i + 1, len, CH_QUOTE);
      continue;
    }
    if (c === CH_DOLLAR) {
      const c1 = i + 1 < len ? line.charCodeAt(i + 1) : 0;
      if (c1 === CH_LBRACE) {
        let j = i + 2;
        let depth = 1;
        while (j < len && depth > 0) {
          const d = line.charCodeAt(j);
          if (d === CH_LBRACE) depth++;
          else if (d === CH_RBRACE) depth--;
          j++;
        }
        push(i, K_ATTR);
        i = j;
        continue;
      }
      if (c1 === CH_LPAR) {
        push(i, K_PUNCT);
        i++;
        continue;
      }
      if (isIdentStart(c1)) {
        let j = i + 2;
        while (j < len && isIdentPart(line.charCodeAt(j))) j++;
        push(i, K_ATTR);
        i = j;
        continue;
      }
      if (isDigit(c1) || c1 === CH_AT || c1 === CH_QUESTION || c1 === CH_HASH || c1 === CH_DOLLAR || c1 === CH_STAR || c1 === CH_BANG) {
        push(i, K_ATTR);
        i += 2;
        continue;
      }
      push(i, K_PUNCT);
      i++;
      continue;
    }
    if (isDigit(c)) {
      push(i, K_NUMBER);
      i = scanNumber(line, i, len);
      continue;
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < len && isIdentPart(line.charCodeAt(j))) j++;
      let kind = K_PLAIN;
      if (BASH_KW.match(line, i, j) !== null) {
        kind = K_KEYWORD;
      } else {
        let k = j;
        while (k < len && isSpace(line.charCodeAt(k))) k++;
        if (k < len && line.charCodeAt(k) === CH_LPAR) kind = K_FUNC;
      }
      push(i, kind);
      i = j;
      continue;
    }
    push(i, K_PUNCT);
    i++;
  }
  return S_NONE;
}

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------
function scanSql(line: string, state: number): number {
  const len = line.length;
  let i = 0;
  if (state === S_BLOCK) {
    push(0, K_COMMENT);
    const e = line.indexOf('*/', 0);
    if (e < 0) return S_BLOCK;
    i = e + 2;
  }
  while (i < len) {
    const c = line.charCodeAt(i);
    if (isSpace(c)) {
      push(i, K_PLAIN);
      i++;
      continue;
    }
    if (c === CH_MINUS && i + 1 < len && line.charCodeAt(i + 1) === CH_MINUS) {
      push(i, K_COMMENT);
      return S_NONE;
    }
    if (c === CH_SLASH && i + 1 < len && line.charCodeAt(i + 1) === CH_STAR) {
      push(i, K_COMMENT);
      const e = line.indexOf('*/', i + 2);
      if (e < 0) return S_BLOCK;
      i = e + 2;
      continue;
    }
    if (c === CH_APOS || c === CH_QUOTE || c === CH_BACKTICK) {
      // '' bzw. "" als escaptes Quote
      push(i, K_STRING);
      let j = i + 1;
      while (j < len) {
        if (line.charCodeAt(j) === c) {
          if (j + 1 < len && line.charCodeAt(j + 1) === c) {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      i = j;
      continue;
    }
    if (isDigit(c)) {
      push(i, K_NUMBER);
      i = scanNumber(line, i, len);
      continue;
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < len && isIdentPart(line.charCodeAt(j))) j++;
      let kind = K_PLAIN;
      if (SQL_KW.match(line, i, j) !== null) {
        kind = K_KEYWORD;
      } else if (SQL_TY.match(line, i, j) !== null) {
        kind = K_TYPE;
      } else {
        let k = j;
        while (k < len && isSpace(line.charCodeAt(k))) k++;
        if (k < len && line.charCodeAt(k) === CH_LPAR) kind = K_FUNC;
      }
      push(i, kind);
      i = j;
      continue;
    }
    push(i, K_PUNCT);
    i++;
  }
  return S_NONE;
}

// ---------------------------------------------------------------------------
// HTML / XML / SVG
// ---------------------------------------------------------------------------
function scanHtml(line: string, state: number): number {
  const len = line.length;
  let i = 0;
  if (state === S_HTML_COMMENT) {
    push(0, K_COMMENT);
    const e = line.indexOf('-->', 0);
    if (e < 0) return S_HTML_COMMENT;
    i = e + 3;
  } else if (state === S_HTML_TAG) {
    i = scanAttrs(line, 0, len, false);
    if (mTagOpen) return S_HTML_TAG;
  } else if (state === S_HTML_SCRIPT || state === S_HTML_STYLE) {
    const e = findCloseTag(line, 0, state === S_HTML_SCRIPT ? 'script' : 'style');
    if (e < 0) {
      push(0, K_PLAIN);
      return state;
    }
    if (e > 0) push(0, K_PLAIN);
    i = e;
  }
  while (i < len) {
    const c = line.charCodeAt(i);
    if (c !== CH_LT) {
      push(i, K_PLAIN);
      const e = line.indexOf('<', i + 1);
      i = e < 0 ? len : e;
      continue;
    }
    if (line.startsWith('<!--', i)) {
      push(i, K_COMMENT);
      const e = line.indexOf('-->', i + 4);
      if (e < 0) return S_HTML_COMMENT;
      i = e + 3;
      continue;
    }
    if (line.startsWith('<!', i) || line.startsWith('<?', i)) {
      // <!DOCTYPE html>, <?xml … ?>
      push(i, K_PUNCT);
      i += 2;
      if (line.startsWith('DOCTYPE', i) || line.startsWith('doctype', i)) {
        push(i, K_KEYWORD);
        i += 7;
      }
      const e = line.indexOf('>', i);
      if (e < 0) {
        if (i < len) push(i, K_PLAIN);
        return S_NONE;
      }
      if (e > i) push(i, K_PLAIN);
      push(e, K_PUNCT);
      i = e + 1;
      continue;
    }
    let j = i + 1;
    const closing = j < len && line.charCodeAt(j) === CH_SLASH;
    if (closing) j++;
    const s = j;
    while (j < len && isTagPart(line.charCodeAt(j))) j++;
    push(i, K_PUNCT);
    if (j > s) push(s, K_TAG);
    i = scanAttrs(line, j, len, false);
    if (mTagOpen) return S_HTML_TAG;
    if (!closing && (isTagName(line, s, j, 'script') || isTagName(line, s, j, 'style'))) {
      const script = isTagName(line, s, j, 'script');
      const e = findCloseTag(line, i, script ? 'script' : 'style');
      if (e < 0) {
        if (i < len) push(i, K_PLAIN);
        return script ? S_HTML_SCRIPT : S_HTML_STYLE;
      }
      if (e > i) push(i, K_PLAIN);
      i = e;
    }
  }
  return S_NONE;
}

// ---------------------------------------------------------------------------
// CSS / SCSS
// ---------------------------------------------------------------------------
function isCssDelim(c: number): boolean {
  return isSpace(c) || c === CH_SEMI || c === CH_RBRACE || c === CH_COMMA || c === CH_RPAR || c === CH_BANG;
}

/** `[attr^=…]`: Operator vor `=` */
function isAttrSelOp(line: string, k: number, len: number): boolean {
  if (k + 1 >= len || line.charCodeAt(k + 1) !== CH_EQ) return false;
  const c = line.charCodeAt(k);
  return c === CH_TILDE || c === CH_CARET || c === CH_PIPE || c === CH_STAR || c === CH_DOLLAR;
}

/**
 * Steht ab `i` (hinter einem Bezeichner mit `:`) ein `{`, bevor `;` oder `}` kommt?
 * Dann ist es ein verschachtelter Selektor (`.b:hover {`), sonst eine Eigenschaft.
 */
function blockAhead(line: string, i: number, len: number): boolean {
  const end = i + 512 < len ? i + 512 : len;
  while (i < end) {
    const c = line.charCodeAt(i);
    if (c === CH_QUOTE || c === CH_APOS) {
      i = scanQuoted(line, i + 1, len, c);
      continue;
    }
    if (c === CH_LBRACE) return true;
    if (c === CH_SEMI || c === CH_RBRACE) return false;
    i++;
  }
  return false;
}

function scanCss(line: string, state: number, scss: boolean): number {
  const len = line.length;
  let i = 0;
  let depth = 0;
  /** Deklarations-Kontext: nach `;` bzw. am Zeilenanfang innerhalb eines Blocks */
  let decl = false;
  if (state === S_BLOCK || state === S_CSS_BCMT || state === S_CSS_BCMT_SEL) {
    push(0, K_COMMENT);
    const e = line.indexOf('*/', 0);
    if (e < 0) return state;
    i = e + 2;
    depth = state === S_BLOCK ? 0 : 1;
    decl = state === S_CSS_BCMT;
  } else if (state === S_CSS_BLOCK) {
    depth = 1;
    decl = true;
  } else if (state === S_CSS_SEL) {
    depth = 1;
  }
  /** innerhalb eines At-Rule-Vorspanns (`@media (min-width: …)`) */
  let atRule = false;
  while (i < len) {
    const c = line.charCodeAt(i);
    if (isSpace(c)) {
      push(i, K_PLAIN);
      i++;
      continue;
    }
    if (c === CH_SLASH && i + 1 < len) {
      const c1 = line.charCodeAt(i + 1);
      if (c1 === CH_STAR) {
        push(i, K_COMMENT);
        const e = line.indexOf('*/', i + 2);
        if (e < 0) {
          if (depth === 0) return S_BLOCK;
          return decl ? S_CSS_BCMT : S_CSS_BCMT_SEL;
        }
        i = e + 2;
        continue;
      }
      if (c1 === CH_SLASH && scss) {
        push(i, K_COMMENT);
        if (depth === 0) return S_NONE;
        return decl ? S_CSS_BLOCK : S_CSS_SEL;
      }
    }
    if (c === CH_QUOTE || c === CH_APOS) {
      push(i, K_STRING);
      i = scanQuoted(line, i + 1, len, c);
      continue;
    }
    if (c === CH_AT) {
      push(i, K_PUNCT);
      let j = i + 1;
      while (j < len && isIdentPart(line.charCodeAt(j))) j++;
      if (j > i + 1) push(i + 1, K_KEYWORD);
      atRule = true;
      i = j;
      continue;
    }
    if (c === CH_BANG) {
      let j = i + 1;
      while (j < len && isIdentPart(line.charCodeAt(j))) j++;
      push(i, K_KEYWORD);
      i = j;
      continue;
    }
    if (c === CH_HASH) {
      let j = i + 1;
      while (j < len && isHexDigit(line.charCodeAt(j))) j++;
      const n = j - i - 1;
      if (n > 0) {
        const inDecl = (depth > 0 && decl) || atRule;
        const nx = j < len ? line.charCodeAt(j) : 0;
        const colorLen = n === 3 || n === 4 || n === 6 || n === 8;
        if (inDecl || (colorLen && (j >= len || isCssDelim(nx)))) {
          push(i, K_NUMBER);
          i = j;
          continue;
        }
      }
    }
    if (c === CH_DOLLAR && scss) {
      let j = i + 1;
      while (j < len && isIdentPart(line.charCodeAt(j))) j++;
      push(i, K_ATTR);
      i = j;
      continue;
    }
    if (c === CH_MINUS && depth > 0 && decl && i + 2 < len && line.charCodeAt(i + 1) === CH_MINUS && isIdentStart(line.charCodeAt(i + 2))) {
      // --custom-property
      let j = i + 2;
      while (j < len && (isIdentPart(line.charCodeAt(j)) || line.charCodeAt(j) === CH_MINUS)) j++;
      push(i, K_ATTR);
      i = j;
      continue;
    }
    if (isDigit(c) || (c === CH_DOT && i + 1 < len && isDigit(line.charCodeAt(i + 1)))) {
      push(i, K_NUMBER);
      i = scanNumber(line, i, len);
      continue;
    }
    if (isIdentStart(c) || (c === CH_MINUS && i + 1 < len && isIdentStart(line.charCodeAt(i + 1)))) {
      let j = i + 1;
      while (j < len && (isIdentPart(line.charCodeAt(j)) || line.charCodeAt(j) === CH_MINUS)) j++;
      let k = j;
      while (k < len && isSpace(line.charCodeAt(k))) k++;
      const nx = k < len ? line.charCodeAt(k) : 0;
      let prop = false;
      if (nx === CH_COLON) {
        if (atRule) prop = true;
        else if (depth > 0) prop = !blockAhead(line, k + 1, len);
      }
      const sel = !prop && !atRule && (depth === 0 || !decl);
      let kind = K_PLAIN;
      if (prop) {
        kind = K_ATTR; // Eigenschaft bzw. Media-Feature
        if (!atRule) decl = true;
      } else if (sel && line.charCodeAt(i - 1) === CH_COLON) {
        kind = K_ATTR; // :hover, ::before
      } else if (nx === CH_LPAR) {
        kind = K_FUNC; // rgb(, var(, calc(, :not(
      } else if (nx === CH_EQ || nx === CH_RBRACK || isAttrSelOp(line, k, len)) {
        kind = K_ATTR; // [type="text"]
      } else if (sel) {
        kind = K_TAG; // Selektor
      }
      push(i, kind);
      i = j;
      continue;
    }
    if (c === CH_LBRACE) {
      depth++;
      decl = false;
      atRule = false;
      push(i, K_PUNCT);
      i++;
      continue;
    }
    if (c === CH_RBRACE) {
      if (depth > 0) depth--;
      decl = false;
      atRule = false;
      push(i, K_PUNCT);
      i++;
      continue;
    }
    if (c === CH_SEMI) {
      decl = depth > 0;
      atRule = false;
      push(i, K_PUNCT);
      i++;
      continue;
    }
    push(i, K_PUNCT);
    i++;
  }
  if (depth <= 0) return S_NONE;
  return decl ? S_CSS_BLOCK : S_CSS_SEL;
}

// ---------------------------------------------------------------------------
// YAML
// ---------------------------------------------------------------------------
function scanYaml(line: string, state: number): number {
  const len = line.length;
  let i = 0;
  while (i < len && line.charCodeAt(i) === CH_SPACE) i++;
  const indent = i < YAML_INDENT_MAX ? i : YAML_INDENT_MAX;
  if (state >= S_YAML_BLOCK && state <= S_YAML_BLOCK + YAML_INDENT_MAX) {
    // Block-Skalar (`|` / `>`): tiefer eingerückte Zeilen sind reiner Text
    if (i >= len || i > state - S_YAML_BLOCK) {
      push(0, K_PLAIN);
      return state;
    }
  }
  // die Einrückung ist plain, danach geht es normal weiter
  if (i > 0) push(0, K_PLAIN);
  while (i < len) {
    const c = line.charCodeAt(i);
    if (isSpace(c)) {
      push(i, K_PLAIN);
      i++;
      continue;
    }
    if (c === CH_HASH && (i === 0 || isSpace(line.charCodeAt(i - 1)))) {
      push(i, K_COMMENT);
      return S_NONE;
    }
    if (c === CH_QUOTE || c === CH_APOS) {
      const e = scanQuoted(line, i + 1, len, c);
      let k = e;
      while (k < len && isSpace(line.charCodeAt(k))) k++;
      const key = k < len && line.charCodeAt(k) === CH_COLON && (k + 1 >= len || isSpace(line.charCodeAt(k + 1)));
      push(i, key ? K_ATTR : K_STRING);
      i = e;
      continue;
    }
    if ((c === CH_AMP || c === CH_STAR) && i + 1 < len && isIdentStart(line.charCodeAt(i + 1))) {
      // &anchor, *alias
      let j = i + 1;
      while (j < len && (isIdentPart(line.charCodeAt(j)) || line.charCodeAt(j) === CH_MINUS || line.charCodeAt(j) === CH_DOT)) j++;
      push(i, K_TYPE);
      i = j;
      continue;
    }
    if (c === CH_BANG && i + 1 < len && line.charCodeAt(i + 1) === CH_BANG) {
      // !!tag
      let j = i + 2;
      while (j < len && (isIdentPart(line.charCodeAt(j)) || line.charCodeAt(j) === CH_MINUS || line.charCodeAt(j) === CH_DOT || line.charCodeAt(j) === CH_BANG)) j++;
      push(i, K_TYPE);
      i = j;
      continue;
    }
    if (c === CH_TILDE) {
      push(i, K_KEYWORD);
      i++;
      continue;
    }
    if (c === CH_PIPE || c === CH_GT) {
      // Block-Skalar: `|`, `>`, optional mit Chomping-/Einrückungs-Indikator, danach nichts oder Kommentar
      let j = i + 1;
      while (j < len && (line.charCodeAt(j) === CH_MINUS || line.charCodeAt(j) === CH_PLUS || isDigit(line.charCodeAt(j)))) j++;
      let k = j;
      while (k < len && isSpace(line.charCodeAt(k))) k++;
      if (k >= len || line.charCodeAt(k) === CH_HASH) {
        push(i, K_PUNCT);
        return S_YAML_BLOCK + indent;
      }
    }
    if (isDigit(c) || ((c === CH_MINUS || c === CH_PLUS) && i + 1 < len && isDigit(line.charCodeAt(i + 1)))) {
      push(i, K_NUMBER);
      i = scanNumber(line, c === CH_MINUS || c === CH_PLUS ? i + 1 : i, len);
      continue;
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < len && (isIdentPart(line.charCodeAt(j)) || line.charCodeAt(j) === CH_MINUS || line.charCodeAt(j) === CH_DOT)) j++;
      let k = j;
      while (k < len && isSpace(line.charCodeAt(k))) k++;
      const key = k < len && line.charCodeAt(k) === CH_COLON && (k + 1 >= len || isSpace(line.charCodeAt(k + 1)));
      let kind = K_PLAIN;
      if (key) kind = K_ATTR;
      else if (YAML_KW.match(line, i, j) !== null) kind = K_KEYWORD;
      push(i, kind);
      i = j;
      continue;
    }
    push(i, K_PUNCT);
    i++;
  }
  return S_NONE;
}

// ---------------------------------------------------------------------------
// TOML
// ---------------------------------------------------------------------------
function isDateChar(c: number): boolean {
  return isDigit(c) || c === CH_MINUS || c === CH_COLON || c === CH_DOT || c === CH_PLUS || c === CH_T || c === CH_Z || c === CH_SPACE;
}

/** `2024-01-31`, `2024-01-31T10:00:00Z` … */
function isDateStart(line: string, i: number, len: number): boolean {
  return (
    i + 5 < len && isDigit(line.charCodeAt(i + 1)) && isDigit(line.charCodeAt(i + 2)) && isDigit(line.charCodeAt(i + 3)) &&
    line.charCodeAt(i + 4) === CH_MINUS && isDigit(line.charCodeAt(i + 5))
  );
}

function scanToml(line: string, state: number): number {
  const len = line.length;
  let i = 0;
  if (state === S_TDQ || state === S_TSQ) {
    push(0, K_STRING);
    const e = findTriple(line, 0, len, state === S_TDQ ? CH_QUOTE : CH_APOS);
    if (e < 0) return state;
    i = e;
  }
  while (i < len) {
    const c = line.charCodeAt(i);
    if (isSpace(c)) {
      push(i, K_PLAIN);
      i++;
      continue;
    }
    if (c === CH_HASH) {
      push(i, K_COMMENT);
      return S_NONE;
    }
    if (c === CH_LBRACK) {
      push(i, K_PUNCT);
      i++;
      if (i < len && line.charCodeAt(i) === CH_LBRACK) {
        push(i, K_PUNCT);
        i++;
      }
      const s = i;
      while (i < len && line.charCodeAt(i) !== CH_RBRACK) i++;
      if (i > s) push(s, K_TYPE);
      while (i < len && line.charCodeAt(i) === CH_RBRACK) {
        push(i, K_PUNCT);
        i++;
      }
      continue;
    }
    if (c === CH_QUOTE || c === CH_APOS) {
      if (i + 2 < len && line.charCodeAt(i + 1) === c && line.charCodeAt(i + 2) === c) {
        push(i, K_STRING);
        const e = findTriple(line, i + 3, len, c);
        if (e < 0) return c === CH_QUOTE ? S_TDQ : S_TSQ;
        i = e;
        continue;
      }
      const e = scanQuoted(line, i + 1, len, c);
      let k = e;
      while (k < len && isSpace(line.charCodeAt(k))) k++;
      push(i, k < len && line.charCodeAt(k) === CH_EQ ? K_ATTR : K_STRING);
      i = e;
      continue;
    }
    if (isDigit(c) || ((c === CH_MINUS || c === CH_PLUS) && i + 1 < len && isDigit(line.charCodeAt(i + 1)))) {
      const s = c === CH_MINUS || c === CH_PLUS ? i + 1 : i;
      push(i, K_NUMBER);
      if (isDateStart(line, s, len)) {
        let j = s;
        while (j < len && isDateChar(line.charCodeAt(j))) j++;
        i = j;
      } else {
        i = scanNumber(line, s, len);
      }
      continue;
    }
    if (isIdentStart(c) || c === CH_MINUS) {
      let j = i + 1;
      while (j < len && (isIdentPart(line.charCodeAt(j)) || line.charCodeAt(j) === CH_MINUS || line.charCodeAt(j) === CH_DOT)) j++;
      let k = j;
      while (k < len && isSpace(line.charCodeAt(k))) k++;
      let kind = K_PLAIN;
      if (k < len && line.charCodeAt(k) === CH_EQ) kind = K_ATTR;
      else if (TOML_KW.match(line, i, j) !== null) kind = K_KEYWORD;
      push(i, kind);
      i = j;
      continue;
    }
    push(i, K_PUNCT);
    i++;
  }
  return S_NONE;
}

// ---------------------------------------------------------------------------
// Markdown (minimal: Überschriften, Code, Links)
// ---------------------------------------------------------------------------
function isFence(line: string, i: number): boolean {
  const len = line.length;
  if (i >= len) return false;
  const c = line.charCodeAt(i);
  if (c !== CH_BACKTICK && c !== CH_TILDE) return false;
  let j = i;
  while (j < len && line.charCodeAt(j) === c) j++;
  return j - i >= 3;
}

function scanMd(line: string, state: number): number {
  const len = line.length;
  let i = 0;
  while (i < len && line.charCodeAt(i) === CH_SPACE) i++;
  const c0 = i < len ? line.charCodeAt(i) : 0;

  if (state === S_MD_FENCE) {
    if (i > 0) push(0, K_PLAIN);
    if (isFence(line, i)) {
      push(i, K_KEYWORD);
      return S_NONE;
    }
    return S_MD_FENCE;
  }
  if (c0 === CH_BACKTICK || c0 === CH_TILDE) {
    let j = i;
    while (j < len && line.charCodeAt(j) === c0) j++;
    if (j - i >= 3) {
      if (i > 0) push(0, K_PLAIN);
      push(i, K_KEYWORD);
      if (j < len) push(j, K_PLAIN);
      return S_MD_FENCE;
    }
  }
  if (c0 === CH_HASH) {
    let j = i;
    while (j < len && line.charCodeAt(j) === CH_HASH) j++;
    if (j - i <= 6 && (j >= len || line.charCodeAt(j) === CH_SPACE)) {
      if (i > 0) push(0, K_PLAIN);
      push(i, K_PUNCT);
      push(j, K_KEYWORD);
      return S_NONE;
    }
  }
  if (i > 0) push(0, K_PLAIN);

  while (i < len) {
    const c = line.charCodeAt(i);
    if (c === CH_BACKTICK) {
      let j = i;
      while (j < len && line.charCodeAt(j) === CH_BACKTICK) j++;
      const run = j - i;
      let k = j;
      let end = -1;
      while (k < len) {
        if (line.charCodeAt(k) === CH_BACKTICK) {
          let m = k;
          while (m < len && line.charCodeAt(m) === CH_BACKTICK) m++;
          if (m - k === run) {
            end = m;
            break;
          }
          k = m;
          continue;
        }
        k++;
      }
      if (end > 0) {
        push(i, K_STRING);
        i = end;
      } else {
        push(i, K_PUNCT);
        i = j;
      }
      continue;
    }
    if (c === CH_LBRACK) {
      push(i, K_PUNCT);
      let j = i + 1;
      let wiki = false;
      if (j < len && line.charCodeAt(j) === CH_LBRACK) {
        push(j, K_PUNCT);
        j++;
        wiki = true;
      }
      const s = j;
      while (j < len && line.charCodeAt(j) !== CH_RBRACK) j++;
      if (j > s) push(s, K_TYPE);
      if (j < len) {
        push(j, K_PUNCT);
        j++;
      }
      if (wiki) {
        if (j < len && line.charCodeAt(j) === CH_RBRACK) {
          push(j, K_PUNCT);
          j++;
        }
      } else if (j < len && line.charCodeAt(j) === CH_LPAR) {
        push(j, K_PUNCT);
        j++;
        const u = j;
        while (j < len && line.charCodeAt(j) !== CH_RPAR) j++;
        if (j > u) push(u, K_STRING);
        if (j < len) {
          push(j, K_PUNCT);
          j++;
        }
      }
      i = j;
      continue;
    }
    if (isSpace(c) || isIdentPart(c)) {
      push(i, K_PLAIN);
      i++;
      continue;
    }
    push(i, K_PUNCT);
    i++;
  }
  return S_NONE;
}

// ---------------------------------------------------------------------------
// Sprach-Auswahl
// ---------------------------------------------------------------------------
const L_NONE = 0;
const L_JS = 1;
const L_JSX = 2;
const L_TS = 3;
const L_TSX = 4;
const L_RUST = 5;
const L_GO = 6;
const L_C = 7;
const L_CPP = 8;
const L_JAVA = 9;
const L_JSON = 10;
const L_PY = 11;
const L_BASH = 12;
const L_SQL = 13;
const L_HTML = 14;
const L_CSS = 15;
const L_SCSS = 16;
const L_YAML = 17;
const L_TOML = 18;
const L_MD = 19;

const LANGS = new Map<string, number>([
  ['js', L_JS], ['javascript', L_JS], ['jsx', L_JSX], ['mjs', L_JS],
  ['ts', L_TS], ['typescript', L_TS], ['tsx', L_TSX],
  ['json', L_JSON],
  ['rust', L_RUST], ['rs', L_RUST],
  ['python', L_PY], ['py', L_PY],
  ['go', L_GO],
  ['bash', L_BASH], ['sh', L_BASH], ['shell', L_BASH], ['zsh', L_BASH],
  ['sql', L_SQL],
  ['html', L_HTML], ['xml', L_HTML], ['svg', L_HTML],
  ['css', L_CSS], ['scss', L_SCSS],
  ['yaml', L_YAML], ['yml', L_YAML],
  ['toml', L_TOML],
  ['md', L_MD], ['markdown', L_MD],
  ['c', L_C], ['h', L_C],
  ['cpp', L_CPP], ['c++', L_CPP], ['hpp', L_CPP],
  ['java', L_JAVA],
]);

function langId(lang: string): number {
  const id = LANGS.get(lang);
  if (id !== undefined) return id;
  for (let i = 0; i < lang.length; i++) {
    const c = lang.charCodeAt(i);
    if (c >= CH_A && c <= CH_Z) return LANGS.get(lang.toLowerCase()) ?? L_NONE;
  }
  return L_NONE;
}

/**
 * Zerlegt eine Zeile in Tokens. `state` ist der Endzustand der vorherigen Zeile
 * (0 = Start). Unbekannte Sprache → ein `plain`-Token.
 */
export function highlightLine(lang: string, line: string, state: number): { tokens: Uint32Array; endState: number } {
  n = 0;
  last = -1;
  let end: number;
  switch (langId(lang)) {
    case L_JS: end = scanCLike(line, state, JS_CFG); break;
    case L_JSX: end = scanCLike(line, state, JSX_CFG); break;
    case L_TS: end = scanCLike(line, state, TS_CFG); break;
    case L_TSX: end = scanCLike(line, state, TSX_CFG); break;
    case L_RUST: end = scanCLike(line, state, RUST_CFG); break;
    case L_GO: end = scanCLike(line, state, GO_CFG); break;
    case L_C: end = scanCLike(line, state, C_CFG); break;
    case L_CPP: end = scanCLike(line, state, CPP_CFG); break;
    case L_JAVA: end = scanCLike(line, state, JAVA_CFG); break;
    case L_JSON: end = scanJson(line, state); break;
    case L_PY: end = scanPython(line, state); break;
    case L_BASH: end = scanBash(line); break;
    case L_SQL: end = scanSql(line, state); break;
    case L_HTML: end = scanHtml(line, state); break;
    case L_CSS: end = scanCss(line, state, false); break;
    case L_SCSS: end = scanCss(line, state, true); break;
    case L_YAML: end = scanYaml(line, state); break;
    case L_TOML: end = scanToml(line, state); break;
    case L_MD: end = scanMd(line, state); break;
    default:
      end = S_NONE;
      push(0, K_PLAIN);
  }
  if (n === 0) push(0, K_PLAIN);
  return { tokens: buf.slice(0, n), endState: end };
}

// ---------------------------------------------------------------------------
// Farben
// ---------------------------------------------------------------------------
/** Gedämpfte Töne für dark (alle ≥ 6,8:1 auf codeBg); Akzent nur für Keywords, Kommentare = textFaint. */
const DARK_TONES = {
  string: 0x8fbfa0,
  number: 0xd9a066,
  type: 0x7fa8d8,
  func: 0xcfc078,
  tag: 0xd98a8a,
  attr: 0xa596d9,
} as const;

/** Gedämpfte Töne für light (alle ≥ 4,9:1 auf codeBg). */
const LIGHT_TONES = {
  string: 0x2a7247,
  number: 0x9c4a12,
  type: 0x0d6685,
  func: 0x7d5f0e,
  tag: 0xb23a3a,
  attr: 0x6a4fb8,
} as const;

const colorCache = new WeakMap<Theme, Record<TokKind, Color>>();

/** Farbe je Token-Art; pro Theme zwischengespeichert (keine Allokation im Frame-Pfad). */
export function tokColors(theme: Theme): Record<TokKind, Color> {
  let c = colorCache.get(theme);
  if (c === undefined) {
    // Töne sind 0xRRGGBB, Theme-Farben 0xRRGGBBAA (vorzeichenlos, wie in theme.ts)
    const t = theme.name === 'light' ? LIGHT_TONES : DARK_TONES;
    c = {
      plain: theme.text,
      keyword: theme.accent,
      string: ((t.string << 8) | 0xff) >>> 0,
      number: ((t.number << 8) | 0xff) >>> 0,
      comment: theme.textFaint,
      type: ((t.type << 8) | 0xff) >>> 0,
      func: ((t.func << 8) | 0xff) >>> 0,
      punct: theme.textMuted,
      tag: ((t.tag << 8) | 0xff) >>> 0,
      attr: ((t.attr << 8) | 0xff) >>> 0,
    };
    colorCache.set(theme, c);
  }
  return c;
}
