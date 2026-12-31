/**
 * WebRTC P2P 직접 파일 전송 엔진
 * - Firestore는 시그널링(Offer / Answer / ICE Candidate) 교환용으로만 사용
 * - 실제 파일 데이터는 서버를 거치지 않고 DataChannel로 직접 전송
 * - 대용량 MP4/MOV 지원: 청크 분할(64KB~256KB) + bufferedAmount 버퍼 제어
 * - 멀티 타겟(여러 기기 동시/순차 전송) 지원
 */

import {
  db,
  collection,
  addDoc,
  deleteDoc,
  doc,
  onSnapshot,
  query,
  where,
  serverTimestamp,
} from "./firebase-init.js";
import { WEBRTC_CONFIG } from "../config.js";
import { generateId } from "./device-utils.js";

const SIGNAL_STALE_MS = 2 * 60 * 1000; // 2분 이상 지난 시그널은 무시 및 삭제

export class WebRTCFileManager {
  constructor({
    uid,
    deviceId,
    getDeviceName,
    onTransferProgress,
    onFileReceived,
    onStatusChange,
  }) {
    this.uid = uid;
    this.deviceId = deviceId;
    this.getDeviceName = getDeviceName;
    this.onTransferProgress = onTransferProgress;
    this.onFileReceived = onFileReceived;
    this.onStatusChange = onStatusChange;

    this.signalsRef = collection(db, "users", uid, "signals");
    this.unsubscribe = null;

    // sessionId -> peer state
    this.peers = new Map();
    // transferId -> receive state
    this.receives = new Map();
    this.activeTransferCount = 0;
  }

