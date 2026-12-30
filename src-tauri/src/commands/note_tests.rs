//! note_write 冲突覆盖前备份（AC-EDITOR-03 / P1-06）的单元测试。
//!
//! 测试直接驱动真实写盘路径 `note_write_impl`（含 PathGuard、备份、原子写），不经过 Tauri IPC。

use super::*;
use kp_domain::note_io::mtime_ms;
use std::fs;
use std::path::PathBuf;

fn vault() -> tempfile::TempDir {
    tempfile::tempdir().expect("临时目录应可创建")
}

fn write_file(root: &Path, rel: &str, content: &str) -> PathBuf {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("父目录应可创建");
    }
    fs::write(&path, content).expect("应可写文件");
    path
}

fn backup_dirs(root: &Path) -> Vec<PathBuf> {
    let dir = root.join(".knowlpad").join("backup");
    if !dir.is_dir() {
        return Vec::new();
    }
    let mut out: Vec<PathBuf> = fs::read_dir(&dir)
        .expect("备份根目录应可读")
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    out.sort();
    out
}

fn write_args(
    rel_path: &str,
    content: &str,
    base_mtime: Option<i64>,
    backup_existing: bool,
) -> NoteWriteArgs {
    NoteWriteArgs {
        rel_path: rel_path.to_string(),
        content: content.to_string(),
        base_mtime,
        backup_existing,
    }
}

/// P0-01 / DEBT-16：`note_write` 必须与其它写入口同样拒绝受保护目录（按规范化真实路径）。
#[test]
fn note_write_rejects_protected_dirs_and_never_touches_existing_files() {
    let dir = vault();
    let root = dir.path();
    write_file(root, ".knowlpad/index.db", "索引");
    write_file(root, ".obsidian/app.json", "{}");
    write_file(root, ".git/config", "[core]");
    for (rel, expected) in [
        (".knowlpad/index.db", "索引"),
        (".KNOWLPAD/index.db", "索引"),
        (".obsidian/app.json", "{}"),
        (".git/config", "[core]"),
    ] {
        let err = note_write_impl(root, write_args(rel, "EVIL", None, false))
            .expect_err("受保护目录不得被 note_write 写入");
        assert_eq!(err.0.code(), "E_PATH_ESCAPE_DENY", "{rel}");
        let disk = if rel.starts_with(".KNOWLPAD") {
            ".knowlpad/index.db"
        } else {
            rel
        };
        assert_eq!(
            fs::read_to_string(root.join(disk)).expect("原文件应可读"),
            expected
        );
    }
    // 普通笔记仍可写入
    note_write_impl(root, write_args("normal.md", "ok", None, false)).expect("普通写入应成功");
}

#[cfg(windows)]
fn short_name(path: &Path) -> Option<String> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    unsafe extern "system" {
        fn GetShortPathNameW(long: *const u16, short: *mut u16, len: u32) -> u32;
    }
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut buf = vec![0u16; 1024];
    let n = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) };
    if n == 0 || n as usize >= buf.len() {
        return None;
    }
    Some(
        std::ffi::OsString::from_wide(&buf[..n as usize])
            .to_string_lossy()
            .into_owned(),
    )
}

/// 独立复评 B-1 回归：`note_write` 经 8.3 短名也不能写入 `.knowlpad`/`.obsidian`/`.git`。
#[cfg(windows)]
#[test]
fn note_write_rejects_8_3_short_name_aliases() {
    let dir = vault();
    let root = dir.path();
    write_file(root, ".knowlpad/index.db", "索引");
    write_file(root, ".obsidian/app.json", "{}");
    let mut saw_any_alias = false;
    for (long, rel) in [
        (".knowlpad", ".knowlpad/index.db"),
        (".obsidian", ".obsidian/app.json"),
    ] {
        let Some(short) = short_name(&root.join(long)) else {
            continue;
        };
        let seg = Path::new(&short)
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        if seg.eq_ignore_ascii_case(long) {
            continue;
        }
        saw_any_alias = true;
        let via_short = format!("{seg}/{}", rel.rsplit('/').next().unwrap_or(rel));
        let err = note_write_impl(root, write_args(&via_short, "EVIL", None, false))
            .expect_err("短名写入必须被拒绝");
        assert_eq!(err.0.code(), "E_PATH_ESCAPE_DENY", "{via_short}");
    }
    assert_eq!(
        fs::read_to_string(root.join(".knowlpad/index.db")).expect("索引应保留"),
        "索引"
    );
    if !saw_any_alias {
        eprintln!("跳过：本机/本盘未启用 8.3 短名");
    }
}

