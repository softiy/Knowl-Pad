//! 受保护区域扫描：哪些字节区间内的链接**一律不得改写**（AC-FILE-01 的硬要求）。
//!
//! 五类：frontmatter（含 UTF-8 BOM）、围栏代码块（反引号或波浪线）、缩进代码块（行首 4 空格或 Tab）、
//! 行内代码、HTML 注释（可跨行）。口径与解析器 MD-WL-05 对齐：解析阶段不会进 `link` 表的链接，
//! 改写阶段也不得改；否则索引与正文会悄悄分叉。
//!
//! 从 link_rewrite.rs 拆出，使两个文件都低于 CODE-11 的 200 行警告线。

const TICK: u8 = 0x60;
const TILDE: u8 = 0x7e;
const BOM: &str = "\u{feff}";

#[path = "link_rewrite_protect_inline.rs"]
mod inline;
use inline::scan_inline_code_and_comments;

/// 受保护区域的字节区间（左闭右开）。
pub fn protected_ranges(content: &str) -> Vec<(usize, usize)> {
    let mut out: Vec<(usize, usize)> = Vec::new();
    let frontmatter = frontmatter_range(content);
    if let Some(range) = frontmatter {
        out.push(range);
    }
    scan_block_code(content, frontmatter.map(|(_, end)| end), &mut out);
    out.sort();
    let blocks = out.clone();
    scan_inline_code_and_comments(content, &blocks, &mut out);
    out.sort();
    out
}

pub fn in_protected(ranges: &[(usize, usize)], start: usize, end: usize) -> bool {
    ranges.iter().any(|(s, e)| start < *e && end > *s)
}

/// frontmatter：只在文件开头（允许 UTF-8 BOM 前缀），必须成对出现 `---` 才保护。
fn frontmatter_range(content: &str) -> Option<(usize, usize)> {
    let bom_len = usize::from(content.starts_with(BOM)) * BOM.len();
    let rest = &content[bom_len..];
    let first_end = rest
        .find('\n')
        .map(|p| bom_len + p + 1)
        .unwrap_or(content.len());
    if strip_line_end(&content[bom_len..first_end]).trim_end() != "---" {
        return None;
    }
    if first_end == content.len() {
        return None;
    }
    let mut idx = first_end;
    for line in content[first_end..].split_inclusive('\n') {
        idx += line.len();
        if strip_line_end(line).trim_end() == "---" {
            return Some((0, idx));
        }
    }
    None
}

fn strip_line_end(line: &str) -> &str {
    line.trim_end_matches(['\n', '\r'])
}

/// 行首缩进列数（Tab 按 4 列对齐，CommonMark 口径）与消耗的字节数。
fn indent_cols(body: &str) -> (usize, usize) {
    let mut cols = 0usize;
    let mut bytes = 0usize;
    for b in body.bytes() {
        match b {
            b' ' => {
                cols += 1;
                bytes += 1;
            }
            b'\t' => {
                cols = (cols / 4 + 1) * 4;
                bytes += 1;
            }
            _ => break,
        }
    }
    (cols, bytes)
}

fn is_indented_code_line(body: &str) -> bool {
    indent_cols(body).0 >= 4
}

/// 围栏开启行：最多 3 列缩进；≥3 个同字符；反引号围栏的 info string 不得再含反引号。
fn opening_fence(body: &str) -> Option<(u8, usize)> {
    let bytes = body.as_bytes();
    let (cols, off) = indent_cols(body);
    if cols > 3 {
        return None;
    }
    let rest = &bytes[off..];
    let ch = *rest.first()?;
    if ch != TICK && ch != TILDE {
        return None;
    }
    let run = rest.iter().take_while(|b| **b == ch).count();
    if run < 3 {
        return None;
    }
    if ch == TICK && rest[run..].contains(&TICK) {
        return None;
    }
    Some((ch, run))
}

fn is_closing_fence(body: &str, ch: u8, min_len: usize) -> bool {
    let bytes = body.as_bytes();
    let (cols, off) = indent_cols(body);
    if cols > 3 {
        return false;
    }
    let rest = &bytes[off..];
    let run = rest.iter().take_while(|b| **b == ch).count();
    run >= min_len && rest[run..].iter().all(|b| matches!(b, b' ' | b'\t'))
}

/// 块级代码：围栏与缩进两类；同一行不会既是缩进代码又是围栏（缩进优先，避免把缩进代码里的 ``` 当围栏）。
fn scan_block_code(content: &str, frontmatter_end: Option<usize>, out: &mut Vec<(usize, usize)>) {
    let mut idx = 0usize;
    let mut fence: Option<(u8, usize, usize)> = None; // (字符, 长度, 起始字节)
    let mut indented_start: Option<usize> = None;
    for line in content.split_inclusive('\n') {
        let start = idx;
        idx += line.len();
        if frontmatter_end.is_some_and(|end| start < end) {
            continue;
        }
        let body = strip_line_end(line);
        if let Some((ch, len, fence_start)) = fence {
            if is_closing_fence(body, ch, len) {
                out.push((fence_start, idx));
                fence = None;
            }
            continue;
        }
        if is_indented_code_line(body) {
            if indented_start.is_none() {
                indented_start = Some(start);
            }
            continue;
        }
        if let Some(s) = indented_start.take() {
            out.push((s, start));
        }
        if let Some((ch, len)) = opening_fence(body) {
            fence = Some((ch, len, start));
        }
    }
    if let Some((_, _, s)) = fence {
        out.push((s, content.len()));
    }
    if let Some(s) = indented_start {
        out.push((s, content.len()));
    }
}

#[cfg(test)]
#[path = "link_rewrite_protect_tests.rs"]
mod tests;
