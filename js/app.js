/**
 * AirLocal - 메인 UI 컨트롤러
 * - Firebase Auth (Google 로그인)
 * - Firestore 실시간 기기 발견 (PresenceManager)
 * - WebRTC P2P 직접 전송 (WebRTCFileManager)
 * - 선택 모드: Firebase Storage 클라우드 폴백 (CloudTransferManager)
 * - IndexedDB 최근 전송 기록 (HistoryManager) + Wake Lock API
 */

import { ENABLE_STORAGE_FALLBACK, isFirebaseConfigured } from "../config.js";
import {
  auth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut,
  onAuthStateChanged,
} from "./firebase-init.js";
import {
  getDeviceId,
  getDeviceName,
  getPlatformIcon,
  getPlatformLabel,
  formatBytes,
  formatEta,
  formatRelativeTime,
  generateId,
} from "./device-utils.js";
import { PresenceManager } from "./presence.js";
import { WebRTCFileManager } from "./webrtc.js";
import { CloudTransferManager } from "./storage-fallback.js";
import { HistoryManager } from "./history.js";
import { createZipBlob } from "./zip.js";

const BATCH_WAIT_MS = 1100;
const SEQUENTIAL_DOWNLOAD_DELAY_MS = 700;

// --- DOM 참조 ---
const el = {
  setupScreen: document.getElementById("setupScreen"),
  authScreen: document.getElementById("authScreen"),
  mainScreen: document.getElementById("mainScreen"),
  userControls: document.getElementById("userControls"),
  userAvatar: document.getElementById("userAvatar"),
  signOutBtn: document.getElementById("signOutBtn"),
  googleSignInBtn: document.getElementById("googleSignInBtn"),
  authError: document.getElementById("authError"),

  keepAwakeBadge: document.getElementById("keepAwakeBadge"),
  keepAwakeText: document.getElementById("keepAwakeText"),

  devicesGrid: document.getElementById("devicesGrid"),
  selectAllDevicesBtn: document.getElementById("selectAllDevicesBtn"),
  myDeviceNameLabel: document.getElementById("myDeviceNameLabel"),
  editDeviceNameBtn: document.getElementById("editDeviceNameBtn"),

  selectedTargetHint: document.getElementById("selectedTargetHint"),
  cloudToggleWrapper: document.getElementById("cloudToggleWrapper"),
  cloudModeToggle: document.getElementById("cloudModeToggle"),
  transferModeBadge: document.getElementById("transferModeBadge"),
  autoDownloadCheck: document.getElementById("autoDownloadCheck"),

  dropZone: document.getElementById("dropZone"),
  fileInput: document.getElementById("fileInput"),
  pickFileBtn: document.getElementById("pickFileBtn"),

  transfersSection: document.getElementById("transfersSection"),
  transfersList: document.getElementById("transfersList"),
  clearDoneTransfersBtn: document.getElementById("clearDoneTransfersBtn"),

  cloudInboxSection: document.getElementById("cloudInboxSection"),
  cloudInboxList: document.getElementById("cloudInboxList"),

  historyList: document.getElementById("historyList"),
  downloadAllHistoryBtn: document.getElementById("downloadAllHistoryBtn"),
  clearHistoryBtn: document.getElementById("clearHistoryBtn"),

  batchDownloadBanner: document.getElementById("batchDownloadBanner"),
  batchDownloadTitle: document.getElementById("batchDownloadTitle"),
  batchZipBtn: document.getElementById("batchZipBtn"),
  batchSeqBtn: document.getElementById("batchSeqBtn"),
  batchDismissBtn: document.getElementById("batchDismissBtn"),

  previewModal: document.getElementById("previewModal"),
  previewTitle: document.getElementById("previewTitle"),
  previewBody: document.getElementById("previewBody"),
  previewDownloadBtn: document.getElementById("previewDownloadBtn"),
  previewCloseBtn: document.getElementById("previewCloseBtn"),

  renameModal: document.getElementById("renameModal"),
  renameForm: document.getElementById("renameForm"),
  renameInput: document.getElementById("renameInput"),
  renameCloseBtn: document.getElementById("renameCloseBtn"),
  renameCancelBtn: document.getElementById("renameCancelBtn"),

  toastContainer: document.getElementById("toastContainer"),
};

// --- 앱 상태 ---
const state = {
  user: null,
  devices: [],
  selectedDeviceIds: new Set(),
  transfers: new Map(), // transferId -> progress state
  cloudFiles: [],
  cloudMode: false,
  wakeLock: null,
  recentReceivedBatch: [],
  batchTimer: null,
  batchActive: false,
  batchFlushed: false,
};

let presenceMgr = null;
let webrtcMgr = null;
let cloudMgr = null;
const historyMgr = new HistoryManager();

// --- 유틸리티 ---
function showToast(message, type = "info") {
  const toast = document.createElement("div");
  toast.className = `toast ${type === "success" ? "toast-success" : type === "error" ? "toast-error" : ""}`;
  toast.textContent = message;
  el.toastContainer.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 3500);
}

