//! 行内代码与 HTML 注释的受保护区间（从 link_rewrite_protect.rs 拆出，保持两文件低于 CODE-11 警告线）。
//!
//! 只在块级代码/frontmatter 之外扫描；HTML 注释可跨行（未闭合时保护到文末），
//! 行内代码按 CommonMark 的等长反引号串匹配。

use super::TICK;

/// 行内代码与 HTML 注释：在块级区域之外扫描；注释可跨行、跨块，未闭合时保护到文末。
pub(super) fn scan_inline_code_and_comments(
    content: &str,
    blocks: &[(usize, usize)],
    out: &mut Vec<(usize, usize)>,
) {
    let bytes = content.as_bytes();
    let mut i = 0usize;
    let mut bi = 0usize;
    let mut comment_start: Option<usize> = None;
    while i < bytes.len() {
        if comment_start.is_none() {
            while bi < blocks.len() && blocks[bi].1 <= i {
                bi += 1;
            }
            if bi < blocks.len() && blocks[bi].0 <= i {
                i = blocks[bi].1;
                continue;
            }
        }
        if let Some(start) = comment_start {
            if bytes[i..].starts_with(b"-->") {
                out.push((start, i + 3));
                comment_start = None;
                i += 3;
                continue;
            }
            i += 1;
            continue;
        }
        if bytes[i..].starts_with(b"<!--") {
            comment_start = Some(i);
            i += 4;
            continue;
        }
        if bytes[i] == TICK {
            let run = bytes[i..].iter().take_while(|b| **b == TICK).count();
            let limit = blocks.get(bi).map(|(s, _)| *s).unwrap_or(bytes.len());
            let mut j = i + run;
            let mut closed: Option<usize> = None;
            while j < limit {
                if bytes[j] == TICK {
                    let run2 = bytes[j..limit].iter().take_while(|b| **b == TICK).count();
                    if run2 == run {
                        closed = Some(j + run2);
                        break;
                    }
                    j += run2;
                } else {
                    j += 1;
                }
            }
            if let Some(end) = closed {
                out.push((i, end));
                i = end;
                continue;
            }
            i += run;
            continue;
        }
        i += 1;
    }
    if let Some(start) = comment_start {
        out.push((start, content.len()));
    }
}
