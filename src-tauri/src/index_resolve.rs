//! 链接裁决与标签计数重算（勘误 D-20：裁决属 **M3 索引阶段**，不是 M4）；另含收尾的标签叶子标记重算
//! （[`recount_tag_is_leaf`]，DEBT-59 / B2）。
//!
//! 候选来源（技术方案 §5.3.4 的三步）：`stem` → `rel_path`（含/不含 `.md`）→ `file_alias.alias`，
//! 均**大小写不敏感**。
//!
//! 判定：候选恰好 1 个 → `resolved` 并写入 `dst_file_id`；0 个 → `dangling`；
//! ≥2 个时按 **MD-WL-04** 消歧：**同目录优先 → 最短路径优先**；仍不唯一 → `ambiguous`（不猜）。
//!
//! **性能（DEBT-04 实测逼出来的实现）**：候选表**一次性建好**（O(N)），随后每条链接 O(1) 查表。
//! 早期实现是「每条链接一条 SQL」，在 10 万文件 / 1 万链接下实测 **750 秒**（`lower(stem) = lower(?1)`
//! 用不上 `idx_file_stem_lower` 表达式索引 → 每条链接全表扫 10 万行 ≈ 10 亿次比较）。
//! 改为查表后同一规模降到亚秒级。

use std::borrow::Cow;
use std::collections::HashMap;

use rusqlite::types::Value;
use rusqlite::{params_from_iter, Connection};

use kp_domain::error::AppError;

/// 裁决结果统计。
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ResolveOutcome {
    pub resolved: usize,
    pub dangling: usize,
    pub ambiguous: usize,
}

/// 候选：(文件 id, 相对路径)。**路径是 MD-WL-04 消歧所必需的**。
type Candidate = (i64, String);

/// 小写键 → 候选列表。
type CandidateMap = HashMap<String, Vec<Candidate>>;

fn push(map: &mut CandidateMap, key: String, id: i64, rel_path: &str) {
    let entry = map.entry(key).or_default();
    if !entry.iter().any(|(existing, _)| *existing == id) {
        entry.push((id, rel_path.to_string()));
    }
}

/// 一次性建立候选表：stem / rel_path / rel_path 去 .md / 别名（全部小写）。
fn build_candidates(conn: &Connection) -> Result<(CandidateMap, CandidateMap), AppError> {
    let mut by_name: CandidateMap = HashMap::new();
    let mut by_alias: CandidateMap = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT id, stem, rel_path FROM file WHERE deleted = 0")
            .map_err(|e| AppError::db_with("读取文件表", &e))?;
        let mut rows = stmt
            .query([])
            .map_err(|e| AppError::db_with("读取文件表", &e))?;
        while let Some(row) = rows
            .next()
            .map_err(|e| AppError::db_with("读取文件表", &e))?
        {
            let id: i64 = row
                .get(0)
                .map_err(|e| AppError::db_with("读取文件表", &e))?;
            let stem: String = row
                .get(1)
                .map_err(|e| AppError::db_with("读取文件表", &e))?;
            let rel_path: String = row
                .get(2)
                .map_err(|e| AppError::db_with("读取文件表", &e))?;
            push(&mut by_name, stem.to_lowercase(), id, &rel_path);
            let rel_lower = rel_path.to_lowercase();
            push(&mut by_name, rel_lower.clone(), id, &rel_path);
            if let Some(stripped) = rel_lower.strip_suffix(".md") {
                push(&mut by_name, stripped.to_string(), id, &rel_path);
            }
        }
    }
    {
        let mut stmt = conn
            .prepare(
                "SELECT fa.file_id, fa.alias, f.rel_path FROM file_alias fa \
                 JOIN file f ON f.id = fa.file_id WHERE f.deleted = 0",
            )
            .map_err(|e| AppError::db_with("读取别名表", &e))?;
        let mut rows = stmt
            .query([])
            .map_err(|e| AppError::db_with("读取别名表", &e))?;
        while let Some(row) = rows
            .next()
            .map_err(|e| AppError::db_with("读取别名表", &e))?
        {
            let id: i64 = row
                .get(0)
                .map_err(|e| AppError::db_with("读取别名表", &e))?;
            let alias: String = row
                .get(1)
                .map_err(|e| AppError::db_with("读取别名表", &e))?;
            let rel_path: String = row
                .get(2)
                .map_err(|e| AppError::db_with("读取别名表", &e))?;
            push(&mut by_alias, alias.to_lowercase(), id, &rel_path);
        }
    }
    Ok((by_name, by_alias))
}

