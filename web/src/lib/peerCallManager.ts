import type { CallRole } from "./invite";
import {
  type ConnectionLogger,
  summarizeCandidate,
  summarizeSdp,
} from "./debugLog";
import {
  type SignalEnvelope,
  type SignalType,
  type SignalingConnectionState,
  type SignalingTransport,
  SessionTracker,
} from "./signaling";

export const MAX_PARTICIPANTS = 3;

export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
];

export type CallStatus =
  | "idle"
  | "waiting"
  | "connecting"
  | "connected"
  | "peer-left"
  | "room-full"
  | "signaling-error"
  | "media-error"
  | "ended";

export interface RemoteParticipantSnapshot {
  participantId: string;
  displayName: string;
  role: CallRole;
  stream: MediaStream | null;
  connectionState: RTCPeerConnectionState | "new";
  iceConnectionState: RTCIceConnectionState | "new";
  hasAudio: boolean;
  hasVideo: boolean;
}

export interface CallSnapshot {
  status: CallStatus;
  message: string | null;
  participants: RemoteParticipantSnapshot[];
  remoteName: string | null;
  remoteStream: MediaStream | null;
  localStream: MediaStream | null;
  pendingMedia: "audio" | "video" | null;
  muted: boolean;
  cameraOff: boolean;
  role: CallRole;
  maxParticipants: number;
  transportLabel: string;
  transportState: SignalingConnectionState;
}

export type PeerConnectionFactory = (
  configuration: RTCConfiguration,
) => RTCPeerConnection;

export type MediaTrackRequester = (
  kind: "audio" | "video",
) => Promise<MediaStreamTrack>;

export interface PeerCallManagerOptions {
  transport: SignalingTransport;
  role: CallRole;
  participantId: string;
  sessionId: string;
  displayName: string;
  localStream: MediaStream | null;
  maxParticipants?: number;
  logger?: ConnectionLogger;
  createPeerConnection?: PeerConnectionFactory;
  requestMediaTrack?: MediaTrackRequester;
  iceServers?: RTCIceServer[];
  helloRetryMs?: number;
  readyRetryMs?: number;
  iceRestartDelayMs?: number;
  maxIceRestarts?: number;
  now?: () => number;
  /** leave() stops local tracks unless this is false. dispose() never does. */
  stopTracksOnLeave?: boolean;
}

interface PeerState {
  participantId: string;
  sessionId: string;
  displayName: string;
  role: CallRole;
  polite: boolean;
  pc: RTCPeerConnection | null;
  remoteStream: MediaStream | null;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  pendingCandidates: RTCIceCandidateInit[];
  localReadySent: boolean;
  remoteReady: boolean;
  readyRetryTimer: ReturnType<typeof setTimeout> | null;
  iceRestartTimer: ReturnType<typeof setTimeout> | null;
  iceRestartAttempts: number;
}

interface HelloPayload {
  displayName?: string;
  role?: CallRole;
}

interface JoinRejectedPayload {
  reason?: string;
  maxParticipants?: number;
}

function cleanName(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, 80)
    : fallback;
}

function descriptionPayload(
  description: RTCSessionDescription | RTCSessionDescriptionInit | null,
): RTCSessionDescriptionInit | null {
  if (!description) return null;
  return { type: description.type, sdp: description.sdp };
}

function candidatePayload(candidate: RTCIceCandidate): RTCIceCandidateInit {
  return typeof candidate.toJSON === "function" ? candidate.toJSON() : candidate;
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

const defaultPeerConnectionFactory: PeerConnectionFactory = (configuration) =>
  new RTCPeerConnection(configuration);

async function defaultRequestMediaTrack(
  kind: "audio" | "video",
): Promise<MediaStreamTrack> {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices?.getUserMedia
  ) {
    throw new DOMException(
      "This browser does not expose camera or microphone access.",
      "TypeError",
    );
  }
  const constraints: MediaStreamConstraints =
    kind === "audio"
      ? { audio: true, video: false }
      : {
          audio: false,
          video: {
            facingMode: "user",
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
        };
  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  const track =
    kind === "audio"
      ? stream.getAudioTracks()[0]
      : stream.getVideoTracks()[0];
  if (!track) {
    stream.getTracks().forEach((t) => t.stop());
    throw new DOMException(`No ${kind} device available`, "NotFoundError");
  }
  return track;
}

function formatMediaPermissionError(
  kind: "audio" | "video",
  error: unknown,
): string {
  const label = kind === "audio" ? "microphone" : "camera";
  const button = kind === "audio" ? "Mic" : "Camera";
  const name = error instanceof DOMException ? error.name : "";
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return `Your ${label} permission is blocked. Allow access from the browser address bar, then tap ${button} again.`;
    case "NotFoundError":
    case "OverconstrainedError":
      return `No ${label} was found. Connect one, then tap ${button} again.`;
    case "NotReadableError":
    case "AbortError":
      return `Your ${label} is busy in another app or tab. Close it there, then tap ${button} again.`;
    case "TypeError":
      return `This browser cannot access your ${label} here.`;
    default:
      return `Could not start your ${label}. Tap ${button} to try again.`;
  }
}

function cloneMediaStream(stream: MediaStream | null): MediaStream | null {
  if (!stream) return null;
  const tracks = stream.getTracks();
  if (typeof MediaStream !== "undefined") {
    try {
      return new MediaStream(tracks);
    } catch {
      return stream;
    }
  }
  return stream;
}

