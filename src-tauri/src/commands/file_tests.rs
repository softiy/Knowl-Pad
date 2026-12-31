//! 文件域命令的契约形状测试（CODE-11：测试位于独立文件）。

use super::*;
use kp_domain::file_tree::{FileEntry, FileKind};
use tauri::async_runtime::block_on;

fn to_json<T: Serialize>(value: &T) -> serde_json::Value {
    serde_json::to_value(value).expect("序列化应成功")
}

#[test]
fn file_node_serializes_camel_case_and_omits_absent_options() {
    let node = FileNode::from(FileEntry {
        rel_path: "notes/a.md".into(),
        name: "a.md".into(),
        is_dir: false,
        kind: FileKind::Note,
        size_bytes: Some(3),
        mtime_ms: Some(1000),
        has_children: None,
    });
    let json = to_json(&node);
    assert_eq!(json["relPath"], "notes/a.md");
    assert_eq!(json["isDir"], false);
    assert_eq!(json["kind"], "note");
    assert_eq!(json["sizeBytes"], 3);
    assert_eq!(json["mtimeMs"], 1000);
    assert!(
        json.get("hasChildren").is_none(),
        "文件不应带 hasChildren 字段"
    );
}

#[test]
fn directory_node_keeps_has_children_and_omits_size() {
    let node = FileNode::from(FileEntry {
        rel_path: "notes".into(),
        name: "notes".into(),
        is_dir: true,
        kind: FileKind::Other,
        size_bytes: None,
        mtime_ms: Some(1),
        has_children: Some(true),
    });
    let json = to_json(&node);
    assert_eq!(json["hasChildren"], true);
    assert!(json.get("sizeBytes").is_none(), "目录不应带 sizeBytes 字段");
}

#[test]
fn validation_result_omits_reason_when_valid() {
    let ok = to_json(&ValidationResult {
        valid: true,
        reason: None,
    });
    assert_eq!(ok["valid"], true);
    assert!(ok.get("reason").is_none(), "合法时不应带 reason 字段");
    let bad = to_json(&ValidationResult {
        valid: false,
        reason: Some("含非法字符".into()),
    });
    assert_eq!(bad["valid"], false);
    assert_eq!(bad["reason"], "含非法字符");
}

#[test]
fn file_stat_serializes_camel_case() {
    let json = to_json(&FileStat {
        rel_path: "a.md".into(),
        is_dir: false,
        kind: "note".into(),
        size_bytes: 12,
        mtime_ms: 34,
    });
    for key in ["relPath", "isDir", "kind", "sizeBytes", "mtimeMs"] {
        assert!(json.get(key).is_some(), "缺少契约字段 {key}");
    }
}

#[test]
fn file_validate_name_maps_domain_result() {
    // 命令体极薄，此处断言域结果经契约映射后的语义（AC-FILE-03 的 5 个载荷）
    for payload in ["CON", "a/b", "名称.", "na*me", "  空格开头"] {
        let r = kp_domain::file_tree::validate_name(payload);
        assert!(!r.valid, "{payload} 应被拒绝");
        assert!(r.reason.is_some());
    }
    assert!(kp_domain::file_tree::validate_name("ok.md").valid);
}

/// `file_tree` / `file_list_dir` 默认视图的索引优先分支（`list_children_via_index`）：
/// 索引已收录的文件/目录必须返回，且**空目录**（索引表达不了）要由补扫并入。
#[test]
fn list_children_via_index_merges_indexed_children_and_empty_directories() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    std::fs::create_dir_all(root.join("notes")).expect("建子目录");
    std::fs::write(root.join("notes/a.md"), "# A").expect("写笔记");
    std::fs::write(root.join("root.md"), "# root").expect("写根笔记");
    let pool = crate::storage::index::open(root).expect("建索引库");
    crate::index_engine::full_index(&pool, root, |_, _| {}).expect("全量索引");
    // 空目录不会进入索引，只能靠单层补扫并入（M2 blocker 的回归点）。
    std::fs::create_dir_all(root.join("empty-dir")).expect("建空目录");

    let entries = block_on(crate::commands::file_index_view::list_children_via_index(
        &pool, root, "",
    ))
    .expect("索引路径列根目录");
    let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    assert!(names.contains(&"notes"), "目录应出现：{names:?}");
    assert!(names.contains(&"root.md"), "文件应出现：{names:?}");
    assert!(
        names.contains(&"empty-dir"),
        "空目录必须补扫并入：{names:?}"
    );
    assert!(
        entries.iter().any(|e| e.name == "empty-dir" && e.is_dir),
        "empty-dir 必须是目录节点"
    );

    let sub = block_on(crate::commands::file_index_view::list_children_via_index(
        &pool, root, "notes",
    ))
    .expect("索引路径列子目录");
    assert_eq!(
        sub.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
        vec!["a.md"],
        "子目录只返回自己的直接子项"
    );
}

/// 负向：索引查询本身失败（如索引表损坏）必须把错误回传，不能降级成 `Ok(空数组)` 掩盖。
#[test]
fn list_children_via_index_propagates_index_query_failure() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    let pool = crate::storage::index::open(root).expect("建索引库");
    pool.with_writer(|conn| {
        // 不能只 DROP：新建读连接时的 bootstrap 会用 CREATE TABLE IF NOT EXISTS 把表补回来。
        // 改成同名残缺表（缺 rel_path/kind/... 列），让索引查询真实失败且无法被幂等建表修复。
        conn.execute_batch(
            "ALTER TABLE file RENAME TO file_archive; CREATE TABLE file (id INTEGER PRIMARY KEY);",
        )
        .map_err(|err| kp_domain::error::AppError::db_with("破坏 file 表", &err))
    })
    .expect("破坏 file 表");
    let schema = pool
        .with_reader(|conn| {
            conn.query_row("SELECT sql FROM sqlite_master WHERE name='file'", [], |r| {
                r.get::<_, String>(0)
            })
            .map_err(|e| kp_domain::error::AppError::db_with("查 schema", &e))
        })
        .expect("查 schema");
    assert!(
        schema.contains("CREATE TABLE file (id INTEGER PRIMARY KEY)"),
        "前置条件：file 表必须处于残缺状态，实得 {schema}"
    );
    let err = block_on(crate::commands::file_index_view::list_children_via_index(
        &pool, root, "",
    ))
    .expect_err("索引查询失败必须报错");
    assert_eq!(err.0.code(), "E_DB_ERROR");
}
