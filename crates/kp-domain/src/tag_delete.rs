//! FR-TAG-11 的纯 planner：从正文与 frontmatter 中删除 `tag_norm` 及其层级子孙。
//! 复用 `tag_rewrite` 的命中口径（大小写按 norm；`name` 前缀仅按 `/` 段）。

use crate::md_parse;
use crate::tag_rewrite::TagRewriteOutcome;

fn matches_target(norm: &str, target: &str) -> bool {
    norm == target
        || norm
            .strip_prefix(target)
            .is_some_and(|rest| rest.starts_with('/'))
}

fn is_tag_char(c: char) -> bool {
    !c.is_whitespace() && (c.is_alphanumeric() || c == '_' || c == '-' || c == '/')
}

fn token_matches(text: &str, target: &str) -> bool {
    let core = text.trim();
    if core.is_empty() {
        return false;
    }
    let quoted = core.len() >= 2
        && ((core.starts_with('"') && core.ends_with('"'))
            || (core.starts_with('\'') && core.ends_with('\'')));
    let bare = if quoted {
        &core[1..core.len() - 1]
    } else {
        core
    };
    let name = bare.trim().trim_start_matches('#').to_lowercase();
    matches_target(&name, target)
}

fn byte_range_to_lines(content: &str, start: usize, end: usize) -> (usize, usize) {
    let line_of = |offset: usize| content[..offset.min(content.len())].matches('\n').count();
    // `range.end` 含闭合行换行；inclusive 的 last 应是闭合行号，不能扫到正文第一行。
    (line_of(start), line_of(end.saturating_sub(1)))
}

/// 删除 tags 字段中的匹配项：支持 `[a, b]`、单值与块状 `- a` 三种写法（同 rename）。
fn delete_frontmatter_lines(
    lines: &mut [String],
    first: usize,
    last: usize,
    target: &str,
) -> usize {
    let mut hits = 0;
    let mut in_block_list = false;
    let mut index = first;
    while index < lines.len() && index <= last {
        let line = lines[index].clone();
        let trimmed = line.trim_start().to_string();
        if in_block_list {
            if let Some(rest) = trimmed.strip_prefix('-') {
                if token_matches(rest, target) {
                    hits += 1;
                    lines[index].clear();
                }
                index += 1;
                continue;
            }
            in_block_list = false;
        }
        if let Some(rest) = trimmed.strip_prefix("tags:") {
            let head_ws = &rest[..rest.len() - rest.trim_start().len()];
            let value = rest.trim();
            if value.is_empty() {
                in_block_list = true;
            } else {
                let bracketed = value.starts_with('[') && value.ends_with(']') && value.len() >= 2;
                let inner = if bracketed {
                    &value[1..value.len() - 1]
                } else {
                    value
                };
                let kept: Vec<&str> = inner
                    .split(',')
                    .filter(|p| !token_matches(p, target))
                    .collect();
                let removed = inner.split(',').count() - kept.len();
                if removed > 0 {
                    hits += removed;
                    let indent = &line[..line.len() - line.trim_start().len()];
                    let tail = if bracketed {
                        format!("tags:{head_ws}[{}]", kept.join(","))
                    } else {
                        format!("tags:{head_ws}[]")
                    };
                    lines[index] = format!("{indent}{tail}");
                }
            }
        }
        index += 1;
    }
    hits
}

/// 返回与 `rewrite_tags` 相同形状的 outcome；无命中时与输入逐字节相同（planner 不入计划）。
pub fn delete_tags(content: &str, from_norm: &str) -> TagRewriteOutcome {
    let unchanged = TagRewriteOutcome {
        new_content: content.to_string(),
        hits: 0,
    };
    if from_norm.is_empty() {
        return unchanged;
    }
    let mut lines: Vec<String> = content.split('\n').map(str::to_string).collect();
    let mut hits = 0usize;
    if let Some(range) = md_parse::frontmatter::scan(content).range {
        let (first, last) = byte_range_to_lines(content, range.start, range.end);
        hits += delete_frontmatter_lines(&mut lines, first, last, from_norm);
    }
    let parsed = md_parse::parse(content.as_bytes());
    let mut edits: Vec<(usize, usize, usize)> = Vec::new();
    for tag in &parsed.tags {
        if tag.line < 1 || !tag.is_leaf || !matches_target(&tag.norm, from_norm) {
            continue;
        }
        let line_idx = (tag.line - 1) as usize;
        if line_idx >= lines.len() {
            continue;
        }
        let chars: Vec<char> = lines[line_idx].chars().collect();
        let hash = (tag.col as usize).saturating_sub(1);
        if chars.get(hash) != Some(&'#') {
            continue;
        }
        let mut end = hash + 1;
        while end < chars.len() && is_tag_char(chars[end]) {
            end += 1;
        }
        edits.push((line_idx, hash, end));
    }
    edits.sort_unstable();
    edits.dedup();
    edits.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)));
    hits += edits.len();
    for (line_idx, start, end) in edits {
        let chars: Vec<char> = lines[line_idx].chars().collect();
        let mut next: String = chars[..start].iter().collect();
        next.extend(chars[end..].iter());
        lines[line_idx] = next;
    }
    let new_content = lines.join("\n");
    if new_content == content {
        return unchanged;
    }
    TagRewriteOutcome { new_content, hits }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_body_tags_and_hierarchical_descendants_but_not_similar_names() {
        let src = "甲 #old/name 乙 #old 丙 #oldname 丁 #oldname/子\n";
        let out = delete_tags(src, "old");
        assert_eq!(out.new_content, "甲  乙  丙 #oldname 丁 #oldname/子\n");
        assert_eq!(out.hits, 2);
    }

    #[test]
    fn skips_code_and_atx_headings_but_handles_case_insensitive_norm() {
        let src = "# 标题 #Old\n正文 #OLD 和 `#old`\n```\n#old\n```\n";
        let out = delete_tags(src, "old");
        assert_eq!(
            out.new_content,
            "# 标题 \n正文  和 `#old`\n```\n#old\n```\n"
        );
        assert_eq!(out.hits, 2);
    }

    #[test]
    fn deletes_frontmatter_flow_block_and_scalar_shapes() {
        let flow = delete_tags("---\ntags: [old, 其他, old/子]\n---\n正文\n", "old");
        assert_eq!(flow.new_content, "---\ntags: [ 其他]\n---\n正文\n");
        assert_eq!(flow.hits, 2);
        let reparsed = md_parse::frontmatter::scan(&flow.new_content)
            .data
            .expect("frontmatter 仍应可解析");
        assert_eq!(reparsed.tags, vec!["其他"]);
        let block = delete_tags("---\ntags:\n  - old\n  - 其他\n---\n- old\n", "old");
        assert_eq!(block.new_content, "---\ntags:\n\n  - 其他\n---\n- old\n");
        let scalar = delete_tags("---\ntags: old\n---\n", "old");
        assert_eq!(scalar.new_content, "---\ntags: []\n---\n");
    }

    #[test]
    fn no_hit_is_byte_identical() {
        let src = "#无关\n";
        let out = delete_tags(src, "old");
        assert_eq!(out.new_content, src);
        assert_eq!(out.hits, 0);
    }
}
