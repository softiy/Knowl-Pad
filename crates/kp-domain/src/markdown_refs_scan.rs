//! 标准 Markdown 内联图片/链接的扫描器（`markdown_refs` 的内部模块）。
//!
//! 为什么独立：未引用附件判定必须识别 `![alt](assets/a.png)` 与 `[text](assets/a.pdf)`；
//! 这里只做**字节级识别**（不解析路径），并与 m4 的链接改写保护逻辑解耦（不依赖 link_rewrite）。
//! 跳过区域与渲染/改写口径一致：frontmatter、围栏代码块、缩进代码块、行内代码、HTML 注释。
//! 只识别 inline 形式；引用式链接（`[x][ref]` + `[ref]: path`）、自动链接与 HTML `<img>` 不在口径内。
use std::ops::Range;

use super::dest::parse_link_destination;
use super::{blank_line_after, char_len};
use crate::md_parse::code_fence::CodeRanges;
use crate::md_parse::frontmatter;

const BOM: &str = "\u{feff}";

/// 前面是否有奇数个反斜杠（`\[` 不算链接起始；`\\[` 算）。
fn is_escaped(text: &str, i: usize) -> bool {
    let bytes = text.as_bytes();
    let mut k = i;
    let mut count = 0usize;
    while k > 0 && bytes[k - 1] == b'\\' {
        count += 1;
        k -= 1;
    }
    count % 2 == 1
}

/// 若 `pos` 在受保护区间内，返回该区间终点（供扫描器整段跳过）。
fn protected_end(ranges: &[Range<usize>], pos: usize) -> Option<usize> {
    let idx = ranges.partition_point(|r| r.start <= pos);
    if idx > 0 && ranges[idx - 1].end > pos {
        Some(ranges[idx - 1].end)
    } else {
        None
    }
}

fn merge_ranges(mut ranges: Vec<Range<usize>>) -> Vec<Range<usize>> {
    ranges.sort_by_key(|r| r.start);
    let mut merged: Vec<Range<usize>> = Vec::new();
    for r in ranges {
        if r.start >= r.end {
            continue;
        }
        match merged.last_mut() {
            Some(last) if r.start <= last.end => last.end = last.end.max(r.end),
            _ => merged.push(r),
        }
    }
    merged
}

/// frontmatter + 代码区间 + HTML 注释（注释只从受保护区之外开始；未闭合注释延伸到文末）。
fn protected_ranges(content: &str) -> Vec<Range<usize>> {
    let mut ranges = CodeRanges::scan(content).ranges().to_vec();
    let bom = if content.starts_with(BOM) {
        BOM.len()
    } else {
        0
    };
    if let Some(r) = frontmatter::scan(&content[bom..]).range {
        ranges.push((r.start + bom)..(r.end + bom));
    }
    let protected = merge_ranges(ranges);
    let mut comments: Vec<Range<usize>> = Vec::new();
    let mut i = 0usize;
    while let Some(rel) = content[i..].find("<!--") {
        let start = i + rel;
        if let Some(end) = protected_end(&protected, start) {
            i = end;
            continue;
        }
        let end = content[start + 4..]
            .find("-->")
            .map_or(content.len(), |p| start + 4 + p + 3);
        comments.push(start..end);
        i = end;
    }
    let mut all = protected;
    all.extend(comments);
    merge_ranges(all)
}

/// RFC 3986 scheme 形态：`ALPHA *( ALPHA / DIGIT / + / - / . ) ":"`。
fn scheme_end(target: &str) -> Option<usize> {
    let bytes = target.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_alphabetic() {
        return None;
    }
    let mut i = 1;
    while i < bytes.len()
        && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'+' | b'-' | b'.'))
    {
        i += 1;
    }
    (i < bytes.len() && bytes[i] == b':').then_some(i)
}

/// 远程/协议/锚点目标一律忽略：http(s)/data/mailto/file/asset…、协议相对 `//`、`#anchor`、空串。
fn is_local_target(raw: &str) -> bool {
    let target = raw.trim();
    if target.is_empty()
        || target.starts_with('#')
        || target.starts_with("//")
        || target.starts_with("\\\\")
        || target.starts_with('?')
    {
        return false;
    }
    // `:` 是 Windows 盘符 / 协议分隔符，也是 Vault 路径的非法字符；含冒号不可能是 Vault 内目标。
    scheme_end(target).is_none() && !target.contains(':')
}

/// 线性扫描：用未匹配 `[` 计数配平最近一个 `]`；`]` 后紧跟 `(` 才尝试解析目标。
/// 成功解析后跳过整个 `(...)`；嵌套在标签里的图片/链接会在其自己的 `]` 处先被记录。
pub(crate) fn extract_local_targets(content: &str) -> Vec<String> {
    let ranges = protected_ranges(content);
    let bytes = content.as_bytes();
    let mut out = Vec::new();
    let mut depth = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if let Some(end) = protected_end(&ranges, i) {
            i = end;
            continue;
        }
        match bytes[i] {
            b'[' if !is_escaped(content, i) => {
                depth += 1;
                i += 1;
            }
            b']' if !is_escaped(content, i) => {
                i += 1;
                if depth == 0 {
                    continue;
                }
                depth -= 1;
                if bytes.get(i) == Some(&b'(') {
                    if let Some((dest, after)) = parse_link_destination(content, i) {
                        if is_local_target(&dest) {
                            out.push(dest);
                        }
                        i = after;
                    }
                }
            }
            b'\n' if blank_line_after(content, i) => {
                depth = 0;
                i += 1;
            }
            _ => i += char_len(content, i),
        }
    }
    out
}
