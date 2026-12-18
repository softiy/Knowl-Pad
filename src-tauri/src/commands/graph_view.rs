//! 图谱域的 IPC 形状与纯过滤工具（PRD §5.3.5.1；M6 批次 0/1）。
//!
//! 形状权威定义在 PRD；此处字段逐条对齐（IPC camelCase）。`GraphFullResult` 为 untagged 联合：
//! 前端用 `tooLarge` 判别是 `GraphData` 还是 `GraphTooLarge`。

use serde::{Deserialize, Serialize};

/// 图谱过滤器（缺省：无筛选 / 显示孤立 / 隐藏幽灵 / 显示 embed）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GraphFilters {
    /// 相对目录前缀（路径段边界匹配）；空 = 不限。
    pub folders: Vec<String>,
    /// 规范化标签键（小写、不含 #）；任一命中即可。
    pub tags: Vec<String>,
    /// 锚定整个 relPath 的通配符：`*` 不跨 `/`，`**` 可跨 `/`，`?` 单字符；大小写不敏感。
    pub path_glob: Option<String>,
    pub show_orphans: bool,
    pub show_dangling: bool,
    pub show_embeds: bool,
}

impl Default for GraphFilters {
    fn default() -> Self {
        Self {
            folders: Vec::new(),
            tags: Vec::new(),
            path_glob: None,
            show_orphans: true,
            show_dangling: false,
            show_embeds: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphNode {
    pub id: String,
    pub kind: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rel_path: Option<String>,
    pub degree: u32,
    pub folder: String,
    pub tags: Vec<String>,
    pub orphan: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphEdge {
    pub id: String,
    pub source: String,
    pub target: String,
    pub kind: String,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphData {
    pub too_large: bool,
    pub node_count: usize,
    pub edge_count: usize,
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphTooLarge {
    pub too_large: bool,
    pub node_count: usize,
    pub threshold: u32,
}

/// `graph_full` 的返回：`GraphData | GraphTooLarge`（PRD §5.3.5.1）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum GraphFullResult {
    Data(GraphData),
    TooLarge(GraphTooLarge),
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct GraphFullArgs {
    pub filters: Option<GraphFilters>,
    pub limit: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphLocalArgs {
    pub rel_path: String,
    pub depth: Option<u32>,
    #[serde(default)]
    pub filters: Option<GraphFilters>,
}

/// 路径通配符匹配：整串锚定、大小写不敏感；`*` 不跨 `/`、`**` 可跨、`?` 任意单字符。
///
/// 用两行 DP 实现（O(模式长度 × 路径长度)），不引入新依赖。
pub fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.to_lowercase().chars().collect();
    let t: Vec<char> = text.to_lowercase().chars().collect();
    let (m, n) = (p.len(), t.len());
    let mut prev = vec![false; n + 1];
    prev[0] = true;
    let mut i = 0;
    while i < m {
        let any_slash = p.get(i + 1) == Some(&'*');
        let mut cur = vec![false; n + 1];
        if p[i] == '*' {
            // 单个 * 不跨 /；相邻两个 * 合并成一个跨段 **。
            if any_slash {
                i += 1;
                cur[0] = prev[0];
                for j in 1..=n {
                    cur[j] = prev[j] || cur[j - 1];
                }
            } else {
                cur[0] = prev[0];
                for j in 1..=n {
                    cur[j] = prev[j] || (cur[j - 1] && t[j - 1] != '/');
                }
            }
        } else {
            for j in 1..=n {
                let same = p[i] == '?' || p[i] == t[j - 1];
                cur[j] = same && prev[j - 1];
            }
        }
        prev = cur;
        i += 1;
    }
    prev[n]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glob_star_does_not_cross_slash_while_double_star_does() {
        assert!(glob_match("notes/*.md", "notes/a.md"));
        assert!(!glob_match("notes/*.md", "notes/sub/a.md"));
        assert!(glob_match("notes/**.md", "notes/sub/a.md"));
        assert!(glob_match("**/a.md", "notes/sub/a.md"));
        assert!(glob_match("notes/?.md", "notes/a.md"));
        assert!(!glob_match("notes/?.md", "notes/ab.md"));
    }

    #[test]
    fn glob_is_case_insensitive_and_anchored() {
        assert!(glob_match("Notes/*.MD", "notes/a.md"));
        assert!(!glob_match("*.md", "notes/a.md"));
        assert!(glob_match("**", "任意/路径/a.md"));
    }

    #[test]
    fn graph_filters_defaults_are_pinned() {
        let f = GraphFilters::default();
        assert!(f.show_orphans);
        assert!(!f.show_dangling);
        assert!(f.show_embeds);
        assert!(f.folders.is_empty() && f.tags.is_empty() && f.path_glob.is_none());
        let parsed: GraphFilters = serde_json::from_str("{}").expect("缺省反序列化");
        assert!(parsed.show_orphans, "缺省必须显示孤立节点");
        assert!(parsed.show_embeds, "缺省必须显示 embed 边");
    }
}
