use super::*;

fn info(target: &str, status: &str, dst: Option<&str>, line: i64) -> LinkFormatInfo {
    LinkFormatInfo {
        target_ref: target.to_string(),
        status: status.to_string(),
        dst_rel_path: dst.map(str::to_string),
        line,
    }
}

#[test]
fn shortest_keeps_alias_and_skips_anchor_but_not_code() {
    let content = "[[folder/note]] ![[folder/note|显示]] [[folder/note#h]] [[folder/note]]\n\n`[[folder/note]]`\n\n```\n[[folder/note]]\n```\n";
    let infos = vec![
        info("folder/note", "resolved", Some("folder/note.md"), 1),
        info("folder/note", "resolved", Some("folder/note.md"), 1),
        info("folder/note", "resolved", Some("folder/note.md"), 1),
        info("folder/note", "resolved", Some("folder/note.md"), 1),
    ];
    let counts = short_ref_counts(&["folder/note.md".to_string()]);
    let (out, hits, skipped) =
        convert_links(content, &infos, LinkFormatTarget::Shortest, &counts).unwrap();
    assert_eq!(hits, 3);
    assert!(out.starts_with("[[note]] ![[note|显示]] [[folder/note#h]] [[note]]"));
    assert!(out.contains("`[[folder/note]]`"));
    assert!(out.contains("```\n[[folder/note]]\n```"));
    assert_eq!(skipped, vec!["第 1 行：锚点链接不转换".to_string()]);
}

#[test]
fn full_relative_converts_and_leaves_markdown_inline_alone() {
    let content = "[[note]] ![[note|别名]] [md](note.md)\n";
    let infos = vec![
        info("note", "resolved", Some("folder/note.md"), 1),
        info("note", "resolved", Some("folder/note.md"), 1),
    ];
    let (out, hits, _) = convert_links(
        content,
        &infos,
        LinkFormatTarget::FullRelative,
        &short_ref_counts(&[]),
    )
    .unwrap();
    assert_eq!(hits, 2);
    assert_eq!(out, "[[folder/note]] ![[folder/note|别名]] [md](note.md)\n");
}

#[test]
fn ambiguous_dangling_and_name_collision_are_skipped_unchanged() {
    let content = "[[amb]] [[folder/a]] [[folder/note]]\n";
    let infos = vec![
        info("amb", "ambiguous", None, 1),
        info("folder/a", "dangling", None, 1),
        info("folder/note", "resolved", Some("folder/note.md"), 1),
    ];
    let counts = short_ref_counts(&["folder/note.md".to_string(), "other/note.md".to_string()]);
    let (out, hits, skipped) =
        convert_links(content, &infos, LinkFormatTarget::Shortest, &counts).unwrap();
    assert_eq!(hits, 0);
    assert_eq!(out, content);
    assert_eq!(skipped.len(), 3);
    assert!(skipped[0].contains("歧义"));
    assert!(skipped[1].contains("悬空"));
    assert!(skipped[2].contains("同名候选"));
}

#[test]
fn index_content_mismatch_is_refused_not_guessed() {
    let content = "[[note]] [[note]]\n";
    let one = vec![info("note", "resolved", Some("note.md"), 1)];
    let err = convert_links(
        content,
        &one,
        LinkFormatTarget::FullRelative,
        &short_ref_counts(&[]),
    )
    .unwrap_err();
    assert!(err.to_string().contains("不一致"));
}

#[test]
fn refs_handle_md_and_attachment_extensions() {
    assert_eq!(link_ref_full("folder/note.md"), "folder/note");
    assert_eq!(link_ref_short("folder/note.md"), "note");
    assert_eq!(link_ref_short("folder/pic.PNG"), "pic.PNG");
    assert_eq!(link_ref_full("folder\\note.md"), "folder/note");
}

/// FR-LINK-23：缩进代码块（4 空格 / Tab）里的链接与围栏/行内代码一样必须跳过不改。
#[test]
fn indented_code_block_links_are_skipped_not_converted() {
    let content = "[[folder/note]]\n\n    [[folder/note]]\n\n\t[[folder/note|显示]]\n\n```\n[[folder/note]]\n```\n";
    let infos = vec![info("folder/note", "resolved", Some("folder/note.md"), 1)];
    let counts = short_ref_counts(&["folder/note.md".to_string()]);
    let (out, hits, skipped) =
        convert_links(content, &infos, LinkFormatTarget::Shortest, &counts).unwrap();
    assert_eq!(hits, 1, "只有正文那一处转换");
    assert!(
        skipped.is_empty(),
        "代码内链接不进 occurrences，也不该报跳过：{skipped:?}"
    );
    assert_eq!(
        out,
        "[[note]]\n\n    [[folder/note]]\n\n\t[[folder/note|显示]]\n\n```\n[[folder/note]]\n```\n"
    );
}