/**
 * Owns signaling state and mesh RTCPeerConnections for one meeting tab
 * (up to `maxParticipants`, defaulting to 3).
 *
 * Every pair of admitted peers uses deterministic Perfect Negotiation
 * (`polite = selfId < peerId`) so 2- and 3-person joins avoid host-only
 * deadlocks and recover cleanly from glare or tab reloads.
 */
export class PeerCallManager {
  private readonly transport: SignalingTransport;
  private readonly role: CallRole;
  private readonly participantId: string;
  private readonly sessionId: string;
  private readonly displayName: string;
  private localStream: MediaStream | null;
  private readonly maxParticipants: number;
  private readonly logger?: ConnectionLogger;
  private readonly createPeerConnection: PeerConnectionFactory;
  private readonly requestMediaTrack: MediaTrackRequester;
  private readonly iceServers: RTCIceServer[];
  private readonly helloRetryMs: number;
  private readonly readyRetryMs: number;
  private readonly iceRestartDelayMs: number;
  private readonly maxIceRestarts: number;
  private readonly now: () => number;
  private readonly stopTracksOnLeave: boolean;
  private readonly sessions = new SessionTracker();
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribes: Array<() => void> = [];
  private readonly peers = new Map<string, PeerState>();

  private snapshot: CallSnapshot;
  private started = false;
  private disposed = false;
  private lastTransportState: SignalingConnectionState;
  private helloRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private statusNotice: string | null = null;
  private readonly pendingMediaRequests = new Set<"audio" | "video">();

  constructor(options: PeerCallManagerOptions) {
    this.transport = options.transport;
    this.role = options.role;
    this.participantId = options.participantId;
    this.sessionId = options.sessionId;
    this.displayName = cleanName(options.displayName, "Guest");
    this.localStream = options.localStream;
    this.maxParticipants = Math.max(2, options.maxParticipants ?? MAX_PARTICIPANTS);
    this.logger = options.logger;
    this.createPeerConnection =
      options.createPeerConnection ?? defaultPeerConnectionFactory;
    this.requestMediaTrack =
      options.requestMediaTrack ?? defaultRequestMediaTrack;
    this.iceServers = options.iceServers ?? DEFAULT_ICE_SERVERS;
    this.helloRetryMs = options.helloRetryMs ?? 2000;
    this.readyRetryMs = options.readyRetryMs ?? 1200;
    this.iceRestartDelayMs = options.iceRestartDelayMs ?? 2500;
    this.maxIceRestarts = options.maxIceRestarts ?? 2;
    this.now = options.now ?? Date.now;
    this.stopTracksOnLeave = options.stopTracksOnLeave ?? true;
    this.lastTransportState = this.transport.state;

    const audio = this.localStream?.getAudioTracks()[0];
    const video = this.localStream?.getVideoTracks()[0];
    this.snapshot = {
      status: "idle",
      message: null,
      participants: [],
      remoteName: null,
      remoteStream: null,
      localStream: this.localStream,
      pendingMedia: null,
      muted: audio ? !audio.enabled : true,
      cameraOff: video ? !video.enabled : true,
      role: this.role,
      maxParticipants: this.maxParticipants,
      transportLabel: this.transport.transportLabel ?? "Signaling",
      transportState: this.transport.state,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): CallSnapshot => this.snapshot;

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;

    const tracks = this.localStream?.getTracks() ?? [];
    this.logger?.info(
      "mesh",
      `Starting call as ${this.role} (${this.displayName})`,
      `participant=${shortId(this.participantId)} session=${shortId(this.sessionId)} max=${this.maxParticipants} localTracks=[${tracks.map((t) => `${t.kind}:${t.readyState}`).join(",") || "none"}]`,
    );

    this.unsubscribes.push(
      this.transport.onEnvelope((envelope) => this.handleEnvelope(envelope)),
      this.transport.onState((state) => this.handleTransportState(state)),
    );

    this.sendHello("all");
    this.scheduleHelloRetry();
    this.syncStatus("Waiting for others to join.");
  }

  async toggleMic(): Promise<boolean> {
    const tracks = (this.localStream?.getAudioTracks() ?? []).filter(
      (track) => track.readyState !== "ended",
    );
    if (tracks.length === 0) {
      return this.acquireAndEnableTrack("audio");
    }
    const nextEnabled = !tracks[0].enabled;
    for (const track of tracks) track.enabled = nextEnabled;
    this.logger?.info("media", `Microphone ${nextEnabled ? "unmuted" : "muted"}`);
    this.update({ muted: !nextEnabled, message: null });
    return this.snapshot.muted;
  }

  async toggleCamera(): Promise<boolean> {
    const tracks = (this.localStream?.getVideoTracks() ?? []).filter(
      (track) => track.readyState !== "ended",
    );
    if (tracks.length === 0) {
      return this.acquireAndEnableTrack("video");
    }
    const nextEnabled = !tracks[0].enabled;
    for (const track of tracks) track.enabled = nextEnabled;
    this.logger?.info("media", `Camera ${nextEnabled ? "turned on" : "turned off"}`);
    this.update({ cameraOff: !nextEnabled, message: null });
    return this.snapshot.cameraOff;
  }

