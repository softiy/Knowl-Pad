/** 设置搜索（FR-SET-05）：按标签 / 键名 / 分类过滤，大小写不敏感，空查询恢复全部。 */
import type { SettingItem } from './catalog';

export interface SettingCategoryGroup {
  name: string;
  items: readonly SettingItem[];
}

export function normalizeSettingQuery(query: string): string {
  return query.trim().toLowerCase();
}

export function matchesSettingQuery(item: SettingItem, query: string): boolean {
  const q = normalizeSettingQuery(query);
  if (q.length === 0) return true;
  return [item.label, item.id, item.category].some((field) => field.toLowerCase().includes(q));
}

/** 按分类分组过滤；空分类也返回（面板只渲染有命中的分类，保证无结果提示可判定）。 */
export function filterSettingCategories(
  categories: readonly string[],
  items: readonly SettingItem[],
  query: string,
): SettingCategoryGroup[] {
  return categories.map((name) => ({
    name,
    items: items.filter((item) => item.category === name && matchesSettingQuery(item, query)),
  }));
}
