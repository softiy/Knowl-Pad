//! 受保护区域的纯函数反例（P0-02）：4 空格/Tab 缩进代码块、相邻/嵌套、BOM frontmatter、跨行 HTML 注释。
//!
//! 这些用例直接钉住复核实测过的 B2：旧实现会把 `    [[A]]` 当成正文改写。

use super::{in_protected, protected_ranges};
use crate::link_rewrite::rewrite_references;

fn rewrite(content: &str) -> (String, usize) {
    rewrite_references(content, "A.md", "B.md")
}

#[test]
fn review_probe_indented_four_spaces_is_not_rewritten() {
    let (out, hits) = rewrite("    [[A]]\n\n[[A]]\n");
    assert_eq!(out, "    [[A]]\n\n[[B]]\n", "缩进代码块不动，正文照改");
    assert_eq!(hits, 1, "只改正文那 1 处");
}

#[test]
fn indented_four_spaces_and_tab_only_protect_code_lines() {
    let content = "    [[A]]\n\t[[A|别名]]\n\n[[A]]\n";
    let ranges = protected_ranges(content);
    let first = content.find("[[A]]").expect("第一处");
    let tab = content.find("[[A|别名]]").expect("第二处");
    let body = content.rfind("[[A]]").expect("正文那处");
    assert!(
        in_protected(&ranges, first, first + 5),
        "4 空格缩进行必须受保护"
    );
    assert!(in_protected(&ranges, tab, tab + 9), "Tab 缩进行必须受保护");
    assert!(
        !in_protected(&ranges, body, body + 5),
        "正文链接不得被误保护"
    );
    let (out, hits) = rewrite(content);
    assert_eq!(out, "    [[A]]\n\t[[A|别名]]\n\n[[B]]\n");
    assert_eq!(hits, 1);
}

#[test]
fn adjacent_indented_code_blocks_are_both_protected() {
    let (out, hits) = rewrite("    [[A]]\n\n    [[A]]\n\n[[A]]\n");
    assert_eq!(out, "    [[A]]\n\n    [[A]]\n\n[[B]]\n");
    assert_eq!(hits, 1, "相邻两个缩进块都不得改");
}

#[test]
fn adjacent_fenced_blocks_are_both_protected() {
    let input = "```\n[[A]]\n```\n```\n[[A]]\n```\n[[A]]\n";
    let (out, hits) = rewrite(input);
    assert_eq!(out, "```\n[[A]]\n```\n```\n[[A]]\n```\n[[B]]\n");
    assert_eq!(hits, 1);
}

#[test]
fn nested_indented_lines_inside_fence_and_fence_inside_indented() {
    let in_fence = "```\n    [[A]]\n```\n[[A]]\n";
    let (out, hits) = rewrite(in_fence);
    assert_eq!(out, "```\n    [[A]]\n```\n[[B]]\n");
    assert_eq!(hits, 1, "围栏内的缩进行受围栏保护");
    // 缩进代码块里的 ``` 不是围栏开关：块结束后正文仍要改写
    let in_indented = "    ```\n    [[A]]\n    ```\n\n[[A]]\n";
    let (out2, hits2) = rewrite(in_indented);
    assert_eq!(out2, "    ```\n    [[A]]\n    ```\n\n[[B]]\n");
    assert_eq!(hits2, 1, "缩进代码里的 ``` 不得把后面正文吞进代码块");
}

#[test]
fn bom_frontmatter_is_protected_and_body_is_rewritten() {
    let content = "\u{feff}---\naliases:\n  - \"[[A]]\"\n---\n[[A]]\n";
    let (out, hits) = rewrite(content);
    assert_eq!(
        out, "\u{feff}---\naliases:\n  - \"[[A]]\"\n---\n[[B]]\n",
        "BOM frontmatter 里的链接不得改写"
    );
    assert_eq!(hits, 1);
    let ranges = protected_ranges(content);
    assert!(
        in_protected(&ranges, 0, 3),
        "BOM 开头的 frontmatter 从 0 起受保护"
    );
}

#[test]
fn frontmatter_containing_fence_markers_does_not_open_a_code_block() {
    let content = "\u{feff}---\nnotes: |\n  ```\n  [[A]]\n---\n[[A]]\n";
    let (out, hits) = rewrite(content);
    assert_eq!(
        out, "\u{feff}---\nnotes: |\n  ```\n  [[A]]\n---\n[[B]]\n",
        "frontmatter 里的 ``` 不得把正文拖进围栏"
    );
    assert_eq!(hits, 1);
}

#[test]
fn multi_line_html_comment_is_protected() {
    let content = "<!--\n[[A]]\n[[A|别名]]\n-->\n[[A]]\n";
    let (out, hits) = rewrite(content);
    assert_eq!(out, "<!--\n[[A]]\n[[A|别名]]\n-->\n[[B]]\n");
    assert_eq!(hits, 1, "跨行注释里的两处都不得改");
}

#[test]
fn unclosed_html_comment_protects_to_end_of_file() {
    let content = "正文 [[A]]\n<!-- 开始\n[[A]]\n";
    let (out, hits) = rewrite(content);
    assert_eq!(out, "正文 [[B]]\n<!-- 开始\n[[A]]\n");
    assert_eq!(hits, 1, "未闭合注释按到文末保护");
}

#[test]
fn inline_code_and_html_comment_do_not_swallow_neighbouring_links() {
    let content = "`[[A]]` 与 <!-- [[A]] --> 与 [[A]]\n";
    let (out, hits) = rewrite(content);
    assert_eq!(out, "`[[A]]` 与 <!-- [[A]] --> 与 [[B]]\n");
    assert_eq!(hits, 1);
}

#[test]
fn comment_markers_inside_fenced_code_do_not_start_a_comment() {
    let content = "```\n<!--\n[[A]]\n```\n[[A]]\n";
    let (out, hits) = rewrite(content);
    assert_eq!(out, "```\n<!--\n[[A]]\n```\n[[B]]\n");
    assert_eq!(hits, 1);
}

#[test]
fn paragraph_text_indented_four_spaces_follows_parser_and_is_protected() {
    // 与 md_parse::code_fence 同口径：行首 4 空格即缩进代码块（解析器不产链接，改写器也不改）
    let content = "段落\n    [[A]]\n\n[[A]]\n";
    let (out, hits) = rewrite(content);
    assert_eq!(out, "段落\n    [[A]]\n\n[[B]]\n");
    assert_eq!(hits, 1);
}
