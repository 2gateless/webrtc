/**
 * 선택 모드: Firebase Storage 클라우드 폴백 전송 모듈
 * - config.js의 ENABLE_STORAGE_FALLBACK = true 일 때만 활성화됨
 * - 상대 기기가 오프라인이거나 iPad Safari 백그라운드 전환으로 P2P가 끊길 때 유용
 */

import {
  db,
  collection,
  doc,
  setDoc,
  deleteDoc,
  onSnapshot,
  query,
  orderBy,
  serverTimestamp,
  getStorageService,
} from "./firebase-init.js";
import { ENABLE_STORAGE_FALLBACK, STORAGE_MAX_FILE_SIZE_MB } from "../config.js";
import { generateId, sanitizeFileName } from "./device-utils.js";

export class CloudTransferManager {
  constructor({
    uid,
    deviceId,
    getDeviceName,
    onTransferProgress,
    onCloudFilesChange,
  }) {
    this.uid = uid;
    this.deviceId = deviceId;
    this.getDeviceName = getDeviceName;
    this.onTransferProgress = onTransferProgress;
    this.onCloudFilesChange = onCloudFilesChange;

    this.collectionRef = collection(db, "users", uid, "cloudTransfers");
    this.unsubscribe = null;
  }

  isEnabled() {
    return Boolean(ENABLE_STORAGE_FALLBACK);
  }

  start() {
    if (!this.isEnabled()) return;
    const q = query(this.collectionRef, orderBy("createdAt", "desc"));
    this.unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const items = snapshot.docs.map((d) => {
          const data = d.data();
          const createdAtMs = data.createdAt?.toMillis
            ? data.createdAt.toMillis()
            : Date.now();
          return {
            ...data,
            transferId: d.id,
            createdAtMs,
          };
        });
        this.onCloudFilesChange?.(items);
      },
      (err) => {
        console.warn("[CloudTransfer] snapshot error:", err);
      }
    );
  }

  stop() {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  /**
   * 파일을 Firebase Storage에 업로드하고 Firestore 알림 문서 생성
   */
  async sendFile(file, toDeviceId = "all", peerName = "전체 기기") {
    if (!this.isEnabled()) {
      throw new Error("config.js에서 ENABLE_STORAGE_FALLBACK을 true로 설정하세요.");
    }
    const maxBytes = STORAGE_MAX_FILE_SIZE_MB * 1024 * 1024;
    if (file.size > maxBytes) {
      throw new Error(
        `클라우드 전송 최대 용량(${STORAGE_MAX_FILE_SIZE_MB}MB)을 초과했습니다.`
      );
    }

    const svc = await getStorageService();
    if (!svc) {
      throw new Error("Firebase Storage를 초기화할 수 없습니다.");
    }

    const transferId = generateId();
    const safeName = sanitizeFileName(file.name);
    const storagePath = `users/${this.uid}/transfers/${transferId}_${safeName}`;
    const storageRef = svc.ref(svc.storage, storagePath);

    const startTime = performance.now();

    return new Promise((resolve, reject) => {
      const uploadTask = svc.uploadBytesResumable(storageRef, file, {
        contentType: file.type || "application/octet-stream",
      });

      uploadTask.on(
        "state_changed",
        (snapshot) => {
          const bytesTransferred = snapshot.bytesTransferred;
          const elapsedSec = Math.max(
            0.001,
            (performance.now() - startTime) / 1000
          );
          const speedBps = bytesTransferred / elapsedSec;
          const remaining = Math.max(0, file.size - bytesTransferred);
          const etaSeconds = speedBps > 0 ? remaining / speedBps : null;
          const percent =
            file.size > 0
              ? Math.min(100, Math.round((bytesTransferred / file.size) * 100))
              : 100;

          this.onTransferProgress?.({
            transferId,
            direction: "send",
            mode: "cloud",
            peerName,
            fileName: file.name,
            fileSize: file.size,
            bytesTransferred,
            percent,
            speedBps,
            etaSeconds,
            status: "transferring",
          });
        },
        (error) => {
          this.onTransferProgress?.({
            transferId,
            direction: "send",
            mode: "cloud",
            peerName,
            fileName: file.name,
            fileSize: file.size,
            bytesTransferred: 0,
            percent: 0,
            speedBps: 0,
            etaSeconds: null,
            status: "error",
            error: error.message,
          });
          reject(error);
        },
        async () => {
          try {
            const downloadUrl = await svc.getDownloadURL(uploadTask.snapshot.ref);
            await setDoc(doc(this.collectionRef, transferId), {
              transferId,
              fromDeviceId: this.deviceId,
              fromDeviceName: this.getDeviceName(),
              toDeviceId,
              fileName: file.name.slice(0, 255),
              fileType: (file.type || "application/octet-stream").slice(0, 150),
              fileSize: file.size,
              storagePath,
              downloadUrl,
              createdAt: serverTimestamp(),
            });

            this.onTransferProgress?.({
              transferId,
              direction: "send",
              mode: "cloud",
              peerName,
              fileName: file.name,
              fileSize: file.size,
              bytesTransferred: file.size,
              percent: 100,
              speedBps:
                file.size /
                Math.max(0.001, (performance.now() - startTime) / 1000),
              etaSeconds: 0,
              status: "done",
            });

            resolve({ transferId, downloadUrl, storagePath });
          } catch (err) {
            reject(err);
          }
        }
      );
    });
  }

  /**
   * 클라우드 파일 삭제 (Storage 객체 + Firestore 알림 문서)
   */
  async deleteCloudFile(item) {
    try {
      const svc = await getStorageService();
      if (svc && item.storagePath) {
        const fileRef = svc.ref(svc.storage, item.storagePath);
        await svc.deleteObject(fileRef).catch(() => {});
      }
      await deleteDoc(doc(this.collectionRef, item.transferId));
    } catch (err) {
      console.error("[CloudTransfer] delete failed:", err);
      throw err;
    }
  }
}