  start() {
    const q = query(this.signalsRef, where("toDeviceId", "==", this.deviceId));
    this.unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        snapshot.docChanges().forEach((change) => {
          if (change.type !== "added") return;
          const signalDoc = change.doc;
          const data = signalDoc.data();
          this._handleSignal(signalDoc.id, data);
        });
      },
      (err) => {
        console.error("[WebRTC] signal listener error:", err);
      }
    );
  }

  stop() {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    for (const [sessionId] of this.peers) {
      this._closeSession(sessionId, false);
    }
    this.peers.clear();
    this.receives.clear();
    this._updateActiveCount();
  }

  async _sendSignal(toDeviceId, sessionId, type, payload) {
    await addDoc(this.signalsRef, {
      fromDeviceId: this.deviceId,
      fromDeviceName: this.getDeviceName(),
      toDeviceId,
      sessionId,
      type,
      payload,
      createdAt: serverTimestamp(),
    });
  }

  async _deleteSignal(signalId) {
    try {
      await deleteDoc(doc(db, "users", this.uid, "signals", signalId));
    } catch {
      // 이미 삭제되었거나 네트워크 종료 시 무시
    }
  }

  _updateActiveCount() {
    this.onStatusChange?.({
      activeTransfers: this.activeTransferCount,
      connectedSessions: Array.from(this.peers.values()).filter(
        (p) => p.dc && p.dc.readyState === "open"
      ).length,
    });
  }

  /**
   * 수신된 Firestore 시그널 처리
   */
  async _handleSignal(signalId, data) {
    // 처리 즉시 삭제해 Firestore 저장 용량 최소화
    this._deleteSignal(signalId);

    // 오래된 시그널 무시
    const createdMs = data.createdAt?.toMillis
      ? data.createdAt.toMillis()
      : Date.now();
    if (Date.now() - createdMs > SIGNAL_STALE_MS) return;

    const { fromDeviceId, fromDeviceName, sessionId, type, payload } = data;
    if (!fromDeviceId || !sessionId || !type) return;

    try {
      if (type === "offer") {
        await this._handleOffer(
          fromDeviceId,
          fromDeviceName || "다른 기기",
          sessionId,
          payload
        );
      } else if (type === "answer") {
        await this._handleAnswer(sessionId, payload);
      } else if (type === "ice") {
        await this._handleIce(sessionId, payload);
      } else if (type === "bye") {
        this._closeSession(sessionId, false);
      }
    } catch (err) {
      console.error("[WebRTC] signal handling error:", type, err);
    }
  }

  _createPeerConnection(remoteDeviceId, remoteDeviceName, sessionId, isSender) {
    const pc = new RTCPeerConnection({
      iceServers: WEBRTC_CONFIG.iceServers,
    });

    const peerState = {
      sessionId,
      remoteDeviceId,
      remoteDeviceName,
      isSender,
      pc,
      dc: null,
      pendingIce: [],
      remoteDescSet: false,
      readyPromise: null,
      resolveReady: null,
      rejectReady: null,
    };

    peerState.readyPromise = new Promise((resolve, reject) => {
      peerState.resolveReady = resolve;
      peerState.rejectReady = reject;
    });

    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      const cand = event.candidate.toJSON
        ? event.candidate.toJSON()
        : {
            candidate: event.candidate.candidate,
            sdpMid: event.candidate.sdpMid,
            sdpMLineIndex: event.candidate.sdpMLineIndex,
          };
      this._sendSignal(remoteDeviceId, sessionId, "ice", {
        candidate: cand.candidate || "",
        sdpMid: cand.sdpMid ?? null,
        sdpMLineIndex: cand.sdpMLineIndex ?? null,
      }).catch((e) => console.warn("[WebRTC] send ICE failed:", e));
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === "failed" || state === "closed") {
        peerState.rejectReady?.(new Error("WebRTC 연결이 실패하거나 종료되었습니다."));
        this._closeSession(sessionId, false);
      }
    };

    this.peers.set(sessionId, peerState);
    return peerState;
  }

  _setupDataChannel(peerState, dc) {
    peerState.dc = dc;
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = WEBRTC_CONFIG.bufferedAmountLowThreshold;

    dc.onopen = () => {
      peerState.resolveReady?.();
      this._updateActiveCount();
    };

    dc.onclose = () => {
      this._updateActiveCount();
    };

    dc.onerror = (err) => {
      console.error("[WebRTC] DataChannel error:", err);
      peerState.rejectReady?.(
        new Error("데이터 채널 오류가 발생했습니다. 같은 와이파이인지 확인하세요.")
      );
    };

    if (!peerState.isSender) {
      dc.onmessage = (event) => this._handleIncomingMessage(peerState, event.data);
    }
  }

  async _handleOffer(fromDeviceId, fromDeviceName, sessionId, payload) {
    // 기존 동일 세션이 있다면 정리
    if (this.peers.has(sessionId)) {
      this._closeSession(sessionId, false);
    }

    const peerState = this._createPeerConnection(
      fromDeviceId,
      fromDeviceName,
      sessionId,
      false
    );

    peerState.pc.ondatachannel = (event) => {
      this._setupDataChannel(peerState, event.channel);
    };

    await peerState.pc.setRemoteDescription(
      new RTCSessionDescription({ type: payload.type, sdp: payload.sdp })
    );
    peerState.remoteDescSet = true;
    await this._flushPendingIce(peerState);

    const answer = await peerState.pc.createAnswer();
    await peerState.pc.setLocalDescription(answer);

    await this._sendSignal(fromDeviceId, sessionId, "answer", {
      type: answer.type,
      sdp: answer.sdp,
    });
  }

  async _handleAnswer(sessionId, payload) {
    const peerState = this.peers.get(sessionId);
    if (!peerState) return;
    await peerState.pc.setRemoteDescription(
      new RTCSessionDescription({ type: payload.type, sdp: payload.sdp })
    );
    peerState.remoteDescSet = true;
    await this._flushPendingIce(peerState);
  }

  async _handleIce(sessionId, payload) {
    const peerState = this.peers.get(sessionId);
    if (!peerState || !payload?.candidate) return;
    const candidate = new RTCIceCandidate({
      candidate: payload.candidate,
      sdpMid: payload.sdpMid,
      sdpMLineIndex: payload.sdpMLineIndex,
    });
    if (peerState.remoteDescSet) {
      try {
        await peerState.pc.addIceCandidate(candidate);
      } catch (err) {
        console.warn("[WebRTC] addIceCandidate warning:", err);
      }
    } else {
      peerState.pendingIce.push(candidate);
    }
  }

  async _flushPendingIce(peerState) {
    while (peerState.pendingIce.length > 0) {
      const candidate = peerState.pendingIce.shift();
      try {
        await peerState.pc.addIceCandidate(candidate);
      } catch (err) {
        console.warn("[WebRTC] flush ICE warning:", err);
      }
    }
  }

  /**
   * 대상 기기에 WebRTC DataChannel 연결 수립
   */
  async _connectToPeer(targetDevice, sessionId) {
    const peerState = this._createPeerConnection(
      targetDevice.deviceId,
      targetDevice.name || "내 기기",
      sessionId,
      true
    );

    const dc = peerState.pc.createDataChannel("file-transfer", {
      ordered: true,
    });
    this._setupDataChannel(peerState, dc);

    const offer = await peerState.pc.createOffer();
    await peerState.pc.setLocalDescription(offer);

    await this._sendSignal(targetDevice.deviceId, sessionId, "offer", {
      type: offer.type,
      sdp: offer.sdp,
    });

    // 연결 타임아웃 (25초)
    await Promise.race([
      peerState.readyPromise,
      new Promise((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                `${targetDevice.name} 연결 시간 초과 (화면이 켜져 있고 앱이 열려 있는지 확인하세요)`
              )
            ),
          25_000
        )
      ),
    ]);

    return peerState;
  }

  /**
   * 선택된 여러 기기로 여러 파일을 P2P 전송
   */
  async sendFilesToDevice(targetDevice, files) {
    const sessionId = generateId();
    const firstTransferId = generateId();

    this.onTransferProgress?.({
      transferId: firstTransferId,
      direction: "send",
      mode: "p2p",
      peerName: targetDevice.name,
      fileName:
        files.length === 1
          ? files[0].name
          : `${files[0].name} 외 ${files.length - 1}개`,
      fileSize: files.reduce((acc, f) => acc + f.size, 0),
      bytesTransferred: 0,
      percent: 0,
      speedBps: 0,
      etaSeconds: null,
      status: "connecting",
    });

    let peerState;
    try {
      peerState = await this._connectToPeer(targetDevice, sessionId);
    } catch (err) {
      this.onTransferProgress?.({
        transferId: firstTransferId,
        direction: "send",
        mode: "p2p",
        peerName: targetDevice.name,
        fileName: files[0]?.name || "파일",
        fileSize: files[0]?.size || 0,
        bytesTransferred: 0,
        percent: 0,
        speedBps: 0,
        etaSeconds: null,
        status: "error",
        error: err.message,
      });
      this._closeSession(sessionId, false);
      throw err;
    }

    // 연결 준비 표시 제거용
    this.onTransferProgress?.({
      transferId: firstTransferId,
      remove: true,
    });

    try {
      for (const file of files) {
        await this._sendSingleFile(peerState, file);
      }
      // 마지막 버퍼가 모두 전송되도록 잠시 대기 후 정상 종료
      await this._waitForBufferDrain(peerState.dc);
      await this._sendSignal(targetDevice.deviceId, sessionId, "bye", {
        reason: "done",
      }).catch(() => {});
    } finally {
      setTimeout(() => this._closeSession(sessionId, false), 800);
    }
  }

  /**
   * 단일 파일을 청크 단위로 분할 전송 (bufferedAmount 백프레셔 제어 포함)
   */
  async _sendSingleFile(peerState, file) {
    const { dc, remoteDeviceName } = peerState;
    const transferId = generateId();
    const chunkSize = WEBRTC_CONFIG.chunkSize;
    const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));

    this.activeTransferCount++;
    this._updateActiveCount();

    const startTime = performance.now();
    let lastEmitTime = 0;

    const emit = (bytesTransferred, status = "transferring", error = null) => {
      const elapsedSec = Math.max(0.001, (performance.now() - startTime) / 1000);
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
        mode: "p2p",
        peerName: remoteDeviceName,
        fileName: file.name,
        fileSize: file.size,
        bytesTransferred,
        percent,
        speedBps,
        etaSeconds,
        status,
        error,
      });
    };

    try {
      // 1. 메타데이터 전송
      dc.send(
        JSON.stringify({
          kind: "meta",
          transferId,
          fileName: file.name,
          fileType: file.type || "application/octet-stream",
          fileSize: file.size,
          totalChunks,
          chunkSize,
        })
      );

      emit(0, "transferring");

      // 2. 청크 분할 전송 (메모리 절약을 위해 file.slice로 그때그때 읽기)
      let offset = 0;
      while (offset < file.size) {
        if (dc.readyState !== "open") {
          throw new Error("전송 중 연결이 끊어졌습니다.");
        }

        // 버퍼 제어: maxBufferedAmount 초과 시 bufferedamountlow 이벤트 대기
        if (dc.bufferedAmount > WEBRTC_CONFIG.maxBufferedAmount) {
          await this._waitForBufferLow(dc);
        }

        const end = Math.min(offset + chunkSize, file.size);
        const sliceBuffer = await file.slice(offset, end).arrayBuffer();
        dc.send(sliceBuffer);
        offset = end;

        const now = performance.now();
        if (now - lastEmitTime > 120 || offset >= file.size) {
          lastEmitTime = now;
          emit(offset, "transferring");
        }
      }

      // 3. 완료 신호 전송
      dc.send(
        JSON.stringify({
          kind: "done",
          transferId,
        })
      );

      emit(file.size, "done");
    } catch (err) {
      emit(0, "error", err.message);
      throw err;
    } finally {
      this.activeTransferCount = Math.max(0, this.activeTransferCount - 1);
      this._updateActiveCount();
    }
  }

  _waitForBufferLow(dc) {
    return new Promise((resolve, reject) => {
      if (dc.readyState !== "open") {
        reject(new Error("데이터 채널이 닫혔습니다."));
        return;
      }
      if (dc.bufferedAmount <= WEBRTC_CONFIG.bufferedAmountLowThreshold) {
        resolve();
        return;
      }

      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        dc.removeEventListener("bufferedamountlow", onLow);
        clearTimeout(timer);
        resolve();
      };
      const onLow = () => done();
      // 구형 사파리 등 bufferedamountlow 미발생 대비 폴백 타이머
      const timer = setTimeout(() => {
        if (dc.bufferedAmount <= WEBRTC_CONFIG.maxBufferedAmount) {
          done();
        } else {
          dc.removeEventListener("bufferedamountlow", onLow);
          this._waitForBufferLow(dc).then(resolve, reject);
        }
      }, 60);

      dc.addEventListener("bufferedamountlow", onLow);
    });
  }

  _waitForBufferDrain(dc) {
    return new Promise((resolve) => {
      if (!dc || dc.readyState !== "open" || dc.bufferedAmount === 0) {
        resolve();
        return;
      }
      const start = Date.now();
      const check = () => {
        if (
          dc.readyState !== "open" ||
          dc.bufferedAmount === 0 ||
          Date.now() - start > 10_000
        ) {
          resolve();
        } else {
          setTimeout(check, 50);
        }
      };
      check();
    });
  }

  /**
   * 수신 데이터 처리 (메타 JSON / 바이너리 청크 / 완료 JSON)
   */
  _handleIncomingMessage(peerState, data) {
    if (typeof data === "string") {
      try {
        const msg = JSON.parse(data);
        if (msg.kind === "meta") {
          const rx = {
            transferId: msg.transferId,
            sessionId: peerState.sessionId,
            peerName: peerState.remoteDeviceName,
            fileName: msg.fileName || "received-file",
            fileType: msg.fileType || "application/octet-stream",
            fileSize: Number(msg.fileSize) || 0,
            chunks: [],
            receivedBytes: 0,
            startTime: performance.now(),
            lastEmitTime: 0,
          };
          peerState.currentReceiveId = msg.transferId;
          this.receives.set(msg.transferId, rx);
          this.activeTransferCount++;
          this._updateActiveCount();
          this._emitReceiveProgress(rx, "transferring");
        } else if (msg.kind === "done") {
          this._finalizeReceive(msg.transferId);
        }
      } catch (err) {
        console.error("[WebRTC] invalid JSON control message:", err);
      }
      return;
    }

    // 바이너리 청크 조립
    const rxId = peerState.currentReceiveId;
    const rx = this.receives.get(rxId);
    if (!rx) return;

    const buffer = data instanceof ArrayBuffer ? data : data.buffer;
    rx.chunks.push(buffer);
    rx.receivedBytes += buffer.byteLength;

    const now = performance.now();
    if (now - rx.lastEmitTime > 120 || rx.receivedBytes >= rx.fileSize) {
      rx.lastEmitTime = now;
      this._emitReceiveProgress(rx, "transferring");
    }
  }

  _emitReceiveProgress(rx, status = "transferring", error = null) {
    const elapsedSec = Math.max(0.001, (performance.now() - rx.startTime) / 1000);
    const speedBps = rx.receivedBytes / elapsedSec;
    const remaining = Math.max(0, rx.fileSize - rx.receivedBytes);
    const etaSeconds = speedBps > 0 ? remaining / speedBps : null;
    const percent =
      rx.fileSize > 0
        ? Math.min(100, Math.round((rx.receivedBytes / rx.fileSize) * 100))
        : 100;

    this.onTransferProgress?.({
      transferId: rx.transferId,
      direction: "receive",
      mode: "p2p",
      peerName: rx.peerName,
      fileName: rx.fileName,
      fileSize: rx.fileSize,
      bytesTransferred: rx.receivedBytes,
      percent,
      speedBps,
      etaSeconds,
      status,
      error,
    });
  }

  _finalizeReceive(transferId) {
    const rx = this.receives.get(transferId);
    if (!rx) return;
    this.receives.delete(transferId);
    this.activeTransferCount = Math.max(0, this.activeTransferCount - 1);
    this._updateActiveCount();

    const blob = new Blob(rx.chunks, { type: rx.fileType });
    rx.chunks = []; // 메모리 해제

    this._emitReceiveProgress({ ...rx, receivedBytes: blob.size }, "done");

    this.onFileReceived?.({
      id: rx.transferId,
      direction: "received",
      mode: "p2p",
      peerName: rx.peerName,
      fileName: rx.fileName,
      fileType: rx.fileType,
      fileSize: blob.size,
      blob,
      timestamp: Date.now(),
    });
  }

  _closeSession(sessionId, notifyRemote = false) {
    const peerState = this.peers.get(sessionId);
    if (!peerState) return;
    this.peers.delete(sessionId);

    if (notifyRemote) {
      this._sendSignal(peerState.remoteDeviceId, sessionId, "bye", {
        reason: "closed",
      }).catch(() => {});
    }

    try {
      peerState.dc?.close();
    } catch {}
    try {
      peerState.pc?.close();
    } catch {}
    this._updateActiveCount();
  }
}