function escapeHtml(str) {
  return String(str || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function makeZipFileName(count) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  return `AirLocal_${stamp}_${count}files.zip`;
}

function clickAnchorDownload(url, fileName, revokeAfterMs = 0) {
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName || "download";
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    if (revokeAfterMs > 0) {
      URL.revokeObjectURL(url);
    }
  }, Math.max(2000, revokeAfterMs));
}

async function triggerDownload(url, fileName, buttonEl = null, options = {}) {
  if (!url) return;
  const { silent = false, historyId = null } = options;
  const safeName = fileName || "download";

  // 기록에 저장된 Blob이 있으면 새 Object URL로 안전하게 다운로드
  if (historyId) {
    const blob = await historyMgr.getBlob(historyId);
    if (blob) {
      const freshUrl = URL.createObjectURL(blob);
      clickAnchorDownload(freshUrl, safeName, 15000);
      if (!silent) {
        showToast(`다운로드 요청: ${safeName}`, "success");
      }
      return;
    }
  }

  // blob:/data: 또는 동일 출처는 바로 다운로드 폴더로 저장
  const isBlobOrSameOrigin =
    url.startsWith("blob:") ||
    url.startsWith("data:") ||
    url.startsWith(window.location.origin);

  if (isBlobOrSameOrigin) {
    clickAnchorDownload(url, safeName);
    if (!silent) {
      showToast(`다운로드 요청: ${safeName}`, "success");
    }
    return;
  }

  // Firebase Storage 등 외부 URL은 Blob으로 받아와 원본 파일명으로 다운로드 폴더에 강제 저장
  const origText = buttonEl ? buttonEl.textContent : null;
  if (buttonEl) {
    buttonEl.disabled = true;
    buttonEl.textContent = "받는 중...";
  }
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    clickAnchorDownload(objectUrl, safeName, 15000);
    if (!silent) {
      showToast(`다운로드 요청: ${safeName}`, "success");
    }
  } catch (err) {
    console.warn("[Download] blob fetch failed, falling back to new tab:", err);
    window.open(url, "_blank", "noopener");
    if (!silent) {
      showToast("새 탭에서 열렸습니다. 우클릭 → 다른 이름으로 저장(Ctrl+S)하세요.");
    }
  } finally {
    if (buttonEl) {
      buttonEl.disabled = false;
      buttonEl.textContent = origText;
    }
  }
}

async function downloadItemsAsZip(items, buttonEl = null) {
  const validItems = (items || []).filter((i) => i && (i.hasBlob || i.objectUrl || i.downloadUrl));
  if (validItems.length === 0) {
    showToast("ZIP으로 묶을 파일이 없습니다.", "error");
    return false;
  }

  const origText = buttonEl ? buttonEl.textContent : null;
  if (buttonEl) {
    buttonEl.disabled = true;
    buttonEl.textContent = "ZIP 생성 중...";
  }

  try {
    const zipEntries = [];
    for (const item of validItems) {
      let blob = await historyMgr.getBlob(item.id);
      if (!blob && item.downloadUrl) {
        const res = await fetch(item.downloadUrl);
        if (res.ok) blob = await res.blob();
      }
      if (blob) {
        zipEntries.push({ name: item.fileName, blob });
      }
    }

    if (zipEntries.length === 0) {
      showToast("저장할 파일 데이터를 불러오지 못했습니다.", "error");
      return false;
    }

    const zipBlob = await createZipBlob(zipEntries);
    const zipName = makeZipFileName(zipEntries.length);
    const zipUrl = URL.createObjectURL(zipBlob);
    clickAnchorDownload(zipUrl, zipName, 30000);
    showToast(`${zipEntries.length}개 파일을 ZIP으로 다운로드합니다: ${zipName}`, "success");
    return true;
  } catch (err) {
    console.error("[ZIP] create failed:", err);
    showToast(`ZIP 생성 실패: ${err.message}`, "error");
    return false;
  } finally {
    if (buttonEl) {
      buttonEl.disabled = false;
      buttonEl.textContent = origText;
    }
  }
}

async function downloadItemsSequentially(items, buttonEl = null) {
  const validItems = (items || []).filter((i) => i && (i.hasBlob || i.objectUrl || i.downloadUrl));
  if (validItems.length === 0) return;

  const origText = buttonEl ? buttonEl.textContent : null;
  if (buttonEl) {
    buttonEl.disabled = true;
  }

  try {
    showToast(`${validItems.length}개 파일을 순차 다운로드합니다. 주소창의 "여러 파일 허용"을 확인하세요.`);
    for (let i = 0; i < validItems.length; i++) {
      const item = validItems[i];
      if (buttonEl) {
        buttonEl.textContent = `저장 중 (${i + 1}/${validItems.length})`;
      }
      await triggerDownload(
        item.objectUrl || item.downloadUrl,
        item.fileName,
        null,
        { silent: true, historyId: item.id }
      );
      if (i < validItems.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, SEQUENTIAL_DOWNLOAD_DELAY_MS));
      }
    }
    showToast(`순차 다운로드 요청 완료 (${validItems.length}개)`, "success");
  } finally {
    if (buttonEl) {
      buttonEl.disabled = false;
      buttonEl.textContent = origText;
    }
  }
}

