import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionLogger } from "./debugLog";
import type { CallRole } from "./invite";
import { PeerCallManager } from "./peerCallManager";
import type { SignalEnvelope, SignalType } from "./signaling";
import { FakePeerConnection } from "../test/fakePeerConnection";
import { MockSignalingTransport } from "../test/mockSignalingTransport";

const managers: PeerCallManager[] = [];
let clock = 0;

function nextTime(): number {
  clock += 1;
  return clock;
}

interface FakeStream {
  stream: MediaStream;
  audio: MediaStreamTrack;
  video: MediaStreamTrack;
}

function makeStream(audioEnabled = true, videoEnabled = true): FakeStream {
  const audio = {
    id: `audio-${Math.random().toString(16).slice(2)}`,
    kind: "audio",
    enabled: audioEnabled,
    readyState: "live",
    stop: vi.fn(),
  } as unknown as MediaStreamTrack;
  const video = {
    id: `video-${Math.random().toString(16).slice(2)}`,
    kind: "video",
    enabled: videoEnabled,
    readyState: "live",
    stop: vi.fn(),
  } as unknown as MediaStreamTrack;
  const stream = {
    getAudioTracks: () => [audio],
    getVideoTracks: () => [video],
    getTracks: () => [audio, video],
  } as unknown as MediaStream;
  return { stream, audio, video };
}

function makeManager(
  role: CallRole,
  transport: MockSignalingTransport,
  participantId: string,
  sessionId: string,
  displayName: string,
  stream: MediaStream | null,
  pcs: FakePeerConnection[],
  logger?: ConnectionLogger,
  overrides: Partial<ConstructorParameters<typeof PeerCallManager>[0]> = {},
): PeerCallManager {
  const manager = new PeerCallManager({
    transport,
    role,
    participantId,
    sessionId,
    displayName,
    localStream: stream,
    logger,
    now: nextTime,
    helloRetryMs: 5000,
    readyRetryMs: 5000,
    iceRestartDelayMs: 50,
    createPeerConnection: () => {
      const pc = new FakePeerConnection();
      pcs.push(pc);
      return pc as unknown as RTCPeerConnection;
    },
    ...overrides,
  });
  managers.push(manager);
  return manager;
}

function envelope(
  type: SignalType,
  from: string,
  sessionId: string,
  to: string,
  payload: unknown,
): SignalEnvelope {
  return { v: 1, to, from, sessionId, sentAt: nextTime(), type, payload };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose();
});

