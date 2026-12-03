"use strict";

/**
 * External Connections (EC) protocol codec and authentication state machine.
 *
 * Adapted to ESM from got3nks/amule-ec-node v3.0.0
 * (https://github.com/got3nks/amule-ec-node).
 *
 * MIT License — Copyright (c) got3nks
 */

import { inspect } from 'node:util';
import { Socket } from "node:net";
import crypto from "node:crypto";
import { EC_OPCODES, EC_TAGS, EC_TAG_TYPES, EC_FLAGS, EC_TAGCOUNT_SENTINEL, PROTOCOL_VERSION } from "./ECDefs.mjs";
import * as ECCrypt from "./ECCrypt.mjs";
import * as ECSrp from "./ECSrp.mjs";

const DEBUG = false;

const CLIENT_NAME = "amulerr";
const CLIENT_VERSION = "1.0";

class ECProtocol {
  constructor(host = "127.0.0.1", port = 4712, password = "password", options = {}) {
    this.host = host;
    this.port = port;
    this.password = password;
    this.socket = null;
    this.bufferedData = Buffer.alloc(0);
    // Set by close() and never cleared: a closed client must not come back.
    this.closed = false;
    this.autoReconnect = options.autoReconnect !== undefined ? options.autoReconnect : true;
    this.reconnecting = false;
    this.cancelRetryDelay = null;
    this.pendingRequests = [];
    // Per-request timeout in ms (0 = disabled). Default 30s.
    this.requestTimeout = options.requestTimeout !== undefined ? options.requestTimeout : 30000;
    // Consecutive timeout counter — after 2 in a row, destroy socket to trigger reconnect
    this.consecutiveTimeouts = 0;
    this.serverCapabilities = new Set();
    this.txFlags = EC_FLAGS.EC_FLAG_BASE;
    this.offeredCapabilities = options.offeredCapabilities !== undefined
      ? options.offeredCapabilities
      : ["EC_TAG_CAN_LARGE_TAG_COUNT"];
    this.encryption = options.encryption !== undefined ? options.encryption : "require";
    this.allowLegacyAuth = options.allowLegacyAuth !== undefined ? options.allowLegacyAuth : false;
    if (!["prefer", "require", "off"].includes(this.encryption)) {
      throw new Error(`Unknown encryption option: ${this.encryption}`);
    }
    this.aead = new ECCrypt.Session();
    this.aeadTranscript = null;
    this.srpAuthenticated = null;
  }

