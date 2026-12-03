import type { FreeAppStore, Room, RoomPeer } from "@freeappstore/sdk";
import type { ConnectionLogger } from "./debugLog";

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

export type SignalingFailureKind =
  | "unpublished"
  | "denied"
  | "unauthorized"
  | "disconnected";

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
  readonly failureKind?: SignalingFailureKind | null;
  readonly transportLabel?: string;
}

export function isLoopbackHost(
  hostname = typeof window !== "undefined" ? window.location.hostname : "",
): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "[::1]" ||
    lower === "::1"
  );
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

  constructor(
    private readonly ttlMs = CHUNK_TTL_MS,
    private readonly logger?: ConnectionLogger,
  ) {}

  push(raw: unknown): SignalEnvelope[] {
    let value: unknown = raw;
    if (typeof raw === "string") {
      try {
        value = JSON.parse(raw);
      } catch {
        this.logger?.warn("signaling", "Dropped non-JSON signaling frame");
        return [];
      }
    }

    const envelope = readSignalEnvelope(value);
    if (!envelope) {
      this.logger?.warn("signaling", "Dropped invalid signaling envelope");
      return [];
    }
    if (envelope.type !== "chunk") return [envelope];

    const chunk = readChunkPayload(envelope.payload);
    if (!chunk) {
      this.logger?.warn("signaling", "Dropped malformed signaling chunk", `from=${envelope.from}`);
      return [];
    }

    const key = `${envelope.from}:${envelope.sessionId}:${chunk.id}`;
    if (this.completed.has(key)) return [];
    let pending = this.pending.get(key);

    if (!pending) {
      pending = {
        total: chunk.total,
        parts: new Array<string | undefined>(chunk.total),
        received: 0,
        bytes: 0,
        timer: setTimeout(() => {
          this.pending.delete(key);
          this.logger?.warn("signaling", "Chunked signaling message expired before completion", key);
        }, this.ttlMs),
      };
      this.pending.set(key, pending);
    } else if (pending.total !== chunk.total) {
      // A conflicting total means the sequence is malformed.
      clearTimeout(pending.timer);
      this.pending.delete(key);
      this.logger?.warn("signaling", "Dropped conflicting chunk sequence", key);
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
  private readonly decoder: SignalDecoder;
  private readonly envelopeListeners = new Set<(envelope: SignalEnvelope) => void>();
  private readonly peerListeners = new Set<(peers: RoomPeer[]) => void>();
  private readonly stateListeners = new Set<(state: SignalingConnectionState) => void>();
  private readonly unsubscribe: Array<() => void> = [];
  private readonly logger?: ConnectionLogger;
  private currentState: SignalingConnectionState;
  private closed = false;

  constructor(
    room: Room,
    private readonly maxBytes = MAX_SIGNAL_BYTES,
    logger?: ConnectionLogger,
  ) {
    this.room = room;
    this.logger = logger;
    this.decoder = new SignalDecoder(CHUNK_TTL_MS, logger);
    this.currentState = room.state;

    if (logger && "debug" in room) {
      (room as Room & { debug: boolean }).debug = true;
    }

    this.logger?.info(
      "signaling",
      `FasRoomTransport initialized (state=${this.currentState})`,
    );

    this.unsubscribe.push(
      room.onMessage((message) => {
        for (const envelope of this.decoder.push(message.data)) {
          this.logger?.info(
            "signaling",
            `← ${envelope.type}`,
            `from=${envelope.from.slice(0, 8)} to=${envelope.to === "all" || envelope.to === "host" ? envelope.to : envelope.to.slice(0, 8)} via=fas-room`,
          );
          for (const listener of this.envelopeListeners) listener(envelope);
        }
      }),
    );
    this.unsubscribe.push(
      room.onPeers((peers) => {
        this.logger?.info(
          "signaling",
          `FAS room peers (${peers.length}): ${peers.map((p) => p.login).join(", ") || "none"}`,
        );
        for (const listener of this.peerListeners) listener(peers);
      }),
    );
    this.unsubscribe.push(
      room.onConnectionState((state) => {
        const prev = this.currentState;
        this.currentState = state;
        if (prev !== state) {
          const level = state === "error" ? "warn" : "info";
          this.logger?.log(
            level,
            "signaling",
            `FasRoom state: ${prev} → ${state}`,
            `failureKind=${this.failureKind ?? "none"} denied=${String(this.room.denied)} reconnecting=${String(this.room.isReconnecting)}`,
          );
        }
        for (const listener of this.stateListeners) listener(state);
      }),
    );
  }

  get state(): SignalingConnectionState {
    return this.currentState;
  }

  get transportLabel(): string {
    return "FreeAppStore room";
  }

  get failureKind(): SignalingFailureKind | null {
    if (this.currentState === "open" || this.currentState === "connecting") {
      return null;
    }
    if (this.room.denied) return "denied";
    if (this.currentState === "error" && !this.room.isReconnecting) {
      return "unpublished";
    }
    if (
      this.currentState === "closed" &&
      !this.closed &&
      !this.room.isReconnecting
    ) {
      return "unauthorized";
    }
    return "disconnected";
  }

  send(envelope: SignalEnvelope): void {
    if (this.closed) return;
    if (this.currentState !== "open") {
      this.logger?.warn(
        "signaling",
        `Skipped send ${envelope.type} while FasRoom state=${this.currentState}`,
        `to=${envelope.to}`,
      );
      return;
    }
    const frames = encodeSignal(envelope, this.maxBytes);
    this.logger?.info(
      "signaling",
      `→ ${envelope.type}`,
      `to=${envelope.to === "all" || envelope.to === "host" ? envelope.to : envelope.to.slice(0, 8)} frames=${frames.length} bytes=${frames.reduce((sum, f) => sum + utf8Size(f), 0)} via=fas-room`,
    );
    for (const frame of frames) {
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

export interface LocalDevRoomOptions {
  clientId?: string;
  maxBytes?: number;
  relayPath?: string;
  disableEventSource?: boolean;
  disableBroadcastChannel?: boolean;
  logger?: ConnectionLogger;
}

/**
 * Localhost-only signaling transport used when `group-meetings` has not been
 * published on FreeAppStore yet. Uses Vite's dev-server SSE/POST relay when
 * running under `vite dev` (works across browsers and private windows), and
 * falls back to `BroadcastChannel` for same-browser tabs under `vite preview`.
 */
export class LocalDevRoomTransport implements SignalingTransport {
  private readonly roomId: string;
  private readonly clientId: string;
  private readonly maxBytes: number;
  private readonly relayPath: string;
  private readonly disableBroadcastChannel: boolean;
  private readonly logger?: ConnectionLogger;
  private readonly decoder: SignalDecoder;
  private readonly envelopeListeners = new Set<(envelope: SignalEnvelope) => void>();
  private readonly peerListeners = new Set<(peers: RoomPeer[]) => void>();
  private readonly stateListeners = new Set<(state: SignalingConnectionState) => void>();

  private currentState: SignalingConnectionState = "connecting";
  private mode: "sse" | "broadcast" | null = null;
  private eventSource: EventSource | null = null;
  private channel: BroadcastChannel | null = null;
  private sendQueue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(roomId: string, options: LocalDevRoomOptions = {}) {
    this.roomId = roomId;
    this.clientId = options.clientId ?? randomId();
    this.maxBytes = options.maxBytes ?? MAX_SIGNAL_BYTES;
    this.relayPath = options.relayPath ?? "/__local-rooms";
    this.disableBroadcastChannel = options.disableBroadcastChannel ?? false;
    this.logger = options.logger;
    this.decoder = new SignalDecoder(CHUNK_TTL_MS, options.logger);

    if (!options.disableEventSource && typeof EventSource !== "undefined") {
      this.startEventSource();
    } else {
      this.startBroadcastChannel();
    }
  }

  get state(): SignalingConnectionState {
    return this.currentState;
  }

  get transportLabel(): string {
    return this.mode === "broadcast"
      ? "Local BroadcastChannel"
      : "Local Vite SSE relay";
  }

  get failureKind(): SignalingFailureKind | null {
    return this.currentState === "error" ? "disconnected" : null;
  }

  send(envelope: SignalEnvelope): void {
    if (this.closed || this.currentState !== "open") {
      if (!this.closed) {
        this.logger?.warn(
          "signaling",
          `Dropped local send ${envelope.type} while state=${this.currentState}`,
        );
      }
      return;
    }
    const frames = encodeSignal(envelope, this.maxBytes);
    this.logger?.info(
      "signaling",
      `→ ${envelope.type}`,
      `to=${envelope.to === "all" || envelope.to === "host" ? envelope.to : envelope.to.slice(0, 8)} frames=${frames.length} via=${this.mode ?? "local"}`,
    );
    if (this.mode === "sse") {
      for (const frame of frames) {
        this.sendQueue = this.sendQueue
          .then(() => this.postFrame(frame))
          .catch((error) => {
            this.logger?.error(
              "signaling",
              "Local SSE POST failed",
              error instanceof Error ? error.message : String(error),
            );
          });
      }
      return;
    }
    if (this.mode === "broadcast" && this.channel) {
      for (const frame of frames) {
        this.channel.postMessage(frame);
      }
    }
  }

  onEnvelope(listener: (envelope: SignalEnvelope) => void): () => void {
    this.envelopeListeners.add(listener);
    return () => this.envelopeListeners.delete(listener);
  }

  onPeers(listener: (peers: RoomPeer[]) => void): () => void {
    this.peerListeners.add(listener);
    listener([]);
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
    this.eventSource?.close();
    this.eventSource = null;
    this.channel?.close();
    this.channel = null;
    this.setState("closed");
    this.envelopeListeners.clear();
    this.peerListeners.clear();
    this.stateListeners.clear();
  }

  private startEventSource(): void {
    const query = new URLSearchParams({
      room: this.roomId,
      client: this.clientId,
    });
    const es = new EventSource(`${this.relayPath}?${query.toString()}`);
    this.eventSource = es;
    let openedOnce = false;

    this.logger?.info("signaling", `Opening local SSE relay (${this.relayPath})`, `client=${this.clientId.slice(0, 8)}`);

    es.onopen = () => {
      if (this.closed || this.eventSource !== es) return;
      openedOnce = true;
      this.mode = "sse";
      this.logger?.info("signaling", "Local SSE relay open");
      this.setState("open");
    };

    es.onmessage = (event) => {
      if (this.closed || this.eventSource !== es) return;
      let frame: unknown;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        this.logger?.warn("signaling", "Invalid JSON from local SSE relay");
        return;
      }
      this.deliverRaw(frame);
    };

    es.onerror = () => {
      if (this.closed || this.eventSource !== es) return;
      if (!openedOnce) {
        // Static servers / `vite preview` don't serve `/__local-rooms`.
        this.logger?.warn("signaling", "Local SSE relay unavailable; falling back to BroadcastChannel");
        es.close();
        this.eventSource = null;
        this.startBroadcastChannel();
        return;
      }
      if (es.readyState === EventSource.CLOSED) {
        this.logger?.error("signaling", "Local SSE relay closed unexpectedly");
        this.setState("error");
      } else {
        this.logger?.warn("signaling", "Local SSE relay reconnecting");
      }
    };
  }

  private startBroadcastChannel(): void {
    if (this.closed) return;
    if (this.disableBroadcastChannel || typeof BroadcastChannel === "undefined") {
      this.logger?.error("signaling", "BroadcastChannel unavailable for local signaling");
      this.setState("error");
      return;
    }

    const channel = new BroadcastChannel(`group-meetings:local-room:${this.roomId}`);
    this.channel = channel;
    channel.onmessage = (event) => {
      if (this.closed || this.channel !== channel) return;
      this.deliverRaw(event.data);
    };
    this.mode = "broadcast";
    this.logger?.info("signaling", "Local BroadcastChannel signaling open");
    this.setState("open");
  }

  private async postFrame(frame: string): Promise<void> {
    const query = new URLSearchParams({
      room: this.roomId,
      client: this.clientId,
    });
    const res = await fetch(`${this.relayPath}?${query.toString()}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ frame }),
      keepalive: true,
    });
    if (!res.ok && !this.closed) {
      this.logger?.error("signaling", `Local SSE POST returned HTTP ${res.status}`);
      this.setState("error");
    }
  }

  private deliverRaw(raw: unknown): void {
    for (const envelope of this.decoder.push(raw)) {
      this.logger?.info(
        "signaling",
        `← ${envelope.type}`,
        `from=${envelope.from.slice(0, 8)} to=${envelope.to === "all" || envelope.to === "host" ? envelope.to : envelope.to.slice(0, 8)} via=${this.mode ?? "local"}`,
      );
      for (const listener of this.envelopeListeners) listener(envelope);
    }
  }

  private setState(state: SignalingConnectionState): void {
    if (this.currentState === state) return;
    this.currentState = state;
    for (const listener of this.stateListeners) listener(state);
  }
}

export interface FallbackSignalingOptions {
  primary: SignalingTransport;
  createFallback: () => SignalingTransport;
  shouldFallback?: (
    primary: SignalingTransport,
    state: SignalingConnectionState,
  ) => boolean;
  onFallback?: () => void;
  logger?: ConnectionLogger;
}

/**
 * Starts on `primary` (`fas.rooms`) and switches to `createFallback` if
 * `primary` fails before ever opening and `shouldFallback` returns true.
 */
export class FallbackSignalingTransport implements SignalingTransport {
  private active: SignalingTransport;
  private readonly createFallback: () => SignalingTransport;
  private readonly shouldFallback: (
    primary: SignalingTransport,
    state: SignalingConnectionState,
  ) => boolean;
  private readonly onFallback?: () => void;
  private readonly logger?: ConnectionLogger;

  private readonly envelopeListeners = new Set<(envelope: SignalEnvelope) => void>();
  private readonly peerListeners = new Set<(peers: RoomPeer[]) => void>();
  private readonly stateListeners = new Set<(state: SignalingConnectionState) => void>();
  private activeUnsubscribes: Array<() => void> = [];
  private usingFallback = false;
  private everOpened = false;
  private currentState: SignalingConnectionState;
  private currentPeers: RoomPeer[] = [];
  private closed = false;

  constructor(options: FallbackSignalingOptions) {
    this.active = options.primary;
    this.createFallback = options.createFallback;
    this.shouldFallback =
      options.shouldFallback ??
      ((transport, state) =>
        state === "error" && transport.failureKind === "unpublished");
    this.onFallback = options.onFallback;
    this.logger = options.logger;
    this.currentState = this.active.state;
    if (this.currentState === "open") this.everOpened = true;
    this.attach(this.active, false);
  }

  get state(): SignalingConnectionState {
    return this.currentState;
  }

  get failureKind(): SignalingFailureKind | null {
    return this.active.failureKind ?? null;
  }

  get transportLabel(): string {
    return this.active.transportLabel ?? (this.usingFallback ? "Local dev relay" : "FreeAppStore room");
  }

  send(envelope: SignalEnvelope): void {
    if (this.closed) return;
    this.active.send(envelope);
  }

  onEnvelope(listener: (envelope: SignalEnvelope) => void): () => void {
    this.envelopeListeners.add(listener);
    return () => this.envelopeListeners.delete(listener);
  }

  onPeers(listener: (peers: RoomPeer[]) => void): () => void {
    this.peerListeners.add(listener);
    listener(this.currentPeers);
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
    this.detachActive();
    this.active.close();
    this.currentState = "closed";
    this.envelopeListeners.clear();
    this.peerListeners.clear();
    this.stateListeners.clear();
  }

  private detachActive(): void {
    for (const unsubscribe of this.activeUnsubscribes.splice(0)) unsubscribe();
  }

  private attach(transport: SignalingTransport, emitInitialState: boolean): void {
    this.detachActive();
    let seenFirstState = false;
    this.activeUnsubscribes.push(
      transport.onEnvelope((envelope) => {
        if (this.closed || this.active !== transport) return;
        for (const listener of this.envelopeListeners) listener(envelope);
      }),
      transport.onPeers((peers) => {
        if (this.closed || this.active !== transport) return;
        this.currentPeers = peers;
        for (const listener of this.peerListeners) listener(peers);
      }),
      transport.onState((state) => {
        if (this.closed || this.active !== transport) return;
        const isInitial = !seenFirstState;
        seenFirstState = true;

        if (!this.usingFallback) {
          if (state === "open") {
            this.everOpened = true;
          } else if (!this.everOpened && this.shouldFallback(transport, state)) {
            this.switchToFallback();
            return;
          }
        }

        if (isInitial && !emitInitialState && state === this.currentState) return;
        if (this.currentState === state) return;
        this.currentState = state;
        for (const listener of this.stateListeners) listener(state);
      }),
    );
  }

  private switchToFallback(): void {
    if (this.closed || this.usingFallback) return;
    this.usingFallback = true;
    const failedPrimary = this.active;
    this.logger?.warn(
      "signaling",
      "Primary FreeAppStore room unavailable; switching to local dev signaling relay",
      `failureKind=${failedPrimary.failureKind ?? "unknown"}`,
    );
    this.detachActive();
    failedPrimary.close();

    const fallback = this.createFallback();
    this.active = fallback;
    this.onFallback?.();
    this.attach(fallback, true);
  }
}

export interface RoomSignalingOptions {
  onLocalFallback?: () => void;
  logger?: ConnectionLogger;
}

/**
 * Joins a FreeAppStore signaling room. On localhost only, falls back to a
 * local dev relay when FreeAppStore rejects the room ticket because the app
 * has not been published yet (404 `unknown app`).
 */
export function createRoomSignalingTransport(
  app: FreeAppStore,
  roomId: string,
  options: RoomSignalingOptions = {},
): SignalingTransport {
  const logger = options.logger;
  const host = typeof window !== "undefined" ? window.location.hostname : "";
  const loopback = isLoopbackHost(host);
  logger?.info(
    "signaling",
    `Joining room ${roomId.slice(0, 8)}…`,
    `host=${host || "unknown"} loopback=${String(loopback)} signedIn=${String(Boolean(app.auth.token))}`,
  );
  const primary = new FasRoomTransport(app.rooms.join(roomId), MAX_SIGNAL_BYTES, logger);
  if (!loopback) return primary;

  return new FallbackSignalingTransport({
    primary,
    createFallback: () => new LocalDevRoomTransport(roomId, { logger }),
    onFallback: options.onLocalFallback,
    logger,
  });
}
