//! 图谱过滤器的预处理与匹配（M6 批次 1；PRD §5.3.5.1）。
//! 只决定可见集合；度数 / 孤立仍由 GraphBuild 按全图口径计算。

use crate::commands::graph_view::{glob_match, GraphFilters};
use crate::storage::graph_query::GraphNoteRow;

/// 预处理的过滤器（小写化、去 `#`）。只决定可见集合；度数/孤立仍是全图口径。
pub(crate) struct PreparedFilters {
    pub(crate) folders: Vec<String>,
    pub(crate) tags: Vec<String>,
    pub(crate) glob: Option<String>,
    pub(crate) show_orphans: bool,
    pub(crate) show_dangling: bool,
    pub(crate) show_embeds: bool,
}

impl PreparedFilters {
    pub(crate) fn from(raw: GraphFilters) -> Self {
        let folders = raw
            .folders
            .into_iter()
            .map(|s| s.trim().replace('\\', "/").trim_matches('/').to_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        let tags = raw
            .tags
            .into_iter()
            .map(|s| s.trim().trim_start_matches('#').to_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        let glob = raw.path_glob.filter(|s| !s.trim().is_empty());
        Self {
            folders,
            tags,
            glob,
            show_orphans: raw.show_orphans,
            show_dangling: raw.show_dangling,
            show_embeds: raw.show_embeds,
        }
    }

    pub(crate) fn matches(&self, note: &GraphNoteRow, tags: &[String], orphan: bool) -> bool {
        if !self.show_orphans && orphan {
            return false;
        }
        let rel = note.rel_path.replace('\\', "/").to_lowercase();
        if !self.folders.is_empty()
            && !self.folders.iter().any(|f| {
                rel.strip_prefix(f.as_str())
                    .is_some_and(|rest| rest.starts_with('/'))
            })
        {
            return false;
        }
        if !self.tags.is_empty()
            && !self.tags.iter().any(|f| {
                let child_prefix = format!("{f}/");
                tags.iter().any(|t| t == f || t.starts_with(&child_prefix))
            })
        {
            return false;
        }
        if let Some(pattern) = self.glob.as_deref() {
            if !glob_match(pattern, &note.rel_path) {
                return false;
            }
        }
        true
    }
}
