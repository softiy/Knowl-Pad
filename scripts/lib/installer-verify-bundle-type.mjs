#!/usr/bin/env node
// Tauri v2.11.5 Windows bundle-type 标记判据（11.2 / D3；2027-01-01）。
// 事实：tauri build 会按 bundle 类型给载荷 exe 写入标记，产品 exe 为 UNK，NSIS 为 NSS，MSI 为 MSI；
// 三份 exe 仅差该 3 个字节。判据不是“忽略差异”，而是从产品 exe 精确构造期望载荷并做严格全字节比较：
//   1) 产品 exe 必须恰好含 1 个 __TAURI_BUNDLE_TYPE_VAR_UNK__；0 个或多个 -> 不可判定（fail）；
//   2) 期望载荷 = 产品 exe 唯一标记的 UNK 分别替换为 NSS / MSI；
//   3) 安装版 exe / 快捷方式目标必须与对应期望载荷 sha256、bytes 及逐字节完全一致；
//   4) 与产品 exe 的差异必须恰好只在该 3 字节，偏移列表与计数写入证据。
// 纯函数实现，可独立自测：node scripts/lib/installer-verify-bundle-type.mjs --self-test。
import { createHash } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const BUNDLE_TYPE_PREFIX = '__TAURI_BUNDLE_TYPE_VAR_';
export const BUNDLE_TYPE_PRODUCT_MARKER = BUNDLE_TYPE_PREFIX + 'UNK__';
export const BUNDLE_TYPE_TAGS = Object.freeze({ nsis: 'NSS', msi: 'MSI' });

const ascii = (text) => Buffer.from(text, 'ascii');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const MAX_DIFF_OFFSETS = 64;

function findOccurrences(buf, needle) {
  const out = [];
  let at = buf.indexOf(needle);
  while (at >= 0) { out.push(at); at = buf.indexOf(needle, at + 1); }
  return out;
}

function diffOffsets(a, b) {
  const min = Math.min(a.length, b.length);
  const offsets = [];
  let count = 0;
  for (let i = 0; i < min; i += 1) {
    if (a[i] !== b[i]) { count += 1; if (offsets.length < MAX_DIFF_OFFSETS) offsets.push(i); }
  }
  count += Math.abs(a.length - b.length);
  return { offsets, count, sizeEqual: a.length === b.length, truncated: count > offsets.length };
}

/** 只读产品 exe 字节：定位唯一 bundle-type 标记并构造 NSIS/MSI 期望载荷（不修改产品文件）。 */
export function inspectProductBundleType(productBuffer) {
  const markerOffsets = findOccurrences(productBuffer, ascii(BUNDLE_TYPE_PRODUCT_MARKER));
  const base = { eligible: false, reason: null, marker: BUNDLE_TYPE_PRODUCT_MARKER, markerOccurrences: markerOffsets.length, markerOffsets, productExeSha256: sha256(productBuffer), productExeBytes: productBuffer.length };
  if (markerOffsets.length !== 1) return { ...base, reason: '产品 exe 中 ' + BUNDLE_TYPE_PRODUCT_MARKER + ' 出现 ' + markerOffsets.length + ' 次（必须恰好 1 次）' };
  const markerOffset = markerOffsets[0];
  const patchOffset = markerOffset + BUNDLE_TYPE_PREFIX.length;
  const expected = {};
  for (const [kind, tag] of Object.entries(BUNDLE_TYPE_TAGS)) {
    const expectedMarker = BUNDLE_TYPE_PREFIX + tag + '__';
    const expectedBuffer = Buffer.from(productBuffer);
    ascii(expectedMarker).copy(expectedBuffer, markerOffset);
    expected[kind] = { kind, expectedMarker, expectedSha256: sha256(expectedBuffer), expectedBytes: expectedBuffer.length };
  }
  return { ...base, eligible: true, markerOffset, patchOffset, expected };
}