  private async acquireAndEnableTrack(kind: "audio" | "video"): Promise<boolean> {
    if (this.disposed) {
      return kind === "audio" ? this.snapshot.muted : this.snapshot.cameraOff;
    }
    if (this.pendingMediaRequests.has(kind)) {
      return kind === "audio" ? this.snapshot.muted : this.snapshot.cameraOff;
    }

    this.pendingMediaRequests.add(kind);
    this.logger?.info(
      "media",
      `No live ${kind} track; requesting permission in call`,
    );
    this.update({
      pendingMedia: kind,
      message:
        kind === "audio"
          ? "Requesting microphone permission…"
          : "Requesting camera permission…",
    });

    try {
      const track = await this.requestMediaTrack(kind);
      if (this.disposed) {
        track.stop();
        return kind === "audio" ? this.snapshot.muted : this.snapshot.cameraOff;
      }

      track.enabled = true;
      this.appendLocalTrack(track);
      await this.attachLocalTrackToAllPeers(track);

      this.logger?.info(
        "media",
        `Granted ${kind} permission in call`,
        `track=${track.id.slice(0, 8)} peers=${this.peers.size}`,
      );
      this.update({
        localStream: cloneMediaStream(this.localStream),
        pendingMedia: null,
        message: null,
        ...(kind === "audio" ? { muted: false } : { cameraOff: false }),
      });
      return false;
    } catch (error) {
      const message = formatMediaPermissionError(kind, error);
      this.logger?.warn("media", `In-call ${kind} permission failed`, message);
      if (!this.disposed) {
        this.update({
          pendingMedia: null,
          message,
        });
      }
      return kind === "audio" ? this.snapshot.muted : this.snapshot.cameraOff;
    } finally {
      this.pendingMediaRequests.delete(kind);
    }
  }

  private appendLocalTrack(track: MediaStreamTrack): void {
    const existing = this.localStream?.getTracks() ?? [];
    const kept = existing.filter(
      (t) => !(t.kind === track.kind && t.readyState === "ended"),
    );
    if (typeof MediaStream !== "undefined") {
      try {
        this.localStream = new MediaStream([...kept, track]);
        return;
      } catch {
        // Fall through to mutating the stream in unit test doubles.
      }
    }
    if (this.localStream && "addTrack" in this.localStream) {
      (this.localStream as MediaStream).addTrack(track);
    } else {
      this.localStream = {
        getAudioTracks: () => (track.kind === "audio" ? [track] : kept.filter((t) => t.kind === "audio")),
        getVideoTracks: () => (track.kind === "video" ? [track] : kept.filter((t) => t.kind === "video")),
        getTracks: () => [...kept, track],
      } as unknown as MediaStream;
    }
  }

  private async attachLocalTrackToAllPeers(track: MediaStreamTrack): Promise<void> {
    const kind = track.kind as "audio" | "video";
    for (const peer of this.peers.values()) {
      const pc = peer.pc;
      if (!pc || pc.connectionState === "closed") continue;

      const transceivers =
        typeof pc.getTransceivers === "function" ? pc.getTransceivers() : [];
      const matchingTransceiver = transceivers.find(
        (t) =>
          t.sender?.track?.kind === kind || t.receiver?.track?.kind === kind,
      );

      if (matchingTransceiver) {
        const directionWasRecvOnly =
          matchingTransceiver.direction === "recvonly" ||
          matchingTransceiver.direction === "inactive";
        if (directionWasRecvOnly) {
          matchingTransceiver.direction = "sendrecv";
        }
        await matchingTransceiver.sender.replaceTrack(track);
        this.logger?.info(
          "webrtc",
          `Attached ${kind} track to ${peer.displayName} via transceiver`,
          `renegotiate=${String(directionWasRecvOnly)}`,
        );
        if (directionWasRecvOnly) {
          void this.negotiate(peer);
        }
        continue;
      }

      const senders = typeof pc.getSenders === "function" ? pc.getSenders() : [];
      const matchingSender = senders.find((s) => s.track?.kind === kind);
      if (matchingSender) {
        await matchingSender.replaceTrack(track);
        this.logger?.info(
          "webrtc",
          `Replaced ${kind} track on sender for ${peer.displayName}`,
        );
        continue;
      }

      if (this.localStream) {
        pc.addTrack(track, this.localStream);
        this.logger?.info(
          "webrtc",
          `Added new ${kind} track to ${peer.displayName}`,
        );
      }
    }
  }

  /** Closes signaling and peers without stopping the preview stream. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    this.logger?.info("mesh", "Disposing PeerCallManager");
    this.clearTimers();
    for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe();
    for (const peer of this.peers.values()) this.closePeer(peer);
    this.peers.clear();
    this.sessions.clear();
    this.transport.close();
    this.update({
      status: "ended",
      message: null,
      participants: [],
      remoteName: null,
      remoteStream: null,
      transportState: "closed",
    });
  }

  /** Ends the call and stops every local track. Safe to call twice. */
  leave(): void {
    if (this.disposed) return;
    this.logger?.info("mesh", "Leaving meeting");
    if (this.started) this.send("leave", {}, "all");
    this.dispose();
    if (this.stopTracksOnLeave) {
      for (const track of this.localStream?.getTracks() ?? []) track.stop();
    }
  }

