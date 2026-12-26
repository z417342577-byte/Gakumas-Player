import crypto from 'node:crypto';

export function buildObsAuthentication(password, salt, challenge) {
  if (!password && !salt && !challenge) return undefined;
  const secret = crypto.createHash('sha256').update(String(password || '') + String(salt || '')).digest('base64');
  return crypto.createHash('sha256').update(secret + String(challenge || '')).digest('base64');
}

export class ObsWebSocketClient {
  constructor({ WebSocketImpl = globalThis.WebSocket, requestTimeoutMs = 15_000, connectTimeoutMs = 20_000 } = {}) {
    if (typeof WebSocketImpl !== 'function') throw new Error('当前 Node 运行时不支持 WebSocket。');
    this.WebSocketImpl = WebSocketImpl;
    this.requestTimeoutMs = requestTimeoutMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.socket = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventWaiters = new Set();
    this.identified = false;
  }

  async connect(url = 'ws://127.0.0.1:4455', password = '', { timeoutMs = this.connectTimeoutMs } = {}) {
    if (this.socket && this.socket.readyState === 1) return this;
    const socket = new this.WebSocketImpl(url);
    this.socket = socket;
    const identified = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => finish(new Error('连接 OBS WebSocket 超时。')), timeoutMs);
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      };
      socket.addEventListener('message', event => {
        let message;
        try { message = JSON.parse(String(event.data)); }
        catch { return; }
        if (message.op === 0) {
          const auth = message.d?.authentication;
          const identify = { rpcVersion: 1 };
          if (auth) identify.authentication = buildObsAuthentication(password, auth.salt, auth.challenge);
          socket.send(JSON.stringify({ op: 1, d: identify }));
          return;
        }
        if (message.op === 2) {
          this.identified = true;
          finish(null, this);
          return;
        }
        if (message.op === 5) {
          for (const waiter of [...this.eventWaiters]) {
            if (waiter.eventType !== message.d?.eventType) continue;
            let matches = true;
            try { matches = waiter.predicate(message.d.eventData || {}); }
            catch { matches = false; }
            if (!matches) continue;
            clearTimeout(waiter.timer);
            this.eventWaiters.delete(waiter);
            waiter.resolve(message.d.eventData || {});
          }
          return;
        }
        if (message.op === 7) {
          const pending = this.pending.get(message.d?.requestId);
          if (!pending) return;
          this.pending.delete(message.d.requestId);
          clearTimeout(pending.timer);
          const status = message.d.requestStatus;
          if (!status || status.result) pending.resolve(message.d.responseData || {});
          else {
            const detail = status.comment || String(status.code);
            const error = new Error(`OBS 请求 ${pending.requestType} 失败：${detail}`);
            error.code = status.code;
            error.requestType = pending.requestType;
            pending.reject(error);
          }
        }
      });
      socket.addEventListener('error', () => finish(new Error('无法连接 OBS WebSocket，请确认 OBS 正在运行且已启用 WebSocket 服务器。')), { once: true });
      socket.addEventListener('close', event => {
        this.identified = false;
        const error = new Error(`OBS WebSocket 连接已关闭${event.code ? `（${event.code}）` : ''}。`);
        finish(error);
        for (const pending of this.pending.values()) {
          clearTimeout(pending.timer);
          pending.reject(error);
        }
        this.pending.clear();
        for (const waiter of this.eventWaiters) {
          clearTimeout(waiter.timer);
          waiter.reject(error);
        }
        this.eventWaiters.clear();
      });
    });
    try { await identified; }
    catch (error) {
      try { socket.close(); } catch {}
      throw error;
    }
    return this;
  }

  request(requestType, requestData = {}) {
    if (!this.socket || this.socket.readyState !== 1 || !this.identified) {
      return Promise.reject(new Error('OBS WebSocket 尚未连接。'));
    }
    const requestId = String(this.nextId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`OBS 请求 ${requestType} 超时。`));
      }, this.requestTimeoutMs);
      this.pending.set(requestId, { resolve, reject, timer, requestType });
      this.socket.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
    });
  }

  waitForEvent(eventType, { predicate = () => true, timeoutMs = this.requestTimeoutMs } = {}) {
    if (!this.socket || this.socket.readyState !== 1 || !this.identified) {
      return Promise.reject(new Error('OBS WebSocket 尚未连接。'));
    }
    return new Promise((resolve, reject) => {
      const waiter = { eventType, predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.eventWaiters.delete(waiter);
        reject(new Error(`等待 OBS 事件 ${eventType} 超时。`));
      }, timeoutMs);
      this.eventWaiters.add(waiter);
    });
  }

  close() {
    const socket = this.socket;
    this.socket = null;
    this.identified = false;
    if (socket) { try { socket.close(); } catch {} }
  }
}