/** 对比安装版 exe（或快捷方式目标）与产品 exe/期望载荷；返回可直接写入证据的对象。 */
export function inspectInstalledBundlePayload(productBuffer, actualBuffer, kind) {
  const tag = BUNDLE_TYPE_TAGS[kind];
  if (!tag) throw new Error('未知 bundle 类型：' + String(kind));
  const product = inspectProductBundleType(productBuffer);
  const actualSha256 = sha256(actualBuffer);
  if (!product.eligible) {
    return {
      eligible: false, kind, reason: product.reason, productExeSha256: product.productExeSha256, productExeBytes: product.productExeBytes,
      installedExeRawSha256: actualSha256, installedExeRawBytes: actualBuffer.length, expectedSha256: null, expectedBytes: null,
      matchesExpectedBundlePayload: false, differsOnlyByBundleType: false,
      bundleTypePatch: { eligible: false, reason: product.reason, marker: product.marker, markerOccurrencesInProduct: product.markerOccurrences, markerOffsets: product.markerOffsets, expectedMarker: null, markerOffset: null, offset: null, expectedSha256: null, expectedBytes: null, actualSha256, actualBytes: actualBuffer.length, onlyMarkerBytesDiffer: false, differingByteOffsets: [], differingByteCount: null, actualMatchesExpectedBytes: false },
    };
  }
  const expectedInfo = product.expected[kind];
  const expectedBuffer = Buffer.from(productBuffer);
  ascii(expectedInfo.expectedMarker).copy(expectedBuffer, product.markerOffset);
  const diff = diffOffsets(productBuffer, actualBuffer);
  const markerLength = ascii(expectedInfo.expectedMarker).length;
  const actualMarker = actualBuffer.length >= product.markerOffset + markerLength ? actualBuffer.slice(product.markerOffset, product.markerOffset + markerLength).toString('ascii') : null;
  const actualTag = actualBuffer.length >= product.patchOffset + 3 ? actualBuffer.slice(product.patchOffset, product.patchOffset + 3).toString('ascii') : null;
  const onlyThreeOffsets = diff.sizeEqual && diff.count === 3 && diff.offsets.length === 3 && diff.offsets.every((offset) => offset >= product.patchOffset && offset < product.patchOffset + 3);
  const onlyMarkerBytesDiffer = Boolean(onlyThreeOffsets && actualTag === tag);
  const matchesExpected = actualBuffer.length === expectedBuffer.length && actualBuffer.equals(expectedBuffer);
  return {
    eligible: true, kind, tag, productExeSha256: product.productExeSha256, productExeBytes: product.productExeBytes,
    installedExeRawSha256: actualSha256, installedExeRawBytes: actualBuffer.length,
    expectedSha256: expectedInfo.expectedSha256, expectedBytes: expectedInfo.expectedBytes,
    matchesExpectedBundlePayload: matchesExpected, differsOnlyByBundleType: onlyMarkerBytesDiffer,
    bundleTypePatch: {
      eligible: true,
      marker: product.marker,
      expectedMarker: expectedInfo.expectedMarker,
      markerOccurrencesInProduct: 1,
      markerOffset: product.markerOffset,
      offset: product.patchOffset,
      expectedSha256: expectedInfo.expectedSha256,
      expectedBytes: expectedInfo.expectedBytes,
      actualSha256,
      actualBytes: actualBuffer.length,
      actualMarker,
      actualTag,
      onlyMarkerBytesDiffer,
      differingByteOffsets: diff.offsets,
      differingByteCount: diff.count,
      differingOffsetsTruncated: diff.truncated,
      sizeEqual: diff.sizeEqual,
      allOtherBytesEqual: onlyMarkerBytesDiffer,
      actualMatchesExpectedBytes: matchesExpected,
    },
  };
}

