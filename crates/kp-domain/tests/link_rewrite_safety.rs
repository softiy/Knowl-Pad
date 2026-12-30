//! P0-01 / P0-03 的纯函数与安全边界用例：映射改写、别名识别、路径映射、改名校验与自链接。

use std::fs;
use std::path::Path;

use kp_domain::error::AppError;
use kp_domain::link_rewrite::{is_alias_target_ref, renamed_target_ref, rewrite_by_mapping};
use kp_domain::link_rewrite_apply::{
    map_path_after_rename, plan_rename, rename_and_apply, rename_with_rewrite, validate_rename,
    FileChange, RewritePlan,
};

fn write(root: &Path, rel: &str, content: &str) {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("建目录");
    }
    fs::write(path, content).expect("写文件");
}

fn read(root: &Path, rel: &str) -> String {
    fs::read_to_string(root.join(rel)).expect("读文件")
}

fn vault() -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().join("vault");
    let backups = dir.path().join("backups");
    fs::create_dir_all(&root).expect("建 vault");
    write(&root, "A.md", "# 甲\n");
    write(&root, "B.md", "# 乙（已存在）\n");
    write(&root, "folder/C.md", "# 丙\n");
    (dir, root, backups)
}

#[test]
fn rewrite_by_mapping_rewrites_only_wikilinks_and_preserves_form() {
    let mapping = vec![
        ("A".to_string(), "B".to_string()),
        ("folder/A".to_string(), "folder/B".to_string()),
    ];
    let content = concat!(
        "[[A]] [[A|别名]] [[folder/A#标题]] ![[A#h]] [md](A.md)\n",
        "    [[A]]\n",
        "<!-- [[A]] -->\n",
        "[[Other]]\n"
    );
    let (out, hits) = rewrite_by_mapping(content, &mapping);
    assert_eq!(
        out,
        concat!(
            "[[B]] [[B|别名]] [[folder/B#标题]] ![[B#h]] [md](A.md)\n",
            "    [[A]]\n",
            "<!-- [[A]] -->\n",
            "[[Other]]\n"
        )
    );
    assert_eq!(hits, 4, "只改正文中的 4 处 wikilink/embed");
}

#[test]
fn rewrite_by_mapping_trims_target_spacing_and_skips_unknown() {
    let mapping = vec![("A".to_string(), "B".to_string())];
    let (out, hits) = rewrite_by_mapping("见 [[ A ]] 与 [[C]]\n", &mapping);
    assert_eq!(out, "见 [[B]] 与 [[C]]\n");
    assert_eq!(hits, 1);
    let (same, zero) = rewrite_by_mapping("[[A]]\n", &[]);
    assert_eq!((same.as_str(), zero), ("[[A]]\n", 0));
}

#[test]
fn renamed_target_ref_covers_single_dir_md_and_attachment_cases() {
    let cases = [
        (("A", "folder/B.md", false), "B"),
        (("folder/A", "folder/B.md", false), "folder/B"),
        (("A", "other/B.md", false), "B"),
        (("A", "dir2/A.md", true), "dir2/A"),
        (("folder/A", "dir2/A.md", true), "dir2/A"),
        (("A.md", "folder/B.md", false), "B.md"),
        (("folder/A.md", "folder/B.md", false), "folder/B.md"),
        (("image.png", "pic.png", false), "pic.png"),
        (("image.png", "dir2/image.png", true), "dir2/image.png"),
        (("dir/image.png", "dir2/image.png", true), "dir2/image.png"),
    ];
    for ((old, new_rel, dir_move), want) in cases {
        assert_eq!(
            renamed_target_ref(old, new_rel, dir_move),
            want,
            "old={old} new_rel={new_rel} dir_move={dir_move}"
        );
    }
}

