//! 导航拦截（M7 SEC-07 / D-68）：WebView 只允许留在应用自身来源。
//! 外部链接由渲染层的点击处理调用 `open_external` 交系统浏览器；任何未预期导航一律取消。
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{Runtime, Url};

/// 只允许应用自己的 origin；外部 `http(s)`、`file:`、自定义 scheme、`javascript:` 全部拒绝。
pub(crate) fn is_allowed_navigation_url(url: &Url) -> bool {
    let scheme = url.scheme();
    let host = url.host_str().unwrap_or_default();
    let prod = scheme == "tauri" && host == "localhost"
        || matches!(scheme, "http" | "https") && host == "tauri.localhost";
    let dev = cfg!(debug_assertions)
        && matches!(scheme, "http" | "https")
        && matches!(host, "localhost" | "127.0.0.1")
        && url.port() == Some(1420);
    prod || dev
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("navigation_guard")
        .on_navigation(|_webview, url| is_allowed_navigation_url(url))
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allowed(raw: &str) -> bool {
        is_allowed_navigation_url(&Url::parse(raw).expect("合法 URL"))
    }

    #[test]
    fn app_origins_are_allowed() {
        assert!(allowed("tauri://localhost/index.html"));
        assert!(allowed("http://tauri.localhost/index.html#/"));
        assert!(allowed("https://tauri.localhost/note/a"));
        assert!(allowed("http://localhost:1420/"));
    }

    #[test]
    fn external_and_dangerous_schemes_are_blocked() {
        for raw in [
            "https://evil.example/",
            "http://localhost.evil.example/",
            "file:///C:/Windows/win.ini",
            "javascript:alert(1)",
            "data:text/html,hello",
            "mailto:a@b.example",
            "tauri://evil.example/",
            "http://localhost:9999/",
        ] {
            assert!(!allowed(raw), "不应放行导航：{raw}");
        }
    }
}