/** 纯函数自测：不读真实文件。 */
export function selfTestBundleType() {
  const failures = [];
  let total = 0;
  const expect = (name, condition) => { total += 1; if (!condition) failures.push(name); };
  const product = Buffer.concat([ascii('PREFIX:'), ascii(BUNDLE_TYPE_PRODUCT_MARKER), ascii(':SUFFIX')]);
  const info = inspectProductBundleType(product);
  expect('单标记可判定', info.eligible && info.markerOccurrences === 1 && info.markerOffset === 7 && info.patchOffset === 7 + BUNDLE_TYPE_PREFIX.length);
  const nssBuffer = Buffer.from(product);
  ascii(BUNDLE_TYPE_PREFIX + BUNDLE_TYPE_TAGS.nsis + '__').copy(nssBuffer, info.markerOffset);
  const msiBuffer = Buffer.from(product);
  ascii(BUNDLE_TYPE_PREFIX + BUNDLE_TYPE_TAGS.msi + '__').copy(msiBuffer, info.markerOffset);
  expect('期望载荷哈希由产品字节确定', info.expected.nsis.expectedSha256 === sha256(nssBuffer) && info.expected.msi.expectedSha256 === sha256(msiBuffer) && info.expected.nsis.expectedSha256 !== info.expected.msi.expectedSha256);
  const nss = inspectInstalledBundlePayload(product, nssBuffer, 'nsis');
  expect('NSIS 安装版匹配期望载荷', nss.matchesExpectedBundlePayload && nss.differsOnlyByBundleType && nss.bundleTypePatch.actualMarker === info.expected.nsis.expectedMarker);
  expect('NSIS 差异仅 3 字节且偏移正确', nss.bundleTypePatch.differingByteCount === 3 && nss.bundleTypePatch.differingByteOffsets.join(',') === [info.patchOffset, info.patchOffset + 1, info.patchOffset + 2].join(','));
  const msi = inspectInstalledBundlePayload(product, msiBuffer, 'msi');
  expect('MSI 安装版匹配期望载荷', msi.matchesExpectedBundlePayload && msi.differsOnlyByBundleType && msi.bundleTypePatch.actualTag === BUNDLE_TYPE_TAGS.msi);
  const wrongTag = inspectInstalledBundlePayload(product, msiBuffer, 'nsis');
  expect('错误 bundle-type 标记必须失败', !wrongTag.matchesExpectedBundlePayload && !wrongTag.differsOnlyByBundleType && wrongTag.bundleTypePatch.differingByteCount === 3);
  const corrupted = Buffer.from(nssBuffer); corrupted[2] ^= 0xff;
  const corruptRes = inspectInstalledBundlePayload(product, corrupted, 'nsis');
  expect('其它字节不同必须失败', !corruptRes.matchesExpectedBundlePayload && !corruptRes.differsOnlyByBundleType && corruptRes.bundleTypePatch.differingByteCount === 4);
  const resized = Buffer.concat([nssBuffer, ascii('x')]);
  expect('大小不同必须失败', !inspectInstalledBundlePayload(product, resized, 'nsis').matchesExpectedBundlePayload);
  const zero = inspectProductBundleType(ascii('no marker here'));
  expect('0 个标记不可判定', !zero.eligible && zero.markerOccurrences === 0);
  const multi = inspectProductBundleType(Buffer.concat([product, product]));
  expect('多个标记不可判定', !multi.eligible && multi.markerOccurrences === 2);
  expect('不可判定时安装版检查必须失败', !inspectInstalledBundlePayload(ascii('no marker here'), nssBuffer, 'nsis').matchesExpectedBundlePayload);
  expect('未知 bundle 类型拒绝', (() => { try { inspectInstalledBundlePayload(product, nssBuffer, 'deb'); return false; } catch { return true; } })());
  return { pass: failures.length === 0, total, passed: total - failures.length, failures };
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase() && process.argv.includes('--self-test')) {
  const result = selfTestBundleType();
  console.log('bundle-type self-test: ' + result.passed + '/' + result.total + ' 通过');
  if (result.failures.length) console.error('失败: ' + result.failures.join('; '));
  process.exit(result.pass ? 0 : 1);
}
