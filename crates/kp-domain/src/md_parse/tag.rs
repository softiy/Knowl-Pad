//! 标签提取（MD-TAG-01 ~ MD-TAG-06）。
//!
//! - **MD-TAG-01**：字符集 = 中日韩文字/字母/数字/下划线/连字符/斜杠；**不得以数字开头**；
//! - **MD-TAG-02**：终止于空白、行尾或标点；
//! - **MD-TAG-03**：层级标签同时登记自身与全部祖先（`#a/b/c` → `a/b/c`、`a/b`、`a`），`is_leaf` 仅最末级为真；
//! - **MD-TAG-04**：代码块/行内代码/frontmatter 之外，`#` 后紧跟空格者为**标题**而非标签；
//! - **MD-TAG-05**：存储保留原文大小写，`norm` 为小写（匹配与去重按 norm）；
//! - **MD-TAG-06**：frontmatter `tags:` 同样登记，`line = -1`（无行列号）。
//!
//! **起始边界口径（D2=A / PRD D-84，2027-01-01）**：`#` 前必须是行首、空白，或 ASCII 标点
//! `( , ; : ! ? ' " [ {` 与中文全角标点 `：，。；！？（）【】「」『』《》〈〉、…—～·“”‘’`。
//! 全角字母/数字等**不是**边界（`abc#def`、`全角字母ａ#标签` 都不误判）；只放宽起始边界，
//! 标签字符集与终止规则不变，`#123` 仍按 MD-TAG-01 拒绝。

use std::ops::Range;

use super::code_fence::CodeRanges;

/// 一个标签条目（层级已展开）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tag {
    /// 原文大小写（MD-TAG-05）
    pub name: String,
    /// 规范化键（小写）
    pub norm: String,
    /// 1-based 行号；**-1 表示来自 frontmatter**（MD-TAG-06）
    pub line: i64,
    /// 1-based 列号（frontmatter 来源为 0）
    pub col: u32,
    /// 是否最末级（MD-TAG-03）
    pub is_leaf: bool,
    /// 是否是**用户显式写出**的标签：`false` = MD-TAG-03 为层级展开补出来的祖先。
    ///
    /// 为什么要它（FR-TAG-03「可切换是否含子级」，2026-10-17 批次 4 落地）：MD-TAG-03 要求层级标签
    /// **同时登记自身与全部祖先**，于是"写了 `#项目/alpha`"与"写了 `#项目`"在 `file_tag` 里都有一行 `项目` ——
    /// 没有这个标记就**无法区分**"自身关联"与"祖先登记"，`include_children` 因此曾是 no-op（勘误 D-40②）。
    pub explicit: bool,
    /// 来源（FR-TAG-10：正文 / frontmatter 可在笔记的标签列表中区分标识）。
    pub source: TagSource,
}

/// 标签来源（FR-TAG-10）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TagSource {
    /// 正文里的 `#标签`（MD-TAG-01~05）
    Body,
    /// frontmatter `tags:` 里的标签（MD-TAG-06）
    Frontmatter,
}

impl TagSource {
    /// 落库用的取值（与索引库 `file_tag.source` 一一对应）。
    pub fn as_str(self) -> &'static str {
        match self {
            TagSource::Body => "body",
            TagSource::Frontmatter => "frontmatter",
        }
    }
}

/// 标签允许的字符（MD-TAG-01）。
fn is_tag_char(c: char) -> bool {
    !c.is_whitespace() && (c.is_alphanumeric() || c == '_' || c == '-' || c == '/')
}

/// 标签的起始边界：行首、空白，或常见标点（避免把 `abc#def` 当标签）。
///
/// **D2=A / PRD D-84**：ASCII 标点之外还接受中文全角标点（`：，。；！？（）【】「」『』《》〈〉、…—～·“”‘’`）。
/// 只放宽起始边界：全角字母/数字不作边界，标签字符集（MD-TAG-01）与终止规则（MD-TAG-02）不变。
fn is_start_boundary(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '(' | ','
                | ';'
                | ':'
                | '!'
                | '?'
                | '\''
                | '"'
                | '['
                | '{'
                | '：'
                | '，'
                | '。'
                | '；'
                | '！'
                | '？'
                | '（'
                | '）'
                | '【'
                | '】'
                | '「'
                | '」'
                | '『'
                | '』'
                | '《'
                | '》'
                | '〈'
                | '〉'
                | '、'
                | '…'
                | '—'
                | '～'
                | '·'
                | '“'
                | '”'
                | '‘'
                | '’'
        )
}

/// 去掉首尾 `/` 并折叠空段（`#/a//b/` → `a/b`）。
fn clean(raw: &str) -> String {
    raw.split('/')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("/")
}

