import type { Room, RoomPeer } from "@freeappstore/sdk";

/** FreeAppStore rooms reject messages larger than 4 KiB. */
export const MAX_SIGNAL_BYTES = 4096;

/**
 * Chunk payloads stay well below the limit so the envelope, JSON quoting, and
 * the room's own framing cannot push a frame over 4 KiB.
 */
export const CHUNK_DATA_BYTES = 3000;

export const MAX_CHUNKS = 64;
const MAX_REASSEMBLED_BYTES = 256 * 1024;
const CHUNK_TTL_MS = 8000;

export type SignalingConnectionState = "connecting" | "open" | "closed" | "error";

export type SignalType =
  | "hello"
  | "join-request"
  | "join-accepted"
  | "join-rejected"
  | "ready"
  | "offer"
  | "answer"
  | "ice"
  | "leave"
  | "chunk";

export interface SignalEnvelope<T = unknown> {
  v: 1;
  /** Participant ID, or "host" before the host is known. */
  to: string;
  from: string;
  /** Changes on every tab load; older sessions are ignored. */
  sessionId: string;
  sentAt: number;
  type: SignalType;
  payload: T;
}

export interface ChunkPayload {
  id: string;
  index: number;
  total: number;
  data: string;
}

export interface SignalingTransport {
  send(envelope: SignalEnvelope): void;
  onEnvelope(listener: (envelope: SignalEnvelope) => void): () => void;
  onPeers(listener: (peers: RoomPeer[]) => void): () => void;
  onState(listener: (state: SignalingConnectionState) => void): () => void;
  close(): void;
  readonly state: SignalingConnectionState;
}

const encoder = new TextEncoder();

export function utf8Size(value: string): number {
  return encoder.encode(value).length;
}

function randomId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Splits on code-point boundaries so multi-byte characters are never cut. */
export function splitUtf8(value: string, maxBytes: number): string[] {
  if (maxBytes < 1) throw new Error("maxBytes must be positive");
  const parts: string[] = [];
  let current = "";
  let currentBytes = 0;

  for (const character of value) {
    const characterBytes = utf8Size(character);
    if (currentBytes + characterBytes > maxBytes && current) {
      parts.push(current);
      current = "";
      currentBytes = 0;
    }
    current += character;
    currentBytes += characterBytes;
  }

  if (current) parts.push(current);
  return parts;
}

/**
 * Serializes an envelope into one or more room frames. Small messages stay a
 * single frame; SDPs and other large payloads are split into reassemblable
 * chunks. Every returned frame is measured in UTF-8 bytes.
 */
export function encodeSignal(
  envelope: SignalEnvelope,
  maxBytes = MAX_SIGNAL_BYTES,
): string[] {
  const serialized = JSON.stringify(envelope);
  if (utf8Size(serialized) <= maxBytes) return [serialized];

  const parts = splitUtf8(serialized, CHUNK_DATA_BYTES);
  if (parts.length > MAX_CHUNKS) {
    throw new Error("Signaling message is too large to chunk");
  }

  const id = randomId();
  return parts.map((data, index) => {
    const chunk: SignalEnvelope<ChunkPayload> = {
      v: 1,
      to: envelope.to,
      from: envelope.from,
      sessionId: envelope.sessionId,
      sentAt: envelope.sentAt,
      type: "chunk",
      payload: { id, index, total: parts.length, data },
    };
    const frame = JSON.stringify(chunk);
    if (utf8Size(frame) > maxBytes) {
      throw new Error("A signaling chunk exceeded the frame limit");
    }
    return frame;
  });
}

export function readSignalEnvelope(value: unknown): SignalEnvelope | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.v !== 1) return null;
  if (typeof candidate.to !== "string" || !candidate.to) return null;
  if (typeof candidate.from !== "string" || !candidate.from) return null;
  if (typeof candidate.sessionId !== "string" || !candidate.sessionId) return null;
  if (typeof candidate.sentAt !== "number" || !Number.isFinite(candidate.sentAt)) {
    return null;
  }
  if (typeof candidate.type !== "string" || !candidate.type) return null;
  if (!("payload" in candidate)) return null;
  return candidate as unknown as SignalEnvelope;
}

function readChunkPayload(value: unknown): ChunkPayload | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.id !== "string" || candidate.id.length === 0) return null;
  if (candidate.id.length > 128) return null;
  if (!Number.isInteger(candidate.index) || (candidate.index as number) < 0) {
    return null;
  }
  if (!Number.isInteger(candidate.total)) return null;
  const total = candidate.total as number;
  if (total < 1 || total > MAX_CHUNKS) return null;
  if ((candidate.index as number) >= total) return null;
  if (typeof candidate.data !== "string") return null;
  return {
    id: candidate.id,
    index: candidate.index as number,
    total,
    data: candidate.data,
  };
}

interface PendingChunks {
  total: number;
  parts: Array<string | undefined>;
  received: number;
  bytes: number;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Reassembles chunked frames. Malformed or incomplete sequences are dropped,
 * and an incomplete message expires instead of leaking memory.
 */
export class SignalDecoder {
  private readonly pending = new Map<string, PendingChunks>();
  private readonly completed = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly ttlMs = CHUNK_TTL_MS) {}

