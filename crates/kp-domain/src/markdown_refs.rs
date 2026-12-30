//! 标准 Markdown 本地引用识别（FR-ATTACH-09 / M7 P0-09）：未引用附件判定不能只看 wikilink。
//!
//! 职责：① [`extract_local_targets`] 扫描正文的 `![alt](path)` / `[text](path)`（跳过代码/注释/frontmatter，
//! 忽略远程/协议/锚点）；② [`resolve_candidates`] 把原始目标解析成 Vault 相对路径候选（笔记目录 → Vault 根回退，
//! 处理 `<...>`、title、URL 编码、`./`/`../` 与反斜杠）；③ [`resolve_local_refs`] 组合两者。
//!
//! 纯函数：无 IO、无 DB、不依赖 Tauri；由 `storage::attach_query` 读取笔记正文后调用。
//! 口径边界：只识别 inline 形式；引用式链接、自动链接、HTML `<img>` 不在此列（保守起见只少报不多报）。

#[path = "markdown_refs_dest.rs"]
mod dest;
#[path = "markdown_refs_scan.rs"]
mod scan;

fn char_len(text: &str, i: usize) -> usize {
    text[i..].chars().next().map_or(1, char::len_utf8)
}

/// 空行判定：换行后只跟空白再到换行/文末，即块边界（链接标签/标题不得跨块）。
fn blank_line_after(text: &str, newline: usize) -> bool {
    let bytes = text.as_bytes();
    let mut i = newline + 1;
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\r') {
        i += 1;
    }
    i >= bytes.len() || bytes[i] == b'\n'
}

/// 返回正文中所有**本地**标准 Markdown 内联图片/链接的原始目标路径（已去 `<...>` 与 title，未 URL 解码）。
pub fn extract_local_targets(content: &str) -> Vec<String> {
    scan::extract_local_targets(content)
}

fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// 百分号解码（一次）；非法序列或非 UTF-8 时按原文降级（文件名里可能有裸 `%`）。
fn percent_decode(input: &str) -> String {
    if !input.contains('%') {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

/// 归一化 Vault 相对路径：`/` 分段、去空段与 `.`、`..` 弹栈；越过根返回 None。
fn normalize_relative(path: &str) -> Option<String> {
    let mut stack: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                stack.pop()?;
            }
            other => stack.push(other),
        }
    }
    if stack.is_empty() {
        None
    } else {
        Some(stack.join("/"))
    }
}

/// 原始目标 → 候选 Vault 相对路径（去重、保持顺序）。
///
/// 解析顺序：① 以 `/` 开头视为 Vault 根相对（标准 Markdown 根路径）；② 否则先按笔记所在目录解析，
/// 再回退到 Vault 根（用户常从子目录笔记写 `assets/x.png`）。越出 Vault 根的 `..` 候选直接丢弃。
pub fn resolve_candidates(note_rel_path: &str, raw_target: &str) -> Vec<String> {
    let trimmed = raw_target.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    // `#fragment` / `?query` 在解码前剥离：`%23` 解码出的 `#` 属于文件名，不能误当锚点。
    let cut = trimmed.find(['#', '?']).unwrap_or(trimmed.len());
    if cut == 0 {
        return Vec::new();
    }
    let decoded = percent_decode(&trimmed[..cut]);
    if decoded.is_empty() || decoded.chars().any(char::is_control) {
        return Vec::new();
    }
    let normalized = decoded.replace('\\', "/");
    if normalized.starts_with("//") || normalized.contains(':') {
        return Vec::new();
    }
    let mut out: Vec<String> = Vec::new();
    if let Some(rest) = normalized.strip_prefix('/') {
        if let Some(p) = normalize_relative(rest) {
            out.push(p);
        }
        return out;
    }
    let note = note_rel_path.replace('\\', "/");
    let dir = note.rsplit_once('/').map_or("", |(d, _)| d);
    let relative = if dir.is_empty() {
        normalized.clone()
    } else {
        format!("{dir}/{normalized}")
    };
    if let Some(p) = normalize_relative(&relative) {
        out.push(p);
    }
    if let Some(p) = normalize_relative(&normalized) {
        if !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

/// 正文 + 笔记路径 → 所有可能指向的 Vault 相对路径（未做大小写折叠，由存储层按平台规则比对）。
pub fn resolve_local_refs(content: &str, note_rel_path: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in extract_local_targets(content) {
        for candidate in resolve_candidates(note_rel_path, &raw) {
            if !out.contains(&candidate) {
                out.push(candidate);
            }
        }
    }
    out
}

#[cfg(test)]
#[path = "markdown_refs_tests.rs"]
mod tests;