#[test]
fn alias_target_refs_are_distinguished_from_name_refs() {
    for (target, dst) in [
        ("A", "folder/A.md"),
        ("A", "A.md"),
        ("folder/A", "folder/A.md"),
        ("A.md", "A.md"),
        ("Folder/A", "folder/A.md"),
    ] {
        assert!(
            !is_alias_target_ref(target, dst),
            "{target} 是名字引用（{dst}）"
        );
    }
    for (target, dst) in [
        ("甲别名", "A.md"),
        ("other/A", "folder/A.md"),
        ("alias/x", "folder/A.md"),
    ] {
        assert!(
            is_alias_target_ref(target, dst),
            "{target} 是别名引用（{dst}）"
        );
    }
}

#[test]
fn map_path_after_rename_maps_file_dir_and_keeps_unrelated_paths() {
    assert_eq!(
        map_path_after_rename("dir/A.md", "dir", "dir2"),
        "dir2/A.md"
    );
    assert_eq!(
        map_path_after_rename("dir/sub/x.md", "dir", "archive/dir"),
        "archive/dir/sub/x.md"
    );
    assert_eq!(map_path_after_rename("index.md", "dir", "dir2"), "index.md");
    assert_eq!(map_path_after_rename("A.md", "A.md", "B.md"), "B.md");
    assert_eq!(
        map_path_after_rename("dir\\A.md", "dir", "dir2"),
        "dir2/A.md"
    );
    assert_eq!(
        map_path_after_rename("DIR/A.md", "dir", "dir2"),
        "dir2/A.md"
    );
    assert_eq!(
        map_path_after_rename("dir2/A.md", "dir", "dir2"),
        "dir2/A.md"
    );
}

