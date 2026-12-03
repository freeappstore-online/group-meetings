/**
 * Minimal RTCPeerConnection double for the call-manager tests. It models the
 * signaling state machine closely enough to exercise offer/answer glare and
 * early ICE buffering without a real browser.
 */
export class FakePeerConnection {
  localDescription: RTCSessionDescription | null = null;
  remoteDescription: RTCSessionDescription | null = null;
  signalingState: RTCSignalingState = "stable";
  connectionState: RTCPeerConnectionState = "new";
  iceConnectionState: RTCIceConnectionState = "new";
  iceGatheringState: RTCIceGatheringState = "new";
  closed = false;
  rollbackCount = 0;
  iceRestarted = false;
  addedTracks: MediaStreamTrack[] = [];
  addedTransceivers: Array<{ kind: string; direction: string }> = [];
  transceivers: Array<{
    direction: RTCRtpTransceiverDirection;
    sender: {
      track: MediaStreamTrack | null;
      replaceTrack: (track: MediaStreamTrack | null) => Promise<void>;
    };
    receiver: { track: { kind: string } };
  }> = [];
  addedCandidates: RTCIceCandidateInit[] = [];

  onicecandidate: ((event: { candidate: RTCIceCandidate | null }) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onicegatheringstatechange: (() => void) | null = null;
  onsignalingstatechange: (() => void) | null = null;
  ontrack: ((event: { track?: MediaStreamTrack; streams: MediaStream[] }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  onnegotiationneeded: (() => void) | null = null;

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: `offer-${Math.random().toString(16).slice(2)}` };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: "answer", sdp: `answer-${Math.random().toString(16).slice(2)}` };
  }

  async setLocalDescription(
    description?: RTCLocalSessionDescriptionInit,
  ): Promise<void> {
    if (description?.type === "rollback") {
      this.rollbackCount += 1;
      this.localDescription = null;
      this.signalingState = "stable";
      return;
    }

    let next = description;
    if (!next) {
      next =
        this.signalingState === "have-remote-offer"
          ? await this.createAnswer()
          : await this.createOffer();
    }
    this.localDescription = {
      type: next.type ?? "offer",
      sdp: next.sdp ?? "",
    } as RTCSessionDescription;
    this.signalingState =
      next.type === "offer" ? "have-local-offer" : "stable";
  }

  async setRemoteDescription(
    description: RTCSessionDescriptionInit,
  ): Promise<void> {
    this.remoteDescription = {
      type: description.type,
      sdp: description.sdp ?? "",
    } as RTCSessionDescription;
    this.signalingState =
      description.type === "offer" ? "have-remote-offer" : "stable";
  }

  async addIceCandidate(candidate?: RTCIceCandidateInit | null): Promise<void> {
    if (candidate) this.addedCandidates.push(candidate);
  }

  addTrack(track: MediaStreamTrack): RTCRtpSender {
    this.addedTracks.push(track);
    return { track } as RTCRtpSender;
  }

  addTransceiver(
    kind: string,
    init?: RTCRtpTransceiverInit,
  ): RTCRtpTransceiver {
    const direction = init?.direction ?? "sendrecv";
    this.addedTransceivers.push({ kind, direction });
    const sender = {
      track: null as MediaStreamTrack | null,
      replaceTrack: async (nextTrack: MediaStreamTrack | null) => {
        sender.track = nextTrack;
      },
    };
    const transceiver = {
      direction,
      sender,
      receiver: { track: { kind } },
    };
    this.transceivers.push(transceiver);
    return transceiver as unknown as RTCRtpTransceiver;
  }

  getTransceivers(): RTCRtpTransceiver[] {
    return this.transceivers as unknown as RTCRtpTransceiver[];
  }

  getSenders(): RTCRtpSender[] {
    return this.addedTracks.map((track) => ({ track }) as RTCRtpSender);
  }

  restartIce(): void {
    this.iceRestarted = true;
  }

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }

  emitNegotiationNeeded(): void {
    this.onnegotiationneeded?.();
  }

  emitIceCandidate(candidate: RTCIceCandidateInit): void {
    this.onicecandidate?.({ candidate: candidate as RTCIceCandidate });
  }

  emitTrack(track: MediaStreamTrack, stream?: MediaStream): void {
    this.ontrack?.({ track, streams: stream ? [stream] : [] });
  }

  simulateConnected(): void {
    this.connectionState = "connected";
    this.iceConnectionState = "connected";
    this.oniceconnectionstatechange?.();
    this.onconnectionstatechange?.();
  }

  simulateDisconnected(): void {
    this.connectionState = "disconnected";
    this.iceConnectionState = "disconnected";
    this.oniceconnectionstatechange?.();
    this.onconnectionstatechange?.();
  }

  simulateFailed(): void {
    this.connectionState = "failed";
    this.iceConnectionState = "failed";
    this.oniceconnectionstatechange?.();
    this.onconnectionstatechange?.();
  }
}