/// 展开层级（MD-TAG-03）：`a/b/c` → [a/b/c(最末级), a/b, a]。
///
/// `explicit` 只有**最末级**（= 用户真正写出来的那个）为 true，祖先一律 false ——
/// 这就是 FR-TAG-03 的 `include_children = false` 用来区分"自身写过"与"因祖先登记而出现"的依据。
fn expand(name: &str, line: i64, col: u32, source: TagSource, out: &mut Vec<Tag>) {
    let parts: Vec<&str> = name.split('/').collect();
    for i in (1..=parts.len()).rev() {
        let joined = parts[..i].join("/");
        out.push(Tag {
            norm: joined.to_lowercase(),
            name: joined,
            line,
            col,
            is_leaf: i == parts.len(),
            explicit: i == parts.len(),
            source,
        });
    }
}

/// 正文中的标签（正文扫描）。
pub fn extract(text: &str, code: &CodeRanges, skip: Option<Range<usize>>) -> Vec<Tag> {
    let mut out = Vec::new();
    let mut offset = 0usize;
    for (line_idx, line) in text.split_inclusive('\n').enumerate() {
        let line_start = offset;
        offset += line.len();
        let trimmed = line.trim_end_matches(['\n', '\r']);
        let chars: Vec<(usize, char)> = trimmed.char_indices().collect();
        // MD-TAG-04：行首（允许缩进）的 `#`+空格 = ATX 标题，本行的这一处不当标签
        let atx_hash = {
            let mut it = chars.iter().skip_while(|(_, c)| *c == ' ' || *c == '\t');
            match it.next() {
                Some((i, '#')) => {
                    let hashes = chars
                        .iter()
                        .skip_while(|(j, _)| *j < *i)
                        .take_while(|(_, c)| *c == '#')
                        .count();
                    let after = chars.iter().find(|(j, _)| *j == i + hashes);
                    Some((*i, matches!(after, Some((_, c)) if *c == ' ' || *c == '\t')))
                }
                _ => None,
            }
        };
        for (idx, (byte_in_line, ch)) in chars.iter().enumerate() {
            if *ch != '#' {
                continue;
            }
            let abs = line_start + byte_in_line;
            if code.contains(abs) || skip.as_ref().is_some_and(|r| r.contains(&abs)) {
                continue;
            }
            if let Some((h, is_atx)) = atx_hash {
                if is_atx && h == *byte_in_line {
                    continue;
                }
            }
            // 起始边界：行首或前一字符为空白/标点
            let ok_start = if idx == 0 {
                true
            } else {
                is_start_boundary(chars[idx - 1].1)
            };
            if !ok_start {
                continue;
            }
            let raw: String = chars[idx + 1..]
                .iter()
                .map(|(_, c)| *c)
                .take_while(|c| is_tag_char(*c))
                .collect();
            let name = clean(&raw);
            if name.is_empty() {
                continue;
            }
            // MD-TAG-01：不得以数字开头
            if name.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                continue;
            }
            let col = trimmed[..*byte_in_line].chars().count() as u32 + 1;
            expand(&name, line_idx as i64 + 1, col, TagSource::Body, &mut out);
        }
    }
    out
}