  legacyAuthPermitted() {
    const peer = this.socket?.remoteAddress;
    if (peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1") return true;
    if (this.allowLegacyAuth === true) return true;
    return Array.isArray(this.allowLegacyAuth) &&
      (this.allowLegacyAuth.includes(this.host) || this.allowLegacyAuth.includes(peer));
  }

  get encryptionState() {
    return this.aead.ready
      ? { encrypted: true, cipher: this.aead.cipher, cipherName: this.aead.name }
      : { encrypted: false, cipher: ECCrypt.CIPHER.NONE, cipherName: null };
  }

  hasCapability(tagName) {
    return this.serverCapabilities.has(tagName);
  }

  async connect() {
    return new Promise((resolve, reject) => {
      const socket = new Socket();
      this.socket = socket;

      const onError = (err) => reject(err);
      const onClose = () => reject(new Error("Connection closed before it was established"));
      socket.once("error", onError);
      socket.once("close", onClose);

      socket.connect(this.port, this.host, () => {
        if (DEBUG) console.log("Connected to aMule EC interface");
        socket.removeListener("error", onError);
        socket.removeListener("close", onClose);
        this.setupSocketListeners(socket);
        resolve();
      });
    });
  }

  shouldReconnect() {
    return !this.closed && this.autoReconnect && !this.reconnecting;
  }

  setupSocketListeners(socket = this.socket) {
    socket.on("close", async () => {
      this.rejectPendingRequests(new Error("Connection closed"));

      if (this.shouldReconnect()) {
        console.warn("[ECProtocol] Connection closed. Attempting reconnect...");
        await this.reconnect().catch((err) =>
          console.error("[ECProtocol] Reconnect aborted:", err.message));
      }
    });

    socket.on("error", async (err) => {
      console.error("[ECProtocol] Socket error:", err.message);

      this.rejectPendingRequests(err);

      if (!socket.destroyed) socket.destroy();

      if (this.shouldReconnect()) {
        await this.reconnect().catch((e) =>
          console.error("[ECProtocol] Reconnect aborted:", e.message));
      }
    });
  }

  rejectPendingRequests(error) {
    while (this.pendingRequests.length > 0) {
      const request = this.pendingRequests.shift();
      if (this.socket) {
        this.socket.removeListener("data", request.onData);
      }
      request.reject(error);
    }
  }

  close() {
    this.closed = true;
    if (this.cancelRetryDelay) this.cancelRetryDelay();
    this.rejectPendingRequests(new Error("Connection manually closed"));
    if (this.socket) {
      this.socket.end();
      this.socket.destroy();
      this.socket = null;
    }
  }

  backoffDelay(attempt, baseMs, maxMs) {
    const ceiling = Math.min(maxMs, baseMs * 2 ** attempt);
    return Math.round(ceiling / 2 + Math.random() * (ceiling / 2));
  }

  sleep(ms) {
    return new Promise((resolve) => {
      let timer = null;
      const done = () => {
        clearTimeout(timer);
        this.cancelRetryDelay = null;
        resolve();
      };
      timer = setTimeout(done, ms);
      this.cancelRetryDelay = done;
    });
  }

  async reconnect(retries = 8, baseDelayMs = 1000, maxDelayMs = 60000) {
    if (this.reconnecting || this.closed) return false;
    this.reconnecting = true;

    if (this.socket) {
      this.rejectPendingRequests(new Error("Reconnecting"));
      this.socket.removeAllListeners();
      if (!this.socket.destroyed) {
        this.socket.destroy();
      }
      this.socket = null;
    }

    for (let i = 0; i < retries; i++) {
      if (this.closed) break;
      try {
        if (DEBUG) console.log(`[ECProtocol] Reconnection attempt ${i + 1}...`);
        await this.connect();
        if (this.closed) break;
        if (DEBUG) console.log(`[ECProtocol] Authentication attempt ${i + 1}...`);
        await this.authenticate();
        if (this.closed) break;
        console.log("[ECProtocol] Reconnected and authenticated successfully.");
        this.consecutiveTimeouts = 0;
        this.reconnecting = false;
        // Notify subclasses to clear incremental state (XOR buffers, update caches)
        if (typeof this.onReconnected === 'function') this.onReconnected();
        return true;
      } catch (err) {
        if (this.closed) break;
        console.warn(`[ECProtocol] Reconnect attempt ${i + 1} failed:`, err.message);
        if (i < retries - 1) {
          await this.sleep(this.backoffDelay(i, baseDelayMs, maxDelayMs));
        }
      }
    }

    this.reconnecting = false;
    if (this.closed) {
      if (this.socket) {
        this.socket.destroy();
        this.socket = null;
      }
      return false;
    }
    const err = new Error(`Unable to reconnect after ${retries} attempts`);
    console.error(`[ECProtocol] ${err.message}`);
    if (typeof this.onReconnectFailed === 'function') this.onReconnectFailed(err);
    return false;
  }

  writeTagCount(count) {
    const largeCount = (this.txFlags & EC_FLAGS.EC_FLAG_LARGE_TAG_COUNT) !== 0;
    if (largeCount && count >= EC_TAGCOUNT_SENTINEL) {
      const buf = Buffer.alloc(6);
      buf.writeUInt16BE(EC_TAGCOUNT_SENTINEL, 0);
      buf.writeUInt32BE(count, 2);
      return buf;
    }
    if (count > EC_TAGCOUNT_SENTINEL) {
      throw new Error(
        `Cannot encode ${count} tags without EC_TAG_CAN_LARGE_TAG_COUNT (peer did not advertise it)`
      );
    }
    const buf = Buffer.alloc(2);
    buf.writeUInt16BE(count, 0);
    return buf;
  }

  /*
   * Build a tag.
   */
  createTag(tagId, tagType, value, children = []) {
    if (tagType === undefined) throw new Error('Called createTag with undefined tagType');

    // Determine if children exist and mark the tagId accordingly (lowest bit set if there are children)
    const hasChildren = Array.isArray(children) && children.length > 0;
    // Shift tagId one bit to the left so that the lowest bit is free:
    let encodedTagId = tagId << 1;
    if (hasChildren) encodedTagId |= 1;

    // Build children block first
    let childrenContent = Buffer.alloc(0);
    let countWidth = 0;
    if (hasChildren) {
      const countBuf = this.writeTagCount(children.length);
      countWidth = countBuf.length;
      const childBuffers = children.map(c =>
        this.createTag(c.tagId, c.tagType, c.value, c.children || [])
      );
      childrenContent = Buffer.concat([countBuf, ...childBuffers]);
    }

    // Now build valueBuffer (only if the tag has its own value)
    let valueBuffer = Buffer.alloc(0);
    if (!hasChildren || value !== undefined) {
      switch (tagType) {
        case EC_TAG_TYPES.EC_TAGTYPE_STRING:
          // For strings, we use UTF-8 with a terminating null byte.
          valueBuffer = Buffer.from(value + "\0", "utf8");
          break;
        case EC_TAG_TYPES.EC_TAGTYPE_UINT32:
          valueBuffer = Buffer.alloc(4);
          valueBuffer.writeUInt32BE(value, 0);
          break;
        case EC_TAG_TYPES.EC_TAGTYPE_UINT16:
          valueBuffer = Buffer.alloc(2);
          valueBuffer.writeUInt16BE(value, 0);
          break;
        case EC_TAG_TYPES.EC_TAGTYPE_UINT8:
          valueBuffer = Buffer.alloc(1);
          valueBuffer.writeUInt8(value, 0);
          break;
        case EC_TAG_TYPES.EC_TAGTYPE_IPV4:
          const { ip, port } = value;
          const parts = ip.split('.').map(Number);
          valueBuffer = Buffer.alloc(6);

          // IP little-endian
          valueBuffer[0] = parts[0];
          valueBuffer[1] = parts[1];
          valueBuffer[2] = parts[2];
          valueBuffer[3] = parts[3];

          // Port big-endian (network order)
          valueBuffer.writeUInt16BE(port, 4);
          break;
        case EC_TAG_TYPES.EC_TAGTYPE_CUSTOM:
          if (value === undefined || value === null) {
            valueBuffer = Buffer.alloc(0);
          } else if (Buffer.isBuffer(value)) {
            valueBuffer = value;
          } else {
            throw new Error("A CUSTOM tag needs a Buffer");
          }
          break;
        case EC_TAG_TYPES.EC_TAGTYPE_HASH16:
          if (typeof value === "string") {
            // Assumes hexadecimal string format.
            valueBuffer = Buffer.from(value, "hex");
          } else if (Buffer.isBuffer(value)) {
            valueBuffer = value;
          } else {
            throw new Error("Invalid HASH16 value; expected hex string or Buffer");
          }
          break;
        default:
          throw new Error(`Unsupported tag type: 0x${tagType.toString(16)}`);
      }
    }

    // Total payload length includes children + value
    let payloadLength = childrenContent.length + valueBuffer.length;
    if (hasChildren) payloadLength = payloadLength - countWidth;

    const header = Buffer.alloc(7);
    header.writeUInt16BE(encodedTagId, 0); // 2 bytes: tag name
    header.writeUInt8(tagType, 2);         // 1 byte: tag type
    header.writeUInt32BE(payloadLength, 3); // 4 bytes: tag payload length

    if (DEBUG) {
      console.log(
        `[TAG] id=0x${tagId.toString(16)} (encoded=0x${encodedTagId.toString(16)}), ` +
        `type=0x${tagType.toString(16)}, hasChildren=${hasChildren}, ` +
        `payloadLength=${payloadLength}`
      );
      if (hasChildren) {
        console.log(`[CHILD TAGS] childrenContent: ${childrenContent.toString("hex")}`);
      }
    }

    return Buffer.concat([header, childrenContent, valueBuffer]);
  }

  /*
   * Build a complete EC packet.
   *
   * The transmission layer starts with a 4-byte flag field (always 0x20 in our plain case)
   * followed by a 4-byte payload length. The application layer then contains:
   *  1-byte opcode, 2-byte tag count, then the tag buffers.
   */
  buildPacket(opcode, tags) {
    // Transmission layer: 4 bytes flags
    const flags = Buffer.alloc(4);
    flags.writeUInt32BE(this.txFlags, 0);

    // Build application layer.
    const opcodeBuf = Buffer.from([opcode]);
    const tagCountBuf = this.writeTagCount(tags.length);
    const tagsBuf = Buffer.concat(tags);
    let appData = Buffer.concat([opcodeBuf, tagCountBuf, tagsBuf]);

    if (this.aead.txEnabled) {
      appData = this.aead.seal(appData);
      flags.writeUInt32BE(this.txFlags | EC_FLAGS.EC_FLAG_ENCRYPTED, 0);
    } else {
      this.aead.writeDone();
    }

    // Payload length (application data) is written as 4 bytes.
    const lengthBuf = Buffer.alloc(4);
    lengthBuf.writeUInt32BE(appData.length, 0);

    const packet = Buffer.concat([flags, lengthBuf, appData]);
    if (DEBUG) {
      console.log(`[PACKET STRUCTURE CHECK] flags=${flags.toString('hex')}, length=${lengthBuf.toString('hex')}`);
      console.log(`[PACKET] opcode=0x${opcode.toString(16)}, ` +
        `tagCount=${tags.length}, ` +
        `appDataLen=${appData.length}, ` +
        `totalLen=${packet.length}`);
      console.log(`Final packet hex:\n${packet.toString('hex')}`);
    }
    return packet;
  }

  /*
   * Send a packet to the server and resolve with the parsed reply.
   * Rejects with a timeout error if no complete response arrives
   * within this.requestTimeout ms (0 = no timeout).
   */
  async sendPacket(opcode, tags = []) {
    return new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0);
      let timer = null;
      let settled = false;

      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        const index = this.pendingRequests.findIndex(r => r.onData === onData);
        if (index !== -1) {
          this.pendingRequests.splice(index, 1);
        }
        if (this.socket) {
          this.socket.removeListener("data", onData);
        }
      };

