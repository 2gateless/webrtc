/**
 * Firebase SDK v10.14.1 (ESM CDN) 초기화 모듈
 * - 빌드 도구(Vite/Webpack) 없이 GitHub Pages에서 바로 동작합니다.
 * - ENABLE_STORAGE_FALLBACK = true 일 때만 Storage 모듈을 동적으로 로드합니다.
 */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut,
  onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getFirestore,
  collection,
  doc,
  setDoc,
  addDoc,
  updateDoc,
  deleteDoc,
  getDocs,
  onSnapshot,
  query,
  where,
  orderBy,
  serverTimestamp,
  Timestamp,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

import {
  firebaseConfig,
  ENABLE_STORAGE_FALLBACK,
  isFirebaseConfigured,
} from "../config.js";

let app = null;
let auth = null;
let db = null;
let storageModule = null;
let storage = null;

if (isFirebaseConfigured()) {
  app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  db = getFirestore(app);
}

/**
 * 선택 모드: Firebase Storage를 동적으로 로드
 */
export async function getStorageService() {
  if (!ENABLE_STORAGE_FALLBACK || !app) return null;
  if (storage && storageModule) {
    return { storage, ...storageModule };
  }
  const mod = await import(
    "https://www.gstatic.com/firebasejs/10.14.1/firebase-storage.js"
  );
  storage = mod.getStorage(app);
  storageModule = {
    ref: mod.ref,
    uploadBytesResumable: mod.uploadBytesResumable,
    getDownloadURL: mod.getDownloadURL,
    deleteObject: mod.deleteObject,
  };
  return { storage, ...storageModule };
}

export {
  app,
  auth,
  db,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut,
  onAuthStateChanged,
  collection,
  doc,
  setDoc,
  addDoc,
  updateDoc,
  deleteDoc,
  getDocs,
  onSnapshot,
  query,
  where,
  orderBy,
  serverTimestamp,
  Timestamp,
};