function updateBatchBanner() {
  const count = state.recentReceivedBatch.length;
  if (count >= 2 && state.batchActive) {
    el.batchDownloadTitle.textContent = `${count}개 파일 수신 완료 — 한 번에 저장하기`;
    el.batchZipBtn.textContent = `📦 ${count}개 ZIP으로 한 번에 저장`;
    el.batchDownloadBanner.classList.remove("hidden");
  } else {
    el.batchDownloadBanner.classList.add("hidden");
  }
}

function scheduleBatchDownload() {
  clearTimeout(state.batchTimer);
  state.batchTimer = setTimeout(async () => {
    // 아직 수신 중인 전송이 남아 있으면 잠시 더 대기
    if (webrtcMgr && webrtcMgr.activeTransferCount > 0) {
      scheduleBatchDownload();
      return;
    }

    const batch = state.recentReceivedBatch.slice();
    if (batch.length === 0) return;

    if (batch.length === 1) {
      const single = batch[0];
      state.recentReceivedBatch = [];
      state.batchActive = false;
      updateBatchBanner();
      if (el.autoDownloadCheck.checked && (single.hasBlob || single.objectUrl)) {
        await triggerDownload(single.objectUrl, single.fileName, null, {
          historyId: single.id,
        });
      }
      return;
    }

    // 2개 이상 수신된 경우: 배너 표시 + 자동 다운로드 켜져 있으면 ZIP 한 개로 저장
    state.batchActive = true;
    state.batchFlushed = true;
    updateBatchBanner();
    if (el.autoDownloadCheck.checked) {
      await downloadItemsAsZip(batch, el.batchZipBtn);
    }
  }, BATCH_WAIT_MS);
}

// --- Screen Wake Lock (전송 중 화면 꺼짐 방지) ---
async function setWakeLock(active) {
  try {
    if (active) {
      el.keepAwakeBadge.classList.add("is-active");
      el.keepAwakeText.textContent =
        "전송 중입니다 — 화면을 끄거나 다른 앱으로 전환하지 마세요";
      if ("wakeLock" in navigator && !state.wakeLock) {
        state.wakeLock = await navigator.wakeLock.request("screen");
        state.wakeLock.addEventListener("release", () => {
          state.wakeLock = null;
        });
      }
    } else {
      el.keepAwakeBadge.classList.remove("is-active");
      el.keepAwakeText.textContent =
        "전송 중에는 화면을 끄거나 다른 앱으로 전환하지 마세요";
      if (state.wakeLock) {
        await state.wakeLock.release();
        state.wakeLock = null;
      }
    }
  } catch {
    // Wake Lock 미지원 브라우저(구형 iOS 등)는 조용히 무시
  }
}

// --- UI 렌더링 ---
function renderDevices() {
  const devices = state.devices;
  const myId = getDeviceId();
  el.myDeviceNameLabel.textContent = getDeviceName();

  // 더 이상 존재하지 않는 기기 선택 해제
  const existingIds = new Set(devices.map((d) => d.deviceId));
  for (const id of Array.from(state.selectedDeviceIds)) {
    if (!existingIds.has(id) || id === myId) {
      state.selectedDeviceIds.delete(id);
    }
  }

  // 다른 온라인 기기가 1대뿐이면 자동 선택 (편의성)
  const otherOnline = devices.filter((d) => !d.isSelf && d.isOnline);
  if (state.selectedDeviceIds.size === 0 && otherOnline.length === 1) {
    state.selectedDeviceIds.add(otherOnline[0].deviceId);
  }

  el.devicesGrid.innerHTML = "";

  if (devices.length === 0) {
    el.devicesGrid.innerHTML =
      '<p class="empty-state muted">접속 중인 기기를 찾는 중...</p>';
    updateTargetHint();
    return;
  }

  devices.forEach((d) => {
    const isSelected = state.selectedDeviceIds.has(d.deviceId);
    const card = document.createElement("div");
    card.className = [
      "device-card",
      d.isSelf ? "is-self" : "",
      !d.isOnline ? "is-offline" : "",
      isSelected ? "is-selected" : "",
    ]
      .filter(Boolean)
      .join(" ");

    card.innerHTML = `
      ${
        !d.isSelf && !d.isOnline
          ? `<button class="device-remove-btn" type="button" title="오프라인 기기 기록 삭제" data-remove-id="${escapeHtml(d.deviceId)}">✕</button>`
          : ""
      }
      <div class="device-top">
        <span class="device-icon">${getPlatformIcon(d.platform)}</span>
        ${
          d.isSelf
            ? '<span class="muted small">이 기기</span>'
            : '<span class="device-check">✓</span>'
        }
      </div>
      <div class="device-name">${escapeHtml(d.name || getPlatformLabel(d.platform))}</div>
      <div class="device-meta">
        <span class="online-dot ${d.isOnline ? "online" : ""}"></span>
        <span>${d.isOnline ? "온라인" : "오프라인"} • ${formatRelativeTime(d.lastSeenMs)}</span>
      </div>
    `;

    if (!d.isSelf) {
      card.addEventListener("click", (e) => {
        if (e.target.closest(".device-remove-btn")) return;
        if (state.selectedDeviceIds.has(d.deviceId)) {
          state.selectedDeviceIds.delete(d.deviceId);
        } else {
          state.selectedDeviceIds.add(d.deviceId);
        }
        renderDevices();
      });
    }

    const rmBtn = card.querySelector(".device-remove-btn");
    if (rmBtn) {
      rmBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        await presenceMgr?.removeDevice(d.deviceId);
        showToast("오프라인 기기 기록을 삭제했습니다.");
      });
    }

    el.devicesGrid.appendChild(card);
  });

  // 전체 선택 버튼 라벨 업데이트
  const targetable = state.cloudMode
    ? devices.filter((d) => !d.isSelf)
    : otherOnline;
  const allSelected =
    targetable.length > 0 &&
    targetable.every((d) => state.selectedDeviceIds.has(d.deviceId));
  el.selectAllDevicesBtn.textContent = allSelected ? "선택 해제" : "전체 선택";
  el.selectAllDevicesBtn.disabled = targetable.length === 0;

  updateTargetHint();
}