      const onData = (data) => {
        try {
          buffer = Buffer.concat([buffer, data]);

          if (buffer.length < 8) {
            return; // Wait until we have at least the header
          }

          const payloadLength = buffer.readUInt32BE(4);
          const expectedLength = payloadLength + 8;

          if (buffer.length < expectedLength) {
            return; // Wait for more data
          }

          settled = true;
          cleanup();
          this.consecutiveTimeouts = 0; // Successful response — reset timeout counter

          // Process the full packet
          const parsed = this.parsePacket(buffer);
          if (DEBUG) console.log("Received packet", inspect(parsed, { showHidden: false, depth: null, colors: true }));

          resolve(parsed);
        } catch (err) {
          settled = true;
          cleanup();
          reject(err);
        }
      };

      // Send the packet
      try {
        if (!this.socket || this.socket.destroyed) {
          throw new Error("Socket is not connected");
        }

        const packet = this.buildPacket(opcode, tags);
        this.pendingRequests.push({ resolve, reject, onData });
        this.socket.on("data", onData);
        this.socket.write(packet);

        // Start timeout if configured
        if (this.requestTimeout > 0) {
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            this.consecutiveTimeouts++;
            const opcodeStr = this.getKeyByValue(EC_OPCODES, opcode);

            // After 2 consecutive timeouts, the connection is likely dead.
            // Destroy the socket to trigger the 'close' handler → automatic reconnect.
            if (this.consecutiveTimeouts >= 2 && this.socket && !this.socket.destroyed) {
              console.warn(`[ECProtocol] ${this.consecutiveTimeouts} consecutive timeouts — destroying socket to trigger reconnect`);
              this.socket.destroy();
            }

            reject(new Error(`Request timed out after ${this.requestTimeout}ms (opcode: ${opcodeStr})`));
          }, this.requestTimeout);
        }
      } catch (err) {
        settled = true;
        cleanup();
        reject(err);
      }
    });
  }

  // Reverse lookup helper
  getKeyByValue(obj, value) {
    return Object.entries(obj).find(([_, v]) => v === value)?.[0] || `UNKNOWN (${value})`;
  }

  /*
   * Parse an incoming packet.
   *
   * The packet starts with:
   * - 4-byte flags,
   * - 4-byte payload length,
   * - Then the application layer: 1-byte opcode, 2-byte tag count, then tags.
   */
  parsePacket(buffer) {
    const flags = buffer.readUInt32BE(0);
    const payloadLength = buffer.readUInt32BE(4);

    let body = buffer.slice(8, 8 + payloadLength);
    if ((flags & EC_FLAGS.EC_FLAG_ENCRYPTED) !== 0) {
      if (!this.aead.ready) {
        throw new Error("Received a sealed packet before the keys were installed");
      }
      body = this.aead.open(body);
    } else if (this.aead.rxStrict) {
      throw new Error("Received a plaintext packet on an encrypted connection");
    }

    let offset = 0;
    const opcode = body.readUInt8(offset);
    const opcodeStr = this.getKeyByValue(EC_OPCODES, opcode);
    offset += 1;
    const buf = body;

    const largeCount = (flags & EC_FLAGS.EC_FLAG_LARGE_TAG_COUNT) !== 0;
    const counted = this.readTagCount(buf, offset, largeCount);
    const tagCount = counted.count;
    offset = counted.newOffset;

    if (DEBUG) console.log('Processing tags of ', { flags, payloadLength, opcode, tagCount, largeCount });

    let tags = [];
    for (let i = 0; i < tagCount; i++) {
      const result = this.readTag(buf, offset, largeCount);
      tags.push(result.tag);
      offset = result.newOffset;
    }

    return { flags, payloadLength, opcode, opcodeStr, tagCount, tags };
  }

  readTagCount(buffer, offset, largeCount) {
    if (offset + 2 > buffer.length) {
      throw new Error("Insufficient data for tag count.");
    }
    const count16 = buffer.readUInt16BE(offset);
    offset += 2;
    if (largeCount && count16 === EC_TAGCOUNT_SENTINEL) {
      if (offset + 4 > buffer.length) {
        throw new Error("Insufficient data for extended tag count.");
      }
      const count32 = buffer.readUInt32BE(offset);
      return { count: count32, newOffset: offset + 4, width: 6 };
    }
    return { count: count16, newOffset: offset, width: 2 };
  }

  /*
   * Recursively parse a tag.
   *
   * A tag's header consists of:
   * - 2 bytes: tag name (where the lowest bit indicates presence of children; the actual tag id is the tag name shifted right by 1)
   * - 1 byte: tag type
   * - 4 bytes: tag payload length (contents length)
   *
   * If the tag has children (lowest bit set), the payload begins with a 2-byte children count,
   * followed by each child (recursively), and then the tag's own value (if any).
   */
  readTag(buffer, offset, largeCount = false) {
    const start = offset;

    if (offset + 7 > buffer.length) {
      throw new Error("Insufficient data for tag header.");
    }
    const rawTagName = buffer.readUInt16BE(offset);
    offset += 2;
    const hasChildren = (rawTagName & 0x0001) !== 0;
    const tagId = rawTagName >> 1;
    const tagIdStr = this.getKeyByValue(EC_TAGS, tagId);
    const tagType = buffer.readUInt8(offset);
    const tagTypeStr = this.getKeyByValue(EC_TAG_TYPES, tagType);
    offset += 1;
    const tagLen = buffer.readUInt32BE(offset);
    offset += 4;

    let children = [];
    let tagValue;

    if (hasChildren) {
      const counted = this.readTagCount(buffer, offset, largeCount);
      const childCount = counted.count;
      offset = counted.newOffset;
      // Recursively read each child.
      for (let i = 0; i < childCount; i++) {
        const result = this.readTag(buffer, offset, largeCount);
        children.push(result.tag);
        offset = result.newOffset;
      }
      // The tag's own value is what remains of the payload.
      const headerSize = 7 + counted.width; // tag header + children count field
      const consumed = offset - (start + headerSize);
      const valueLength = tagLen - consumed;
      if (valueLength < 0) {
        throw new Error("Invalid tag length: negative value length");
      }
      tagValue = buffer.slice(offset, offset + valueLength);
      offset += valueLength;
    } else {
      tagValue = buffer.slice(offset, offset + tagLen);
      offset += tagLen;
    }

    let humanValue;
    if (tagType === EC_TAG_TYPES.EC_TAGTYPE_CUSTOM) {
      humanValue = undefined;
    } else if (tagType === EC_TAG_TYPES.EC_TAGTYPE_UINT8) {
      humanValue = tagValue.readUInt8(0);
    } else if (tagType === EC_TAG_TYPES.EC_TAGTYPE_UINT16) {
      humanValue = tagValue.readUInt16BE(0);
    } else if (tagType === EC_TAG_TYPES.EC_TAGTYPE_UINT32) {
      humanValue = tagValue.readUInt32BE(0);
    } else if (tagType === EC_TAG_TYPES.EC_TAGTYPE_UINT64) {
      humanValue = tagValue.readBigUInt64BE(0).toString();
    } else if (tagType === EC_TAG_TYPES.EC_TAGTYPE_UINT128) {
      humanValue = tagValue.readBigUInt64BE(0).toString() + tagValue.readBigUInt64BE(8).toString();
    } else if (tagType === EC_TAG_TYPES.EC_TAGTYPE_STRING) {
      humanValue = tagValue.toString('utf8').replace(/\0+$/, '');
    } else if (tagType === EC_TAG_TYPES.EC_TAGTYPE_DOUBLE) {
      humanValue = parseFloat(tagValue.toString('utf8').replace(/\0+$/, ''));
    } else if (tagType === EC_TAG_TYPES.EC_TAGTYPE_HASH16) {
      humanValue = tagValue.toString('hex');
      if (humanValue.length !== 32) console.warn('Warning: HASH16 incorrect length');
    } else if (tagType === EC_TAG_TYPES.EC_TAGTYPE_IPV4) {
      const ipBytes = tagValue.slice(0, 4);
      const portBytes = tagValue.slice(4, 6);
      const ipStr = Array.from(ipBytes).join('.');
      const port = portBytes.readUInt16BE(0);
      humanValue = `${ipStr}:${port}`;
    } else {
      throw new Error("Parsing unsopported tagType 0x" + tagType.toString(16) + " for tagId " + tagIdStr);
    }

    const tag = {
      tagId,
      tagIdStr,
      tagType,
      tagTypeStr,
      tagLen,
      value: tagValue,
      humanValue: humanValue,
      children
    };

    return { tag, newOffset: offset };
  }

  _recordServerCapabilities(authReply) {
    this.serverCapabilities = new Set(
      (authReply.tags || [])
        .map((tag) => this.getKeyByValue(EC_TAGS, tag.tagId))
        .filter((name) => name.startsWith("EC_TAG_CAN_"))
    );
    this.txFlags = EC_FLAGS.EC_FLAG_BASE;
    if (this.serverCapabilities.has("EC_TAG_CAN_LARGE_TAG_COUNT")) {
      this.txFlags |= EC_FLAGS.EC_FLAG_LARGE_TAG_COUNT;
    }
  }

  async _finishSrpAuth({ srp, keyPair, clientNonce, tagOf }) {
    const srpB = tagOf(EC_TAGS.EC_TAG_SRP_B);
    const salt = tagOf(EC_TAGS.EC_TAG_SRP_SALT);
    const profile = tagOf(EC_TAGS.EC_TAG_SRP_PROFILE);
    const cipherTag = tagOf(EC_TAGS.EC_TAG_AEAD_CIPHER);
    const serverNonce = tagOf(EC_TAGS.EC_TAG_AEAD_SERVER_NONCE);
    const serverPubKey = tagOf(EC_TAGS.EC_TAG_AEAD_SERVER_PUBKEY);

    if (!keyPair || !cipherTag || !serverNonce || !serverPubKey) {
      throw new Error("Authentication failed: the core offered SRP without an encrypted channel");
    }
    if (!profile || !profile.equals(ECSrp.PROFILE)) {
      throw new Error(
        `Authentication failed: unsupported SRP profile ${profile ? profile.toString("hex") : "none"}`
      );
    }

    const cipher = cipherTag.readUInt8(0);
    const transcript = ECCrypt.buildTranscript(
      ECCrypt.OFFERED_CIPHERS, cipher, clientNonce, serverNonce, keyPair.publicKey, serverPubKey
    );
    this.aead.install({
      shared: ECCrypt.agree(keyPair.privateKey, serverPubKey),
      cipher, clientNonce, serverNonce, transcript
    });
    this.aeadTranscript = transcript;
    this.aead.txEnabled = true;
    this.srpAuthenticated = true;

    const { M1, M2 } = ECSrp.clientProof({
      a: srp.a, A: srp.A, B: srpB, seed: ECSrp.passwordSeed(this.password),
      salt, credential: ECSrp.CREDENTIAL.PASSWORD, transcript
    });

    const authReply = await this.sendPacket(EC_OPCODES.EC_OP_AUTH_PASSWD, [
      this.createTag(EC_TAGS.EC_TAG_SRP_M1, EC_TAG_TYPES.EC_TAGTYPE_CUSTOM, M1)
    ]);

    if (authReply.opcode !== EC_OPCODES.EC_OP_AUTH_OK) {
      this.aead.reset();
      const reason = authReply.tags?.find((t) => t.tagId === EC_TAGS.EC_TAG_STRING)?.humanValue
        || "unknown reason";
      throw new Error(
        `Authentication failed (opcode: 0x${authReply.opcode.toString(16)}): ${reason}`
      );
    }

    const gotM2 = authReply.tags?.find((t) => t.tagId === EC_TAGS.EC_TAG_SRP_M2)?.value;
    if (!ECCrypt.constantTimeEquals(gotM2, M2)) {
      this.aead.reset();
      throw new Error("Authentication failed: the core's SRP proof did not match");
    }
    this.aead.rxStrict = true;

    this._recordServerCapabilities(authReply);
    if (DEBUG) {
      console.log("[ECProtocol] SRP login over", this.aead.name,
        "| capabilities:", [...this.serverCapabilities]);
    }
  }

  /*
   * Authentication flow.
   */
  async authenticate() {
    if (DEBUG) console.log("[ECProtocol] Authenticating...");

    // Step 1: Build and send the AUTH_REQ packet.
    const clientNameTag = this.createTag(
      EC_TAGS.EC_TAG_CLIENT_NAME,
      EC_TAG_TYPES.EC_TAGTYPE_STRING,
      CLIENT_NAME
    );
    const clientVerTag = this.createTag(
      EC_TAGS.EC_TAG_CLIENT_VERSION,
      EC_TAG_TYPES.EC_TAGTYPE_STRING,
      CLIENT_VERSION
    );
    const protocolVerTag = this.createTag(
      EC_TAGS.EC_TAG_PROTOCOL_VERSION,
      EC_TAG_TYPES.EC_TAGTYPE_UINT16,
      PROTOCOL_VERSION.EC_CURRENT_PROTOCOL_VERSION
    );

    const offeredCapabilities = this.offeredCapabilities.map((name) =>
      this.createTag(EC_TAGS[name], EC_TAG_TYPES.EC_TAGTYPE_UINT8, 0)
    );

    this.srpAuthenticated = null;
    this.aead.reset();
    let aeadOffer = [];
    let keyPair = null;
    let clientNonce = null;
    if (this.encryption !== "off") {
      keyPair = ECCrypt.generateKeyPair();
      clientNonce = crypto.randomBytes(ECCrypt.NONCE_TAG_LEN);
      const raw = (tagId, buf) => this.createTag(tagId, EC_TAG_TYPES.EC_TAGTYPE_CUSTOM, buf);
      aeadOffer = [
        raw(EC_TAGS.EC_TAG_CAN_AEAD, Buffer.from(ECCrypt.OFFERED_CIPHERS)),
        raw(EC_TAGS.EC_TAG_AEAD_CLIENT_NONCE, clientNonce),
        raw(EC_TAGS.EC_TAG_AEAD_CLIENT_PUBKEY, keyPair.publicKey)
      ];
    }

    const srp = ECSrp.createClientSession();
    const srpOffer = [
      this.createTag(EC_TAGS.EC_TAG_SRP_A, EC_TAG_TYPES.EC_TAGTYPE_CUSTOM, ECSrp.pad(srp.A)),
      this.createTag(
        EC_TAGS.EC_TAG_SRP_CREDENTIAL,
        EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
        Buffer.from([ECSrp.CREDENTIAL.PASSWORD])
      )
    ];

    const saltResponse = await this.sendPacket(EC_OPCODES.EC_OP_AUTH_REQ, [
      clientNameTag,
      clientVerTag,
      protocolVerTag,
      ...offeredCapabilities,
      ...aeadOffer,
      ...srpOffer
    ]);

    // Step 2: Make sure we received the salt.
    if (saltResponse.opcode !== EC_OPCODES.EC_OP_AUTH_SALT) {
      const reason = saltResponse.tags?.[0]?.humanValue || 'unknown reason';
      throw new Error(
        `Authentication failed at salt exchange (opcode: 0x${saltResponse.opcode.toString(16)}): ${reason}`
      );
    }
    const tagOf = (tagId) => saltResponse.tags.find((t) => t.tagId === tagId)?.value;

    const srpB = tagOf(EC_TAGS.EC_TAG_SRP_B);
    if (srpB) {
      return this._finishSrpAuth({ srp, keyPair, clientNonce, tagOf });
    }

    this.srpAuthenticated = false;
    if (!this.legacyAuthPermitted()) {
      throw new Error(
        "Authentication failed: this core does not offer SRP, and the pre-SRP password " +
        "challenge is offline-crackable by whoever chose the salt. Pass " +
        `allowLegacyAuth: ['${this.host}'] to permit it for this host.`
      );
    }

    const saltTag = saltResponse.tags.find((t) => t.tagId === EC_TAGS.EC_TAG_PASSWD_SALT);
    if (!saltTag) {
      throw new Error("Authentication failed: the salt reply carried no EC_TAG_PASSWD_SALT");
    }
    // aMule formats the salt as %lX (uppercase hex, no leading zeros) from a uint64.
    // We must match: read as BigInt, convert to uppercase hex without leading zeros.
    const saltValue = saltTag.value.readBigUInt64BE(0);
    const hexSalt = saltValue.toString(16).toUpperCase();

    // Step 3: Compute the password hash.
    const hashedSalt = crypto.createHash("md5").update(hexSalt).digest("hex");
    const hashedPass = crypto.createHash("md5")
      .update(this.password)
      .digest("hex");
    const passwdHash = crypto.createHash("md5")
      .update(hashedPass + hashedSalt)
      .digest("hex");

    const cipherTag = tagOf(EC_TAGS.EC_TAG_AEAD_CIPHER);
    const serverNonce = tagOf(EC_TAGS.EC_TAG_AEAD_SERVER_NONCE);
    const serverPubKey = tagOf(EC_TAGS.EC_TAG_AEAD_SERVER_PUBKEY);
    let credential = null;

    if (keyPair && cipherTag && serverNonce && serverPubKey) {
      const cipher = cipherTag.readUInt8(0);
      const transcript = ECCrypt.buildTranscript(
        ECCrypt.OFFERED_CIPHERS, cipher, clientNonce, serverNonce,
        keyPair.publicKey, serverPubKey
      );
      this.aead.install({
        shared: ECCrypt.agree(keyPair.privateKey, serverPubKey),
        cipher, clientNonce, serverNonce, transcript
      });
      this.aeadTranscript = transcript;
      credential = Buffer.from(hashedPass.toLowerCase(), "ascii");
      this.aead.armAfterNextWrite();
      if (DEBUG) console.log(`[ECProtocol] Encrypted channel: ${this.aead.name}`);
    } else if (this.encryption === "require") {
      throw new Error("Authentication failed: the core did not negotiate an encrypted channel");
    }

    // Step 4: Send the AUTH_PASSWD packet.
    const passwdTag = this.createTag(
      EC_TAGS.EC_TAG_PASSWD_HASH,
      EC_TAG_TYPES.EC_TAGTYPE_HASH16,
      passwdHash
    );
    const passwdTags = [passwdTag];
    if (this.aead.ready) {
      passwdTags.push(this.createTag(
        EC_TAGS.EC_TAG_AEAD_CLIENT_CONFIRM,
        EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
        ECCrypt.confirmTag(credential, this.aeadTranscript, "ec-confirm-client")
      ));
    }

    const authReply = await this.sendPacket(EC_OPCODES.EC_OP_AUTH_PASSWD, passwdTags);

    // Step 5: Check the server's response.
    if (authReply.opcode === EC_OPCODES.EC_OP_AUTH_OK) {
      this._recordServerCapabilities(authReply);

      if (this.aead.ready) {
        const got = (authReply.tags || [])
          .find((t) => t.tagId === EC_TAGS.EC_TAG_AEAD_SERVER_CONFIRM)?.value;
        const want = ECCrypt.confirmTag(credential, this.aeadTranscript, "ec-confirm-server");
        if (!ECCrypt.constantTimeEquals(got, want)) {
          this.aead.reset();
          throw new Error("Authentication failed: the core's key confirmation did not match");
        }
        this.aead.rxStrict = true;
      }

      if (DEBUG) {
        console.log("Authentication successful, capabilities:", [...this.serverCapabilities],
          "txFlags:", this.txFlags, "cipher:", this.aead.name || "none");
      }
    } else {
      const reason = authReply.tags?.[0]?.humanValue || 'unknown reason';
      throw new Error(
        `Authentication failed (opcode: 0x${authReply.opcode.toString(16)}): ${reason}`
      );
    }
  }

}

export default ECProtocol;