/// 对全部链接行重新裁决（**幂等**：可重复调用）。
pub fn resolve_links(conn: &Connection) -> Result<ResolveOutcome, AppError> {
    let (by_name, by_alias) = build_candidates(conn)?;
    let mut stmt = conn
        .prepare(
            "SELECT l.id, l.target_ref, f.rel_path FROM link l \
             JOIN file f ON f.id = l.src_file_id",
        )
        .map_err(|e| AppError::db_with("读取待裁决链接", &e))?;
    let rows: Vec<(i64, String, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .map_err(|e| AppError::db_with("读取待裁决链接", &e))?
        .filter_map(Result::ok)
        .collect();
    drop(stmt);
    write_resolved_rows(conn, &by_name, &by_alias, &rows)
}

/// 一批写回的行数：CASE/IN 语句每组 3 个参数/行 × 300 = 900 ≤ 999。
const RESOLVE_BATCH_ROWS: usize = 300;

/// 把一批 `(link_id, status, dst, ambiguous_candidates)` 写回 `link`（按主键 IN 列表批量 UPDATE，避免逐条 SQL 往返）。
///
/// 为什么不用 `UPDATE link ... FROM _kp_resolve`：SQLite 对该写法的执行计划是 **SCAN link** 再查临时表，
/// 每批扫一次全表 → 大库（~120 万 link）上会退化成 O(N²)（实测挂起 7 分钟仍未完成）。
/// 这里改成 `WHERE id IN (...)` + `CASE id WHEN ? THEN ?`：计划是对 link 的主键点查，每批只碰本批行。
type ResolveUpdate = (i64, &'static str, Option<i64>, Vec<i64>);

fn apply_resolve_batch(conn: &Connection, updates: &[ResolveUpdate]) -> Result<(), AppError> {
    if updates.is_empty() {
        return Ok(());
    }
    // ① resolved：每行 dst 不同，用 CASE 一次写回本批，并清掉旧候选。
    let resolved: Vec<(i64, i64)> = updates
        .iter()
        .filter_map(|(id, status, dst, _)| (*status == "resolved").then_some((*id, (*dst)?)))
        .collect();
    if !resolved.is_empty() {
        let mut sql = String::from("UPDATE link SET status = 'resolved', dst_file_id = CASE id");
        for _ in 0..resolved.len() {
            sql.push_str(" WHEN ? THEN ?");
        }
        sql.push_str(" END, ambiguous_candidates = '[]' WHERE id IN (");
        for i in 0..resolved.len() {
            if i > 0 {
                sql.push(',');
            }
            sql.push('?');
        }
        sql.push(')');
        let mut values: Vec<Value> = Vec::with_capacity(resolved.len() * 3);
        for (id, dst) in &resolved {
            values.push(Value::Integer(*id));
            values.push(Value::Integer(*dst));
        }
        for (id, _) in &resolved {
            values.push(Value::Integer(*id));
        }
        conn.execute(&sql, params_from_iter(values))
            .map_err(|e| AppError::db_with("批量写回 resolved 链接", &e))?;
    }
    // ② dangling：dst 为空、候选清空。
    let dangling: Vec<i64> = updates
        .iter()
        .filter_map(|(id, status, _, _)| (*status == "dangling").then_some(*id))
        .collect();
    if !dangling.is_empty() {
        let mut sql = String::from("UPDATE link SET status = 'dangling', dst_file_id = NULL, ambiguous_candidates = '[]' WHERE id IN (");
        for i in 0..dangling.len() {
            if i > 0 {
                sql.push(',');
            }
            sql.push('?');
        }
        sql.push(')');
        conn.execute(&sql, params_from_iter(dangling))
            .map_err(|e| AppError::db_with("批量写回 dangling 链接", &e))?;
    }
    // ③ ambiguous（数量少，逐条把候选 id 数组写库，DEBT-26）。
    for (id, _, _, candidates) in updates.iter().filter(|(_, s, _, _)| *s == "ambiguous") {
        let encoded = serde_json::to_string(candidates)
            .map_err(|e| AppError::db_with("序列化歧义候选", &e))?;
        conn.execute("UPDATE link SET status = 'ambiguous', dst_file_id = NULL, ambiguous_candidates = ?1 WHERE id = ?2",
            rusqlite::params![encoded, id]).map_err(|e| AppError::db_with("写回 ambiguous 候选", &e))?;
    }
    Ok(())
}

/// 逐条 `judge` 后按批写回，并累计裁决结果（全量 `resolve_links` 与增量 `resolve_links_matching` 共用）。
fn write_resolved_rows(
    conn: &Connection,
    by_name: &CandidateMap,
    by_alias: &CandidateMap,
    rows: &[(i64, String, String)],
) -> Result<ResolveOutcome, AppError> {
    let mut out = ResolveOutcome::default();
    for chunk in rows.chunks(RESOLVE_BATCH_ROWS) {
        let mut updates: Vec<ResolveUpdate> = Vec::with_capacity(chunk.len());
        for (link_id, target, src_rel_path) in chunk {
            let (status, dst, candidates) = judge(by_name, by_alias, target, src_rel_path);
            match status {
                "resolved" => out.resolved += 1,
                "ambiguous" => out.ambiguous += 1,
                _ => out.dangling += 1,
            }
            updates.push((*link_id, status, dst, candidates));
        }
        apply_resolve_batch(conn, &updates)?;
    }
    Ok(out)
}

/// 重算标签 `ref_count`（= 引用该标签的文件-标签行数）。
pub fn recount_tags(conn: &Connection) -> Result<usize, AppError> {
    let n = conn
        .execute(
            "UPDATE tag SET ref_count = (SELECT count(*) FROM file_tag WHERE file_tag.tag_id = tag.id)",
            [],
        )
        .map_err(|e| AppError::db_with("重算标签引用计数", &e))?;
    Ok(n)
}

/// **收尾重算 `tag.is_leaf`**：只看 `tag` 表自身层级 —— 存在严格后代（`norm` 以「本 norm 加 `/`」开头）
/// 则为 0（分支），否则为 1（叶子）。
///
/// **为什么需要（DEBT-59 / B2）**：写路径的 `is_leaf` 按 AND / `MIN` **只降不升**（任一出现或子孙表明它是
/// 祖先就必须保持 0，保 AC-TAG-01），因此「子标签被删除/改写后父标签恢复为叶子」不能靠写入翻转，只能在
/// **孤儿标签清理之后**按剩余层级重算。两个调用点都在收尾：全量 `index_bulk::finalize_full_index`
/// （孤儿清理之后）与增量 `index_watch::apply_changes`（孤儿清理之后、事务提交前）。
///
/// **为什么用 `substr` / `length` 而不是 `LIKE`**：标签字符集允许 `_`，而 `_` 是 LIKE 的单字符通配符
/// （`a_b/` 会误配 `axb/`），`%` 也需转义。这里比较 `substr(d.norm, 1, length(tag.norm) + 1) = tag.norm || '/'`；
/// SQLite 的 `length` / `substr` 对 TEXT 按字符计数，是精确前缀比较。外层的
/// `d.norm > tag.norm || '/' AND d.norm < tag.norm || '0'` 只是让 UNIQUE(norm) 索引参与范围定位
/// （`'/'` = 0x2F 与 `'0'` = 0x30 之间没有别的字符）；正确性仍由 `substr` 等式保证。
pub fn recount_tag_is_leaf(conn: &Connection) -> Result<usize, AppError> {
    let n = conn
        .execute(
            "UPDATE tag SET is_leaf = CASE WHEN EXISTS ( \
                 SELECT 1 FROM tag d \
                  WHERE d.norm > tag.norm || '/' AND d.norm < tag.norm || '0' \
                    AND substr(d.norm, 1, length(tag.norm) + 1) = tag.norm || '/') \
             THEN 0 ELSE 1 END",
            [],
        )
        .map_err(|e| AppError::db_with("重算标签叶子标记", &e))?;
    Ok(n)
}

/// **增量裁决**：只重算受影响的链接，而不是全表。
///
/// 受影响 = ① 这些文件自己的出链（`src_file_id ∈ changed`）；
/// ② 目标键命中这些文件的**其他**链接（`target_ref` 等于其 stem/rel_path/别名 —— 含"该文件刚被删除/改名"的情形，
/// 因此目标键必须由调用方**在写库之前**采集）。
///
/// 候选表仍然是 O(N) 建一次（10 万文件实测约百毫秒级），真正贵的是逐条 UPDATE，故这里靠收敛链接数取胜。
pub fn resolve_links_matching(
    conn: &Connection,
    changed_file_ids: &[i64],
    target_keys: &[String],
) -> Result<ResolveOutcome, AppError> {
    if changed_file_ids.is_empty() && target_keys.is_empty() {
        return Ok(ResolveOutcome::default());
    }
    conn.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS _kp_changed(id INTEGER PRIMARY KEY); \
         DELETE FROM _kp_changed; \
         CREATE TEMP TABLE IF NOT EXISTS _kp_targets(key TEXT PRIMARY KEY); \
         DELETE FROM _kp_targets;",
    )
    .map_err(|e| AppError::db_with("建临时变更表", &e))?;
    for id in changed_file_ids {
        conn.execute(
            "INSERT OR IGNORE INTO _kp_changed(id) VALUES (?1)",
            rusqlite::params![id],
        )
        .map_err(|e| AppError::db_with("写入变更文件", &e))?;
    }
    for key in target_keys {
        conn.execute(
            "INSERT OR IGNORE INTO _kp_targets(key) VALUES (?1)",
            rusqlite::params![key.to_lowercase()],
        )
        .map_err(|e| AppError::db_with("写入变更目标键", &e))?;
    }
    let (by_name, by_alias) = build_candidates(conn)?;
    let mut stmt = conn
        .prepare(
            "SELECT l.id, l.target_ref, f.rel_path FROM link l \
             JOIN file f ON f.id = l.src_file_id \
              WHERE l.src_file_id IN (SELECT id FROM _kp_changed) \
                 OR lower(l.target_ref) IN (SELECT key FROM _kp_targets)",
        )
        .map_err(|e| AppError::db_with("读取受影响链接", &e))?;
    let rows: Vec<(i64, String, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .map_err(|e| AppError::db_with("读取受影响链接", &e))?
        .filter_map(Result::ok)
        .collect();
    drop(stmt);
    write_resolved_rows(conn, &by_name, &by_alias, &rows)
}

/// 取相对路径的目录部分（无 `/` 表示 Vault 根）。
fn dir_of(rel_path: &str) -> &str {
    rel_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("")
}

/// **MD-WL-04 消歧**：① 与源文件**同目录**的候选唯一 → 选它；
/// ② 否则（或同目录有多个）在候选集里取**路径最短**者（按路径段数）；
/// ③ 仍不唯一 → `None`（保持 `ambiguous`，不猜）。
fn disambiguate(candidates: &[(i64, &str)], src_rel_path: &str) -> Option<i64> {
    let src_dir = dir_of(src_rel_path);
    let same_dir: Vec<(i64, &str)> = candidates
        .iter()
        .copied()
        .filter(|(_, path)| dir_of(path) == src_dir)
        .collect();
    if same_dir.len() == 1 {
        return Some(same_dir[0].0);
    }
    let pool: &[(i64, &str)] = if same_dir.is_empty() {
        candidates
    } else {
        &same_dir
    };
    // "最短路径"取**层数**（路径段数），不拿字符长度当决胜 —— 那会在等深的候选之间
    // 凭一两个字符的偶然差异替用户做选择，违背"宁可 ambiguous 也不猜"。
    let depth = |p: &str| p.matches('/').count();
    let best = pool.iter().map(|(_, p)| depth(p)).min()?;
    let mut winners = pool.iter().filter(|(_, p)| depth(p) == best);
    let first = winners.next()?;
    if winners.next().is_some() {
        return None; // 等深并列 → 不猜
    }
    Some(first.0)
}

/// 裁决单条：1 个候选 → resolved；0 → dangling；
/// ≥2 → 先按 MD-WL-04 消歧（同目录 → 最短路径），仍不唯一才 ambiguous（不猜）。
fn judge(
    by_name: &CandidateMap,
    by_alias: &CandidateMap,
    target: &str,
    src_rel_path: &str,
) -> (&'static str, Option<i64>, Vec<i64>) {
    // 常见情形（小写目标）不分配：只有出现大写字母时才做 Unicode 小写化。
    let trimmed = target.trim();
    let key: Cow<'_, str> = if trimmed.chars().any(|c| c.is_uppercase()) {
        Cow::Owned(trimmed.to_lowercase())
    } else {
        Cow::Borrowed(trimmed)
    };
    if key.is_empty() {
        return ("dangling", None, Vec::new());
    }
    let without_md = key.strip_suffix(".md").unwrap_or(key.as_ref());
    // 只借用候选路径，不再为每条链接 clone 候选 String（大库 ~120 万链接时很可观）。
    let mut candidates: Vec<(i64, &str)> = Vec::new();
    for map_key in [key.as_ref(), without_md] {
        if let Some(found) = by_name.get(map_key) {
            for (id, path) in found {
                if !candidates.iter().any(|(existing, _)| existing == id) {
                    candidates.push((*id, path.as_str()));
                }
            }
        }
    }
    if candidates.is_empty() {
        if let Some(found) = by_alias.get(key.as_ref()) {
            for (id, path) in found {
                if !candidates.iter().any(|(existing, _)| existing == id) {
                    candidates.push((*id, path.as_str()));
                }
            }
        }
    }
    match candidates.len() {
        1 => ("resolved", Some(candidates[0].0), Vec::new()),
        0 => ("dangling", None, Vec::new()),
        _ => match disambiguate(&candidates, src_rel_path) {
            Some(id) => ("resolved", Some(id), Vec::new()),
            None => {
                candidates.sort_by(|a, b| a.1.cmp(b.1));
                (
                    "ambiguous",
                    None,
                    candidates.into_iter().map(|(id, _)| id).collect(),
                )
            }
        },
    }
}