  push(raw: unknown): SignalEnvelope[] {
    let value: unknown = raw;
    if (typeof raw === "string") {
      try {
        value = JSON.parse(raw);
      } catch {
        return [];
      }
    }

    const envelope = readSignalEnvelope(value);
    if (!envelope) return [];
    if (envelope.type !== "chunk") return [envelope];

    const chunk = readChunkPayload(envelope.payload);
    if (!chunk) return [];

    const key = `${envelope.from}:${envelope.sessionId}:${chunk.id}`;
    if (this.completed.has(key)) return [];
    let pending = this.pending.get(key);

    if (!pending) {
      pending = {
        total: chunk.total,
        parts: new Array<string | undefined>(chunk.total),
        received: 0,
        bytes: 0,
        timer: setTimeout(() => this.pending.delete(key), this.ttlMs),
      };
      this.pending.set(key, pending);
    } else if (pending.total !== chunk.total) {
      // A conflicting total means the sequence is malformed.
      clearTimeout(pending.timer);
      this.pending.delete(key);
      return [];
    }

    if (pending.parts[chunk.index] !== undefined) return [];
    pending.parts[chunk.index] = chunk.data;
    pending.received += 1;
    pending.bytes += utf8Size(chunk.data);
    if (pending.bytes > MAX_REASSEMBLED_BYTES) {
      clearTimeout(pending.timer);
      this.pending.delete(key);
      return [];
    }
    if (pending.received < pending.total) return [];

    clearTimeout(pending.timer);
    this.pending.delete(key);
    this.completed.set(
      key,
      setTimeout(() => this.completed.delete(key), this.ttlMs),
    );

    const serialized = pending.parts.join("");
    let inner: unknown;
    try {
      inner = JSON.parse(serialized);
    } catch {
      return [];
    }

    const reassembled = readSignalEnvelope(inner);
    if (!reassembled) return [];
    if (reassembled.type === "chunk") return [];
    if (reassembled.from !== envelope.from) return [];
    if (reassembled.sessionId !== envelope.sessionId) return [];
    return [reassembled];
  }

  clear(): void {
    for (const pending of this.pending.values()) clearTimeout(pending.timer);
    this.pending.clear();
    for (const timer of this.completed.values()) clearTimeout(timer);
    this.completed.clear();
  }
}

/**
 * Tracks the newest session per participant. A reload creates a new session,
 * so delayed messages from the old tab are ignored instead of being applied.
 */
export class SessionTracker {
  private readonly sessions = new Map<string, { sessionId: string; sentAt: number }>();

  accept(envelope: SignalEnvelope): boolean {
    const known = this.sessions.get(envelope.from);

    if (envelope.type === "hello") {
      if (!known || envelope.sentAt >= known.sentAt) {
        this.sessions.set(envelope.from, {
          sessionId: envelope.sessionId,
          sentAt: envelope.sentAt,
        });
      }
      return true;
    }

    return known === undefined || known.sessionId === envelope.sessionId;
  }

  clear(): void {
    this.sessions.clear();
  }
}

/** Signaling transport backed by a FreeAppStore room. */
export class FasRoomTransport implements SignalingTransport {
  private readonly room: Room;
  private readonly decoder = new SignalDecoder();
  private readonly envelopeListeners = new Set<(envelope: SignalEnvelope) => void>();
  private readonly peerListeners = new Set<(peers: RoomPeer[]) => void>();
  private readonly stateListeners = new Set<(state: SignalingConnectionState) => void>();
  private readonly unsubscribe: Array<() => void> = [];
  private currentState: SignalingConnectionState;
  private closed = false;

  constructor(
    room: Room,
    private readonly maxBytes = MAX_SIGNAL_BYTES,
  ) {
    this.room = room;
    this.currentState = room.state;

    this.unsubscribe.push(
      room.onMessage((message) => {
        for (const envelope of this.decoder.push(message.data)) {
          for (const listener of this.envelopeListeners) listener(envelope);
        }
      }),
    );
    this.unsubscribe.push(
      room.onPeers((peers) => {
        for (const listener of this.peerListeners) listener(peers);
      }),
    );
    this.unsubscribe.push(
      room.onConnectionState((state) => {
        this.currentState = state;
        for (const listener of this.stateListeners) listener(state);
      }),
    );
  }

  get state(): SignalingConnectionState {
    return this.currentState;
  }

  send(envelope: SignalEnvelope): void {
    if (this.closed) return;
    for (const frame of encodeSignal(envelope, this.maxBytes)) {
      this.room.send(frame);
    }
  }

  onEnvelope(listener: (envelope: SignalEnvelope) => void): () => void {
    this.envelopeListeners.add(listener);
    return () => this.envelopeListeners.delete(listener);
  }

  onPeers(listener: (peers: RoomPeer[]) => void): () => void {
    this.peerListeners.add(listener);
    listener(this.room.peers);
    return () => this.peerListeners.delete(listener);
  }

  onState(listener: (state: SignalingConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.currentState);
    return () => this.stateListeners.delete(listener);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.decoder.clear();
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    this.envelopeListeners.clear();
    this.peerListeners.clear();
    this.stateListeners.clear();
    this.room.close();
  }
}
