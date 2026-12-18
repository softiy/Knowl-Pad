//! 图谱域 IPC 封装（PRD §5.3.5.1；M6 批次 0/1）。
//! 形状权威定义在 PRD；与 Rust `commands::graph_view` 一一对应。

import { call } from './client';

export interface GraphFilters {
  folders?: string[];
  tags?: string[];
  /** 整条 relPath 锚定；* 不跨 /，** 可跨，? 单字符；大小写不敏感。 */
  pathGlob?: string;
  /** 缺省 true（后端 Default）。 */
  showOrphans?: boolean;
  /** 缺省 false。 */
  showDangling?: boolean;
  /** 缺省 true。 */
  showEmbeds?: boolean;
}

export interface GraphNode {
  id: string;
  kind: 'note' | 'ghost';
  label: string;
  relPath?: string;
  degree: number;
  folder: string;
  tags: string[];
  orphan: boolean;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: 'link' | 'embed';
  status: 'resolved' | 'dangling';
}

export interface GraphData {
  tooLarge: false;
  nodeCount: number;
  edgeCount: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface GraphTooLarge {
  tooLarge: true;
  nodeCount: number;
  threshold: number;
}

export type GraphFullResult = GraphData | GraphTooLarge;

export function isGraphTooLarge(result: GraphFullResult): result is GraphTooLarge {
  return result.tooLarge;
}

/** 全局图谱（含降级返回）；limit 缺省 3000（后端夹取 1..=100000）。 */
export const graphFull = (filters?: GraphFilters, limit?: number): Promise<GraphFullResult> =>
  call<GraphFullResult>('graph_full', { args: { filters, limit } });

/** 局部图谱：中心 relPath 必填；depth 缺省 2（后端夹取 1..=6）。 */
export const graphLocal = (relPath: string, depth?: number, filters?: GraphFilters): Promise<GraphData> =>
  call<GraphData>('graph_local', { args: { relPath, depth, filters } });
