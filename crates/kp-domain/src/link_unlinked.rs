//! FR-LINK-16 的纯扫描逻辑：找笔记标题/别名的未链接提及（排除代码、frontmatter、已有 wikilink/markdown link、HTML 注释）。
//! 匹配规则（D-65）：不区分大小写的字面量；首/尾紧邻 ASCII 字母数字或下划线时不算（避免 Alphabet 命中 Alpha）。

use crate::link_rewrite::scan_links;
use crate::link_rewrite_protect::protected_ranges;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mention {
    pub line: u32,
    pub col: u32,
    pub start_byte: usize,
    pub end_byte: usize,
    pub matched_text: String,
    pub context: String,
}

fn in_ranges(ranges: &[(usize, usize)], start: usize, end: usize) -> bool {
    ranges.iter().any(|(a, b)| start < *b && end > *a)
}

fn ascii_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

pub fn find_mentions(content: &str, names: &[String]) -> Vec<Mention> {
    let mut excluded = protected_ranges(content);
    excluded.extend(scan_links(content).into_iter().map(|l| (l.start, l.end)));
    let lower = content.to_lowercase();
    let mut candidates: Vec<(usize, usize, String)> = Vec::new();
    for name in names {
        let n = name.trim();
        if n.is_empty() {
            continue;
        }
        let needle = n.to_lowercase();
        for (start, _) in lower.match_indices(&needle) {
            let end = start + needle.len();
            if end > content.len() || in_ranges(&excluded, start, end) {
                continue;
            }
            if content[..start].chars().next_back().is_some_and(ascii_word)
                || content[end..].chars().next().is_some_and(ascii_word)
            {
                continue;
            }
            candidates.push((start, end, content[start..end].to_string()));
        }
    }
    candidates.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.cmp(&a.1)));
    let mut kept: Vec<(usize, usize, String)> = Vec::new();
    let mut last_end = 0;
    for c in candidates {
        if c.0 >= last_end {
            last_end = c.1;
            kept.push(c);
        }
    }
    kept.into_iter()
        .map(|(start, end, text)| {
            let before = &content[..start];
            let line = before.matches('\n').count() as u32 + 1;
            let line_start = before.rfind('\n').map_or(0, |i| i + 1);
            let line_end = content[start..]
                .find('\n')
                .map_or(content.len(), |i| start + i);
            let context: String = content[line_start..line_end]
                .trim()
                .chars()
                .take(300)
                .collect();
            Mention {
                line,
                col: content[line_start..start].chars().count() as u32 + 1,
                start_byte: start,
                end_byte: end,
                matched_text: text,
                context,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn names() -> Vec<String> {
        vec!["Alpha".to_string(), "别名甲".to_string()]
    }
    #[test]
    fn finds_title_and_alias_but_not_code_existing_wikilinks_or_similar_words() {
        let src = "---\naliases: [别名甲]\n---\nAlpha 与 alpha 与 Alphabet；[[Alpha]] ![[别名甲]]\n```\nAlpha\n```\n`Alpha` 与 别名甲\n";
        let mentions = find_mentions(src, &names());
        assert_eq!(mentions.len(), 3);
        assert_eq!(
            mentions
                .iter()
                .map(|m| m.matched_text.as_str())
                .collect::<Vec<_>>(),
            vec!["Alpha", "alpha", "别名甲"]
        );
        assert_eq!(mentions[0].line, 4);
        assert_eq!(mentions[0].col, 1);
        assert!(mentions[0].context.contains("Alpha 与 alpha"));
    }
    #[test]
    fn overlapping_names_are_deduped_keep_longest_and_empty_names_ignored() {
        let names = vec!["Alpha".to_string(), "Al".to_string(), " ".to_string()];
        let m = find_mentions("Alpha 一个人", &names);
        assert_eq!(m.len(), 1);
        assert_eq!(m[0].matched_text, "Alpha");
    }
}
