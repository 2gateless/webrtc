# AirLocal — 개인용 초고속 WebRTC P2P 파일 공유 PWA

같은 Google 계정으로 로그인하고 같은 와이파이에 접속한 **Windows PC, Android 폰, iPad** 사이에서 사진, PDF, MP4/MOV 동영상 등을 **서버 비용 없이** 초고속으로 주고받는 개인용 PWA입니다.

---

## 주요 특징

- **방 코드/QR 스캔 없음**: Firebase Auth(Google 로그인) + Firestore 실시간 동기화(`onSnapshot`)로 내 온라인 기기를 자동 발견
- **초고속 WebRTC P2P 전송**: Firestore는 시그널링(Offer/Answer/ICE) 교환용으로만 사용하며, 실제 파일은 기기 간 직접 전송
- **대용량 MP4 안정화**: 청크 분할(기본 64KB, `config.js`에서 256KB까지 조정 가능) + `bufferedAmount` 버퍼 제어로 메모리 부족 방지
- **선택형 클라우드 폴백**: `config.js`에서 `ENABLE_STORAGE_FALLBACK = true`로 바꾸면 '클라우드(Storage)로 보내기' 토글이 활성화됨
- **실시간 전송 상태**: 진행률(%), 전송 속도(MB/s), 남은 시간(ETA), 전송 중 화면 꺼짐 방지(Wake Lock) + 안내 배지
- **최근 주고받은 파일 기록**: IndexedDB 로컬 저장으로 사진 썸네일, MP4/MOV 인라인 재생, PDF 보기/다운로드 지원
- **모바일 우선 PWA**: Android Chrome / iPad Safari '홈 화면에 추가' 시 네이티브 앱처럼 실행
- **무빌드 정적 구조**: Vite/Webpack 빌드 없이 GitHub Pages에 바로 배포 가능

---

## 폴더 구조

```text
WebRTC/
├── index.html               # 모바일 우선 PWA 메인 화면
├── config.js                # firebaseConfig 및 전송 옵션 중앙 설정
├── manifest.json            # PWA 매니페스트 (홈 화면 추가)
├── sw.js                    # Service Worker (앱 셸 캐시)
├── firestore.rules          # Firestore 보안 규칙 (UID 본인 전용)
├── storage.rules            # (선택) Firebase Storage 보안 규칙
├── css/
│   └── styles.css           # 반응형 스타일 (라이트/다크 모드 자동 대응)
├── icons/
│   ├── icon.svg
│   ├── icon-192.png
│   ├── icon-512.png
│   └── apple-touch-icon.png
└── js/
    ├── firebase-init.js     # Firebase SDK v10.14.1 (ESM CDN) 초기화
    ├── device-utils.js      # 기기 자동 감지(Windows/Android/iPad), 포맷 유틸
    ├── presence.js          # Firestore 온라인 기기 목록 & Heartbeat
    ├── webrtc.js            # WebRTC 시그널링 + 청크/버퍼 제어 전송 엔진
    ├── storage-fallback.js  # (선택) Firebase Storage 업로드/수신함
    ├── history.js           # IndexedDB 최근 파일 기록 및 미리보기
    └── app.js               # 메인 UI 컨트롤러
```

---

## Firebase 콘솔 설정 체크리스트

