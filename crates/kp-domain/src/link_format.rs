//! FR-LINK-23：最短路径 ↔ 完整相对路径的链接格式批量转换（纯函数；IO/备份走 M4 既有改写器）。
use crate::error::AppError;
use crate::link_rewrite::{scan_links, LinkForm};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkFormatTarget {
    Shortest,
    FullRelative,
}

impl LinkFormatTarget {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "shortest" => Some(Self::Shortest),
            "fullRelative" | "full-relative" => Some(Self::FullRelative),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Shortest => "shortest",
            Self::FullRelative => "fullRelative",
        }
    }
}

/// 一条由索引裁决后的链接（`dst_rel_path` 仅 resolved 有值）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkFormatInfo {
    pub target_ref: String,
    pub status: String,
    pub dst_rel_path: Option<String>,
    pub line: i64,
}

fn strip_md(path: &str) -> &str {
    if path.len() >= 3 && path.as_bytes()[path.len() - 3..].eq_ignore_ascii_case(b".md") {
        &path[..path.len() - 3]
    } else {
        path
    }
}

/// `folder/note.md` → `folder/note`；附件保留扩展名。
pub fn link_ref_full(rel_path: &str) -> String {
    strip_md(&rel_path.replace('\\', "/")).to_string()
}

/// `folder/note.md` → `note`；附件保留扩展名。
pub fn link_ref_short(rel_path: &str) -> String {
    let name = rel_path.rsplit('/').next().unwrap_or(rel_path);
    strip_md(name).to_string()
}

/// 用于判断「转成最短名后是否会产生同名歧义」——按小写 stem 统计全部非删除文件。
pub fn short_ref_counts(rel_paths: &[String]) -> HashMap<String, usize> {
    let mut counts = HashMap::new();
    for rel in rel_paths {
        *counts
            .entry(link_ref_short(rel).to_lowercase())
            .or_insert(0) += 1;
    }
    counts
}

/// 对一份 Markdown 计算转换。返回（新正文、改动处数、按行号的跳过原因）。
///
/// - 索引与正文不一致 → `RewriteFailed`（不猜）；
/// - 锚点、歧义/悬空、以及转成最短名后会出现同名候选的链接 → 原样保留并报告；
/// - 围栏/缩进/行内代码、frontmatter、HTML 注释由 `scan_links` 的保护范围天然不在 occurrences 中。
pub fn convert_links(
    content: &str,
    infos: &[LinkFormatInfo],
    target: LinkFormatTarget,
    counts: &HashMap<String, usize>,
) -> Result<(String, usize, Vec<String>), AppError> {
    let occ: Vec<_> = scan_links(content)
        .into_iter()
        .filter(|o| !matches!(o.form, LinkForm::MarkdownInline))
        .collect();
    if occ.len() != infos.len() {
        return Err(AppError::RewriteFailed(format!(
            "链接索引与正文不一致（{} 对 {}），已拒绝转换",
            occ.len(),
            infos.len()
        )));
    }
    let mut out = String::with_capacity(content.len());
    let mut cursor = 0usize;
    let mut hits = 0usize;
    let mut skipped = Vec::new();
    for (o, info) in occ.iter().zip(infos) {
        let current = o.target.trim();
        if current != info.target_ref {
            return Err(AppError::RewriteFailed(
                "链接索引与正文目标不一致，已拒绝转换".to_string(),
            ));
        }
        if o.anchor.is_some() {
            skipped.push(format!("第 {} 行：锚点链接不转换", info.line));
            continue;
        }
        if info.status != "resolved" {
            let kind = if info.status == "ambiguous" {
                "歧义"
            } else {
                "悬空"
            };
            skipped.push(format!("第 {} 行：{kind}链接不转换", info.line));
            continue;
        }
        let Some(dst) = info.dst_rel_path.as_deref() else {
            skipped.push(format!("第 {} 行：缺少解析目标，不转换", info.line));
            continue;
        };
        let new_ref = match target {
            LinkFormatTarget::Shortest => link_ref_short(dst),
            LinkFormatTarget::FullRelative => link_ref_full(dst),
        };
        if new_ref.is_empty() || new_ref == current {
            continue;
        }
        if target == LinkFormatTarget::Shortest
            && counts.get(&new_ref.to_lowercase()).copied().unwrap_or(0) > 1
        {
            skipped.push(format!(
                "第 {} 行：转为最短名会产生同名候选，不转换",
                info.line
            ));
            continue;
        }
        let open = if o.form == LinkForm::Embed {
            "![["
        } else {
            "[["
        };
        out.push_str(&content[cursor..o.start]);
        out.push_str(open);
        out.push_str(&new_ref);
        if let Some(alias) = &o.alias {
            out.push('|');
            out.push_str(alias);
        }
        out.push_str("]]");
        cursor = o.end;
        hits += 1;
    }
    out.push_str(&content[cursor..]);
    Ok((out, hits, skipped))
}

#[cfg(test)]
#[path = "link_format_tests.rs"]
mod link_format_tests;