function updateTargetHint() {
  const selected = state.devices.filter((d) =>
    state.selectedDeviceIds.has(d.deviceId)
  );
  if (state.cloudMode && selected.length === 0) {
    el.selectedTargetHint.textContent =
      "클라우드 모드: 기기를 선택하지 않으면 모든 내 기기에서 받을 수 있습니다";
    return;
  }
  if (selected.length === 0) {
    el.selectedTargetHint.textContent =
      "다른 기기에서 같은 Google 계정으로 로그인하면 여기에 자동으로 나타납니다";
    return;
  }
  const names = selected.map((d) => d.name).join(", ");
  el.selectedTargetHint.textContent = `받는 기기 (${selected.length}대): ${names}`;
}

function renderTransferMode() {
  if (ENABLE_STORAGE_FALLBACK) {
    el.cloudToggleWrapper.classList.remove("hidden");
  } else {
    el.cloudToggleWrapper.classList.add("hidden");
    state.cloudMode = false;
  }

  if (state.cloudMode) {
    el.transferModeBadge.textContent = "☁️ 클라우드(Storage) 백업 전송";
    el.transferModeBadge.className = "mode-badge mode-cloud";
  } else {
    el.transferModeBadge.textContent = "⚡ WebRTC P2P 직접 전송";
    el.transferModeBadge.className = "mode-badge mode-p2p";
  }
  updateTargetHint();
}

function renderTransfers() {
  const items = Array.from(state.transfers.values()).reverse();
  if (items.length === 0) {
    el.transfersSection.classList.add("hidden");
    return;
  }
  el.transfersSection.classList.remove("hidden");
  el.transfersList.innerHTML = "";

  items.forEach((t) => {
    const div = document.createElement("div");
    div.className = [
      "transfer-item",
      t.mode === "cloud" ? "is-cloud" : "",
      t.status === "done" ? "is-done" : "",
      t.status === "error" ? "is-error" : "",
    ]
      .filter(Boolean)
      .join(" ");

    const dirLabel = t.direction === "send" ? "전송" : "수신";
    const modeLabel = t.mode === "cloud" ? "☁️" : "⚡";
    const speedMb = t.speedBps ? (t.speedBps / (1024 * 1024)).toFixed(2) : "0.00";

    let statusText = `${speedMb} MB/s • ${formatEta(t.etaSeconds)}`;
    if (t.status === "connecting") statusText = "P2P 연결 수립 중...";
    if (t.status === "done") statusText = `${dirLabel} 완료 (${speedMb} MB/s)`;
    if (t.status === "error") statusText = t.error || "전송 실패";

    div.innerHTML = `
      <div class="transfer-row">
        <span class="transfer-name">${modeLabel} [${dirLabel}] ${escapeHtml(t.fileName)} → ${escapeHtml(t.peerName || "")}</span>
        <span class="transfer-pct">${t.status === "error" ? "실패" : `${t.percent}%`}</span>
      </div>
      <div class="progress-track">
        <div class="progress-bar" style="width: ${t.status === "error" ? 100 : t.percent}%"></div>
      </div>
      <div class="transfer-stats">
        <span>${formatBytes(t.bytesTransferred || 0)} / ${formatBytes(t.fileSize || 0)}</span>
        <span>${escapeHtml(statusText)}</span>
      </div>
    `;
    el.transfersList.appendChild(div);
  });
}