### 1. 프로젝트 및 웹 앱 생성
- [ ] [Firebase 콘솔](https://console.firebase.google.com)에서 새 프로젝트 생성 (Google Analytics는 꺼도 무방)
- [ ] 프로젝트 개요 옆 `</>`(웹) 아이콘 클릭 → 앱 닉네임 입력 → **앱 등록**
- [ ] 발급된 `firebaseConfig` 객체를 복사해 저장소의 [`config.js`](config.js)에 붙여넣기

### 2. Firebase Authentication (Google 로그인) 활성화
- [ ] 좌측 메뉴 **빌드 → Authentication → 시작하기**
- [ ] **Sign-in method** 탭 → **Google** 선택 → **사용 설정** 켜기 → 지원 이메일 선택 → **저장**
- [ ] **Settings → 승인된 도메인(Authorized domains)**에 아래 도메인 추가:
  - GitHub Pages 도메인: `<본인아이디>.github.io`
  - (로컬 테스트 시) `localhost` (기본 포함됨)

### 3. Firestore Database 생성 및 보안 규칙 적용
- [ ] 좌측 메뉴 **빌드 → Firestore Database → 데이터베이스 만들기**
- [ ] 위치는 `asia-northeast3 (Seoul)` 권장, 모드는 **프로덕션 모드**로 시작
- [ ] **규칙(Rules)** 탭으로 이동하여 저장소의 [`firestore.rules`](firestore.rules) 내용을 그대로 복사해 붙여넣기 → **게시(Publish)**

> `firestore.rules`는 로그인한 사용자의 `UID`를 기준으로 `/users/{uid}/devices`, `/users/{uid}/signals`, `/users/{uid}/cloudTransfers`에만 본인 접근을 허용하며, 그 외 모든 경로는 기본 차단합니다.

### 4. (선택) Firebase Storage 클라우드 전송 모드 활성화
기본값은 `ENABLE_STORAGE_FALLBACK = false` (완전 P2P 전용)입니다.
상대 기기가 꺼져 있거나 iPad 백그라운드 전환 시 클라우드로 보내고 싶다면 아래 단계를 진행하세요:

- [ ] 좌측 메뉴 **빌드 → Storage → 시작하기** (Storage 활성화)
- [ ] **규칙(Rules)** 탭에 [`storage.rules`](storage.rules) 내용을 복사해 붙여넣기 → **게시(Publish)**
- [ ] [`config.js`](config.js)에서 `ENABLE_STORAGE_FALLBACK = true;`로 변경

---

## GitHub Pages 배포 방법

1. GitHub에서 새 저장소 생성 (예: `airlocal`)
2. 현재 폴더의 모든 파일을 저장소에 업로드(푸시):
   ```bash
   git init
   git add .
   git commit -m "Initial commit: AirLocal P2P PWA"
   git branch -M main
   git remote add origin https://github.com/<본인아이디>/airlocal.git
   git push -u origin main
   ```
3. GitHub 저장소 **Settings → Pages** 이동
4. **Build and deployment → Source**를 `Deploy from a branch`로 선택
5. Branch를 `main` / `/ (root)`로 설정하고 **Save** 클릭
6. 1~2분 후 `https://<본인아이디>.github.io/airlocal/`로 접속
7. **중요**: Firebase 콘솔 → Authentication → Settings → 승인된 도메인에 `<본인아이디>.github.io`가 등록되어 있는지 확인

---

## 기기별 사용 팁

- **iPad / iPhone (Safari)**: 공유 버튼 → **홈 화면에 추가**로 설치하면 전체 화면 앱으로 동작합니다. iOS Safari 특성상 대용량 파일 전송 중에는 화면을 켜두고 앱을 전환하지 마세요.
- **Android (Chrome)**: 주소창 메뉴 → **앱 설치** 또는 **홈 화면에 추가**.
- **Windows PC (Edge / Chrome)**: 주소창 오른쪽 **설치** 아이콘을 클릭해 데스크톱 앱처럼 쓸 수 있습니다.
- **속도 최적화**: 같은 와이파이(5GHz / Wi-Fi 6 권장)에서 테스트 시 STUN 서버로 로컬 IP를 교환한 뒤 직접 연결되므로 서버 비용 없이 고속 전송됩니다.
- **청크 크기 조정**: PC↔PC 위주로 초고속 전송이 필요하다면 `config.js`의 `WEBRTC_CONFIG.chunkSize`를 `128 * 1024` 또는 `256 * 1024`로 올려 보세요 (단, 일부 구형 모바일 브라우저는 64KB가 가장 안정적입니다).
