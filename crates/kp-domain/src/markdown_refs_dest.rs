//! Markdown 内联链接目标/标题解析（markdown_refs 的内部模块）。
//! 只处理 ( 之后到 ) 的语法：<...> 包裹、裸目标（平衡括号）、可选 title（"…"/'…'/(…)）。
use super::{blank_line_after, char_len};

fn skip_whitespace(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

/// 解析 <...> 包裹的目标；返回（目标，> 之后的位置）。换行/未闭合一律拒绝。
fn parse_angle_destination(text: &str, open_angle: usize) -> Option<(String, usize)> {
    let bytes = text.as_bytes();
    let mut i = open_angle + 1;
    let mut dest = String::new();
    while i < bytes.len() {
        match bytes[i] {
            b'>' => return Some((dest, i + 1)),
            b'\n' | b'\r' => return None,
            b'\\' if i + 1 < bytes.len() && bytes[i + 1].is_ascii_punctuation() => {
                dest.push(bytes[i + 1] as char);
                i += 2;
            }
            _ => {
                let len = char_len(text, i);
                dest.push_str(&text[i..i + len]);
                i += len;
            }
        }
    }
    None
}

/// 解析裸目标（平衡括号、反斜杠转义）；返回（目标，终止位置）。
fn parse_bare_destination(text: &str, start: usize) -> Option<(String, usize)> {
    let bytes = text.as_bytes();
    let mut i = start;
    let mut dest = String::new();
    let mut depth = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' if i + 1 < bytes.len() && bytes[i + 1].is_ascii_punctuation() => {
                dest.push(bytes[i + 1] as char);
                i += 2;
            }
            b'(' => {
                depth += 1;
                dest.push('(');
                i += 1;
            }
            b')' if depth > 0 => {
                depth -= 1;
                dest.push(')');
                i += 1;
            }
            b')' => break,
            b if b.is_ascii_whitespace() => break,
            _ => {
                let len = char_len(text, i);
                dest.push_str(&text[i..i + len]);
                i += len;
            }
        }
    }
    if depth != 0 {
        None
    } else {
        Some((dest, i))
    }
}

/// 跳过可选 title（"…" / '…' / (…)）；返回 title 之后的位置。不支持跨空行。
fn skip_title(text: &str, start: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let close = match bytes.get(start) {
        Some(b'"') => b'"',
        Some(b'\'') => b'\'',
        Some(b'(') => b')',
        _ => return None,
    };
    let mut i = start + 1;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 2;
        } else if bytes[i] == b'\n' && blank_line_after(text, i) {
            return None;
        } else if bytes[i] == close {
            return Some(i + 1);
        } else {
            i += char_len(text, i);
        }
    }
    None
}

/// 解析 (dest "title")；成功返回**原始目标**（已去掉 <...> 包裹、已处理反斜杠转义）与 ) 之后的位置。
pub(super) fn parse_link_destination(text: &str, open_paren: usize) -> Option<(String, usize)> {
    let bytes = text.as_bytes();
    let start = skip_whitespace(bytes, open_paren + 1);
    if start >= bytes.len() {
        return None;
    }
    let (dest, mut i) = if bytes[start] == b'<' {
        parse_angle_destination(text, start)?
    } else {
        parse_bare_destination(text, start)?
    };
    i = skip_whitespace(bytes, i);
    if i >= bytes.len() {
        return None;
    }
    if bytes[i] == b')' {
        return Some((dest, i + 1));
    }
    i = skip_title(text, i)?;
    i = skip_whitespace(bytes, i);
    (i < bytes.len() && bytes[i] == b')').then_some((dest, i + 1))
}