function getFileCategory(fileType = "", fileName = "") {
  const lower = fileName.toLowerCase();
  if (fileType.startsWith("image/") || /\.(jpg|jpeg|png|gif|webp|bmp|heic)$/.test(lower)) {
    return "image";
  }
  if (fileType.startsWith("video/") || /\.(mp4|mov|webm|m4v)$/.test(lower)) {
    return "video";
  }
  if (fileType === "application/pdf" || lower.endsWith(".pdf")) {
    return "pdf";
  }
  return "other";
}

function openPreviewModal(item) {
  const url = item.objectUrl || item.downloadUrl;
  if (!url) {
    showToast("미리보기할 파일 데이터가 없습니다.", "error");
    return;
  }
  const category = getFileCategory(item.fileType, item.fileName);
  el.previewTitle.textContent = item.fileName;
  el.previewDownloadBtn.href = url;
  el.previewDownloadBtn.download = item.fileName;
  el.previewDownloadBtn.onclick = (e) => {
    e.preventDefault();
    triggerDownload(url, item.fileName, el.previewDownloadBtn, {
      historyId: item.id,
    });
  };
  el.previewBody.innerHTML = "";

  if (category === "image") {
    const img = document.createElement("img");
    img.src = url;
    img.alt = item.fileName;
    el.previewBody.appendChild(img);
  } else if (category === "video") {
    const video = document.createElement("video");
    video.src = url;
    video.controls = true;
    video.playsInline = true;
    video.autoplay = true;
    el.previewBody.appendChild(video);
  } else if (category === "pdf") {
    const iframe = document.createElement("iframe");
    iframe.src = url;
    iframe.title = item.fileName;
    el.previewBody.appendChild(iframe);
  } else {
    el.previewBody.innerHTML =
      '<p class="muted">이 파일 형식은 미리보기를 지원하지 않습니다. 상단의 다운로드 버튼을 눌러주세요.</p>';
  }

  el.previewModal.classList.remove("hidden");
}

function closePreviewModal() {
  el.previewModal.classList.add("hidden");
  el.previewBody.innerHTML = "";
}

function renderHistory() {
  const items = historyMgr.items;
  el.historyList.innerHTML = "";

  if (items.length === 0) {
    el.downloadAllHistoryBtn.classList.add("hidden");
    el.historyList.innerHTML =
      '<p class="empty-state muted">아직 주고받은 파일이 없습니다.</p>';
    return;
  }

  const receivedDownloadable = items.filter(
    (i) => i.direction === "received" && (i.hasBlob || i.objectUrl || i.downloadUrl)
  );
  if (receivedDownloadable.length >= 2) {
    el.downloadAllHistoryBtn.textContent = `📦 받은 파일 ZIP 저장 (${receivedDownloadable.length})`;
    el.downloadAllHistoryBtn.classList.remove("hidden");
  } else {
    el.downloadAllHistoryBtn.classList.add("hidden");
  }

  items.forEach((item) => {
    const url = item.objectUrl || item.downloadUrl;
    const category = getFileCategory(item.fileType, item.fileName);
    const row = document.createElement("div");
    row.className = "history-item";

    let thumbHtml = "📄";
    if (category === "image" && url) {
      thumbHtml = `<img src="${escapeHtml(url)}" alt="${escapeHtml(item.fileName)}" loading="lazy" />`;
    } else if (category === "video" && url) {
      thumbHtml = `<video src="${escapeHtml(url)}#t=0.5" muted playsinline preload="metadata"></video>`;
    } else if (category === "pdf") {
      thumbHtml = "📕";
    } else if (category === "video") {
      thumbHtml = "🎬";
    } else if (category === "image") {
      thumbHtml = "🖼️";
    }

    const dirBadge = item.direction === "sent" ? "보냄" : "받음";
    const modeIcon = item.mode === "cloud" ? "☁️" : "⚡";

    row.innerHTML = `
      <div class="history-thumb" title="미리보기">${thumbHtml}</div>
      <div class="history-info">
        <div class="history-title">${escapeHtml(item.fileName)}</div>
        <div class="history-meta">
          <span>${modeIcon} ${dirBadge}</span>
          <span>• ${escapeHtml(item.peerName || "")}</span>
          <span>• ${formatBytes(item.fileSize)}</span>
          <span>• ${formatRelativeTime(item.timestamp)}</span>
        </div>
      </div>
      <div class="history-actions">
        ${
          url && (category === "image" || category === "video" || category === "pdf")
            ? `<button class="btn btn-outline btn-sm" data-action="preview" type="button">${
                category === "video" ? "재생" : "보기"
              }</button>`
            : ""
        }
        ${
          url
            ? `<button class="btn btn-primary btn-sm" data-action="download" type="button">다운로드</button>`
            : ""
        }
        <button class="btn btn-ghost btn-sm" data-action="delete" type="button" title="기록 삭제">✕</button>
      </div>
    `;

    row.querySelector(".history-thumb")?.addEventListener("click", () => {
      if (url) openPreviewModal(item);
    });
    row.querySelector('[data-action="preview"]')?.addEventListener("click", () => {
      openPreviewModal(item);
    });
    row.querySelector('[data-action="download"]')?.addEventListener("click", (e) => {
      triggerDownload(url, item.fileName, e.currentTarget, {
        historyId: item.id,
      });
    });
    row.querySelector('[data-action="delete"]')?.addEventListener("click", async () => {
      await historyMgr.remove(item.id);
      renderHistory();
    });

    el.historyList.appendChild(row);
  });
}

