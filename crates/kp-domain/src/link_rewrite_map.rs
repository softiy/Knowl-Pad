//! 索引感知的链接改写（P0-03）：按「旧 target_ref → 新 target_ref」的显式映射改。
//!
//! 与 `rewrite_references` 的区别：那个按词干+目录前缀猜目标（通用批量改写，rename=None 时保留原语义）；
//! 这个的映射来自索引 `link` 表里 **resolved 且 dst_file_id 命中受影响文件** 的行，因此：
//!   - 不会误改指向同名他文的链接（那不是该 dst_file_id 的入链）；
//!   - 裸词干、带目录路径等写法能统一改到同一篇笔记的新位置；
//!   - 映射旧键必须是索引记录的 target_ref 原文（别名链接由调用方先剔除）。
//!
//! 纯函数，不做 IO；仅改 wikilink/embed 的目标部分，锚点/别名/嵌入标记与 `[[...]]` 结构原样保留。

use crate::link_rewrite::{scan_links, LinkForm};

fn strip_md(s: &str) -> &str {
    if s.len() >= 3 && s[s.len() - 3..].eq_ignore_ascii_case(".md") {
        &s[..s.len() - 3]
    } else {
        s
    }
}

/// 受影响笔记的新相对路径 → 新的链接目标引用（保留旧目标是否带 `.md` 的写法）。
///
/// `dir_move=true` 表示受影响的是目录（改名/移动）：所有受影响链接统一改成新相对路径，
/// 包括原本的裸词干写法 —— 否则 `[[A]]` 在目录改名后可能仍能找到旧名或产生歧义。
pub fn renamed_target_ref(old_ref: &str, new_rel: &str, dir_move: bool) -> String {
    let trimmed = old_ref.trim();
    let has_md = trimmed.to_lowercase().ends_with(".md");
    let new_rel = new_rel.replace('\\', "/");
    let new_full = strip_md(&new_rel);
    let new_name = strip_md(new_rel.rsplit('/').next().unwrap_or(&new_rel));
    let use_full = dir_move || trimmed.contains('/');
    let mut out = if use_full { new_full } else { new_name }.to_string();
    if has_md && !out.to_lowercase().ends_with(".md") {
        out.push_str(".md");
    }
    out
}

/// `target_ref` 是否是受影响笔记的**别名**形式（别名链接不自动改写，避免改错语义）。
pub fn is_alias_target_ref(target_ref: &str, dst_rel: &str) -> bool {
    let t = target_ref.trim().to_lowercase();
    let d = dst_rel.replace('\\', "/").to_lowercase();
    let t_no = strip_md(&t);
    let d_no = strip_md(&d);
    if t_no == d_no {
        return false;
    }
    if !t_no.contains('/') && t_no == d_no.rsplit('/').next().unwrap_or(d_no) {
        return false;
    }
    true
}

/// 按映射改写正文中的 wikilink/embed：只改目标部分，其余（锚点、别名、`!`、`[[ ]]`）逐字保留。
///
/// 受保护区域（缩进/围栏代码块、行内代码、frontmatter、跨行 HTML 注释）由 `scan_links` 跳过。
/// Markdown 内联链接不在索引里，本函数不动（只处理 `[[...]]` / `![[...]]`）。
pub fn rewrite_by_mapping(content: &str, mapping: &[(String, String)]) -> (String, usize) {
    if mapping.is_empty() {
        return (content.to_string(), 0);
    }
    let mut out = String::with_capacity(content.len());
    let mut cursor = 0usize;
    let mut changed = 0usize;
    for occ in scan_links(content) {
        if matches!(occ.form, LinkForm::MarkdownInline) {
            continue;
        }
        let old = occ.target.trim();
        let Some((_, new_target)) = mapping.iter().find(|(from, _)| from == old) else {
            continue;
        };
        let open = if occ.form == LinkForm::Embed {
            "![["
        } else {
            "[["
        };
        out.push_str(&content[cursor..occ.start]);
        out.push_str(open);
        out.push_str(new_target);
        if let Some(anchor) = &occ.anchor {
            out.push_str(anchor);
        }
        if let Some(alias) = &occ.alias {
            out.push('|');
            out.push_str(alias);
        }
        out.push_str("]]");
        cursor = occ.end;
        changed += 1;
    }
    out.push_str(&content[cursor..]);
    (out, changed)
}
