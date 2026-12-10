// Text-only RFC 6455 transport for the local CDP endpoint on Node without WebSocket.
import { createHash, randomBytes } from 'node:crypto';
import { get } from 'node:http';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 8 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });

export class LoopbackWebSocket extends EventTarget {
  static OPEN = 1;
  readyState = 0;
  buffer = Buffer.alloc(0);
  fragments = null;
  fragmentBytes = 0;

  constructor(address) {
    super();
    const url = new URL(address);
    if (url.protocol !== 'ws:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
        || url.username || url.password || url.hash) throw new Error('Expected a loopback WebSocket URL');
    const key = randomBytes(16).toString('base64');
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    this.request = get({
      hostname: url.hostname === '[::1]' ? '::1' : '127.0.0.1', port: url.port || 80,
      path: url.pathname + url.search, agent: false,
      headers: { Host: url.host, Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' },
    });
    this.request.on('error', (err) => this.finish(err));
    this.request.on('response', (res) => {
      res.destroy();
      this.finish(new Error('CDP WebSocket upgrade rejected'));
    });
    this.request.on('upgrade', (res, socket, head) => {
      this.socket = socket;
      const h = res.headers;
      if (this.readyState !== 0 || res.statusCode !== 101 || h.upgrade?.toLowerCase() !== 'websocket'
          || !h.connection?.toLowerCase().split(/\s*,\s*/).includes('upgrade') || h['sec-websocket-accept'] !== accept
          || h['sec-websocket-extensions'] !== undefined || h['sec-websocket-protocol'] !== undefined) {
        socket.destroy();
        return this.finish(new Error('Invalid CDP WebSocket handshake'));
      }
      socket.on('error', (err) => this.finish(err));
      socket.on('close', () => this.finish());
      socket.on('data', (chunk) => this.receive(chunk));
      this.readyState = LoopbackWebSocket.OPEN;
      this.dispatchEvent(new Event('open'));
      if (head.length) this.receive(head);
    });
  }

  send(text) {
    if (this.readyState !== LoopbackWebSocket.OPEN) throw new Error('WebSocket is not open');
    this.writeFrame(1, Buffer.from(text, 'utf8'));
  }

  writeFrame(opcode, payload) {
    const length = payload.length;
    if (length > MAX_MESSAGE) throw new Error('CDP WebSocket message too large');
    const extra = length < 126 ? 0 : length <= 65535 ? 2 : 8;
    const frame = Buffer.allocUnsafe(6 + extra + length);
    frame[0] = 0x80 | opcode;
    frame[1] = 0x80 | (extra === 0 ? length : extra === 2 ? 126 : 127);
    if (extra === 2) frame.writeUInt16BE(length, 2);
    if (extra === 8) frame.writeBigUInt64BE(BigInt(length), 2);
    const mask = randomBytes(4);
    mask.copy(frame, 2 + extra);
    for (let i = 0; i < length; i++) frame[6 + extra + i] = payload[i] ^ mask[i % 4];
    this.socket.write(frame);
  }

  receive(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    try {
      while (this.buffer.length >= 2 && this.readyState < 3) {
        const b = this.buffer;
        const fin = Boolean(b[0] & 0x80);
        const opcode = b[0] & 15;
        const short = b[1] & 127;
        if ((b[0] & 0x70) || (b[1] & 0x80) || ![0, 1, 8, 9, 10].includes(opcode)
            || (opcode >= 8 && (!fin || short > 125))) throw new Error('Invalid CDP WebSocket frame');
        const offset = short < 126 ? 2 : short === 126 ? 4 : 10;
        if (b.length < offset) return;
        const length = short < 126 ? short : short === 126 ? b.readUInt16BE(2) : Number(b.readBigUInt64BE(2));
        if ((short === 126 && length < 126) || (short === 127 && length <= 65535) || length > MAX_MESSAGE
            || (opcode < 8 && this.fragmentBytes + length > MAX_MESSAGE)) throw new Error('Invalid CDP WebSocket frame length');
        if (b.length < offset + length) return;
        const payload = b.subarray(offset, offset + length);
        this.buffer = b.subarray(offset + length);
        if (opcode === 8) {
          if (length === 1) throw new Error('Invalid close payload');
          if (length >= 2) {
            const code = payload.readUInt16BE(0);
            if (code < 1000 || [1004, 1005, 1006, 1015].includes(code) || (code >= 1016 && code < 3000) || code >= 5000) throw new Error('Invalid close code');
            decoder.decode(payload.subarray(2));
          }
          if (this.readyState === 1) this.startClose(payload);
          this.socket.end();
          return;
        }
        if (opcode === 9) this.writeFrame(10, payload);
        if (opcode >= 8 || this.readyState !== 1) continue;
        if ((opcode === 0) !== Boolean(this.fragments)) throw new Error('Unexpected CDP WebSocket continuation');
        if (!fin || this.fragments) {
          (this.fragments ??= []).push(payload);
          this.fragmentBytes += length;
        }
        if (fin) {
          const data = decoder.decode(this.fragments ? Buffer.concat(this.fragments, this.fragmentBytes) : payload);
          this.fragments = null;
          this.fragmentBytes = 0;
          this.dispatchEvent(Object.assign(new Event('message'), { data }));
        }
      }
    } catch (err) {
      this.finish(err);
    }
  }

  close() {
    if (this.readyState === 0) return this.finish();
    if (this.readyState !== 1) return;
    this.startClose(Buffer.alloc(0));
  }

  startClose(payload) {
    this.readyState = 2;
    this.writeFrame(8, payload);
    this.closeTimer = setTimeout(() => this.finish(), 1000);
    this.closeTimer.unref();
  }

  finish(error) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    clearTimeout(this.closeTimer);
    this.socket?.destroy();
    this.request.destroy();
    this.fragments = null;
    this.buffer = Buffer.alloc(0);
    if (error) this.dispatchEvent(Object.assign(new Event('error'), { error }));
    this.dispatchEvent(new Event('close'));
  }
}
