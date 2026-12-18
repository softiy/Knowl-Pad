//! 图谱的纯内存确定性组装（M6 批次 1）：全图度数 / orphan、ghost 去重、过滤后的节点与边、N 跳。
//!
//! 由 `commands::graph` 的薄命令体调用；SQL 在 `storage::graph_query`。不负责前端渲染。

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::commands::graph_filters::PreparedFilters;
use crate::commands::graph_view::{GraphData, GraphEdge, GraphNode};
use crate::storage::graph_query::{self, GraphNoteRow, GraphSnapshot};

pub(crate) struct GraphBuild<'a> {
    pub(crate) snapshot: &'a GraphSnapshot,
    degree: HashMap<i64, u32>,
    linked_non_self: HashSet<i64>,
    pub(crate) resolved: Vec<&'a graph_query::GraphLinkRow>,
    dangling: Vec<&'a graph_query::GraphLinkRow>,
}

impl<'a> GraphBuild<'a> {
    pub(crate) fn new(snapshot: &'a GraphSnapshot) -> Self {
        let note_ids: HashSet<i64> = snapshot.notes.iter().map(|n| n.id).collect();
        let mut degree: HashMap<i64, u32> = HashMap::new();
        let mut linked_non_self: HashSet<i64> = HashSet::new();
        let mut resolved: Vec<&graph_query::GraphLinkRow> = Vec::new();
        let mut dangling: Vec<&graph_query::GraphLinkRow> = Vec::new();
        for link in &snapshot.links {
            if link.status == "dangling" {
                dangling.push(link);
                continue;
            }
            if link.status != "resolved" {
                continue;
            }
            let Some(dst) = link.dst_file_id else {
                continue;
            };
            if !note_ids.contains(&link.src_file_id) || !note_ids.contains(&dst) {
                continue;
            }
            resolved.push(link);
            if link.src_file_id == dst {
                *degree.entry(dst).or_default() += 1;
            } else {
                *degree.entry(link.src_file_id).or_default() += 1;
                *degree.entry(dst).or_default() += 1;
                linked_non_self.insert(link.src_file_id);
                linked_non_self.insert(dst);
            }
        }
        Self {
            snapshot,
            degree,
            linked_non_self,
            resolved,
            dangling,
        }
    }

    pub(crate) fn note(&self, id: i64) -> Option<&'a GraphNoteRow> {
        self.snapshot.notes.iter().find(|n| n.id == id)
    }

    pub(crate) fn orphan(&self, id: i64) -> bool {
        !self.linked_non_self.contains(&id)
    }

    pub(crate) fn visible_ids(&self, filters: &PreparedFilters) -> Vec<i64> {
        self.snapshot
            .notes
            .iter()
            .filter(|n| {
                let tags = self
                    .snapshot
                    .tags
                    .get(&n.id)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                filters.matches(n, tags, self.orphan(n.id))
            })
            .map(|n| n.id)
            .collect()
    }

    fn note_id(&self, id: i64) -> String {
        format!("note:{id}")
    }

    /// ghost 用 targetRef 的小写、正斜杠规范化键去重；返回同一去重表供计数与构建共用。
    pub(crate) fn ghost_map(
        &self,
        selected: &HashSet<i64>,
        show_embeds: bool,
    ) -> BTreeMap<String, (String, u32)> {
        let mut ghosts: BTreeMap<String, (String, u32)> = BTreeMap::new();
        for link in &self.dangling {
            if !selected.contains(&link.src_file_id) {
                continue;
            }
            if !show_embeds && link.link_kind == "embed" {
                continue;
            }
            let key = link.target_ref.trim().to_lowercase().replace('\\', "/");
            let entry = ghosts
                .entry(key)
                .or_insert_with(|| (link.target_ref.trim().to_string(), 0));
            entry.1 = entry.1.saturating_add(1);
        }
        ghosts
    }

    pub(crate) fn assemble(&self, selected_ids: &[i64], filters: &PreparedFilters) -> GraphData {
        let selected: HashSet<i64> = selected_ids.iter().copied().collect();
        let ghosts = if filters.show_dangling {
            self.ghost_map(&selected, filters.show_embeds)
        } else {
            BTreeMap::new()
        };
        let mut nodes: Vec<GraphNode> = Vec::new();
        for note in &self.snapshot.notes {
            if !selected.contains(&note.id) {
                continue;
            }
            let rel = note.rel_path.replace('\\', "/");
            let folder = rel
                .rsplit_once('/')
                .map(|(dir, _)| dir.to_string())
                .unwrap_or_default();
            nodes.push(GraphNode {
                id: self.note_id(note.id),
                kind: "note".to_string(),
                label: note.name.clone(),
                rel_path: Some(note.rel_path.clone()),
                degree: *self.degree.get(&note.id).unwrap_or(&0),
                folder,
                tags: self
                    .snapshot
                    .tags
                    .get(&note.id)
                    .cloned()
                    .unwrap_or_default(),
                orphan: self.orphan(note.id),
            });
        }
        for (key, (label, degree)) in &ghosts {
            nodes.push(GraphNode {
                id: format!("ghost:{key}"),
                kind: "ghost".to_string(),
                label: label.clone(),
                rel_path: None,
                degree: *degree,
                folder: String::new(),
                tags: Vec::new(),
                orphan: false,
            });
        }
        nodes.sort_by(|a, b| a.id.cmp(&b.id));

        let mut edges: Vec<GraphEdge> = Vec::new();
        for link in &self.resolved {
            let Some(dst) = link.dst_file_id else {
                continue;
            };
            if !selected.contains(&link.src_file_id) || !selected.contains(&dst) {
                continue;
            }
            if !filters.show_embeds && link.link_kind == "embed" {
                continue;
            }
            edges.push(GraphEdge {
                id: format!("link:{}", link.id),
                source: self.note_id(link.src_file_id),
                target: self.note_id(dst),
                kind: link.link_kind.clone(),
                status: "resolved".to_string(),
            });
        }
        if filters.show_dangling {
            for link in &self.dangling {
                if !selected.contains(&link.src_file_id) {
                    continue;
                }
                if !filters.show_embeds && link.link_kind == "embed" {
                    continue;
                }
                let key = link.target_ref.trim().to_lowercase().replace('\\', "/");
                edges.push(GraphEdge {
                    id: format!("link:{}", link.id),
                    source: self.note_id(link.src_file_id),
                    target: format!("ghost:{key}"),
                    kind: link.link_kind.clone(),
                    status: "dangling".to_string(),
                });
            }
        }
        edges.sort_by(|a, b| a.id.cmp(&b.id));
        let edge_count = edges.len();
        let node_count = nodes.len();
        GraphData {
            too_large: false,
            node_count,
            edge_count,
            nodes,
            edges,
        }
    }
}
