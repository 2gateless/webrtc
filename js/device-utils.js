/**
 * 기기 식별 및 자동 감지 유틸리티
 * - Windows PC, Android 폰, iPad(iPadOS 13+ 포함), Mac, iPhone, Linux 자동 감지
 * - 사용자가 수정한 기기 이름은 localStorage에 영구 저장
 */

const DEVICE_ID_KEY = "airlocal_device_id";
const DEVICE_NAME_KEY = "airlocal_device_name";

/**
 * 안전한 UUID 생성 (구형 브라우저 폴백 포함)
 */
export function generateId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return (
    "id-" +
    Date.now().toString(36) +
    "-" +
    Math.random().toString(36).slice(2, 11)
  );
}

/**
 * 현재 기기의 고유 ID 반환 (최초 1회 생성 후 localStorage 유지)
 */
export function getDeviceId() {
  let id = localStorage.getItem(DEVICE_ID_KEY);
  if (!id) {
    id = generateId();
    localStorage.setItem(DEVICE_ID_KEY, id);
  }
  return id;
}

/**
 * 플랫폼 자동 감지 (iPadOS 13+ 데스크톱 UA 대응)
 */
export function detectPlatform() {
  const ua = navigator.userAgent || "";
  const platform = navigator.platform || "";
  const maxTouchPoints = navigator.maxTouchPoints || 0;

  // iPadOS 13+는 기본적으로 Macintosh로 보고되므로 터치 포인트로 구분
  if (
    /iPad/i.test(ua) ||
    (platform === "MacIntel" && maxTouchPoints > 1) ||
    (/Macintosh/i.test(ua) && maxTouchPoints > 1)
  ) {
    return { platform: "ipad", defaultName: "iPad" };
  }
  if (/iPhone/i.test(ua)) {
    return { platform: "ios", defaultName: "iPhone" };
  }
  if (/Android/i.test(ua)) {
    return { platform: "android", defaultName: "Android" };
  }
  if (/Windows/i.test(ua)) {
    return { platform: "windows", defaultName: "Windows PC" };
  }
  if (/Mac/i.test(ua)) {
    return { platform: "mac", defaultName: "Mac" };
  }
  if (/Linux/i.test(ua)) {
    return { platform: "linux", defaultName: "Linux PC" };
  }
  return { platform: "other", defaultName: "내 기기" };
}

/**
 * 현재 기기의 표시 이름 반환
 */
export function getDeviceName() {
  const saved = localStorage.getItem(DEVICE_NAME_KEY);
  if (saved && saved.trim()) return saved.trim().slice(0, 60);
  return detectPlatform().defaultName;
}

/**
 * 사용자 지정 기기 이름 저장
 */
export function saveDeviceName(name) {
  const cleaned = String(name || "").trim().slice(0, 60);
  if (!cleaned) return getDeviceName();
  localStorage.setItem(DEVICE_NAME_KEY, cleaned);
  return cleaned;
}

/**
 * 플랫폼별 아이콘(이모지/심볼) 반환
 */
export function getPlatformIcon(platform) {
  switch (platform) {
    case "windows":
      return "🖥️";
    case "mac":
      return "💻";
    case "linux":
      return "🐧";
    case "android":
      return "📱";
    case "ipad":
      return "📲";
    case "ios":
      return "📱";
    default:
      return "📡";
  }
}

/**
 * 플랫폼 한글 라벨
 */
export function getPlatformLabel(platform) {
  switch (platform) {
    case "windows":
      return "Windows PC";
    case "mac":
      return "Mac";
    case "linux":
      return "Linux";
    case "android":
      return "Android";
    case "ipad":
      return "iPad";
    case "ios":
      return "iPhone";
    default:
      return "기타 기기";
  }
}

/**
 * 파일 크기 포맷 (B, KB, MB, GB)
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1
  );
  const val = bytes / Math.pow(1024, i);
  return `${val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`;
}

/**
 * 남은 시간 포맷 (예: "12초", "1분 30초")
 */
export function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "계산 중...";
  if (seconds < 1) return "곧 완료";
  const s = Math.ceil(seconds);
  if (s < 60) return `${s}초 남음`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}분 ${rem}초 남음`;
  const h = Math.floor(m / 60);
  return `${h}시간 ${m % 60}분 남음`;
}

/**
 * 상대 시간 포맷 (예: "방금 전", "1분 전")
 */
export function formatRelativeTime(timestampMs) {
  if (!timestampMs) return "-";
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 10) return "방금 전";
  if (diffSec < 60) return `${diffSec}초 전`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}분 전`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}시간 전`;
  return new Date(timestampMs).toLocaleDateString("ko-KR");
}

/**
 * 파일명 안전화 (Storage 경로 등)
 */
export function sanitizeFileName(name) {
  return String(name || "file")
    .replace(/[\\/:*?"<>|#%]+/g, "_")
    .trim()
    .slice(0, 120);
}
