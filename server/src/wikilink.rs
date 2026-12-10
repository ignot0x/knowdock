//! Wikilink-Parser: `[[Titel]]` und `[[Titel|Alias]]`.
//! Ignoriert eingezäunte Codeblöcke (``` / ~~~) und Inline-Code-Spans.

#[derive(Debug, PartialEq, Eq)]
pub struct WikiLink<'a> {
    /// Zieltitel (getrimmt)
    pub target: &'a str,
    /// Byte-Offset von `[[`
    pub start: usize,
    /// Byte-Offset hinter `]]`
    pub end: usize,
}

/// Normalisierte Titelform für den Vergleich (case-insensitive).
pub fn norm(title: &str) -> String {
    title.trim().to_lowercase()
}

pub fn parse(content: &str) -> Vec<WikiLink<'_>> {
    let mut out = Vec::new();
    let mut fence: Option<(u8, usize)> = None;
    let mut offset = 0;
    for line in content.split_inclusive('\n') {
        let line_start = offset;
        offset += line.len();
        let body = line.trim_end_matches(['\n', '\r']);
        let trimmed = body.trim_start();
        let tb = trimmed.as_bytes();
        if let Some((ch, len)) = fence {
            let run = tb.iter().take_while(|&&b| b == ch).count();
            if run >= len && trimmed[run..].trim().is_empty() {
                fence = None;
            }
            continue;
        }
        if let Some(&ch @ (b'`' | b'~')) = tb.first() {
            let run = tb.iter().take_while(|&&b| b == ch).count();
            if run >= 3 && !(ch == b'`' && trimmed[run..].contains('`')) {
                fence = Some((ch, run));
                continue;
            }
        }
        scan_inline(body, line_start, &mut out);
    }
    out
}

fn backtick_run(b: &[u8], at: usize) -> usize {
    b[at..].iter().take_while(|&&c| c == b'`').count()
}

fn find_closing_run(b: &[u8], from: usize, n: usize) -> Option<usize> {
    let mut j = from;
    while j < b.len() {
        if b[j] == b'`' {
            let r = backtick_run(b, j);
            if r == n {
                return Some(j);
            }
            j += r;
        } else {
            j += 1;
        }
    }
    None
}

fn scan_inline<'a>(line: &'a str, base: usize, out: &mut Vec<WikiLink<'a>>) {
    let b = line.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'`' => {
                let run = backtick_run(b, i);
                i = match find_closing_run(b, i + run, run) {
                    Some(j) => j + run,
                    None => i + run,
                };
            }
            b'[' if b.get(i + 1) == Some(&b'[') => {
                let start = i + 2;
                if let Some(rel) = line[start..].find("]]") {
                    let inner = &line[start..start + rel];
                    if !inner.contains(['[', ']', '\n']) {
                        let target = inner.split('|').next().unwrap_or("").trim();
                        if !target.is_empty() {
                            out.push(WikiLink { target, start: base + i, end: base + start + rel + 2 });
                        }
                        i = start + rel + 2;
                        continue;
                    }
                }
                i += 1;
            }
            _ => i += 1,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn targets(s: &str) -> Vec<&str> {
        parse(s).into_iter().map(|l| l.target).collect()
    }

    #[test]
    fn basic() {
        assert_eq!(targets("a [[Foo]] b [[ Bar | alias ]]"), vec!["Foo", "Bar"]);
        let l = &parse("xx[[Foo]]")[0];
        assert_eq!((l.start, l.end), (2, 9));
    }

    #[test]
    fn ignores_code() {
        let s = "`[[no]]` [[yes]]\n```\n[[no2]]\n```\n``a ` [[no3]]`` [[yes2]]\n~~~~\n[[no4]]\n~~~\n~~~~\n[[yes3]]";
        assert_eq!(targets(s), vec!["yes", "yes2", "yes3"]);
    }

    #[test]
    fn edge_cases() {
        assert_eq!(targets("[[]] [[ ]] [[a]b]] [[[x]]]"), vec!["x"]);
        assert_eq!(targets("[[unclosed\n]]"), Vec::<&str>::new());
        assert_eq!(targets("\\[[esc]] [[ok]]"), vec!["ok"]);
        assert_eq!(targets("ünï [[Ärger|x]] `"), vec!["Ärger"]);
        assert_eq!(targets("[[a|b|c]]"), vec!["a"]);
    }

    #[test]
    fn unclosed_fence_hides_rest() {
        assert_eq!(targets("```rust\n[[a]]"), Vec::<&str>::new());
    }
}
