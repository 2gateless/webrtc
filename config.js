/**
 * 개인용 P2P 파일 공유 웹앱 (AirLocal) - 중앙 설정 파일
 *
 * 사용 방법:
 * 1. Firebase 콘솔 (https://console.firebase.google.com)에서 프로젝트 생성
 * 2. Authentication > 로그인 방법 > Google 활성화
 * 3. Firestore Database 생성 (firestore.rules 적용)
 * 4. 아래 firebaseConfig 값을 본인 프로젝트 값으로 교체
 * 5. (선택) 클라우드 백업 전송을 쓰려면 Storage 활성화 후 ENABLE_STORAGE_FALLBACK = true
 */

export const firebaseConfig = {
  apiKey: "AIzaSyCv6BbkOjswpp1kdJX16Zjf_uZaLC44pVw",
  authDomain: "webrtc-411e7.firebaseapp.com",
  projectId: "webrtc-411e7",
  storageBucket: "webrtc-411e7.firebasestorage.app",
  messagingSenderId: "461858922180",
  appId: "1:461858922180:web:c721de9f7c8c1c7b31b391",
  measurementId: "G-VWGTDNYY4J"
 };

/**
 * 선택 모드: Firebase Storage 클라우드 전송 활성화 여부
 * - false: WebRTC P2P 직접 전송만 사용 (완전 무료, 서버 저장 없음)
 * - true: '클라우드(Storage)로 보내기' 토글 표시 (상대가 오프라인이거나 iPad 백그라운드 전환 대비)
 */
export const ENABLE_STORAGE_FALLBACK = false;

/**
 * 클라우드 모드 파일 최대 용량 (MB) - Storage 사용 시 과금 방지용
 */
export const STORAGE_MAX_FILE_SIZE_MB = 200;

/**
 * WebRTC P2P 전송 튜닝 설정
 * - 같은 와이파이(LAN)에서는 STUN만으로 로컬 호스트 후보(host candidate)를 찾아
 *   초고속(수십~수백 MB/s) 직접 연결됩니다.
 */
export const WEBRTC_CONFIG = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun2.l.google.com:19302" },
  ],
  // 청크 크기: 64KB ~ 256KB 권장 (사파리/안드로이드 호환성과 속도 균형: 64KB 기본, 고성능은 128KB/256KB)
  chunkSize: 64 * 1024, // 64KB (안전하고 빠른 기본값, 대용량 PC↔PC는 128KB~256KB 가능)
  // 버퍼 제어 임계치 (DataChannel bufferedAmount 백프레셔 제어)
  maxBufferedAmount: 4 * 1024 * 1024, // 4MB 이상 쌓이면 일시 대기
  bufferedAmountLowThreshold: 1 * 1024 * 1024, // 1MB 이하로 내려가면 전송 재개
};

/**
 * 기기 온라인 상태 동기화 주기
 */
export const PRESENCE_CONFIG = {
  heartbeatIntervalMs: 20_000, // 20초마다 lastSeen 갱신
  onlineTimeoutMs: 65_000, // 65초 이내 응답이 없으면 오프라인으로 간주
};

/**
 * 최근 주고받은 파일 기록 설정 (IndexedDB 로컬 저장)
 */
export const HISTORY_CONFIG = {
  maxItems: 20, // 최대 보관 개수
  maxSaveFileSizeBytes: 300 * 1024 * 1024, // IndexedDB에 자동 보관할 단일 파일 최대 크기 (300MB)
};

/**
 * firebaseConfig가 아직 기본 플레이스홀더인지 확인
 */
export function isFirebaseConfigured() {
  return (
    firebaseConfig.apiKey &&
    !firebaseConfig.apiKey.startsWith("YOUR_") &&
    firebaseConfig.projectId &&
    !firebaseConfig.projectId.startsWith("YOUR_")
  );
}
