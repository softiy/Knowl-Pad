//! 受保护区域识别（MD-WL-05 / MD-TAG-04 / MD-H-01 的共同前提）。
//!
//! **与链接改写的保护口径共用同一份扫描器**（`link_rewrite_protect::protected_ranges`）：
//! 覆盖 frontmatter（含 BOM）、围栏代码块（≤3 列缩进）、缩进代码块（4 列/Tab）、行内代码、
//! HTML 注释（含跨行/未闭合）。解析器不再自己猜测一套块级边界——此前两边对
//! “4 空格缩进的围栏”与 HTML 注释口径不一致（独立复评 I-1），会出现索引与改写分叉。
//!
//! 技术方案 §5.1：先产出全文受保护区间的有序列表，后续匹配时用二分查找判断「是否在保护区内」。

use std::ops::Range;

/// 受保护区域（字节偏移，左闭右开，已合并重叠、按起点升序）。
#[derive(Debug, Default, Clone)]
pub struct CodeRanges {
    ranges: Vec<Range<usize>>,
}

impl CodeRanges {
    /// 扫描全文，产出受保护区间列表。
    pub fn scan(text: &str) -> Self {
        let mut ranges: Vec<Range<usize>> = Vec::new();
        for (start, end) in crate::link_rewrite_protect::protected_ranges(text) {
            if start >= end {
                continue;
            }
            match ranges.last_mut() {
                // 注释可跨块、块内可有注释：合并后 `contains` 才能保持二分查找的正确性。
                Some(last) if start <= last.end => last.end = last.end.max(end),
                _ => ranges.push(start..end),
            }
        }
        Self { ranges }
    }

    /// 字节位置是否在受保护区内（二分定位，O(log n)）。
    pub fn contains(&self, byte: usize) -> bool {
        let i = self.ranges.partition_point(|r| r.start <= byte);
        i > 0 && self.ranges[i - 1].end > byte
    }

    /// 区间列表（只读，供测试与诊断）。
    pub fn ranges(&self) -> &[Range<usize>] {
        &self.ranges
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_fenced_code_block() {
        let text = "before\n```ts\n[[Note]]\n```\nafter\n";
        let r = CodeRanges::scan(text);
        let inside = text.find("[[Note]]").expect("位置");
        assert!(r.contains(inside), "围栏内应判为代码");
        let outside = text.find("before").expect("位置");
        assert!(!r.contains(outside));
    }

    #[test]
    fn detects_tilde_fence_and_unclosed_fence() {
        let text = "~~~\n[[A]]\n";
        let r = CodeRanges::scan(text);
        let inside = text.find("[[A]]").expect("位置");
        assert!(r.contains(inside), "未闭合围栏应延伸到文末（与渲染器一致）");
    }

    #[test]
    fn detects_indented_code_block() {
        let text = "text\n    [[Indented]]\nmore\n";
        let r = CodeRanges::scan(text);
        assert!(r.contains(text.find("[[Indented]]").expect("位置")));
        assert!(!r.contains(text.find("more").expect("位置")));
    }

    #[test]
    fn detects_inline_code() {
        let text = "a `[[Inline]]` b\n";
        let r = CodeRanges::scan(text);
        assert!(r.contains(text.find("[[Inline]]").expect("位置")));
        assert!(!r.contains(text.find(" b").expect("位置")));
    }

    /// 独立复评 I-1：4 空格缩进的 ``` 是缩进代码块的开头，不是围栏；其后的正文仍会被渲染/解析。
    /// 解析器与改写器必须一致（此前解析器把后续 [[A]] 误当围栏内）。
    #[test]
    fn four_space_indented_fence_is_indented_code_not_a_fence() {
        let text = "    ```\n[[A]]\n";
        let r = CodeRanges::scan(text);
        let link = text.find("[[A]]").expect("位置");
        assert!(!r.contains(link), "4 空格缩进围栏不应吞掉后续正文");
        let links = crate::md_parse::wikilink::extract(text, &r);
        assert_eq!(links.len(), 1, "解析器应把 [[A]] 当正文链接");
        let (out, hits) = crate::link_rewrite::rewrite_references(text, "A", "B");
        assert_eq!(hits, 1, "改写器与解析器同口径");
        assert!(out.contains("[[B]]"));
    }

    /// 独立复评 I-1：HTML 注释内的 wikilink 既不进索引（渲染器不可见），也不被改写。
    #[test]
    fn html_comment_links_are_skipped_by_parser_and_rewriter() {
        let text = "<!-- [[A]] -->\n[[A]]\n";
        let r = CodeRanges::scan(text);
        assert!(r.contains(text.find("[[A]]").expect("注释内")));
        let links = crate::md_parse::wikilink::extract(text, &r);
        assert_eq!(links.len(), 1, "注释内链接不解析，仅正文 1 条");
        let (out, hits) = crate::link_rewrite::rewrite_references(text, "A", "B");
        assert_eq!(hits, 1);
        assert_eq!(out, "<!-- [[A]] -->\n[[B]]\n");
    }
}
