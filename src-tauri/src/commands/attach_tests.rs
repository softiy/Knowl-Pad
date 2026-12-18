//! 附件域命令的验收测试（M6 批次 4；真实临时 Vault + 真实文件）。
//! 主证据：AC-ATTACH-02（同名自动编号、逐字节不覆盖）、附件导入/粘贴的路径与内容负例、未引用清单。

use std::path::PathBuf;
use std::sync::{Arc, Barrier};

use base64::Engine as _;

use crate::commands::attach::{
    attachment_import_impl, attachment_open_impl, attachment_paste_image_impl,
    attachment_unreferenced_list_impl,
};
use crate::commands::attach_view::{AttachmentImportArgs, AttachmentPasteImageArgs};
use crate::state::AppState;

fn vault_state() -> (tempfile::TempDir, AppState) {
    let dir = tempfile::tempdir().expect("临时目录");
    let state = AppState::new();
    state.set_root(Some(dir.path().to_path_buf()));
    (dir, state)
}

fn args(source: &str, target: Option<&str>, conflict: Option<&str>) -> AttachmentImportArgs {
    AttachmentImportArgs {
        source: source.to_string(),
        target_dir: target.map(str::to_string),
        on_conflict: conflict.map(str::to_string),
    }
}

fn write_source(dir: &std::path::Path, name: &str, bytes: &[u8]) -> PathBuf {
    let p = dir.join(name);
    std::fs::write(&p, bytes).expect("写源文件");
    p
}

#[test]
fn ac_attach_02_same_name_auto_numbers_without_overwriting_original_bytes() {
    let (vault, state) = vault_state();
    let attachments = vault.path().join("attachments");
    std::fs::create_dir_all(&attachments).expect("目录");
    let original = attachments.join("diagram.png");
    std::fs::write(&original, b"CONTENT-A").expect("原附件");
    let src_dir = tempfile::tempdir().expect("源目录");
    let src = write_source(src_dir.path(), "diagram.png", b"CONTENT-B-LONGER");

    let r1 = attachment_import_impl(
        &state,
        args(src.to_str().unwrap(), Some("attachments"), None),
    )
    .expect("导入");
    assert_eq!(r1.name, "diagram 1.png");
    assert_eq!(r1.rel_path, "attachments/diagram 1.png");
    assert!(r1.renamed);
    assert_eq!(r1.size_bytes, 16);
    assert_eq!(
        std::fs::read(&original).expect("读原"),
        b"CONTENT-A",
        "原附件必须逐字节不变"
    );
    assert_eq!(
        std::fs::read(attachments.join("diagram 1.png")).expect("读新"),
        b"CONTENT-B-LONGER"
    );
    assert!(r1.mtime_ms > 0);

    let r2 = attachment_import_impl(
        &state,
        args(src.to_str().unwrap(), Some("attachments"), None),
    )
    .expect("再次导入");
    assert_eq!(r2.name, "diagram 2.png");
    assert_eq!(std::fs::read(&original).expect("读原"), b"CONTENT-A");
}

#[test]
fn import_conflict_policy_cancel_fails_and_overwrite_is_never_accepted() {
    let (vault, state) = vault_state();
    std::fs::create_dir_all(vault.path().join("assets")).expect("目录");
    std::fs::write(vault.path().join("assets/a.png"), b"A").expect("原");
    let src_dir = tempfile::tempdir().expect("源目录");
    let src = write_source(src_dir.path(), "a.png", b"B");
    let err = attachment_import_impl(
        &state,
        args(src.to_str().unwrap(), Some("assets"), Some("cancel")),
    )
    .expect_err("cancel 必须失败");
    assert_eq!(err.0.code(), "E_FILE_EXISTS");
    assert_eq!(
        std::fs::read(vault.path().join("assets/a.png")).expect("读"),
        b"A"
    );
    let err = attachment_import_impl(
        &state,
        args(src.to_str().unwrap(), Some("assets"), Some("overwrite")),
    )
    .expect_err("overwrite 必须拒绝");
    assert_eq!(err.0.code(), "E_FILE_EXISTS");
    assert_eq!(
        std::fs::read(vault.path().join("assets/a.png")).expect("读"),
        b"A"
    );
}