describe("PeerCallManager", () => {
  it("connects two peers through symmetric mesh signaling", async () => {
    const hostTransport = new MockSignalingTransport();
    const guestTransport = new MockSignalingTransport();
    hostTransport.connect(guestTransport);

    const hostPcs: FakePeerConnection[] = [];
    const guestPcs: FakePeerConnection[] = [];
    const logger = new ConnectionLogger(100, false);
    const host = makeManager(
      "host",
      hostTransport,
      "a-host",
      "host-s",
      "Host",
      makeStream().stream,
      hostPcs,
      logger,
    );
    const guest = makeManager(
      "guest",
      guestTransport,
      "b-guest",
      "guest-s",
      "Guest",
      makeStream().stream,
      guestPcs,
    );

    host.start();
    guest.start();
    await flush();

    expect(hostPcs).toHaveLength(1);
    expect(guestPcs).toHaveLength(1);
    expect(host.getSnapshot().participants).toHaveLength(1);
    expect(guest.getSnapshot().participants).toHaveLength(1);
    expect(host.getSnapshot().remoteName).toBe("Guest");
    expect(guest.getSnapshot().remoteName).toBe("Host");
    expect(host.getSnapshot().status).toBe("connecting");
    expect(guest.getSnapshot().status).toBe("connecting");

    const allSent = [...hostTransport.sent, ...guestTransport.sent];
    expect(allSent.some((message) => message.type === "offer")).toBe(true);
    expect(allSent.some((message) => message.type === "answer")).toBe(true);
    expect(hostPcs[0].addedTracks).toHaveLength(2);
    expect(guestPcs[0].addedTracks).toHaveLength(2);
    expect(logger.getEntries().some((entry) => entry.scope === "webrtc")).toBe(true);
    expect(logger.getEntries().some((entry) => entry.scope === "mesh")).toBe(true);
  });

  it("connects 3 participants in a full mesh and rejects a 4th with room-full", async () => {
    const tA = new MockSignalingTransport();
    const tB = new MockSignalingTransport();
    const tC = new MockSignalingTransport();
    const tD = new MockSignalingTransport();
    tA.connect(tB, tC, tD);
    tB.connect(tC, tD);
    tC.connect(tD);

    const pcsA: FakePeerConnection[] = [];
    const pcsB: FakePeerConnection[] = [];
    const pcsC: FakePeerConnection[] = [];
    const pcsD: FakePeerConnection[] = [];

    const a = makeManager("host", tA, "p-1", "s-1", "Alice", makeStream().stream, pcsA);
    const b = makeManager("guest", tB, "p-2", "s-2", "Bob", makeStream().stream, pcsB);
    const c = makeManager("guest", tC, "p-3", "s-3", "Cara", makeStream().stream, pcsC);
    const d = makeManager("guest", tD, "p-4", "s-4", "Dan", makeStream().stream, pcsD);

    a.start();
    b.start();
    c.start();
    await flush();

    expect(pcsA).toHaveLength(2);
    expect(pcsB).toHaveLength(2);
    expect(pcsC).toHaveLength(2);
    expect(a.getSnapshot().participants.map((p) => p.displayName).sort()).toEqual([
      "Bob",
      "Cara",
    ]);
    expect(b.getSnapshot().participants.map((p) => p.displayName).sort()).toEqual([
      "Alice",
      "Cara",
    ]);
    expect(c.getSnapshot().participants.map((p) => p.displayName).sort()).toEqual([
      "Alice",
      "Bob",
    ]);

    pcsA.forEach((pc) => pc.simulateConnected());
    expect(a.getSnapshot().status).toBe("connected");

    d.start();
    await flush();

    expect(d.getSnapshot().status).toBe("room-full");
    expect(d.getSnapshot().message).toContain("3 people");
    expect(pcsD).toHaveLength(0);
    expect(a.getSnapshot().participants).toHaveLength(2);
    expect(tA.sentOfType("join-rejected")).toHaveLength(1);
    expect(tA.sentOfType("join-rejected")[0].to).toBe("p-4");
  });

  it("allows a peer to reload with the same participantId without triggering room-full", async () => {
    const tA = new MockSignalingTransport();
    const tB = new MockSignalingTransport();
    const tC = new MockSignalingTransport();
    tA.connect(tB, tC);
    tB.connect(tC);

    const pcsA: FakePeerConnection[] = [];
    const a = makeManager("host", tA, "p-1", "s-1", "Alice", makeStream().stream, pcsA);
    const b = makeManager("guest", tB, "p-2", "s-2", "Bob", makeStream().stream, []);
    const c = makeManager("guest", tC, "p-3", "s-3", "Cara", makeStream().stream, []);

    a.start();
    b.start();
    c.start();
    await flush();
    expect(pcsA).toHaveLength(2);

    // Bob reloads the tab: same participantId ("p-2"), new sessionId ("s-2-reloaded")
    b.dispose();
    const tBReloaded = new MockSignalingTransport();
    tA.connect(tBReloaded);
    tC.connect(tBReloaded);
    const bReloaded = makeManager(
      "guest",
      tBReloaded,
      "p-2",
      "s-2-reloaded",
      "Bob",
      makeStream().stream,
      [],
    );
    bReloaded.start();
    await flush();

    expect(bReloaded.getSnapshot().status).not.toBe("room-full");
    expect(pcsA).toHaveLength(3);
    expect(pcsA[0].closed).toBe(true);
    expect(a.getSnapshot().participants).toHaveLength(2);
  });

  it("connects when a guest arrives before the host without timing out", async () => {
    const hostTransport = new MockSignalingTransport();
    const guestTransport = new MockSignalingTransport();
    hostTransport.connect(guestTransport);

    const hostPcs: FakePeerConnection[] = [];
    const guestPcs: FakePeerConnection[] = [];

    const guest = makeManager(
      "guest",
      guestTransport,
      "b-guest",
      "guest-s",
      "Guest",
      makeStream().stream,
      guestPcs,
    );
    guest.start();
    await flush();
    expect(guest.getSnapshot().status).toBe("waiting");

    const host = makeManager(
      "host",
      hostTransport,
      "a-host",
      "host-s",
      "Host",
      makeStream().stream,
      hostPcs,
    );
    host.start();
    await flush();

    expect(hostPcs).toHaveLength(1);
    expect(guestPcs).toHaveLength(1);
    expect(guest.getSnapshot().remoteName).toBe("Host");
  });

  it("buffers ICE candidates that arrive before the remote description", async () => {
    const transport = new MockSignalingTransport();
    const guestPcs: FakePeerConnection[] = [];
    const guest = makeManager(
      "guest",
      transport,
      "b-guest",
      "guest-s",
      "Guest",
      makeStream().stream,
      guestPcs,
    );

    guest.start();
    transport.receive(
      envelope("hello", "a-host", "host-s", "all", {
        displayName: "Host",
        role: "host",
      }),
    );
    expect(guestPcs).toHaveLength(1);

    transport.receive(
      envelope("ice", "a-host", "host-s", "b-guest", {
        candidate: "early-candidate",
        sdpMid: "0",
        sdpMLineIndex: 0,
      }),
    );
    expect(guestPcs[0].remoteDescription).toBeNull();
    expect(guestPcs[0].addedCandidates).toHaveLength(0);

    transport.receive(
      envelope("offer", "a-host", "host-s", "b-guest", {
        type: "offer",
        sdp: "remote-offer",
      }),
    );
    await flush();

    expect(guestPcs[0].remoteDescription?.type).toBe("offer");
    expect(guestPcs[0].addedCandidates).toHaveLength(1);
    expect(guestPcs[0].addedCandidates[0].candidate).toBe("early-candidate");
    expect(transport.sentTypes()).toContain("answer");
  });

  it("rolls back as the polite peer (lower participantId) when offers collide", async () => {
    const transport = new MockSignalingTransport();
    const politePcs: FakePeerConnection[] = [];
    const polite = makeManager(
      "host",
      transport,
      "a-peer",
      "s-a",
      "Alice",
      makeStream().stream,
      politePcs,
    );

    polite.start();
    transport.receive(
      envelope("hello", "b-peer", "s-b", "all", {
        displayName: "Bob",
        role: "guest",
      }),
    );
    transport.receive(
      envelope("ready", "b-peer", "s-b", "a-peer", {
        displayName: "Bob",
      }),
    );
    await flush();

    expect(politePcs).toHaveLength(1);
    expect(politePcs[0].signalingState).toBe("have-local-offer");

    transport.receive(
      envelope("offer", "b-peer", "s-b", "a-peer", {
        type: "offer",
        sdp: "colliding-offer",
      }),
    );
    await flush();

    expect(politePcs[0].rollbackCount).toBe(1);
    expect(politePcs[0].remoteDescription?.type).toBe("offer");
    expect(politePcs[0].remoteDescription?.sdp).toBe("colliding-offer");
    expect(transport.sentTypes()).toContain("answer");
  });

  it("ignores a colliding offer as the impolite peer (higher participantId)", async () => {
    const transport = new MockSignalingTransport();
    const impolitePcs: FakePeerConnection[] = [];
    const impolite = makeManager(
      "guest",
      transport,
      "z-peer",
      "s-z",
      "Zoe",
      makeStream().stream,
      impolitePcs,
    );

    impolite.start();
    transport.receive(
      envelope("hello", "a-peer", "s-a", "all", {
        displayName: "Alice",
        role: "host",
      }),
    );
    transport.receive(
      envelope("ready", "a-peer", "s-a", "z-peer", {
        displayName: "Alice",
      }),
    );
    await flush();

    expect(impolitePcs[0].signalingState).toBe("have-local-offer");

    transport.receive(
      envelope("offer", "a-peer", "s-a", "z-peer", {
        type: "offer",
        sdp: "host-collision",
      }),
    );
    await flush();

    expect(impolitePcs[0].rollbackCount).toBe(0);
    expect(impolitePcs[0].remoteDescription).toBeNull();
    expect(transport.sentTypes()).not.toContain("answer");
  });

  it("re-runs the ready handshake after signaling reconnects", async () => {
    const hostTransport = new MockSignalingTransport();
    const guestTransport = new MockSignalingTransport();
    hostTransport.connect(guestTransport);

    const host = makeManager(
      "host",
      hostTransport,
      "a-host",
      "host-s",
      "Host",
      makeStream().stream,
      [],
    );
    const guest = makeManager(
      "guest",
      guestTransport,
      "b-guest",
      "guest-s",
      "Guest",
      makeStream().stream,
      [],
    );

    host.start();
    guest.start();
    await flush();

    const hellosBefore = hostTransport.sentOfType("hello").length;
    const readiesBefore = hostTransport.sentOfType("ready").length;

    hostTransport.setState("closed");
    hostTransport.setState("open");
    await flush();

    expect(hostTransport.sentOfType("hello").length).toBe(hellosBefore + 1);
    expect(hostTransport.sentOfType("ready").length).toBe(readiesBefore + 1);
  });

  it("assembles separate audio and video tracks even when event.streams is empty", async () => {
    const transport = new MockSignalingTransport();
    const pcs: FakePeerConnection[] = [];
    const manager = makeManager(
      "host",
      transport,
      "a-host",
      "host-s",
      "Host",
      makeStream().stream,
      pcs,
    );

    const fakeTracks: MediaStreamTrack[] = [];
    vi.stubGlobal(
      "MediaStream",
      class {
        private readonly tracks: MediaStreamTrack[];
        constructor(initial: MediaStreamTrack[] = []) {
          this.tracks = [...initial];
        }
        addTrack(track: MediaStreamTrack) {
          this.tracks.push(track);
          fakeTracks.push(track);
        }
        removeTrack(track: MediaStreamTrack) {
          const idx = this.tracks.indexOf(track);
          if (idx >= 0) this.tracks.splice(idx, 1);
        }
        getTracks() {
          return this.tracks;
        }
      },
    );

    manager.start();
    transport.receive(
      envelope("hello", "b-guest", "guest-s", "all", {
        displayName: "Guest",
        role: "guest",
      }),
    );

    const remoteMedia = makeStream();
    pcs[0].emitTrack(remoteMedia.audio);
    pcs[0].emitTrack(remoteMedia.video);

    const participant = manager.getSnapshot().participants[0];
    expect(participant.hasAudio).toBe(true);
    expect(participant.hasVideo).toBe(true);
    expect(participant.stream?.getTracks()).toHaveLength(2);
    vi.unstubAllGlobals();
  });

  it("attempts restartIce when a peer connection fails", async () => {
    const transport = new MockSignalingTransport();
    const pcs: FakePeerConnection[] = [];
    const logger = new ConnectionLogger(100, false);
    const manager = makeManager(
      "host",
      transport,
      "a-host",
      "s-a",
      "Host",
      makeStream().stream,
      pcs,
      logger,
    );

    manager.start();
    transport.receive(
      envelope("hello", "b-guest", "s-b", "all", { displayName: "Guest" }),
    );
    transport.receive(
      envelope("ready", "b-guest", "s-b", "a-host", { displayName: "Guest" }),
    );
    await flush();

    pcs[0].signalingState = "stable";
    pcs[0].simulateFailed();
    await flush();

    expect(pcs[0].iceRestarted).toBe(true);
    expect(logger.getEntries().some((e) => e.message.includes("ICE restart"))).toBe(true);
  });

  it("toggles microphone and camera tracks", async () => {
    const transport = new MockSignalingTransport();
    const media = makeStream(false, false);
    const manager = makeManager(
      "host",
      transport,
      "a-host",
      "host-s",
      "Host",
      media.stream,
      [],
    );

    expect(manager.getSnapshot().muted).toBe(true);
    expect(manager.getSnapshot().cameraOff).toBe(true);

    expect(await manager.toggleMic()).toBe(false);
    expect(media.audio.enabled).toBe(true);
    expect(manager.getSnapshot().muted).toBe(false);

    expect(await manager.toggleCamera()).toBe(false);
    expect(media.video.enabled).toBe(true);
    expect(manager.getSnapshot().cameraOff).toBe(false);
  });

  it("requests mic and camera permission in-call when joining without devices", async () => {
    const hostTransport = new MockSignalingTransport();
    const guestTransport = new MockSignalingTransport();
    hostTransport.connect(guestTransport);

    const hostPcs: FakePeerConnection[] = [];
    const requested: Array<"audio" | "video"> = [];
    const fakeAudio = makeStream().audio;
    const fakeVideo = makeStream().video;

    const host = makeManager(
      "host",
      hostTransport,
      "a-host",
      "host-s",
      "Host",
      null,
      hostPcs,
      undefined,
      {
        requestMediaTrack: async (kind) => {
          requested.push(kind);
          return kind === "audio" ? fakeAudio : fakeVideo;
        },
      },
    );
    const guest = makeManager(
      "guest",
      guestTransport,
      "b-guest",
      "guest-s",
      "Guest",
      null,
      [],
    );

    host.start();
    guest.start();
    await flush();

    expect(hostPcs[0].transceivers.map((t) => t.direction)).toEqual([
      "recvonly",
      "recvonly",
    ]);

    expect(await host.toggleMic()).toBe(false);
    expect(requested).toEqual(["audio"]);
    expect(host.getSnapshot().muted).toBe(false);
    expect(host.getSnapshot().localStream?.getAudioTracks()).toHaveLength(1);
    expect(hostPcs[0].transceivers[0].direction).toBe("sendrecv");
    expect(hostPcs[0].transceivers[0].sender.track).toBe(fakeAudio);

    expect(await host.toggleCamera()).toBe(false);
    expect(requested).toEqual(["audio", "video"]);
    expect(host.getSnapshot().cameraOff).toBe(false);
    expect(host.getSnapshot().localStream?.getVideoTracks()).toHaveLength(1);
    expect(hostPcs[0].transceivers[1].direction).toBe("sendrecv");
    expect(hostPcs[0].transceivers[1].sender.track).toBe(fakeVideo);
  });

  it("reports permission failure and retries when tapped again", async () => {
    const transport = new MockSignalingTransport();
    let allow = false;
    const manager = makeManager(
      "host",
      transport,
      "a-host",
      "host-s",
      "Host",
      null,
      [],
      undefined,
      {
        requestMediaTrack: async (kind) => {
          if (!allow) {
            throw new DOMException("Permission denied", "NotAllowedError");
          }
          return kind === "audio" ? makeStream().audio : makeStream().video;
        },
      },
    );

    manager.start();
    expect(await manager.toggleMic()).toBe(true);
    expect(manager.getSnapshot().muted).toBe(true);
    expect(manager.getSnapshot().message).toContain("permission is blocked");

    allow = true;
    expect(await manager.toggleMic()).toBe(false);
    expect(manager.getSnapshot().muted).toBe(false);
    expect(manager.getSnapshot().message).toBeNull();
  });

  it("keeps tracks alive for StrictMode cleanup and stops them on leave", () => {
    const media = makeStream();
    const transport = new MockSignalingTransport();
    const manager = makeManager(
      "host",
      transport,
      "a-host",
      "host-s",
      "Host",
      media.stream,
      [],
    );

    manager.start();
    manager.dispose();
    manager.dispose();

    expect(transport.closed).toBe(true);
    expect(media.audio.stop).not.toHaveBeenCalled();
    expect(media.video.stop).not.toHaveBeenCalled();

    const leaveMedia = makeStream();
    const leaveTransport = new MockSignalingTransport();
    const leaveManager = makeManager(
      "host",
      leaveTransport,
      "a-host-2",
      "host-2-s",
      "Host",
      leaveMedia.stream,
      [],
    );

    leaveManager.start();
    leaveManager.leave();
    leaveManager.leave();

    expect(leaveTransport.closed).toBe(true);
    expect(leaveTransport.sentTypes()).toContain("leave");
    expect(leaveMedia.audio.stop).toHaveBeenCalledTimes(1);
    expect(leaveMedia.video.stop).toHaveBeenCalledTimes(1);
  });

  it("surfaces distinct signaling errors and clears error state when reconnected", async () => {
    const transport = new MockSignalingTransport();
    transport.state = "connecting";
    const pcs: FakePeerConnection[] = [];
    const host = makeManager(
      "host",
      transport,
      "a-host",
      "host-s",
      "Host",
      makeStream().stream,
      pcs,
    );

    host.start();
    expect(host.getSnapshot().status).toBe("waiting");

    transport.failureKind = "unpublished";
    transport.setState("error");
    expect(host.getSnapshot().status).toBe("signaling-error");
    expect(host.getSnapshot().message).toContain("not registered");

    transport.failureKind = null;
    transport.setState("open");
    await flush();
    expect(host.getSnapshot().status).toBe("waiting");

    transport.failureKind = "unauthorized";
    transport.setState("closed");
    expect(host.getSnapshot().status).toBe("signaling-error");
    expect(host.getSnapshot().message).toContain("expired");
  });

  it("adds recvonly transceivers when joining without camera or microphone", async () => {
    const hostTransport = new MockSignalingTransport();
    const guestTransport = new MockSignalingTransport();
    hostTransport.connect(guestTransport);

    const hostPcs: FakePeerConnection[] = [];
    const host = makeManager(
      "host",
      hostTransport,
      "a-host",
      "host-s",
      "Host",
      null,
      hostPcs,
    );
    const guest = makeManager(
      "guest",
      guestTransport,
      "b-guest",
      "guest-s",
      "Guest",
      null,
      [],
    );

    host.start();
    guest.start();
    await flush();

    expect(hostPcs).toHaveLength(1);
    expect(hostPcs[0].addedTransceivers).toEqual([
      { kind: "audio", direction: "recvonly" },
      { kind: "video", direction: "recvonly" },
    ]);
  });
});