#[test]
fn validate_rename_rejects_escape_protected_existing_and_missing_parents() {
    let (_d, root, _b) = vault();
    assert!(matches!(
        validate_rename(&root, "A.md", "../escaped.md"),
        Err(AppError::PathOutsideVault)
    ));
    assert!(matches!(
        validate_rename(&root, "A.md", "..\\escaped.md"),
        Err(AppError::PathOutsideVault)
    ));
    assert!(matches!(
        validate_rename(&root, "A.md", "/tmp/escaped.md"),
        Err(AppError::PathAbsolute)
    ));
    assert!(matches!(
        validate_rename(&root, "A.md", "C:\\escaped.md"),
        Err(AppError::PathAbsolute)
    ));
    for target in [".knowlpad/A.md", ".obsidian/A.md", ".git/A.md"] {
        assert!(
            matches!(
                validate_rename(&root, "A.md", target),
                Err(AppError::ProtectedDir(_))
            ),
            "受保护目录必须拒绝：{target}"
        );
    }
    assert!(matches!(
        validate_rename(&root, ".knowlpad/x.md", "X.md"),
        Err(AppError::ProtectedDir(_))
    ));
    assert!(matches!(
        validate_rename(&root, "missing.md", "New.md"),
        Err(AppError::FileNotFound(_))
    ));
    assert!(matches!(
        validate_rename(&root, "A.md", "B.md"),
        Err(AppError::FileExists(_))
    ));
    assert!(matches!(
        validate_rename(&root, "A.md", "no/such/New.md"),
        Err(AppError::FileNotFound(_))
    ));
    assert!(matches!(
        validate_rename(&root, "folder", "folder/sub"),
        Err(AppError::IoFailure(_))
    ));
    assert!(validate_rename(&root, "A.md", "C.md").is_ok());
    assert!(validate_rename(&root, "folder", "folder2").is_ok());
    assert!(
        root.join("A.md").exists() && !root.join("C.md").exists(),
        "校验必须零改动"
    );
    assert!(
        root.join("folder").exists() && !root.join("folder2").exists(),
        "校验必须零改动"
    );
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

/// 独立复评 B-1 回归：改名/移动预览与执行共用的 `validate_rename` 必须按规范化路径拦住
/// Windows 8.3 短名（`.knowlpad` → `KNOWLP~1` 等）与 junction/符号链接别名。
#[cfg(windows)]
#[test]
fn validate_rename_rejects_8_3_short_name_alias() {
    let (_dir, root, _backups) = vault();
    for long in [".knowlpad", ".obsidian", ".git"] {
        fs::create_dir_all(root.join(long)).expect("建受保护目录");
    }
    let mut saw_any_alias = false;
    for long in [".knowlpad", ".obsidian", ".git"] {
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
        let target = format!("{seg}/evil.md");
        assert!(
            matches!(
                validate_rename(&root, "A.md", &target),
                Err(AppError::ProtectedDir(_))
            ),
            "短名 {seg} 指向 {long}，必须拒绝"
        );
        assert!(root.join("A.md").exists(), "校验失败必须磁盘零改动");
    }
    if !saw_any_alias {
        eprintln!("跳过：本机/本盘未启用 8.3 短名");
    }
}

#[test]
fn rename_and_apply_refuses_escape_and_overwrite_with_zero_disk_change() {
    let (d, root, backups) = vault();
    let plan = RewritePlan::default();
    let err = rename_and_apply(&root, &plan, "A.md", "../escaped.md", &backups)
        .expect_err("越界必须拒绝");
    assert!(matches!(err, AppError::PathOutsideVault));
    assert!(
        !d.path().join("escaped.md").exists(),
        "Vault 外不得出现文件"
    );
    assert_eq!(read(&root, "A.md"), "# 甲\n");
    let err2 =
        rename_and_apply(&root, &plan, "A.md", "B.md", &backups).expect_err("已存在目标必须拒绝");
    assert!(matches!(err2, AppError::FileExists(_)));
    assert_eq!(read(&root, "A.md"), "# 甲\n");
    assert_eq!(
        read(&root, "B.md"),
        "# 乙（已存在）\n",
        "目标原内容不得被覆盖"
    );
    assert!(!backups.exists(), "失败不得留下备份目录");
}

#[test]
fn self_link_is_mapped_to_the_new_location_during_rename() {
    let (d, _root, backups) = vault();
    let root = d.path().join("vault");
    write(&root, "Self.md", "# 自链接\n见 [[Self]] 与 [[Self#标题]]\n");
    let rels = vec!["Self.md".to_string()];
    let (report, new_rel) =
        rename_with_rewrite(&root, "Self.md", "Renamed.md", &rels, &backups).expect("联合操作");
    assert_eq!(new_rel, "Renamed.md");
    assert_eq!(report.files, 1);
    assert!(root.join("Renamed.md").exists() && !root.join("Self.md").exists());
    assert_eq!(
        read(&root, "Renamed.md"),
        "# 自链接\n见 [[Renamed]] 与 [[Renamed#标题]]\n",
        "自链接要改到新名"
    );
}

#[test]
fn directory_rename_maps_plan_paths_and_reports_current_locations() {
    let (d, root, backups) = vault();
    let dir = d.path().to_path_buf().join("vault");
    let _ = root;
    write(&dir, "dir/A.md", "# A\n");
    let old = "# 旧\n见 [[dir/A]]\n";
    let new = "# 旧\n见 [[dir2/A]]\n";
    let plan = RewritePlan {
        changes: vec![FileChange {
            rel_path: "dir/A.md".to_string(),
            old_content: old.to_string(),
            new_content: new.to_string(),
            hits: 1,
        }],
        skipped: Vec::new(),
    };
    fs::write(dir.join("dir/A.md"), old).expect("写旧内容");
    let outcome = rename_and_apply(&dir, &plan, "dir", "dir2", &backups).expect("目录移动");
    assert_eq!(outcome.new_rel, "dir2");
    assert_eq!(outcome.modified, vec!["dir2/A.md".to_string()]);
    assert!(!dir.join("dir").exists() && dir.join("dir2/A.md").exists());
    assert_eq!(read(&dir, "dir2/A.md"), new);
}

#[test]
fn plan_rename_with_unrenamed_source_still_rewrites_generic_links() {
    let (d, _root, _b) = vault();
    let root = d.path().join("vault");
    write(&root, "one.md", "见 [[A]]\n");
    let plan = plan_rename(&root, "A.md", "C.md", &["one.md".to_string()]).expect("计划");
    assert_eq!((plan.changes.len(), plan.total_hits()), (1, 1));
}