#[test]
fn import_target_dir_is_validated_created_and_empty_means_vault_root() {
    let (vault, state) = vault_state();
    let src_dir = tempfile::tempdir().expect("源目录");
    let src = write_source(src_dir.path(), "new.png", b"X");
    let r = attachment_import_impl(
        &state,
        args(src.to_str().unwrap(), Some("nested/assets"), None),
    )
    .expect("导入");
    assert_eq!(r.rel_path, "nested/assets/new.png");
    assert!(vault.path().join("nested/assets/new.png").is_file());
    let root = attachment_import_impl(&state, args(src.to_str().unwrap(), Some(""), None))
        .expect("根导入");
    assert_eq!(root.rel_path, "new.png");
    for bad in ["../outside", "C:/Windows", "/etc", ".knowlpad"] {
        let err = attachment_import_impl(&state, args(src.to_str().unwrap(), Some(bad), None))
            .expect_err("必须拒绝越界/受保护目录");
        assert!(
            [
                "E_PATH_OUTSIDE_VAULT",
                "E_PATH_ABSOLUTE",
                "E_PATH_ESCAPE_DENY"
            ]
            .contains(&err.0.code()),
            "{bad}: {}",
            err.0.code()
        );
    }
    let missing = attachment_import_impl(
        &state,
        args(
            (src_dir.path().join("nope.png")).to_str().unwrap(),
            None,
            None,
        ),
    )
    .expect_err("缺源文件");
    assert_eq!(missing.0.code(), "E_FILE_NOT_FOUND");
    let dir_err =
        attachment_import_impl(&state, args(src_dir.path().to_str().unwrap(), None, None))
            .expect_err("目录不是文件");
    assert!(dir_err.0.code().starts_with("E_") && dir_err.0.code() != "E_FILE_NOT_FOUND");
}

const PNG: &[u8] = b"\x89PNG\r\n\x1a\nM6-PASTE-TEST";

fn paste(
    state: &AppState,
    ext: &str,
    bytes: &[u8],
    dir: Option<&str>,
) -> Result<crate::commands::attach_view::ImportResult, crate::error_wrapper::KpError> {
    attachment_paste_image_impl(
        state,
        AttachmentPasteImageArgs {
            bytes_b64: base64::engine::general_purpose::STANDARD.encode(bytes),
            ext: ext.to_string(),
            target_dir: dir.map(str::to_string),
        },
    )
}

#[test]
fn paste_png_writes_named_file_and_preserves_bytes() {
    let (vault, state) = vault_state();
    let r = paste(&state, "png", PNG, Some("attachments")).expect("粘贴 PNG");
    assert!(r.name.starts_with("Pasted image "));
    assert!(r.name.ends_with(".png"));
    assert_eq!(r.rel_path, format!("attachments/{}", r.name));
    assert_eq!(
        std::fs::read(vault.path().join(&r.rel_path)).expect("读回"),
        PNG
    );
    let r2 = paste(&state, ".PNG", PNG, Some("attachments")).expect("大写扩展名");
    assert!(r2.rel_path.starts_with("attachments/"));
    assert_ne!(r2.rel_path, r.rel_path, "同名时自动编号，不覆盖前一张");
    assert_eq!(
        std::fs::read(vault.path().join(&r.rel_path)).expect("首张仍在"),
        PNG
    );
}

#[test]
fn paste_rejects_bad_base64_bad_ext_magic_mismatch_and_unknown_format() {
    let (_vault, state) = vault_state();
    let bad = attachment_paste_image_impl(
        &state,
        AttachmentPasteImageArgs {
            bytes_b64: "!!!".into(),
            ext: "png".into(),
            target_dir: None,
        },
    )
    .expect_err("坏 base64");
    assert_eq!(bad.0.code(), "E_IO_FAILURE");
    assert!(paste(&state, "svg", PNG, None).is_err(), "SVG 不得走粘贴");
    let mismatch = paste(&state, "jpg", PNG, None).expect_err("jpg 魔数不匹配");
    assert_eq!(mismatch.0.code(), "E_IO_FAILURE");
    let unknown = paste(&state, "txt", b"hello", None).expect_err("未知格式");
    assert_eq!(unknown.0.code(), "E_IO_FAILURE");
}

