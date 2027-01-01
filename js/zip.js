/**
 * 순수 JS STORE 방식(무압축) ZIP 생성 유틸리티
 * - 외부 CDN/빌드 도구 없이 오프라인 PWA에서 즉시 동작합니다.
 * - 이미 압축된 사진(JPG/PNG/HEIC), 동영상(MP4/MOV), PDF 등을 빠르게 하나로 묶어
 *   브라우저의 "여러 파일 자동 다운로드 차단"을 완전히 회피합니다.
 * - UTF-8 파일명 플래그(0x0800) 지원으로 한글 파일명이 깨지지 않습니다.
 */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((Math.floor(date.getSeconds() / 2)) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function deduplicateName(name, usedNames) {
  const raw = String(name || "file").replace(/[\\/:*?"<>|]/g, "_").trim() || "file";
  if (!usedNames.has(raw.toLowerCase())) {
    usedNames.add(raw.toLowerCase());
    return raw;
  }
  const dot = raw.lastIndexOf(".");
  const base = dot > 0 ? raw.slice(0, dot) : raw;
  const ext = dot > 0 ? raw.slice(dot) : "";
  let idx = 2;
  let candidate = `${base} (${idx})${ext}`;
  while (usedNames.has(candidate.toLowerCase())) {
    idx++;
    candidate = `${base} (${idx})${ext}`;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

/**
 * [{ name: string, blob: Blob }] 배열을 ZIP Blob으로 묶어 반환합니다.
 */
export async function createZipBlob(entries) {
  const encoder = new TextEncoder();
  const usedNames = new Set();
  const parts = [];
  const centralEntries = [];
  const { dosTime, dosDate } = toDosDateTime(new Date());
  let offset = 0;

  for (const entry of entries) {
    if (!entry?.blob) continue;
    const safeName = deduplicateName(entry.name, usedNames);
    const nameBytes = encoder.encode(safeName);
    const dataBytes = new Uint8Array(await entry.blob.arrayBuffer());
    const crc = crc32(dataBytes);
    const size = dataBytes.length;

    // Local File Header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true); // Version needed to extract (2.0)
    lv.setUint16(6, 0x0800, true); // General purpose bit flag (UTF-8)
    lv.setUint16(8, 0, true); // Compression method (0 = STORE)
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true); // Compressed size
    lv.setUint32(22, size, true); // Uncompressed size
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // Extra field length
    localHeader.set(nameBytes, 30);

    parts.push(localHeader, dataBytes);

    centralEntries.push({
      nameBytes,
      crc,
      size,
      offset,
      dosTime,
      dosDate,
    });

    offset += localHeader.length + dataBytes.length;
  }

  const centralStart = offset;
  let centralSize = 0;

  for (const item of centralEntries) {
    const ch = new Uint8Array(46 + item.nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central directory header signature
    cv.setUint16(4, 20, true); // Version made by
    cv.setUint16(6, 20, true); // Version needed to extract
    cv.setUint16(8, 0x0800, true); // General purpose bit flag (UTF-8)
    cv.setUint16(10, 0, true); // Compression method (0 = STORE)
    cv.setUint16(12, item.dosTime, true);
    cv.setUint16(14, item.dosDate, true);
    cv.setUint32(16, item.crc, true);
    cv.setUint32(20, item.size, true);
    cv.setUint32(24, item.size, true);
    cv.setUint16(28, item.nameBytes.length, true);
    cv.setUint16(30, 0, true); // Extra field length
    cv.setUint16(32, 0, true); // File comment length
    cv.setUint16(34, 0, true); // Disk number start
    cv.setUint16(36, 0, true); // Internal file attributes
    cv.setUint32(38, 0, true); // External file attributes
    cv.setUint32(42, item.offset, true); // Relative offset of local header
    ch.set(item.nameBytes, 46);

    parts.push(ch);
    centralSize += ch.length;
  }

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true); // Disk number
  ev.setUint16(6, 0, true); // Central dir start disk
  ev.setUint16(8, centralEntries.length, true);
  ev.setUint16(10, centralEntries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, centralStart, true);
  ev.setUint16(20, 0, true); // Comment length
  parts.push(eocd);

  return new Blob(parts, { type: "application/zip" });
}
