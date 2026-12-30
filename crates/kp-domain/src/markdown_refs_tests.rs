//! markdown_refs 的单元测试（FR-ATTACH-09 / P0-09）。
use super::*;

#[test]
fn extracts_inline_image_and_link_local_targets_and_skips_non_local() {
    let content = concat!(
        "# 标题\n\n",
        "![本地图](assets/used.png)\n",
        "[文档](assets/used.pdf \"说明\")\n",
        "[带空格](<assets/with space.png> 'title')\n",
        "[角标](<assets/angle.png> \"t\")\n",
        "[编码](assets/%E4%B8%AD%E6%96%87%20%E5%9B%BE.png)\n",
        "[远程](https://example.com/a.png)\n",
        "[无协议远程](//cdn.example.com/a.png)\n",
        "[邮件](mailto:user@example.com)\n",
        "[内联](data:image/png;base64,AAAA)\n",
        "[锚点](#heading)\n",
        "[盘符](C:/Windows/win.ini)\n",
        "[文件协议](file:///etc/passwd)\n",
        "[空]()\n",
    );
    assert_eq!(
        extract_local_targets(content),
        vec![
            "assets/used.png".to_string(),
            "assets/used.pdf".to_string(),
            "assets/with space.png".to_string(),
            "assets/angle.png".to_string(),
            "assets/%E4%B8%AD%E6%96%87%20%E5%9B%BE.png".to_string(),
        ]
    );
}

#[test]
fn skips_frontmatter_fenced_indented_inline_code_and_html_comments() {
    let content = concat!(
        "---\n",
        "cover: \"![fm](assets/fm.png)\"\n",
        "tags: [a, b]\n",
        "---\n\n",
        "```md\n![fence](assets/fence.png)\n```\n\n",
        "~~~\n[fence2](assets/fence2.png)\n~~~\n\n",
        "    ![indent](assets/indent.png)\n",
        "\t[tab](assets/tab.png)\n\n",
        "正文 `![inline](assets/inline.png)` 与 ``[双反引号](assets/inline2.png)``。\n",
        "<!-- ![comment](assets/comment.png) -->\n",
        "<!--\n[multiline](assets/multiline.png)\n-->\n",
        "[real](assets/real.png)\n",
    );
    assert_eq!(
        extract_local_targets(content),
        vec!["assets/real.png".to_string()]
    );
}

#[test]
fn skips_bom_frontmatter_and_unclosed_fence_runs_to_eof() {
    let content = concat!(
        "\u{feff}---\n",
        "cover: \"![fm](assets/fm.png)\"\n",
        "---\n\n",
        "![real](assets/real.png)\n\n",
        "```\n[unclosed](assets/unclosed.png)\n",
    );
    assert_eq!(
        extract_local_targets(content),
        vec!["assets/real.png".to_string()]
    );
}

#[test]
fn handles_escapes_nested_images_balanced_parens_and_titles() {
    let content = concat!(
        "\\[转义不是链接](assets/escaped.png)\n",
        "![括号](assets/a(1).png)\n",
        "[![内层图](assets/inner.png)](https://example.com/out)\n",
        "[标题](assets/b.png \"ti(t)le\")\n",
        "[尖括号](<assets/c d.png>)\n",
        "[转义括号](assets/e\\(2\\).png)\n",
        "[代码标签 `x`](assets/label-code.png)\n",
    );
    assert_eq!(
        extract_local_targets(content),
        vec![
            "assets/a(1).png".to_string(),
            "assets/inner.png".to_string(),
            "assets/b.png".to_string(),
            "assets/c d.png".to_string(),
            "assets/e(2).png".to_string(),
            "assets/label-code.png".to_string(),
        ]
    );
}

#[test]
fn wikilinks_and_embeds_are_not_standard_markdown_targets() {
    let content = "![[assets/used.png]] [[assets/x.pdf|别名]] ![正常](assets/real.png)\n";
    assert_eq!(
        extract_local_targets(content),
        vec!["assets/real.png".to_string()]
    );
}

