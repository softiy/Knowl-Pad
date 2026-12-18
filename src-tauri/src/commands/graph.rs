//! 图谱域命令的薄壳与装配（M6 批次 1；PRD §5.3.5 / §5.3.5.1，勘误 D-57）。
//! SQL 只在 `storage::graph_query`，纯组装在 `graph_build` / `graph_filters`；这里只做参数归一与调用。

use std::collections::{HashMap, HashSet, VecDeque};

use tauri::State;

use crate::commands::graph_build::GraphBuild;
use crate::commands::graph_filters::PreparedFilters;
use crate::commands::graph_view::{
    GraphData, GraphFullArgs, GraphFullResult, GraphLocalArgs, GraphTooLarge,
};
use crate::error_wrapper::KpError;
use crate::state::AppState;
use crate::storage::graph_query;
use kp_domain::error::AppError;

pub const DEFAULT_GRAPH_LIMIT: u32 = 3000;
pub const MAX_GRAPH_LIMIT: u32 = 100_000;
pub const DEFAULT_GRAPH_DEPTH: u32 = 2;
pub const MAX_GRAPH_DEPTH: u32 = 6;

fn normalized_limit(limit: Option<u32>) -> u32 {
    limit
        .unwrap_or(DEFAULT_GRAPH_LIMIT)
        .clamp(1, MAX_GRAPH_LIMIT)
}

fn normalized_depth(depth: Option<u32>) -> u32 {
    depth
        .unwrap_or(DEFAULT_GRAPH_DEPTH)
        .clamp(1, MAX_GRAPH_DEPTH)
}

fn n_hop(graph: &GraphBuild, center: i64, depth: u32) -> Vec<i64> {
    let mut adjacency: HashMap<i64, Vec<i64>> = HashMap::new();
    for link in &graph.resolved {
        let Some(dst) = link.dst_file_id else {
            continue;
        };
        adjacency.entry(link.src_file_id).or_default().push(dst);
        adjacency.entry(dst).or_default().push(link.src_file_id);
    }
    let mut seen: HashSet<i64> = HashSet::from([center]);
    let mut frontier: VecDeque<(i64, u32)> = VecDeque::from([(center, 0)]);
    while let Some((id, d)) = frontier.pop_front() {
        if d >= depth {
            continue;
        }
        for next in adjacency.get(&id).into_iter().flatten() {
            if seen.insert(*next) {
                frontier.push_back((*next, d + 1));
            }
        }
    }
    seen.into_iter().collect()
}

pub(crate) fn graph_full_impl(
    state: &AppState,
    args: GraphFullArgs,
) -> Result<GraphFullResult, KpError> {
    let pool = state.index_db().ok_or(KpError(AppError::VaultNotOpen))?;
    let snapshot = graph_query::snapshot(&pool).map_err(KpError)?;
    let filters = PreparedFilters::from(args.filters.unwrap_or_default());
    let graph = GraphBuild::new(&snapshot);
    let selected = graph.visible_ids(&filters);
    let limit = normalized_limit(args.limit);
    let ghost_count = if filters.show_dangling {
        let set: HashSet<i64> = selected.iter().copied().collect();
        graph.ghost_map(&set, filters.show_embeds).len()
    } else {
        0
    };
    let node_count = selected.len() + ghost_count;
    if node_count > limit as usize {
        return Ok(GraphFullResult::TooLarge(GraphTooLarge {
            too_large: true,
            node_count,
            threshold: limit,
        }));
    }
    Ok(GraphFullResult::Data(graph.assemble(&selected, &filters)))
}

pub(crate) fn graph_local_impl(
    state: &AppState,
    args: GraphLocalArgs,
) -> Result<GraphData, KpError> {
    let pool = state.index_db().ok_or(KpError(AppError::VaultNotOpen))?;
    let snapshot = graph_query::snapshot(&pool).map_err(KpError)?;
    let filters = PreparedFilters::from(args.filters.unwrap_or_default());
    let graph = GraphBuild::new(&snapshot);
    let center = graph
        .snapshot
        .notes
        .iter()
        .find(|n| n.rel_path == args.rel_path)
        .ok_or_else(|| KpError(AppError::FileNotFound("图谱中心笔记不存在".to_string())))?;
    let depth = normalized_depth(args.depth);
    let reachable = n_hop(&graph, center.id, depth);
    let selected: Vec<i64> = reachable
        .into_iter()
        .filter(|id| {
            if *id == center.id {
                return true; // 中心始终保留（PRD §5.3.5.1）
            }
            let Some(note) = graph.note(*id) else {
                return false;
            };
            let tags = graph
                .snapshot
                .tags
                .get(&note.id)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            filters.matches(note, tags, graph.orphan(note.id))
        })
        .collect();
    Ok(graph.assemble(&selected, &filters))
}

#[tauri::command]
pub async fn graph_full(
    state: State<'_, AppState>,
    args: GraphFullArgs,
) -> Result<GraphFullResult, KpError> {
    graph_full_impl(&state, args)
}

#[tauri::command]
pub async fn graph_local(
    state: State<'_, AppState>,
    args: GraphLocalArgs,
) -> Result<GraphData, KpError> {
    graph_local_impl(&state, args)
}
