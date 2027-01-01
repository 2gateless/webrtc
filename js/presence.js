/**
 * Firestore 기반 기기 자동 발견 및 실시간 온라인 상태 동기화 모듈
 * - 경로: users/{uid}/devices/{deviceId}
 * - 20초마다 heartbeat 갱신, 65초 이상 미응답 기기는 오프라인 표시
 */

import {
  db,
  collection,
  doc,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  serverTimestamp,
} from "./firebase-init.js";
import { PRESENCE_CONFIG } from "../config.js";
import {
  detectPlatform,
  getDeviceId,
  getDeviceName,
  saveDeviceName,
} from "./device-utils.js";

export class PresenceManager {
  constructor(uid, onDevicesChange) {
    this.uid = uid;
    this.deviceId = getDeviceId();
    this.deviceName = getDeviceName();
    this.platform = detectPlatform().platform;
    this.onDevicesChange = onDevicesChange;

    this.devicesRef = collection(db, "users", uid, "devices");
    this.myDeviceRef = doc(db, "users", uid, "devices", this.deviceId);

    this.unsubscribe = null;
    this.heartbeatTimer = null;
    this.refreshUiTimer = null;
    this.latestDocs = [];
    this.createdAtSet = false;
    this.destroyed = false;

    this._handleVisibility = this._handleVisibility.bind(this);
    this._handlePageHide = this._handlePageHide.bind(this);
  }

  async start() {
    // 1. 실시간 기기 목록 구독을 먼저 시작해 지연 없이 현재 목록을 즉시 표시
    this.unsubscribe = onSnapshot(
      this.devicesRef,
      (snapshot) => {
        this.latestDocs = snapshot.docs.map((d) => {
          const data = d.data();
          const lastSeenMs = data.lastSeen?.toMillis
            ? data.lastSeen.toMillis()
            : Date.now();
          return {
            ...data,
            deviceId: d.id,
            lastSeenMs,
          };
        });
        this._emit();
      },
      (err) => {
        console.error("[Presence] onSnapshot error:", err);
      }
    );

    // 2. 내 기기 온라인 상태를 즉시 등록/갱신 (구독과 병렬 실행)
    this.registerOrUpdateOnline();

    // 주기적 Heartbeat
    this.heartbeatTimer = setInterval(() => {
      if (!this.destroyed && document.visibilityState === "visible") {
        this.sendHeartbeat();
      }
    }, PRESENCE_CONFIG.heartbeatIntervalMs);

    // UI상 오프라인 판정 및 "방금 전" 텍스트 갱신
    this.refreshUiTimer = setInterval(() => {
      if (!this.destroyed) this._emit();
    }, 5_000);

    document.addEventListener("visibilitychange", this._handleVisibility);
    window.addEventListener("focus", this._handleVisibility);
    window.addEventListener("pageshow", this._handleVisibility);
    window.addEventListener("online", this._handleVisibility);
    window.addEventListener("pagehide", this._handlePageHide);
    window.addEventListener("beforeunload", this._handlePageHide);
  }

  async registerOrUpdateOnline() {
    if (this.destroyed) return;
    const payload = {
      deviceId: this.deviceId,
      name: this.deviceName,
      platform: this.platform,
      online: true,
      lastSeen: serverTimestamp(),
      userAgent: (navigator.userAgent || "").slice(0, 280),
    };
    try {
      // 기존 문서가 있으면 createdAt(immutable)을 건드리지 않고 즉시 updateDoc
      await updateDoc(this.myDeviceRef, payload);
      this.createdAtSet = true;
    } catch (err) {
      // 최초 등록이거나 문서가 삭제된 경우에만 createdAt을 포함해 setDoc 생성
      if (err?.code === "not-found") {
        try {
          await setDoc(this.myDeviceRef, {
            ...payload,
            createdAt: serverTimestamp(),
          });
          this.createdAtSet = true;
        } catch (createErr) {
          console.warn("[Presence] register create error:", createErr);
        }
      } else {
        console.warn("[Presence] register/update error:", err);
      }
    }
  }

  async sendHeartbeat() {
    await this.registerOrUpdateOnline();
  }

  async renameDevice(newName) {
    const saved = saveDeviceName(newName);
    this.deviceName = saved;
    await this.registerOrUpdateOnline();
    return saved;
  }

  async markOffline() {
    try {
      await updateDoc(this.myDeviceRef, {
        online: false,
        lastSeen: serverTimestamp(),
      });
    } catch {
      // 종료 시점에는 네트워크가 이미 닫혀 있을 수 있음
    }
  }

  async removeDevice(deviceId) {
    if (!deviceId || deviceId === this.deviceId) return;
    try {
      await deleteDoc(doc(db, "users", this.uid, "devices", deviceId));
    } catch (err) {
      console.error("[Presence] removeDevice error:", err);
    }
  }

  _handleVisibility() {
    if (document.visibilityState === "visible") {
      this.registerOrUpdateOnline();
    }
  }

  _handlePageHide() {
    this.markOffline();
  }

  _emit() {
    const now = Date.now();
    const list = this.latestDocs
      .map((d) => {
        const isSelf = d.deviceId === this.deviceId;
        const isFresh = now - d.lastSeenMs <= PRESENCE_CONFIG.onlineTimeoutMs;
        const isOnline = isSelf ? true : Boolean(d.online && isFresh);
        return {
          ...d,
          isSelf,
          isOnline,
        };
      })
      .sort((a, b) => {
        // 본인 제외 온라인 기기 우선 정렬
        if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
        if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
        return (b.lastSeenMs || 0) - (a.lastSeenMs || 0);
      });

    this.onDevicesChange?.(list);
  }

  async stop() {
    this.destroyed = true;
    clearInterval(this.heartbeatTimer);
    clearInterval(this.refreshUiTimer);
    document.removeEventListener("visibilitychange", this._handleVisibility);
    window.removeEventListener("focus", this._handleVisibility);
    window.removeEventListener("pageshow", this._handleVisibility);
    window.removeEventListener("online", this._handleVisibility);
    window.removeEventListener("pagehide", this._handlePageHide);
    window.removeEventListener("beforeunload", this._handlePageHide);
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    await this.markOffline();
  }
}