#[test]
fn serde_defaults_backup_existing_false_and_accepts_camel_case() {
    // 旧调用方不传 backupExisting ⇒ 默认 false（行为不变）。
    let legacy: NoteWriteArgs =
        serde_json::from_str(r#"{"relPath":"a.md","content":"x","baseMtime":10}"#)
            .expect("旧载荷应可反序列化");
    assert!(!legacy.backup_existing, "缺省必须为 false");
    assert_eq!(legacy.base_mtime, Some(10));

    let with_backup: NoteWriteArgs =
        serde_json::from_str(r#"{"relPath":"a.md","content":"x","backupExisting":true}"#)
            .expect("新载荷应可反序列化");
    assert!(with_backup.backup_existing);
    assert!(with_backup.base_mtime.is_none());
}

#[test]
fn default_behavior_is_unchanged_without_backup_existing() {
    let dir = vault();
    let root = dir.path();
    let path = write_file(root, "a.md", "旧内容");
    let before = mtime_ms(&path).expect("应可读 mtime");
    let result = note_write_impl(root, write_args("a.md", "新内容", Some(before), false))
        .expect("覆盖写应成功");
    assert_eq!(result.rel_path, "a.md");
    assert_eq!(fs::read_to_string(&path).expect("应可读"), "新内容");
    assert!(
        backup_dirs(root).is_empty(),
        "旧调用默认行为不变：不得产生 conflict 备份目录"
    );
}

#[test]
fn keep_mine_backs_up_external_version_before_overwrite() {
    let dir = vault();
    let root = dir.path();
    let path = write_file(root, "notes/a.md", "外部版本（磁盘当前内容）");
    let external_mtime = mtime_ms(&path).expect("应可读 mtime");

    // 模拟 keepMine：先读外部版本拿到 mtime，再带着 backupExisting=true 覆盖。
    let result = note_write_impl(
        root,
        write_args("notes/a.md", "我的版本", Some(external_mtime), true),
    )
    .expect("备份后覆盖应成功");
    assert_eq!(result.rel_path, "notes/a.md");
    assert_eq!(fs::read_to_string(&path).expect("应可读"), "我的版本");
    assert!(
        result.new_mtime >= external_mtime,
        "写入后应返回新的 mtime（实际 {} vs 旧 {}）",
        result.new_mtime,
        external_mtime
    );

    let backups = backup_dirs(root);
    assert_eq!(backups.len(), 1, "应恰好产生一次冲突备份：{backups:?}");
    let name = backups[0]
        .file_name()
        .expect("目录名")
        .to_string_lossy()
        .to_string();
    assert!(
        name.starts_with("conflict-"),
        "备份目录名应为 conflict-<timestamp>，实际 {name}"
    );
    let backup_file = backups[0].join("notes").join("a.md");
    assert!(
        backup_file.is_file(),
        "备份应保留相对路径 notes/a.md：{}",
        backup_file.display()
    );
    assert_eq!(
        fs::read_to_string(&backup_file).expect("备份应可读"),
        "外部版本（磁盘当前内容）",
        "备份内容必须是覆盖前的磁盘原文件（AC-EDITOR-03）"
    );
}

#[test]
fn backup_never_overwrites_an_existing_backup_in_same_millisecond() {
    let dir = vault();
    let root = dir.path();
    let stamp = 1_800_000_000_000i64;
    write_file(root, "a.md", "第一版");
    // 与生产调用一致：经写解析器得到规范化路径（Windows 上 tempdir 可能含 8.3 短名，
    // 直接 root.join 的短路径无法 strip 规范根，会误报 PathOutsideVault——CI Windows 冒烟实测）。
    let path = crate::commands::paths::resolve_write_in(root, "a.md").expect("解析已存在的 a.md");
    let first = backup_before_conflict_write(root, &path, stamp).expect("第一次备份应成功");
    assert_eq!(first, ".knowlpad/backup/conflict-1800000000000/a.md");

    fs::write(&path, "第二版").expect("模拟外部再次修改");
    let second = backup_before_conflict_write(root, &path, stamp).expect("第二次备份应成功");
    assert_eq!(
        second, ".knowlpad/backup/conflict-1800000000000-1/a.md",
        "同毫秒再次备份必须换新目录，不得覆盖已有备份"
    );
    let backup_root = root.join(".knowlpad").join("backup");
    assert_eq!(
        fs::read_to_string(backup_root.join("conflict-1800000000000/a.md")).expect("应可读"),
        "第一版",
        "已有备份内容不得被后来的备份覆盖"
    );
    assert_eq!(
        fs::read_to_string(backup_root.join("conflict-1800000000000-1/a.md")).expect("应可读"),
        "第二版"
    );
}

#[test]
fn backup_failure_refuses_overwrite_and_leaves_target_untouched() {
    let dir = vault();
    let root = dir.path();
    let path = write_file(root, "a.md", "不可丢失的外部版本");
    // 让 .knowlpad/backup 变成一个普通文件：create_dir_all 必然失败。
    fs::create_dir_all(root.join(".knowlpad")).expect("应可建 .knowlpad");
    write_file(root, ".knowlpad/backup", "占位文件");
    let before_mtime = mtime_ms(&path).expect("应可读 mtime");

    let err = note_write_impl(
        root,
        write_args("a.md", "我的版本", Some(before_mtime), true),
    )
    .expect_err("备份失败时必须拒绝覆盖");
    assert_eq!(err.0.code(), "E_IO_FAILURE");
    assert!(
        err.0.to_string().contains("备份"),
        "错误文案应明确是备份失败导致取消覆盖：{err}"
    );
    assert_eq!(
        fs::read_to_string(&path).expect("应可读"),
        "不可丢失的外部版本",
        "备份失败路径不得写盘（目标文件必须保持原样）"
    );
    assert_eq!(
        mtime_ms(&path).expect("应可读 mtime"),
        before_mtime,
        "备份失败路径不得触碰目标文件 mtime"
    );
    assert!(
        root.join(".knowlpad/backup").is_file(),
        "失败时不得破坏原备份根路径"
    );
}

#[test]
fn backup_existing_with_missing_target_writes_without_creating_backup() {
    let dir = vault();
    let root = dir.path();
    let result = note_write_impl(root, write_args("new.md", "新建内容", None, true))
        .expect("目标不存在时 backupExisting 不应阻断写入");
    assert_eq!(result.rel_path, "new.md");
    assert_eq!(
        fs::read_to_string(root.join("new.md")).expect("应可读"),
        "新建内容"
    );
    assert!(
        backup_dirs(root).is_empty(),
        "目标原本不存在时无原文件可备份，不得产生空备份"
    );
}

#[test]
fn base_mtime_conflict_still_rejects_without_overwriting() {
    let dir = vault();
    let root = dir.path();
    let path = write_file(root, "a.md", "外部更新后的内容");
    let stale = 1;
    let err = note_write_impl(root, write_args("a.md", "我的版本", Some(stale), true))
        .expect_err("baseMtime 不匹配必须报写冲突");
    assert_eq!(err.0.code(), "E_WRITE_CONFLICT");
    assert_eq!(
        fs::read_to_string(&path).expect("应可读"),
        "外部更新后的内容",
        "写冲突路径不得覆盖外部版本"
    );
}
