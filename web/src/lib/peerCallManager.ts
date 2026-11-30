import type { CallRole } from "./invite";
import {
  type SignalEnvelope,
  type SignalType,
  type SignalingConnectionState,
  type SignalingTransport,
  SessionTracker,
} from "./signaling";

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

export interface CallSnapshot {
  status: CallStatus;
  message: string | null;
  remoteName: string | null;
  remoteStream: MediaStream | null;
  muted: boolean;
  cameraOff: boolean;
  role: CallRole;
}

export type PeerConnectionFactory = (
  configuration: RTCConfiguration,
) => RTCPeerConnection;

export interface PeerCallManagerOptions {
  transport: SignalingTransport;
  role: CallRole;
  participantId: string;
  sessionId: string;
  displayName: string;
  localStream: MediaStream | null;
  createPeerConnection?: PeerConnectionFactory;
  iceServers?: RTCIceServer[];
  joinRetryMs?: number;
  joinTimeoutMs?: number;
  readyRetryMs?: number;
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
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  pendingCandidates: RTCIceCandidateInit[];
  remoteReady: boolean;
}

interface AdmittedGuest {
  participantId: string;
  sessionId: string;
  displayName: string;
}

interface HelloPayload {
  displayName?: string;
  role?: CallRole;
}

interface JoinRequestPayload {
  displayName?: string;
}

interface JoinAcceptedPayload {
  displayName?: string;
  role?: CallRole;
}

interface JoinRejectedPayload {
  reason?: string;
}

function cleanName(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 80) : fallback;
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

const defaultPeerConnectionFactory: PeerConnectionFactory = (configuration) =>
  new RTCPeerConnection(configuration);

/**
 * Owns the signaling state and peer connections for one meeting tab.
 *
 * Admission is client-enforced: the host admits one guest and rejects other
 * tabs with `room-full`. Media is peer-to-peer; the FreeAppStore room carries
 * only signaling messages.
 */
export class PeerCallManager {
  private readonly transport: SignalingTransport;
  private readonly role: CallRole;
  private readonly participantId: string;
  private readonly sessionId: string;
  private readonly displayName: string;
  private readonly localStream: MediaStream | null;
  private readonly createPeerConnection: PeerConnectionFactory;
  private readonly iceServers: RTCIceServer[];
  private readonly joinRetryMs: number;
  private readonly joinTimeoutMs: number;
  private readonly readyRetryMs: number;
  private readonly now: () => number;
  private readonly stopTracksOnLeave: boolean;
  private readonly sessions = new SessionTracker();
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribes: Array<() => void> = [];
  private readonly knownNames = new Map<string, string>();

