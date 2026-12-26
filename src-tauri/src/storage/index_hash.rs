//! 索引签名 SHA-256 工具（从 index.rs 拆出以守住 CODE-11 文件长度线）。
use sha2::{Digest, Sha256};

/// SHA-256 十六进制（sha2 0.11 的 finalize() 不再实现 LowerHex，需手动编码）。
pub(crate) fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