#[test]
fn resolves_relative_to_note_dir_with_vault_root_fallback() {
    let both = |a: &str, b: &str| vec![a.to_string(), b.to_string()];
    assert_eq!(
        resolve_candidates("notes/sub/a.md", "assets/used.png"),
        both("notes/sub/assets/used.png", "assets/used.png")
    );
    assert_eq!(
        resolve_candidates("notes/sub/a.md", "../assets/used.png"),
        vec!["notes/assets/used.png".to_string()]
    );
    assert_eq!(
        resolve_candidates("notes/sub/a.md", "../../assets/used.png"),
        vec!["assets/used.png".to_string()]
    );
    assert_eq!(
        resolve_candidates("a.md", "assets/used.png"),
        vec!["assets/used.png".to_string()]
    );
    assert_eq!(
        resolve_candidates("notes/a.md", "./assets/used.png"),
        both("notes/assets/used.png", "assets/used.png")
    );
    assert_eq!(
        resolve_candidates("notes/a.md", "assets\\used.png"),
        both("notes/assets/used.png", "assets/used.png")
    );
    assert_eq!(
        resolve_candidates("notes/a.md", "/assets/root.png"),
        vec!["assets/root.png".to_string()]
    );
    assert_eq!(
        resolve_candidates("notes/a.md", "assets/used.png#page=2"),
        both("notes/assets/used.png", "assets/used.png")
    );
    assert_eq!(
        resolve_candidates("notes/a.md", "assets/%E4%B8%AD%20%E6%96%87.png"),
        both("notes/assets/中 文.png", "assets/中 文.png")
    );
    assert_eq!(
        resolve_candidates("notes/a.md", "assets/a%23b.png"),
        both("notes/assets/a#b.png", "assets/a#b.png")
    );
    assert_eq!(
        resolve_candidates("notes/a.md", "assets/a.png?raw=1"),
        both("notes/assets/a.png", "assets/a.png")
    );
}

#[test]
fn rejects_remote_escaping_and_invalid_targets() {
    for bad in [
        "https://example.com/a.png",
        "data:image/png;base64,AA",
        "mailto:a@b.c",
        "#anchor",
        "//host/a.png",
        "C:/Windows/x.png",
        "../../../escape.png",
        "",
        "   ",
        "assets/a\nb.png",
        "assets/a:b.png",
    ] {
        assert!(
            resolve_candidates("notes/a.md", bad).is_empty(),
            "{bad:?} 不应产出候选"
        );
    }
}

#[test]
fn resolve_local_refs_collects_standard_image_and_pdf_refs_from_nested_note() {
    let content = concat!(
        "![图](../assets/used.png \"标题\")\n",
        "[PDF](used.pdf)\n",
        "[根回退](assets/root.png)\n",
        "![[wiki.png]]\n",
        "[远程](https://example.com/remote.png)\n",
    );
    assert_eq!(
        resolve_local_refs(content, "notes/sub/a.md"),
        vec![
            "notes/assets/used.png".to_string(),
            "notes/sub/used.pdf".to_string(),
            "used.pdf".to_string(),
            "notes/sub/assets/root.png".to_string(),
            "assets/root.png".to_string(),
        ]
    );
}

#[test]
fn resets_unmatched_bracket_at_blank_line_and_handles_crlf_and_unclosed_comment() {
    let content = "[孤立\n\n不是链接](assets/not-a-link.png)\n\n[正常](assets/ok.png)\n";
    assert_eq!(
        extract_local_targets(content),
        vec!["assets/ok.png".to_string()]
    );
    let crlf = "---\r\ncover: \"![fm](assets/fm.png)\"\r\n---\r\n\r\n![crlf](assets/crlf.png)\r\n";
    assert_eq!(
        extract_local_targets(crlf),
        vec!["assets/crlf.png".to_string()]
    );
    let unclosed = "![前](assets/before.png)\n<!-- 未闭合\n[隐藏](assets/hidden.png)\n";
    assert_eq!(
        extract_local_targets(unclosed),
        vec!["assets/before.png".to_string()]
    );
}