  private snapshot: CallSnapshot;
  private remote: PeerState | null = null;
  private admittedGuest: AdmittedGuest | null = null;
  private started = false;
  private disposed = false;
  private localReadySent = false;
  private lastTransportState: SignalingConnectionState;
  private joinRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private joinTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private readyRetryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: PeerCallManagerOptions) {
    this.transport = options.transport;
    this.role = options.role;
    this.participantId = options.participantId;
    this.sessionId = options.sessionId;
    this.displayName = cleanName(options.displayName, "Guest");
    this.localStream = options.localStream;
    this.createPeerConnection =
      options.createPeerConnection ?? defaultPeerConnectionFactory;
    this.iceServers = options.iceServers ?? DEFAULT_ICE_SERVERS;
    this.joinRetryMs = options.joinRetryMs ?? 1500;
    this.joinTimeoutMs = options.joinTimeoutMs ?? 20000;
    this.readyRetryMs = options.readyRetryMs ?? 1200;
    this.now = options.now ?? Date.now;
    this.stopTracksOnLeave = options.stopTracksOnLeave ?? true;
    this.lastTransportState = this.transport.state;

    const audio = this.localStream?.getAudioTracks()[0];
    const video = this.localStream?.getVideoTracks()[0];
    this.snapshot = {
      status: "idle",
      message: null,
      remoteName: null,
      remoteStream: null,
      muted: audio ? !audio.enabled : true,
      cameraOff: video ? !video.enabled : true,
      role: this.role,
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

    this.unsubscribes.push(
      this.transport.onEnvelope((envelope) => this.handleEnvelope(envelope)),
      this.transport.onState((state) => this.handleTransportState(state)),
    );

    this.sendHello();
    if (this.role === "guest") {
      this.update({ status: "connecting", message: "Asking to join…" });
      this.sendJoinRequest();
      this.scheduleJoinRetry();
      this.joinTimeoutTimer = setTimeout(() => {
        if (this.disposed || this.remote) return;
        this.stopJoinTimers();
        this.update({
          status: "signaling-error",
          message: "No one answered the invite. Check the link and try again.",
        });
      }, this.joinTimeoutMs);
    } else {
      this.update({ status: "waiting", message: "Waiting for someone to join." });
    }
  }

  toggleMic(): boolean {
    const tracks = this.localStream?.getAudioTracks() ?? [];
    if (tracks.length === 0) {
      this.update({ message: "No microphone is available for this call." });
      return this.snapshot.muted;
    }
    const nextEnabled = !tracks[0].enabled;
    for (const track of tracks) track.enabled = nextEnabled;
    this.update({ muted: !nextEnabled, message: null });
    return this.snapshot.muted;
  }

  toggleCamera(): boolean {
    const tracks = this.localStream?.getVideoTracks() ?? [];
    if (tracks.length === 0) {
      this.update({ message: "No camera is available for this call." });
      return this.snapshot.cameraOff;
    }
    const nextEnabled = !tracks[0].enabled;
    for (const track of tracks) track.enabled = nextEnabled;
    this.update({ cameraOff: !nextEnabled, message: null });
    return this.snapshot.cameraOff;
  }

  /** Closes signaling and peers without stopping the preview stream. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    this.clearTimers();
    for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe();
    if (this.remote) this.closePeer(this.remote);
    this.remote = null;
    this.admittedGuest = null;
    this.sessions.clear();
    this.transport.close();
    this.update({
      status: "ended",
      message: null,
      remoteName: null,
      remoteStream: null,
    });
  }

  /** Ends the call and stops every local track. Safe to call twice. */
  leave(): void {
    if (this.disposed) return;
    if (this.started) this.send("leave", {}, "all");
    this.dispose();
    if (this.stopTracksOnLeave) {
      for (const track of this.localStream?.getTracks() ?? []) track.stop();
    }
  }

  private update(patch: Partial<CallSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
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

  private sendHello(): void {
    this.send(
      "hello",
      { displayName: this.displayName, role: this.role },
      "all",
    );
  }

  private sendJoinRequest(): void {
    if (this.role !== "guest" || this.disposed) return;
    this.send("join-request", { displayName: this.displayName }, "host");
  }

  private sendReady(): void {
    const peer = this.remote;
    if (!peer) return;
    this.send(
      "ready",
      { displayName: this.displayName, role: this.role },
      peer.participantId,
    );
    this.localReadySent = true;
    this.scheduleReadyRetry();
  }

  private scheduleJoinRetry(): void {
    if (this.joinRetryTimer !== null) return;
    this.joinRetryTimer = setTimeout(() => {
      this.joinRetryTimer = null;
      if (this.disposed || this.role !== "guest" || this.remote) return;
      this.sendJoinRequest();
      this.scheduleJoinRetry();
    }, this.joinRetryMs);
  }

  private scheduleReadyRetry(): void {
    if (this.readyRetryTimer !== null) return;
    this.readyRetryTimer = setTimeout(() => {
      this.readyRetryTimer = null;
      const peer = this.remote;
      if (this.disposed || !peer || peer.remoteReady || !this.localReadySent) return;
      this.send(
        "ready",
        { displayName: this.displayName, role: this.role },
        peer.participantId,
      );
      this.scheduleReadyRetry();
    }, this.readyRetryMs);
  }

  private stopJoinTimers(): void {
    if (this.joinRetryTimer !== null) {
      clearTimeout(this.joinRetryTimer);
      this.joinRetryTimer = null;
    }
    if (this.joinTimeoutTimer !== null) {
      clearTimeout(this.joinTimeoutTimer);
      this.joinTimeoutTimer = null;
    }
  }

  private clearTimers(): void {
    this.stopJoinTimers();
    if (this.readyRetryTimer !== null) {
      clearTimeout(this.readyRetryTimer);
      this.readyRetryTimer = null;
    }
  }

  private handleTransportState(state: SignalingConnectionState): void {
    if (this.disposed) return;
    const wasOpen = this.lastTransportState === "open";
    this.lastTransportState = state;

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
      if (this.snapshot.status === "signaling-error") {
        if (this.remote?.pc?.connectionState === "connected") {
          this.update({ status: "connected", message: null });
        } else if (this.remote) {
          this.update({ status: "connecting", message: null });
        } else if (this.role === "host") {
          this.update({ status: "waiting", message: "Waiting for someone to join." });
        } else {
          this.update({ status: "connecting", message: "Asking to join…" });
        }
      }
      // Re-run the handshake after the room reconnects. The room service
      // reconnects on its own; this tells the other side we are still here.
      this.sendHello();
      if (this.remote) {
        this.remote.remoteReady = false;
        this.sendReady();
      } else if (this.role === "guest") {
        // The first join-request may have been dropped while the socket was
        // still connecting. Send it again as soon as the room opens.
        this.sendJoinRequest();
      }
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
    if (!this.sessions.accept(envelope)) return;

    switch (envelope.type) {
      case "hello":
        this.handleHello(envelope);
        break;
      case "join-request":
        this.handleJoinRequest(envelope);
        break;
      case "join-accepted":
        this.handleJoinAccepted(envelope);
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

  private handleHello(envelope: SignalEnvelope): void {
    const payload = (envelope.payload ?? {}) as HelloPayload;
    const name = cleanName(payload.displayName, "Guest");
    this.knownNames.set(envelope.from, name);

    if (
      this.remote &&
      this.remote.participantId === envelope.from &&
      this.remote.sessionId !== envelope.sessionId
    ) {
      // The other tab reloaded. Tear down its old peer connection and start a
      // fresh handshake instead of mixing messages from two sessions.
      this.closeRemote();
      this.admittedGuest = null;
      if (this.role === "host") {
        this.update({
          status: "waiting",
          message: "Waiting for someone to join.",
          remoteName: null,
        });
      } else {
        this.update({
          status: "connecting",
          message: "Rejoining the meeting…",
          remoteName: null,
        });
        this.sendJoinRequest();
        this.scheduleJoinRetry();
      }
    }
  }

  private handleJoinRequest(envelope: SignalEnvelope): void {
    if (this.role !== "host") return;
    const payload = (envelope.payload ?? {}) as JoinRequestPayload;
    const name = cleanName(
      payload.displayName,
      this.knownNames.get(envelope.from) ?? "Guest",
    );

    if (
      this.admittedGuest &&
      (this.admittedGuest.participantId !== envelope.from ||
        this.admittedGuest.sessionId !== envelope.sessionId)
    ) {
      this.send("join-rejected", { reason: "room-full" }, envelope.from);
      return;
    }

    this.admittedGuest = {
      participantId: envelope.from,
      sessionId: envelope.sessionId,
      displayName: name,
    };
    this.setRemote(envelope.from, envelope.sessionId, name, "guest");
    this.update({
      status: "connecting",
      message: null,
      remoteName: name,
    });
    this.send(
      "join-accepted",
      { displayName: this.displayName, role: "host" },
      envelope.from,
    );
    this.sendReady();
  }

  private handleJoinAccepted(envelope: SignalEnvelope): void {
    if (this.role !== "guest") return;
    const payload = (envelope.payload ?? {}) as JoinAcceptedPayload;
    const name = cleanName(
      payload.displayName,
      this.knownNames.get(envelope.from) ?? "Host",
    );
    this.stopJoinTimers();
    this.setRemote(envelope.from, envelope.sessionId, name, "host");
    this.update({
      status: "connecting",
      message: null,
      remoteName: name,
    });
    this.ensurePeer();
    this.sendReady();
  }

  private handleJoinRejected(envelope: SignalEnvelope): void {
    if (this.role !== "guest") return;
    const payload = (envelope.payload ?? {}) as JoinRejectedPayload;
    this.stopJoinTimers();
    this.closeRemote();
    this.update({
      status: payload.reason === "room-full" ? "room-full" : "signaling-error",
      message:
        payload.reason === "room-full"
          ? "This meeting already has two people."
          : "The host could not admit this tab.",
      remoteName: null,
    });
    this.transport.close();
  }

  private handleReady(envelope: SignalEnvelope): void {
    const peer = this.remote;
    if (!peer || peer.participantId !== envelope.from) return;
    if (peer.sessionId !== envelope.sessionId) return;

    peer.remoteReady = true;
    if (this.readyRetryTimer !== null) {
      clearTimeout(this.readyRetryTimer);
      this.readyRetryTimer = null;
    }

    if (
      !peer.pc ||
      peer.pc.connectionState === "failed" ||
      peer.pc.connectionState === "closed"
    ) {
      this.ensurePeer();
    }

    // Both sides may offer; perfect negotiation resolves the glare. The guest
    // is impolite, so it keeps its own offer when both arrive together.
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

    let peer = this.remote;
    if (!peer || peer.participantId !== envelope.from) {
      if (this.role === "guest") return;
      return;
    }
    if (peer.sessionId !== envelope.sessionId) return;
    if (!peer.pc) {
      peer = this.ensurePeer();
      if (!peer) return;
    }

    const pc = peer.pc;
    if (!pc) return;

    const readyForOffer =
      !peer.makingOffer &&
      (pc.signalingState === "stable" || peer.isSettingRemoteAnswerPending);
    const offerCollision = description.type === "offer" && !readyForOffer;
    peer.ignoreOffer = !peer.polite && offerCollision;
    if (peer.ignoreOffer) return;

    peer.isSettingRemoteAnswerPending = description.type === "answer";
    try {
      if (offerCollision) {
        await Promise.all([
          pc.setLocalDescription({ type: "rollback" }),
          pc.setRemoteDescription(description),
        ]);
      } else {
        await pc.setRemoteDescription(description);
      }
      peer.isSettingRemoteAnswerPending = false;
      await this.flushCandidates(peer);

      if (description.type === "offer") {
        await pc.setLocalDescription();
        if (pc.localDescription?.type === "answer") {
          const answer = descriptionPayload(pc.localDescription);
          if (answer) this.send("answer", answer, peer.participantId);
        }
      }
    } catch {
      peer.isSettingRemoteAnswerPending = false;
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

    const peer = this.remote;
    if (!peer || peer.participantId !== envelope.from) return;
    if (peer.sessionId !== envelope.sessionId) return;
    if (!peer.pc) return;

    if (!peer.pc.remoteDescription) {
      peer.pendingCandidates.push(candidate);
      return;
    }
    try {
      await peer.pc.addIceCandidate(candidate);
    } catch {
      // Candidates can arrive after a rollback; they are safe to discard.
    }
  }

  private async flushCandidates(peer: PeerState): Promise<void> {
    if (!peer.pc) return;
    const queued = peer.pendingCandidates.splice(0);
    for (const candidate of queued) {
      try {
        await peer.pc.addIceCandidate(candidate);
      } catch {
        // A stale candidate does not invalidate the negotiated session.
      }
    }
  }

  private handleRemoteLeave(envelope: SignalEnvelope): void {
    const peer = this.remote;
    if (!peer || peer.participantId !== envelope.from) return;
    this.closeRemote();
    this.admittedGuest = null;
    this.update({
      status: "peer-left",
      message: "The other person left the call.",
      remoteName: null,
      remoteStream: null,
    });
  }

  private setRemote(
    participantId: string,
    sessionId: string,
    displayName: string,
    role: CallRole,
  ): void {
    if (
      this.remote &&
      (this.remote.participantId !== participantId ||
        this.remote.sessionId !== sessionId)
    ) {
      this.closeRemote();
    }
    if (
      !this.remote ||
      this.remote.participantId !== participantId ||
      this.remote.sessionId !== sessionId
    ) {
      this.remote = {
        participantId,
        sessionId,
        displayName,
        role,
        polite: this.role === "host",
        pc: null,
        makingOffer: false,
        ignoreOffer: false,
        isSettingRemoteAnswerPending: false,
        pendingCandidates: [],
        remoteReady: false,
      };
      this.localReadySent = false;
    } else {
      this.remote.displayName = displayName;
      this.remote.role = role;
    }
  }

  private ensurePeer(): PeerState | null {
    const peer = this.remote;
    if (!peer) return null;
    if (peer.pc) return peer;

    const pc = this.createPeerConnection({ iceServers: this.iceServers });
    peer.pc = pc;

    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      this.send("ice", candidatePayload(event.candidate), peer.participantId);
    };
    pc.ontrack = (event) => {
      const stream = event.streams[0] ?? null;
      if (stream) this.update({ remoteStream: stream });
    };
    pc.onconnectionstatechange = () => {
      if (this.remote !== peer) return;
      if (pc.connectionState === "connected") {
        this.update({ status: "connected", message: null });
      } else if (pc.connectionState === "failed") {
        this.update({
          status: "signaling-error",
          message: "The media connection failed. Leave and try again.",
        });
      } else if (pc.connectionState === "disconnected") {
        this.update({
          status: "connecting",
          message: "Reconnecting to the other person…",
        });
      }
    };
    pc.onnegotiationneeded = () => {
      void this.negotiate(peer);
    };

    const tracks = this.localStream?.getTracks() ?? [];
    for (const track of tracks) {
      try {
        pc.addTrack(track, this.localStream as MediaStream);
      } catch {
        // A stopped track cannot be added; the call can continue without it.
      }
    }
    // Ensure at least recvonly audio/video m-lines exist so listen-only calls
    // still gather ICE candidates and complete WebRTC negotiation.
    if (typeof pc.addTransceiver === "function") {
      if (!tracks.some((track) => track.kind === "audio")) {
        pc.addTransceiver("audio", { direction: "recvonly" });
      }
      if (!tracks.some((track) => track.kind === "video")) {
        pc.addTransceiver("video", { direction: "recvonly" });
      }
    }

    return peer;
  }

  private async negotiate(peer: PeerState): Promise<void> {
    if (this.disposed || this.remote !== peer || !peer.pc) return;
    if (!peer.remoteReady) return;
    if (peer.makingOffer || peer.pc.signalingState !== "stable") return;

    peer.makingOffer = true;
    try {
      await peer.pc.setLocalDescription();
      if (peer.pc.localDescription?.type !== "offer") return;
      const offer = descriptionPayload(peer.pc.localDescription);
      if (offer) this.send("offer", offer, peer.participantId);
    } catch {
      this.update({
        status: "signaling-error",
        message: "Could not start the call. Leave and try again.",
      });
    } finally {
      peer.makingOffer = false;
    }
  }

  private closeRemote(): void {
    if (this.remote) this.closePeer(this.remote);
    this.remote = null;
    this.localReadySent = false;
    if (this.readyRetryTimer !== null) {
      clearTimeout(this.readyRetryTimer);
      this.readyRetryTimer = null;
    }
  }

  private closePeer(peer: PeerState): void {
    const pc = peer.pc;
    if (!pc) return;
    pc.onicecandidate = null;
    pc.ontrack = null;
    pc.onconnectionstatechange = null;
    pc.onnegotiationneeded = null;
    try {
      pc.close();
    } catch {
      // The connection may already be closed by the browser.
    }
    peer.pc = null;
    peer.pendingCandidates = [];
    this.update({ remoteStream: null });
  }
}