function renderCloudInbox() {
  if (!ENABLE_STORAGE_FALLBACK) {
    el.cloudInboxSection.classList.add("hidden");
    return;
  }
  const myId = getDeviceId();
  const visible = state.cloudFiles.filter(
    (f) => f.toDeviceId === "all" || f.toDeviceId === myId || f.fromDeviceId === myId
  );
  if (visible.length === 0) {
    el.cloudInboxSection.classList.add("hidden");
    return;
  }
  el.cloudInboxSection.classList.remove("hidden");
  el.cloudInboxList.innerHTML = "";

  visible.forEach((f) => {
    const category = getFileCategory(f.fileType, f.fileName);
    const row = document.createElement("div");
    row.className = "history-item";
    row.innerHTML = `
      <div class="history-thumb">☁️</div>
      <div class="history-info">
        <div class="history-title">${escapeHtml(f.fileName)}</div>
        <div class="history-meta">
          <span>보낸 기기: ${escapeHtml(f.fromDeviceName || "내 기기")}</span>
          <span>• ${formatBytes(f.fileSize)}</span>
          <span>• ${formatRelativeTime(f.createdAtMs)}</span>
        </div>
      </div>
      <div class="history-actions">
        ${
          category === "image" || category === "video" || category === "pdf"
            ? `<button class="btn btn-outline btn-sm" data-action="preview" type="button">보기</button>`
            : ""
        }
        <button class="btn btn-primary btn-sm" data-action="download" type="button">다운로드</button>
        <button class="btn btn-danger btn-sm" data-action="delete" type="button">삭제</button>
      </div>
    `;

    row.querySelector('[data-action="download"]')?.addEventListener("click", (e) => {
      triggerDownload(f.downloadUrl, f.fileName, e.currentTarget);
    });

    row.querySelector('[data-action="preview"]')?.addEventListener("click", () => {
      openPreviewModal({
        fileName: f.fileName,
        fileType: f.fileType,
        downloadUrl: f.downloadUrl,
      });
    });

    row.querySelector('[data-action="delete"]')?.addEventListener("click", async () => {
      try {
        await cloudMgr?.deleteCloudFile(f);
        showToast("클라우드 파일을 삭제했습니다.", "success");
      } catch (err) {
        showToast(`삭제 실패: ${err.message}`, "error");
      }
    });

    el.cloudInboxList.appendChild(row);
  });
}

// --- 파일 전송 처리 ---
async function handleFilesSelected(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  const selectedDevices = state.devices.filter((d) =>
    state.selectedDeviceIds.has(d.deviceId)
  );

  // 클라우드(Storage) 폴백 모드
  if (state.cloudMode && ENABLE_STORAGE_FALLBACK) {
    const targets =
      selectedDevices.length > 0
        ? selectedDevices
        : [{ deviceId: "all", name: "전체 기기" }];

    setWakeLock(true);
    try {
      for (const file of files) {
        for (const target of targets) {
          await cloudMgr.sendFile(file, target.deviceId, target.name);
        }
        await historyMgr.add({
          id: generateId(),
          direction: "sent",
          mode: "cloud",
          peerName: targets.map((t) => t.name).join(", "),
          fileName: file.name,
          fileType: file.type,
          fileSize: file.size,
          blob: file,
        });
        renderHistory();
      }
      showToast(`클라우드 업로드 완료 (${files.length}개)`, "success");
    } catch (err) {
      showToast(`클라우드 전송 실패: ${err.message}`, "error");
    } finally {
      setWakeLock(false);
    }
    return;
  }

  // 기본 WebRTC P2P 직접 전송 모드
  if (selectedDevices.length === 0) {
    showToast("먼저 위에서 보낼 기기를 선택해 주세요.", "error");
    return;
  }

  const offlineTargets = selectedDevices.filter((d) => !d.isOnline);
  if (offlineTargets.length > 0) {
    showToast(
      `${offlineTargets.map((d) => d.name).join(", ")} 기기가 오프라인입니다.`,
      "error"
    );
    return;
  }

  setWakeLock(true);
  try {
    await Promise.allSettled(
      selectedDevices.map((device) => webrtcMgr.sendFilesToDevice(device, files))
    ).then(async (results) => {
      const successCount = results.filter((r) => r.status === "fulfilled").length;
      const failCount = results.length - successCount;

      if (successCount > 0) {
        const peerNames = selectedDevices
          .filter((_, idx) => results[idx].status === "fulfilled")
          .map((d) => d.name)
          .join(", ");

        for (const file of files) {
          await historyMgr.add({
            id: generateId(),
            direction: "sent",
            mode: "p2p",
            peerName: peerNames,
            fileName: file.name,
            fileType: file.type,
            fileSize: file.size,
            blob: file,
          });
        }
        renderHistory();
        showToast(
          `${successCount}대 기기로 파일 ${files.length}개 전송 완료!`,
          "success"
        );
      }

      if (failCount > 0) {
        const firstErr = results.find((r) => r.status === "rejected")?.reason;
        showToast(firstErr?.message || `${failCount}대 기기 전송 실패`, "error");
      }
    });
  } finally {
    setWakeLock(false);
  }
}