  private update(patch: Partial<CallSnapshot>): void {
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      transportLabel: this.transport.transportLabel ?? this.snapshot.transportLabel,
      transportState: this.transport.state,
    };
    for (const listener of this.listeners) listener();
  }

  private send(type: SignalType, payload: unknown, to: string): void {
    const envelope: SignalEnvelope = {
      v: 1,
      to,
      from: this.participantId,
      sessionId: this.sessionId,
      sentAt: this.now(),
      type,
      payload,
    };
    this.transport.send(envelope);
  }

  private sendHello(to: string): void {
    this.send(
      "hello",
      { displayName: this.displayName, role: this.role },
      to,
    );
  }

  private sendReady(peer: PeerState): void {
    if (this.disposed || this.peers.get(peer.participantId) !== peer) return;
    this.send(
      "ready",
      { displayName: this.displayName, role: this.role },
      peer.participantId,
    );
    peer.localReadySent = true;
    this.scheduleReadyRetry(peer);
  }

  private scheduleHelloRetry(): void {
    if (this.helloRetryTimer !== null || this.disposed) return;
    this.helloRetryTimer = setTimeout(() => {
      this.helloRetryTimer = null;
      if (this.disposed || this.peers.size >= this.maxParticipants - 1) return;
      if (this.transport.state === "open") {
        this.sendHello("all");
      }
      this.scheduleHelloRetry();
    }, this.helloRetryMs);
  }

  private scheduleReadyRetry(peer: PeerState): void {
    if (peer.readyRetryTimer !== null || this.disposed) return;
    peer.readyRetryTimer = setTimeout(() => {
      peer.readyRetryTimer = null;
      if (
        this.disposed ||
        this.peers.get(peer.participantId) !== peer ||
        peer.remoteReady ||
        !peer.localReadySent
      ) {
        return;
      }
      if (this.transport.state === "open") {
        this.send(
          "ready",
          { displayName: this.displayName, role: this.role },
          peer.participantId,
        );
      }
      this.scheduleReadyRetry(peer);
    }, this.readyRetryMs);
  }

  private clearPeerTimers(peer: PeerState): void {
    if (peer.readyRetryTimer !== null) {
      clearTimeout(peer.readyRetryTimer);
      peer.readyRetryTimer = null;
    }
    if (peer.iceRestartTimer !== null) {
      clearTimeout(peer.iceRestartTimer);
      peer.iceRestartTimer = null;
    }
  }

  private clearTimers(): void {
    if (this.helloRetryTimer !== null) {
      clearTimeout(this.helloRetryTimer);
      this.helloRetryTimer = null;
    }
    for (const peer of this.peers.values()) {
      this.clearPeerTimers(peer);
    }
  }

  private handleTransportState(state: SignalingConnectionState): void {
    if (this.disposed) return;
    const wasOpen = this.lastTransportState === "open";
    this.lastTransportState = state;
    this.logger?.info(
      "signaling",
      `CallManager observed transport state=${state}`,
      `label=${this.transport.transportLabel ?? "unknown"} peers=${this.peers.size}`,
    );

    if (state === "error") {
      if (this.snapshot.status !== "room-full" && this.snapshot.status !== "ended") {
        this.update({
          status: "signaling-error",
          message: this.transportErrorMessage(),
        });
      }
      return;
    }

    if (
      state === "closed" &&
      this.transport.failureKind === "unauthorized" &&
      this.snapshot.status !== "room-full" &&
      this.snapshot.status !== "ended"
    ) {
      this.update({
        status: "signaling-error",
        message: this.transportErrorMessage(),
      });
      return;
    }

    if (state === "open" && !wasOpen) {
      this.sendHello("all");
      for (const peer of this.peers.values()) {
        peer.remoteReady = false;
        this.sendReady(peer);
      }
      this.syncStatus();
    } else {
      this.update({});
    }
  }

  private transportErrorMessage(): string {
    switch (this.transport.failureKind) {
      case "unpublished":
        return "This app is not registered on FreeAppStore yet. Publish the app or test it on localhost.";
      case "denied":
        return "You do not have permission to join this private meeting room.";
      case "unauthorized":
        return "Your sign-in session expired. Leave and sign in again.";
      default:
        return "The meeting connection dropped. Leave and try again.";
    }
  }

  private handleEnvelope(envelope: SignalEnvelope): void {
    if (this.disposed) return;
    if (envelope.from === this.participantId) return;
    if (
      envelope.to !== this.participantId &&
      envelope.to !== "all" &&
      envelope.to !== "host"
    ) {
      return;
    }
    if (!this.sessions.accept(envelope)) {
      this.logger?.warn(
        "signaling",
        `Ignored stale ${envelope.type} from ${shortId(envelope.from)}`,
        `session=${shortId(envelope.sessionId)}`,
      );
      return;
    }

    switch (envelope.type) {
      case "hello":
      case "join-request":
      case "join-accepted":
        this.handleHello(envelope);
        break;
      case "join-rejected":
        this.handleJoinRejected(envelope);
        break;
      case "ready":
        this.handleReady(envelope);
        break;
      case "offer":
      case "answer":
        void this.handleDescription(envelope);
        break;
      case "ice":
        void this.handleRemoteCandidate(envelope);
        break;
      case "leave":
        this.handleRemoteLeave(envelope);
        break;
      default:
        break;
    }
  }

  /**
   * Picks one admitted participant to emit `room-full` rejections so a 4th
   * visitor does not get flooded with duplicate rejections.
   */
  private isAdmissionCoordinator(): boolean {
    if (this.role === "host") return true;
    for (const peer of this.peers.values()) {
      if (peer.role === "host") return false;
    }
    const allIds = [this.participantId, ...this.peers.keys()].sort();
    return allIds[0] === this.participantId;
  }

  private handleHello(envelope: SignalEnvelope): void {
    const payload = (envelope.payload ?? {}) as HelloPayload;
    const peerRole: CallRole = payload.role === "host" ? "host" : "guest";
    const fallbackName = peerRole === "host" ? "Host" : "Guest";
    const name = cleanName(payload.displayName, fallbackName);
    const existing = this.peers.get(envelope.from);

    if (existing) {
      if (existing.sessionId !== envelope.sessionId) {
        this.logger?.warn(
          "mesh",
          `Peer ${name} (${shortId(envelope.from)}) reloaded; resetting peer connection`,
          `oldSession=${shortId(existing.sessionId)} newSession=${shortId(envelope.sessionId)}`,
        );
        this.removePeer(envelope.from);
        const fresh = this.createPeerEntry(
          envelope.from,
          envelope.sessionId,
          name,
          peerRole,
        );
        this.sendHello(envelope.from);
        this.ensurePeer(fresh);
        this.sendReady(fresh);
        this.syncStatus();
        return;
      }

      if (existing.displayName !== name) {
        existing.displayName = name;
        this.syncStatus();
      }
      if (envelope.to === "all" || envelope.to === "host") {
        this.sendHello(envelope.from);
        if (!existing.localReadySent) {
          this.sendReady(existing);
        }
      }
      return;
    }

    if (this.peers.size >= this.maxParticipants - 1) {
      this.logger?.warn(
        "mesh",
        `Room full (${this.peers.size + 1}/${this.maxParticipants}); ignoring ${name} (${shortId(envelope.from)})`,
      );
      if (this.isAdmissionCoordinator()) {
        this.send(
          "join-rejected",
          { reason: "room-full", maxParticipants: this.maxParticipants },
          envelope.from,
        );
      }
      return;
    }

    this.statusNotice = null;
    const peer = this.createPeerEntry(
      envelope.from,
      envelope.sessionId,
      name,
      peerRole,
    );
    this.logger?.info(
      "mesh",
      `Admitted peer ${name} (${shortId(envelope.from)})`,
      `polite=${String(peer.polite)} roomSize=${this.peers.size + 1}/${this.maxParticipants}`,
    );

    if (envelope.to === "all" || envelope.to === "host") {
      this.sendHello(envelope.from);
    }
    this.ensurePeer(peer);
    this.sendReady(peer);
    this.syncStatus();
  }

  private handleJoinRejected(envelope: SignalEnvelope): void {
    const payload = (envelope.payload ?? {}) as JoinRejectedPayload;
    const limit = payload.maxParticipants ?? this.maxParticipants;
    this.logger?.warn(
      "mesh",
      `Rejected by room (${payload.reason ?? "unknown"})`,
      `from=${shortId(envelope.from)} limit=${limit}`,
    );
    this.clearTimers();
    for (const peer of this.peers.values()) this.closePeer(peer);
    this.peers.clear();
    this.transport.close();
    this.update({
      status: payload.reason === "room-full" ? "room-full" : "signaling-error",
      message:
        payload.reason === "room-full"
          ? `This meeting already has ${limit} people.`
          : "Could not join this meeting room.",
      participants: [],
      remoteName: null,
      remoteStream: null,
      transportState: "closed",
    });
  }

  private handleReady(envelope: SignalEnvelope): void {
    const peer = this.peers.get(envelope.from);
    if (!peer || peer.sessionId !== envelope.sessionId) {
      if (!peer && this.peers.size < this.maxParticipants - 1) {
        this.handleHello(envelope);
      }
      return;
    }

    if (!peer.remoteReady) {
      this.logger?.info(
        "mesh",
        `Peer ${peer.displayName} (${shortId(peer.participantId)}) is ready`,
      );
    }
    peer.remoteReady = true;
    if (peer.readyRetryTimer !== null) {
      clearTimeout(peer.readyRetryTimer);
      peer.readyRetryTimer = null;
    }

    if (
      !peer.pc ||
      peer.pc.connectionState === "failed" ||
      peer.pc.connectionState === "closed"
    ) {
      if (peer.pc) {
        this.logger?.warn(
          "webrtc",
          `Recreating ${peer.pc.connectionState} PeerConnection for ${peer.displayName}`,
        );
        this.closePeer(peer);
      }
      this.ensurePeer(peer);
    }

    if (peer.pc && peer.pc.connectionState !== "connected") {
      void this.negotiate(peer);
    }
  }

  private async handleDescription(envelope: SignalEnvelope): Promise<void> {
    const description = envelope.payload as RTCSessionDescriptionInit | null;
    if (
      !description ||
      (description.type !== "offer" && description.type !== "answer")
    ) {
      return;
    }

    let peer = this.peers.get(envelope.from);
    if (!peer) {
      if (this.peers.size >= this.maxParticipants - 1) {
        this.logger?.warn(
          "webrtc",
          `Dropped ${description.type} from non-admitted peer ${shortId(envelope.from)}`,
        );
        return;
      }
      peer = this.createPeerEntry(
        envelope.from,
        envelope.sessionId,
        "Participant",
        "guest",
      );
      this.sendHello(envelope.from);
    }
    if (peer.sessionId !== envelope.sessionId) return;
    if (!peer.pc) {
      this.ensurePeer(peer);
    }

    const pc = peer.pc;
    if (!pc) return;

    this.logger?.info(
      "webrtc",
      `← ${description.type} from ${peer.displayName} (${shortId(peer.participantId)})`,
      `${summarizeSdp(description.sdp)} signalingState=${pc.signalingState} makingOffer=${String(peer.makingOffer)} polite=${String(peer.polite)}`,
    );

    const readyForOffer =
      !peer.makingOffer &&
      (pc.signalingState === "stable" || peer.isSettingRemoteAnswerPending);
    const offerCollision = description.type === "offer" && !readyForOffer;
    peer.ignoreOffer = !peer.polite && offerCollision;

    if (peer.ignoreOffer) {
      this.logger?.warn(
        "webrtc",
        `Ignored colliding offer from ${peer.displayName} (impolite peer)`,
      );
      return;
    }

    peer.isSettingRemoteAnswerPending = description.type === "answer";
    try {
      if (offerCollision) {
        this.logger?.warn(
          "webrtc",
          `Rolling back local offer for colliding offer from ${peer.displayName} (polite peer)`,
        );
        await pc.setLocalDescription({ type: "rollback" });
      }
      await pc.setRemoteDescription(description);
      peer.isSettingRemoteAnswerPending = false;
      await this.flushCandidates(peer);

      if (description.type === "offer") {
        await pc.setLocalDescription();
        if (pc.localDescription?.type === "answer") {
          const answer = descriptionPayload(pc.localDescription);
          if (answer) {
            this.logger?.info(
              "webrtc",
              `→ answer to ${peer.displayName} (${shortId(peer.participantId)})`,
              summarizeSdp(answer.sdp),
            );
            this.send("answer", answer, peer.participantId);
          }
        }
      }
    } catch (error) {
      peer.isSettingRemoteAnswerPending = false;
      this.logger?.error(
        "webrtc",
        `Negotiation failed with ${peer.displayName}`,
        error instanceof Error ? error.message : String(error),
      );
      if (!peer.ignoreOffer) {
        this.update({
          status: "signaling-error",
          message: "Could not negotiate the call. Leave and try again.",
        });
      }
    }
  }

  private async handleRemoteCandidate(envelope: SignalEnvelope): Promise<void> {
    const candidate = envelope.payload as RTCIceCandidateInit | null;
    if (!candidate || typeof candidate.candidate !== "string") return;

    const peer = this.peers.get(envelope.from);
    if (!peer || peer.sessionId !== envelope.sessionId || !peer.pc) return;

    if (!peer.pc.remoteDescription) {
      peer.pendingCandidates.push(candidate);
      this.logger?.info(
        "ice",
        `Buffered early ICE candidate from ${peer.displayName} (${peer.pendingCandidates.length} queued)`,
        summarizeCandidate(candidate.candidate),
      );
      return;
    }

    try {
      await peer.pc.addIceCandidate(candidate);
      this.logger?.info(
        "ice",
        `Added remote ICE candidate from ${peer.displayName}`,
        summarizeCandidate(candidate.candidate),
      );
    } catch (error) {
      this.logger?.warn(
        "ice",
        `Discarded ICE candidate from ${peer.displayName}`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async flushCandidates(peer: PeerState): Promise<void> {
    if (!peer.pc) return;
    const queued = peer.pendingCandidates.splice(0);
    if (queued.length > 0) {
      this.logger?.info(
        "ice",
        `Flushing ${queued.length} buffered ICE candidate(s) for ${peer.displayName}`,
      );
    }
    for (const candidate of queued) {
      try {
        await peer.pc.addIceCandidate(candidate);
      } catch {
        // Stale candidates from a rolled-back offer are safe to discard.
      }
    }
  }

  private handleRemoteLeave(envelope: SignalEnvelope): void {
    const peer = this.peers.get(envelope.from);
    if (!peer) return;
    const name = peer.displayName;
    this.logger?.info(
      "mesh",
      `Peer ${name} (${shortId(envelope.from)}) left the call`,
    );
    this.removePeer(envelope.from);
    this.scheduleHelloRetry();
    if (this.peers.size === 0) {
      this.update({
        status: "peer-left",
        message: `${name} left the call.`,
        participants: [],
        remoteName: null,
        remoteStream: null,
      });
    } else {
      this.statusNotice = `${name} left the call.`;
      this.syncStatus();
    }
  }

  private createPeerEntry(
    participantId: string,
    sessionId: string,
    displayName: string,
    role: CallRole,
  ): PeerState {
    const peer: PeerState = {
      participantId,
      sessionId,
      displayName,
      role,
      polite: this.participantId < participantId,
      pc: null,
      remoteStream: null,
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      pendingCandidates: [],
      localReadySent: false,
      remoteReady: false,
      readyRetryTimer: null,
      iceRestartTimer: null,
      iceRestartAttempts: 0,
    };
    this.peers.set(participantId, peer);
    return peer;
  }

  private ensurePeer(peer: PeerState): RTCPeerConnection {
    if (peer.pc) return peer.pc;

    const pc = this.createPeerConnection({ iceServers: this.iceServers });
    peer.pc = pc;
    this.logger?.info(
      "webrtc",
      `Created RTCPeerConnection for ${peer.displayName} (${shortId(peer.participantId)})`,
      `polite=${String(peer.polite)}`,
    );

    pc.onicecandidate = (event) => {
      if (!event.candidate) {
        this.logger?.info(
          "ice",
          `ICE gathering complete for ${peer.displayName}`,
        );
        return;
      }
      this.logger?.info(
        "ice",
        `→ local ICE candidate to ${peer.displayName}`,
        summarizeCandidate(event.candidate.candidate),
      );
      this.send("ice", candidatePayload(event.candidate), peer.participantId);
    };

    pc.oniceconnectionstatechange = () => {
      if (this.peers.get(peer.participantId) !== peer) return;
      this.logger?.info(
        "ice",
        `${peer.displayName} iceConnectionState=${pc.iceConnectionState}`,
      );
      this.syncStatus();
    };

    pc.onicegatheringstatechange = () => {
      if (this.peers.get(peer.participantId) !== peer) return;
      this.logger?.info(
        "ice",
        `${peer.displayName} iceGatheringState=${pc.iceGatheringState}`,
      );
    };

    pc.onsignalingstatechange = () => {
      if (this.peers.get(peer.participantId) !== peer) return;
      this.logger?.info(
        "webrtc",
        `${peer.displayName} signalingState=${pc.signalingState}`,
      );
    };

    pc.ontrack = (event) => {
      if (this.peers.get(peer.participantId) !== peer) return;
      const track = event.track;
      const incomingStream = event.streams?.[0] ?? null;

      if (track) {
        if (!peer.remoteStream) {
          peer.remoteStream =
            typeof MediaStream !== "undefined" ? new MediaStream() : incomingStream;
        }
        if (
          peer.remoteStream &&
          typeof peer.remoteStream.addTrack === "function" &&
          !peer.remoteStream.getTracks().some((t) => t.id === track.id)
        ) {
          peer.remoteStream.addTrack(track);
        }
        this.logger?.info(
          "media",
          `← remote ${track.kind} track from ${peer.displayName}`,
          `readyState=${track.readyState} muted=${String(track.muted)} streams=${event.streams?.length ?? 0}`,
        );
        const publish = () => {
          if (this.disposed || this.peers.get(peer.participantId) !== peer) return;
          this.syncStatus();
        };
        track.onunmute = publish;
        track.onmute = publish;
        track.onended = () => {
          if (peer.remoteStream && typeof peer.remoteStream.removeTrack === "function") {
            peer.remoteStream.removeTrack(track);
          }
          publish();
        };
      } else if (incomingStream) {
        peer.remoteStream = incomingStream;
      }

      this.syncStatus();
    };

    pc.onconnectionstatechange = () => {
      if (this.peers.get(peer.participantId) !== peer) return;
      this.logger?.log(
        pc.connectionState === "failed"
          ? "error"
          : pc.connectionState === "disconnected"
            ? "warn"
            : "info",
        "webrtc",
        `${peer.displayName} connectionState=${pc.connectionState}`,
      );

      if (pc.connectionState === "connected") {
        peer.iceRestartAttempts = 0;
        if (peer.iceRestartTimer !== null) {
          clearTimeout(peer.iceRestartTimer);
          peer.iceRestartTimer = null;
        }
        this.statusNotice = null;
      } else if (pc.connectionState === "disconnected") {
        this.scheduleIceRestart(peer, this.iceRestartDelayMs);
      } else if (pc.connectionState === "failed") {
        this.tryIceRestart(peer);
      }
      this.syncStatus();
    };

    pc.onnegotiationneeded = () => {
      this.logger?.info(
        "webrtc",
        `onnegotiationneeded for ${peer.displayName}`,
        `remoteReady=${String(peer.remoteReady)} signalingState=${pc.signalingState}`,
      );
      void this.negotiate(peer);
    };

    const tracks = this.localStream?.getTracks() ?? [];
    for (const track of tracks) {
      try {
        pc.addTrack(track, this.localStream as MediaStream);
      } catch (error) {
        this.logger?.warn(
          "media",
          `Failed adding local ${track.kind} track for ${peer.displayName}`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    // Ensure audio/video m-lines exist when joining listen-only so ICE still runs.
    if (typeof pc.addTransceiver === "function") {
      if (!tracks.some((track) => track.kind === "audio")) {
        pc.addTransceiver("audio", { direction: "recvonly" });
      }
      if (!tracks.some((track) => track.kind === "video")) {
        pc.addTransceiver("video", { direction: "recvonly" });
      }
    }

    return pc;
  }

  private scheduleIceRestart(peer: PeerState, delayMs: number): void {
    if (peer.iceRestartTimer !== null || this.disposed) return;
    peer.iceRestartTimer = setTimeout(() => {
      peer.iceRestartTimer = null;
      if (this.disposed || this.peers.get(peer.participantId) !== peer || !peer.pc) {
        return;
      }
      if (
        peer.pc.connectionState === "disconnected" ||
        peer.pc.connectionState === "failed"
      ) {
        this.tryIceRestart(peer);
      }
    }, delayMs);
  }

  private tryIceRestart(peer: PeerState): void {
    if (this.disposed || this.peers.get(peer.participantId) !== peer || !peer.pc) {
      return;
    }
    if (this.transport.state !== "open") {
      this.logger?.warn(
        "ice",
        `Skipping ICE restart for ${peer.displayName}: signaling state=${this.transport.state}`,
      );
      return;
    }
    if (peer.iceRestartAttempts >= this.maxIceRestarts) {
      this.logger?.error(
        "ice",
        `Exhausted ${this.maxIceRestarts} ICE restart attempts for ${peer.displayName}`,
      );
      this.syncStatus();
      return;
    }
    peer.iceRestartAttempts += 1;
    this.logger?.warn(
      "ice",
      `Attempting ICE restart #${peer.iceRestartAttempts} for ${peer.displayName}`,
    );
    if (typeof peer.pc.restartIce === "function") {
      peer.pc.restartIce();
    }
    void this.negotiate(peer);
  }

  private async negotiate(peer: PeerState): Promise<void> {
    if (this.disposed || this.peers.get(peer.participantId) !== peer || !peer.pc) {
      return;
    }
    if (!peer.remoteReady) {
      this.logger?.info(
        "webrtc",
        `Deferring negotiate with ${peer.displayName} until peer is ready`,
      );
      return;
    }
    if (peer.makingOffer || peer.pc.signalingState !== "stable") {
      this.logger?.info(
        "webrtc",
        `Skipping negotiate with ${peer.displayName}`,
        `makingOffer=${String(peer.makingOffer)} signalingState=${peer.pc.signalingState}`,
      );
      return;
    }

    peer.makingOffer = true;
    try {
      await peer.pc.setLocalDescription();
      if (peer.pc.localDescription?.type !== "offer") return;
      const offer = descriptionPayload(peer.pc.localDescription);
      if (offer) {
        this.logger?.info(
          "webrtc",
          `→ offer to ${peer.displayName} (${shortId(peer.participantId)})`,
          summarizeSdp(offer.sdp),
        );
        this.send("offer", offer, peer.participantId);
      }
    } catch (error) {
      this.logger?.error(
        "webrtc",
        `Failed creating offer for ${peer.displayName}`,
        error instanceof Error ? error.message : String(error),
      );
      this.update({
        status: "signaling-error",
        message: "Could not start the call. Leave and try again.",
      });
    } finally {
      peer.makingOffer = false;
    }
  }

  private buildParticipantSnapshots(): RemoteParticipantSnapshot[] {
    return Array.from(this.peers.values()).map((peer) => {
      const tracks = peer.remoteStream?.getTracks() ?? [];
      const stream =
        tracks.length > 0 && typeof MediaStream !== "undefined"
          ? new MediaStream(tracks)
          : peer.remoteStream;
      return {
        participantId: peer.participantId,
        displayName: peer.displayName,
        role: peer.role,
        stream,
        connectionState: peer.pc?.connectionState ?? "new",
        iceConnectionState: peer.pc?.iceConnectionState ?? "new",
        hasAudio: tracks.some((t) => t.kind === "audio" && t.readyState !== "ended"),
        hasVideo: tracks.some((t) => t.kind === "video" && t.readyState !== "ended"),
      };
    });
  }

  private syncStatus(defaultWaitingMessage?: string): void {
    if (this.disposed) return;
    if (this.snapshot.status === "room-full") return;

    const participants = this.buildParticipantSnapshots();
    const first = participants[0] ?? null;
    const remoteName =
      participants.length === 0
        ? null
        : participants.map((p) => p.displayName).join(", ");
    const remoteStream = first?.stream ?? null;

    if (this.transport.state === "error") {
      this.update({
        status: "signaling-error",
        message: this.transportErrorMessage(),
        participants,
        remoteName,
        remoteStream,
      });
      return;
    }

    if (participants.length === 0) {
      this.update({
        status: "waiting",
        message: this.statusNotice ?? defaultWaitingMessage ?? "Waiting for others to join.",
        participants,
        remoteName,
        remoteStream,
      });
      return;
    }

    const anyConnected = participants.some((p) => p.connectionState === "connected");
    const allExhausted = participants.every(
      (p) =>
        p.connectionState === "failed" &&
        (this.peers.get(p.participantId)?.iceRestartAttempts ?? 0) >=
          this.maxIceRestarts,
    );

    if (allExhausted) {
      this.update({
        status: "signaling-error",
        message: "The media connection failed. Leave and try again.",
        participants,
        remoteName,
        remoteStream,
      });
      return;
    }

    if (anyConnected) {
      const connectingPeers = participants.filter(
        (p) => p.connectionState !== "connected",
      );
      this.update({
        status: "connected",
        message:
          connectingPeers.length > 0
            ? `Connecting to ${connectingPeers.map((p) => p.displayName).join(", ")}…`
            : this.statusNotice,
        participants,
        remoteName,
        remoteStream,
      });
      return;
    }

    this.update({
      status: "connecting",
      message: this.statusNotice ?? `Connecting to ${remoteName}…`,
      participants,
      remoteName,
      remoteStream,
    });
  }

  private removePeer(participantId: string): void {
    const peer = this.peers.get(participantId);
    if (!peer) return;
    this.clearPeerTimers(peer);
    this.closePeer(peer);
    this.peers.delete(participantId);
  }

  private closePeer(peer: PeerState): void {
    const pc = peer.pc;
    if (!pc) return;
    pc.onicecandidate = null;
    pc.oniceconnectionstatechange = null;
    pc.onicegatheringstatechange = null;
    pc.onsignalingstatechange = null;
    pc.ontrack = null;
    pc.onconnectionstatechange = null;
    pc.onnegotiationneeded = null;
    try {
      pc.close();
    } catch {
      // The connection may already be closed by the browser.
    }
    peer.pc = null;
    peer.remoteStream = null;
    peer.pendingCandidates = [];
  }
}
