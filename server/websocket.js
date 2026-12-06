// Minimal WebSocket server support (RFC 6455): text messages, ping/pong and
// close. Enough for the game, without needing any npm packages.

const crypto = require('crypto');
const { EventEmitter } = require('events');

const MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 64 * 1024; // the game only sends small JSON messages (whole message, all pieces)
// Heartbeat: ping every PING_EVERY_MS; a connection we hear nothing from
// (not even the automatic pong) for DEAD_AFTER_MS is treated as gone. This
// catches players whose wifi dropped or laptop slept, which never send a close.
const PING_EVERY_MS = 10000;
const DEAD_AFTER_MS = 25000;
const MAX_UNSENT = 1024 * 1024; // bytes waiting to go out to one client before we give up on it

function acceptWebSocket(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.destroy();
    return null;
  }
  const accept = crypto.createHash('sha1').update(key + MAGIC).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  return new WebSocketConnection(socket);
}

class WebSocketConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.closed = false;
    this.lastHeard = Date.now();
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('close', () => this.finish());
    // The other side hung up without a WebSocket goodbye (browser crashed,
    // process killed): close our side too, instead of waiting for the heartbeat.
    socket.on('end', () => {
      socket.end();
      this.finish();
    });
    socket.on('error', () => this.finish());
    this.heartbeat = setInterval(() => {
      if (Date.now() - this.lastHeard > DEAD_AFTER_MS) {
        this.socket.destroy(); // gone silent: don't wait for a polite close
        this.finish();
      } else {
        this.sendFrame(0x9, Buffer.alloc(0)); // ping; browsers answer with a pong
      }
    }, PING_EVERY_MS);
  }

  onData(chunk) {
    if (this.closed) return;
    this.lastHeard = Date.now();
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (!this.closed && this.buffer.length >= 2) { // stop at once if a message handler closed us
      const b0 = this.buffer[0], b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (length > MAX_MESSAGE || !masked) return this.close(1009); // clients must mask
      if (this.buffer.length < offset + 4 + length) return; // wait for the rest

      const mask = this.buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(this.buffer.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buffer = this.buffer.subarray(offset + 4 + length);

      if (opcode === 0x8) return this.close(1000);               // close
      if (opcode === 0x9) { this.sendFrame(0xa, payload); continue; } // ping -> pong
      if (opcode === 0xa) continue;                              // pong
      if (opcode === 0x1 || opcode === 0x0) {                    // text / continuation
        // A message can come in pieces; the pieces together must stay under the limit.
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > MAX_MESSAGE) return this.close(1009);
        this.fragments.push(payload);
        if (fin) {
          const text = Buffer.concat(this.fragments).toString('utf8');
          this.fragments = [];
          this.fragmentBytes = 0;
          this.emit('message', text);
        }
        continue;
      }
      return this.close(1003); // binary or unknown: not supported
    }
  }

  send(text) {
    this.sendFrame(0x1, Buffer.from(text, 'utf8'));
  }

  sendFrame(opcode, payload) {
    if (this.closed) return;
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    if (this.socket.destroyed) return;
    // A client that stops reading would make us queue up its snapshots forever.
    if (this.socket.writableLength > MAX_UNSENT) {
      this.socket.destroy();
      this.finish();
      return;
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  close(code = 1000) {
    if (this.closed) return;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(code, 0);
    this.sendFrame(0x8, body);
    this.socket.end();
    this.finish();
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    this.fragments = [];
    this.emit('close');
  }
}

module.exports = { acceptWebSocket, WebSocketConnection };