// --- 로그인 후 세션 초기화 ---
async function startSession(user) {
  state.user = user;
  el.authScreen.classList.add("hidden");
  el.mainScreen.classList.remove("hidden");
  el.userControls.classList.remove("hidden");
  el.userAvatar.src = user.photoURL || "";
  el.userAvatar.title = user.email || user.displayName || "";

  renderTransferMode();
  await historyMgr.load();
  renderHistory();

  // 1. 기기 온라인 상태 동기화 시작
  presenceMgr = new PresenceManager(user.uid, (devices) => {
    state.devices = devices;
    renderDevices();
  });
  await presenceMgr.start();

  // 2. WebRTC P2P 시그널링 및 수신 대기 시작
  webrtcMgr = new WebRTCFileManager({
    uid: user.uid,
    deviceId: getDeviceId(),
    getDeviceName,
    onTransferProgress: (info) => {
      if (info.remove) {
        state.transfers.delete(info.transferId);
      } else {
        state.transfers.set(info.transferId, info);
      }
      renderTransfers();
    },
    onFileReceived: async (received) => {
      const saved = await historyMgr.add(received);
      renderHistory();
      showToast(`파일 수신 완료: ${received.fileName}`, "success");
      if (state.batchFlushed) {
        state.recentReceivedBatch = [];
        state.batchFlushed = false;
      }
      state.recentReceivedBatch.push(saved);
      if (state.recentReceivedBatch.length >= 2) {
        state.batchActive = true;
        updateBatchBanner();
      }
      scheduleBatchDownload();
    },
    onStatusChange: ({ activeTransfers }) => {
      setWakeLock(activeTransfers > 0);
    },
  });
  webrtcMgr.start();

  // 3. 선택 모드: Firebase Storage 클라우드 전송 시작
  cloudMgr = new CloudTransferManager({
    uid: user.uid,
    deviceId: getDeviceId(),
    getDeviceName,
    onTransferProgress: (info) => {
      state.transfers.set(info.transferId, info);
      renderTransfers();
    },
    onCloudFilesChange: (items) => {
      state.cloudFiles = items;
      renderCloudInbox();
    },
  });
  cloudMgr.start();
}

async function stopSession() {
  if (presenceMgr) {
    await presenceMgr.stop();
    presenceMgr = null;
  }
  if (webrtcMgr) {
    webrtcMgr.stop();
    webrtcMgr = null;
  }
  if (cloudMgr) {
    cloudMgr.stop();
    cloudMgr = null;
  }
  state.devices = [];
  state.selectedDeviceIds.clear();
  state.transfers.clear();
  state.cloudFiles = [];
  clearTimeout(state.batchTimer);
  state.recentReceivedBatch = [];
  state.batchActive = false;
  state.batchFlushed = false;
  updateBatchBanner();
  setWakeLock(false);

  el.mainScreen.classList.add("hidden");
  el.userControls.classList.add("hidden");
  el.authScreen.classList.remove("hidden");
}

