/**
 * 최근 주고받은 파일 기록 관리 (IndexedDB 로컬 저장 + 메모리 Blob 폴백)
 * - 사진 썸네일, MP4/MOV 인라인 재생, PDF 보기/다운로드 지원
 * - 새로고침 후에도 최근 파일 기록 유지 (대용량 초과 시 세션 내 메모리만 유지)
 */

import { HISTORY_CONFIG } from "../config.js";

const DB_NAME = "airlocal_history_db";
const STORE_NAME = "files";
const DB_VERSION = 1;

function openDb() {
  return new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) {
      reject(new Error("IndexedDB 미지원 브라우저"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
        store.createIndex("timestamp", "timestamp", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export class HistoryManager {
  constructor() {
    this.items = []; // { ...meta, objectUrl, blob? }
    this.dbPromise = openDb().catch(() => null);
  }

  async load() {
    const db = await this.dbPromise;
    if (!db) return this.items;

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const store = tx.objectStore(STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => {
          const rows = (req.result || []).sort(
            (a, b) => (b.timestamp || 0) - (a.timestamp || 0)
          );
          this.items = rows.slice(0, HISTORY_CONFIG.maxItems).map((row) => ({
            id: row.id,
            direction: row.direction,
            mode: row.mode || "p2p",
            peerName: row.peerName,
            fileName: row.fileName,
            fileType: row.fileType,
            fileSize: row.fileSize,
            timestamp: row.timestamp,
            persisted: true,
            hasBlob: Boolean(row.blob),
            objectUrl: row.blob ? URL.createObjectURL(row.blob) : null,
            downloadUrl: row.downloadUrl || null,
          }));
          resolve(this.items);
        };
        req.onerror = () => resolve(this.items);
      } catch {
        resolve(this.items);
      }
    });
  }

  async add(entry) {
    const {
      id,
      direction,
      mode = "p2p",
      peerName,
      fileName,
      fileType,
      fileSize,
      blob = null,
      downloadUrl = null,
      timestamp = Date.now(),
    } = entry;

    const objectUrl = blob ? URL.createObjectURL(blob) : null;
    const canPersist =
      blob && fileSize <= HISTORY_CONFIG.maxSaveFileSizeBytes;

    const viewItem = {
      id,
      direction,
      mode,
      peerName,
      fileName,
      fileType: fileType || "application/octet-stream",
      fileSize,
      timestamp,
      persisted: Boolean(canPersist),
      hasBlob: Boolean(blob),
      objectUrl,
      downloadUrl,
    };

    this.items.unshift(viewItem);

    // 최대 보관 개수 초과 항목 정리
    while (this.items.length > HISTORY_CONFIG.maxItems) {
      const removed = this.items.pop();
      if (removed?.objectUrl) URL.revokeObjectURL(removed.objectUrl);
      await this._deleteFromDb(removed?.id);
    }

    // IndexedDB에 저장 (실패해도 메모리 기록은 유지)
    if (canPersist || downloadUrl) {
      const db = await this.dbPromise;
      if (db) {
        try {
          const tx = db.transaction(STORE_NAME, "readwrite");
          tx.objectStore(STORE_NAME).put({
            id,
            direction,
            mode,
            peerName,
            fileName,
            fileType: viewItem.fileType,
            fileSize,
            timestamp,
            blob: canPersist ? blob : null,
            downloadUrl,
          });
        } catch (err) {
          console.warn("[History] IndexedDB save skipped:", err);
        }
      }
    }

    return viewItem;
  }

  async remove(id) {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx >= 0) {
      const [removed] = this.items.splice(idx, 1);
      if (removed?.objectUrl) URL.revokeObjectURL(removed.objectUrl);
    }
    await this._deleteFromDb(id);
  }

  async clearAll() {
    for (const item of this.items) {
      if (item.objectUrl) URL.revokeObjectURL(item.objectUrl);
    }
    this.items = [];
    const db = await this.dbPromise;
    if (!db) return;
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).clear();
    } catch {}
  }

  async getBlob(id) {
    if (!id) return null;
    const item = this.items.find((i) => i.id === id);
    const db = await this.dbPromise;
    if (db) {
      const fromDb = await new Promise((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, "readonly");
          const req = tx.objectStore(STORE_NAME).get(id);
          req.onsuccess = () => resolve(req.result?.blob || null);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
      if (fromDb) return fromDb;
    }
    if (item?.objectUrl) {
      try {
        const res = await fetch(item.objectUrl);
        if (res.ok) return await res.blob();
      } catch {}
    }
    return null;
  }

  async _deleteFromDb(id) {
    if (!id) return;
    const db = await this.dbPromise;
    if (!db) return;
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(id);
    } catch {}
  }
}