/// frontmatter 里的标签（MD-TAG-06：`line = -1`，无行列号）。
pub fn from_frontmatter(values: &[String]) -> Vec<Tag> {
    let mut out = Vec::new();
    for v in values {
        let name = clean(v.trim().trim_start_matches('#'));
        if name.is_empty() || name.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            continue;
        }
        expand(&name, -1, 0, TagSource::Frontmatter, &mut out);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tags(text: &str) -> Vec<Tag> {
        extract(text, &CodeRanges::scan(text), None)
    }

    #[test]
    fn b11_simple_tag() {
        let t = tags("正文 #标签 结束");
        assert_eq!(t.len(), 1);
        assert_eq!(t[0].name, "标签");
        assert!(t[0].is_leaf);
        assert_eq!(t[0].line, 1);
    }

    #[test]
    fn b12_hierarchy_expands_to_ancestors() {
        let t = tags("#父/子/孙");
        let names: Vec<&str> = t.iter().map(|x| x.name.as_str()).collect();
        assert_eq!(
            names,
            vec!["父/子/孙", "父/子", "父"],
            "MD-TAG-03：自身 + 全部祖先"
        );
        assert_eq!(
            t.iter().filter(|x| x.is_leaf).count(),
            1,
            "只有最末级 is_leaf"
        );
    }

    #[test]
    fn b13_numeric_tag_is_rejected() {
        assert!(tags("#123").is_empty(), "MD-TAG-01：不得以数字开头");
        assert_eq!(tags("#abc123").len(), 1, "数字可以出现在后面");
    }

    #[test]
    fn b14_hash_with_space_is_heading_not_tag() {
        assert!(tags("# 标题").is_empty(), "MD-TAG-04：`#`+空格 是标题");
        assert_eq!(tags("## 二级标题").len(), 0);
        assert_eq!(tags("正文中的 #真标签").len(), 1);
    }

    #[test]
    fn tag04_tags_inside_code_are_ignored() {
        assert!(tags("`#code` 行内代码").is_empty());
        assert!(tags("```\n#fenced\n```\n").is_empty());
    }

    #[test]
    fn tag02_terminates_at_punctuation() {
        let t = tags("#标签，后面 #另一个。");
        assert_eq!(
            t.iter().map(|x| x.name.as_str()).collect::<Vec<_>>(),
            vec!["标签", "另一个"]
        );
    }

    #[test]
    fn tag05_norm_is_lowercase_but_name_keeps_case() {
        let t = tags("#Work");
        assert_eq!(t[0].name, "Work");
        assert_eq!(t[0].norm, "work");
    }

    #[test]
    fn tag06_frontmatter_tags_have_line_minus_one() {
        let t = from_frontmatter(&["a/b".to_string(), "#c".to_string()]);
        assert!(t.iter().all(|x| x.line == -1 && x.col == 0));
        assert!(t.iter().any(|x| x.name == "a/b"));
    }

    #[test]
    fn hash_inside_word_is_not_a_tag() {
        assert!(tags("abc#def").is_empty(), "起始边界不足");
    }

    /// **F4 / DEBT-62（D2=A / PRD D-84）**：`标签：#移动用例` 必须入库；`#Work` 命中且 `norm = work`。
    #[test]
    fn f4_fullwidth_colon_recognizes_tag_and_work_norm() {
        let t = tags("标签：#移动用例 #Work");
        let names: Vec<&str> = t.iter().map(|x| x.name.as_str()).collect();
        assert_eq!(
            names,
            vec!["移动用例", "Work"],
            "全角冒号后的 `#移动用例` 与空格后的 `#Work` 都应识别"
        );
        assert_eq!(t[0].norm, "移动用例");
        assert_eq!(t[1].norm, "work", "MD-TAG-05：`#Work` 的 norm 仍为小写");
        assert!(tags("标签：#移动用例").iter().any(|x| x.name == "移动用例"));
    }

    /// D-84 列举的全角标点逐一作为起始边界：每个标点后紧跟的 `#标签` 都必须命中。
    #[test]
    fn f4_every_chinese_fullwidth_punctuation_is_a_start_boundary() {
        let punctuations = [
            '：', '，', '。', '；', '！', '？', '（', '）', '【', '】', '「', '」', '『', '』',
            '《', '》', '〈', '〉', '、', '…', '—', '～', '·', '“', '”', '‘', '’',
        ];
        for p in punctuations {
            let text = format!("前缀{p}#移动用例");
            let t = tags(&text);
            assert_eq!(t.len(), 1, "全角标点 {p:?} 后应识别出标签：{text:?}");
            assert_eq!(t[0].name, "移动用例", "全角标点 {p:?} 后的标签名");
            assert!(t[0].is_leaf, "单段标签仍是叶子");
        }
    }

    /// 只放宽标点边界：全角字母/数字、ASCII 字母都**不是**边界；`#123` 仍按 MD-TAG-01 拒绝。
    #[test]
    fn f4_non_punctuation_is_not_a_boundary_and_numeric_tag_still_rejected() {
        assert!(tags("abc#def").is_empty(), "`abc#def` 不误判");
        assert!(
            tags("abc#Work").is_empty(),
            "ASCII 字母后的 `#` 不是起始边界"
        );
        assert!(
            tags("全角字母ａ#标签").is_empty(),
            "全角字母不是起始边界（`ａ` 不是标点）"
        );
        assert!(tags("全角数字１#标签").is_empty(), "全角数字不是起始边界");
        assert!(tags("#123").is_empty(), "MD-TAG-01：数字开头仍拒绝");
        assert_eq!(tags("#123abc").len(), 0, "数字开头的标签整体拒绝");
    }

    /// ASCII 边界与行首行为保持不变：`( , ; : ! ? ' " [ {`、空白、行首 `#标签`。
    #[test]
    fn f4_ascii_boundaries_and_line_start_unchanged() {
        assert_eq!(tags("#标签").len(), 1, "行首 `#标签` 不变");
        let ascii = [' ', '\t', '(', ',', ';', ':', '!', '?', '\'', '"', '[', '{'];
        for b in ascii {
            let text = format!("前缀{b}#x");
            let t = tags(&text);
            assert_eq!(t.len(), 1, "ASCII 边界 {b:?} 后应识别标签：{text:?}");
            assert_eq!(t[0].name, "x", "ASCII 边界 {b:?} 后的标签名");
        }
        let names =
            |text: &str| -> Vec<String> { tags(text).into_iter().map(|x| x.name).collect() };
        assert_eq!(names("(#x)"), vec!["x"], "`(#x)` 的 ASCII 边界不变");
        assert_eq!(names(":#x"), vec!["x"], "`:#x` 的 ASCII 冒号边界不变");
    }
}