// --- 이벤트 바인딩 ---
function bindEvents() {
  // Google 로그인 (팝업 차단 시 리다이렉트 폴백)
  el.googleSignInBtn.addEventListener("click", async () => {
    el.authError.classList.add("hidden");
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
    try {
      await signInWithPopup(auth, provider);
    } catch (err) {
      if (
        err?.code === "auth/popup-blocked" ||
        err?.code === "auth/operation-not-supported-in-this-environment"
      ) {
        await signInWithRedirect(auth, provider);
      } else if (err?.code !== "auth/popup-closed-by-user") {
        el.authError.textContent = `로그인 오류: ${err.message}`;
        el.authError.classList.remove("hidden");
      }
    }
  });

  // 로그아웃
  el.signOutBtn.addEventListener("click", async () => {
    await stopSession();
    await signOut(auth);
  });

  // 전체 기기 선택 토글
  el.selectAllDevicesBtn.addEventListener("click", () => {
    const targetable = state.cloudMode
      ? state.devices.filter((d) => !d.isSelf)
      : state.devices.filter((d) => !d.isSelf && d.isOnline);
    const allSelected =
      targetable.length > 0 &&
      targetable.every((d) => state.selectedDeviceIds.has(d.deviceId));
    state.selectedDeviceIds.clear();
    if (!allSelected) {
      targetable.forEach((d) => state.selectedDeviceIds.add(d.deviceId));
    }
    renderDevices();
  });

  // 기기 이름 수정 모달
  el.editDeviceNameBtn.addEventListener("click", () => {
    el.renameInput.value = getDeviceName();
    el.renameModal.classList.remove("hidden");
    setTimeout(() => el.renameInput.focus(), 50);
  });
  const closeRename = () => el.renameModal.classList.add("hidden");
  el.renameCloseBtn.addEventListener("click", closeRename);
  el.renameCancelBtn.addEventListener("click", closeRename);
  el.renameModal.querySelector(".modal-backdrop").addEventListener("click", closeRename);
  el.renameForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const newName = el.renameInput.value.trim();
    if (!newName) return;
    await presenceMgr?.renameDevice(newName);
    el.myDeviceNameLabel.textContent = newName;
    closeRename();
    showToast(`기기 이름이 "${newName}"(으)로 변경되었습니다.`, "success");
  });

  // 클라우드 전송 토글
  el.cloudModeToggle.addEventListener("change", (e) => {
    state.cloudMode = e.target.checked;
    renderTransferMode();
    renderDevices();
  });

  // 파일 선택 & 드래그 앤 드롭
  el.pickFileBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    el.fileInput.click();
  });
  el.dropZone.addEventListener("click", () => el.fileInput.click());
  el.dropZone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      el.fileInput.click();
    }
  });
  el.fileInput.addEventListener("change", (e) => {
    handleFilesSelected(e.target.files);
    el.fileInput.value = "";
  });

  ["dragenter", "dragover"].forEach((evtName) => {
    el.dropZone.addEventListener(evtName, (e) => {
      e.preventDefault();
      el.dropZone.classList.add("drag-over");
    });
  });
  ["dragleave", "drop"].forEach((evtName) => {
    el.dropZone.addEventListener(evtName, (e) => {
      e.preventDefault();
      el.dropZone.classList.remove("drag-over");
    });
  });
  el.dropZone.addEventListener("drop", (e) => {
    const dt = e.dataTransfer;
    if (dt?.files?.length) {
      handleFilesSelected(dt.files);
    }
  });

  // 완료 전송 항목 정리
  el.clearDoneTransfersBtn.addEventListener("click", () => {
    for (const [id, info] of state.transfers.entries()) {
      if (info.status === "done" || info.status === "error") {
        state.transfers.delete(id);
      }
    }
    renderTransfers();
  });

  // 여러 파일 일괄 다운로드 배너 버튼
  el.batchZipBtn.addEventListener("click", async () => {
    await downloadItemsAsZip(state.recentReceivedBatch, el.batchZipBtn);
  });
  el.batchSeqBtn.addEventListener("click", async () => {
    await downloadItemsSequentially(state.recentReceivedBatch, el.batchSeqBtn);
  });
  el.batchDismissBtn.addEventListener("click", () => {
    clearTimeout(state.batchTimer);
    state.recentReceivedBatch = [];
    state.batchActive = false;
    updateBatchBanner();
  });

  // 기록 내 받은 파일 전체 ZIP 저장
  el.downloadAllHistoryBtn.addEventListener("click", async () => {
    const received = historyMgr.items.filter(
      (i) => i.direction === "received" && (i.hasBlob || i.objectUrl || i.downloadUrl)
    );
    await downloadItemsAsZip(received, el.downloadAllHistoryBtn);
  });

  // 기록 비우기
  el.clearHistoryBtn.addEventListener("click", async () => {
    await historyMgr.clearAll();
    renderHistory();
    showToast("최근 파일 기록을 비웠습니다.");
  });

  // 미리보기 모달 닫기
  el.previewCloseBtn.addEventListener("click", closePreviewModal);
  el.previewModal.querySelector(".modal-backdrop").addEventListener("click", closePreviewModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closePreviewModal();
      closeRename();
    }
  });
}

// --- Service Worker 등록 ---
function registerServiceWorker() {
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch((err) => {
        console.warn("[SW] registration failed:", err);
      });
    });
  }
}

// --- 앱 부트스트랩 ---
async function init() {
  bindEvents();
  registerServiceWorker();

  if (!isFirebaseConfigured()) {
    el.setupScreen.classList.remove("hidden");
    return;
  }

  try {
    await getRedirectResult(auth);
  } catch (err) {
    console.warn("[Auth] redirect result error:", err);
  }

  onAuthStateChanged(auth, async (user) => {
    if (user) {
      await startSession(user);
    } else {
      await stopSession();
    }
  });
}

init();