#[test]
fn unreferenced_list_returns_only_unlinked_non_note_files() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    std::fs::create_dir_all(root.join("assets")).expect("目录");
    std::fs::write(root.join("n.md"), "![[assets/used.png]]").expect("笔记");
    std::fs::write(root.join("assets/used.png"), b"used").expect("used");
    std::fs::write(root.join("assets/unused.png"), b"unused").expect("unused");
    std::fs::write(root.join("misc.xyz"), b"other").expect("other");
    let pool = crate::storage::index::open(root).expect("索引库");
    crate::index_engine::full_index(&pool, root, |_, _| {}).expect("全量索引");
    let state = AppState::new();
    state.set_root(Some(root.to_path_buf()));
    state.set_index_db(Some(Arc::new(pool)));
    let rows = attachment_unreferenced_list_impl(&state).expect("未引用清单");
    let paths: Vec<&str> = rows.iter().map(|r| r.rel_path.as_str()).collect();
    assert_eq!(paths, vec!["assets/unused.png", "misc.xyz"]);
    assert!(rows
        .iter()
        .any(|r| r.name == "unused.png" && r.kind == "attachment"));
    assert!(rows.iter().any(|r| r.kind == "other"));
}

#[test]
fn attachment_open_missing_or_escape_is_rejected_before_launching_any_app() {
    let (_vault, state) = vault_state();
    let missing =
        attachment_open_impl(&state, "docs/missing.pdf").expect_err("缺文件必须先于 opener 拒绝");
    assert_eq!(missing.0.code(), "E_FILE_NOT_FOUND");
    let escape =
        attachment_open_impl(&state, "../outside.pdf").expect_err("越界必须先于 opener 拒绝");
    assert!(
        ["E_PATH_OUTSIDE_VAULT", "E_PATH_ESCAPE_DENY"].contains(&escape.0.code()),
        "{}",
        escape.0.code()
    );
}

#[test]
fn attachments_commands_report_vault_not_open() {
    let state = AppState::new();
    let err = attachment_import_impl(&state, args("x", None, None)).expect_err("无 vault");
    assert_eq!(err.0.code(), "E_VAULT_NOT_OPEN");
    let err = attachment_unreferenced_list_impl(&state).expect_err("无 vault");
    assert_eq!(err.0.code(), "E_VAULT_NOT_OPEN");
}

/// FR-ATTACH-05：两个线程同时导入同名附件，必须一个拿原名、一个拿 1 号，内容均完整且无覆盖。
#[test]
fn concurrent_same_name_imports_create_new_and_never_overwrite_each_other() {
    let vault = tempfile::tempdir().expect("临时目录");
    let root = vault.path().to_path_buf();
    for round in 0..8 {
        let dir = format!("race{round}");
        let barrier = Barrier::new(2);
        let results = std::thread::scope(|scope| {
            let h1 = scope.spawn(|| {
                barrier.wait();
                crate::commands::attach_fs::write_new_attachment(
                    &root,
                    Some(&dir),
                    "same.png",
                    b"CONTENT-A",
                    crate::commands::attach_fs::ConflictOn::RenameNew,
                )
            });
            let h2 = scope.spawn(|| {
                barrier.wait();
                crate::commands::attach_fs::write_new_attachment(
                    &root,
                    Some(&dir),
                    "same.png",
                    b"CONTENT-B",
                    crate::commands::attach_fs::ConflictOn::RenameNew,
                )
            });
            [
                h1.join().expect("join").expect("one"),
                h2.join().expect("join").expect("two"),
            ]
        });
        let mut names: Vec<_> = results.iter().map(|r| r.name.clone()).collect();
        names.sort();
        assert_eq!(
            names,
            vec!["same 1.png".to_string(), "same.png".to_string()],
            "round {round}: names={names:?}"
        );
        let mut contents: Vec<Vec<u8>> = results
            .iter()
            .map(|r| std::fs::read(root.join(&r.rel_path)).expect("读结果"))
            .collect();
        contents.sort();
        assert_eq!(contents, vec![b"CONTENT-A".to_vec(), b"CONTENT-B".to_vec()]);
    }
}
