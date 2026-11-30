import { afterEach, describe, expect, it, vi } from "vitest";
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
    kind: "audio",
    enabled: audioEnabled,
    readyState: "live",
    stop: vi.fn(),
  } as unknown as MediaStreamTrack;
  const video = {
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
): PeerCallManager {
  const manager = new PeerCallManager({
    transport,
    role,
    participantId,
    sessionId,
    displayName,
    localStream: stream,
    now: nextTime,
    joinRetryMs: 5000,
    readyRetryMs: 5000,
    joinTimeoutMs: 30000,
    createPeerConnection: () => {
      const pc = new FakePeerConnection();
      pcs.push(pc);
      return pc as unknown as RTCPeerConnection;
    },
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
  it("connects a host and guest through targeted signaling", async () => {
    const hostTransport = new MockSignalingTransport();
    const guestTransport = new MockSignalingTransport();
    hostTransport.connect(guestTransport);

    const hostPcs: FakePeerConnection[] = [];
    const guestPcs: FakePeerConnection[] = [];
    const host = makeManager(
      "host",
      hostTransport,
      "host-p",
      "host-s",
      "Host",
      makeStream().stream,
      hostPcs,
    );
    const guest = makeManager(
      "guest",
      guestTransport,
      "guest-p",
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
    expect(host.getSnapshot().remoteName).toBe("Guest");
    expect(guest.getSnapshot().remoteName).toBe("Host");
    expect(host.getSnapshot().status).toBe("connecting");
    expect(guest.getSnapshot().status).toBe("connecting");

    const allSent = [...hostTransport.sent, ...guestTransport.sent];
    expect(allSent.some((message) => message.type === "offer")).toBe(true);
    expect(allSent.some((message) => message.type === "answer")).toBe(true);
    expect(hostPcs[0].addedTracks).toHaveLength(2);
    expect(guestPcs[0].addedTracks).toHaveLength(2);
  });

  it("rejects a third tab with room-full and answers repeated join requests", async () => {
    const hostTransport = new MockSignalingTransport();
    const guestOneTransport = new MockSignalingTransport();
    const guestTwoTransport = new MockSignalingTransport();
    hostTransport.connect(guestOneTransport, guestTwoTransport);

    const hostPcs: FakePeerConnection[] = [];
    const host = makeManager(
      "host",
      hostTransport,
      "host-p",
      "host-s",
      "Host",
      makeStream().stream,
      hostPcs,
    );
    const guestOne = makeManager(
      "guest",
      guestOneTransport,
      "guest-1",
      "guest-1-s",
      "Guest One",
      makeStream().stream,
      [],
    );
    const guestTwo = makeManager(
      "guest",
      guestTwoTransport,
      "guest-2",
      "guest-2-s",
      "Guest Two",
      makeStream().stream,
      [],
    );

    host.start();
    guestOne.start();
    await flush();
    guestTwo.start();
    await flush();

    expect(guestTwo.getSnapshot().status).toBe("room-full");
    const rejected = hostTransport.sentOfType("join-rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0].to).toBe("guest-2");

    const acceptedBefore = hostTransport.sentOfType("join-accepted").length;
    guestOneTransport.send(
      envelope("join-request", "guest-1", "guest-1-s", "host", {
        displayName: "Guest One",
      }),
    );
    expect(hostTransport.sentOfType("join-accepted")).toHaveLength(
      acceptedBefore + 1,
    );
    expect(hostPcs).toHaveLength(1);
    expect(guestOne.getSnapshot().status).toBe("connecting");
  });

  it("buffers ICE candidates that arrive before the remote description", async () => {
    const transport = new MockSignalingTransport();
    const guestPcs: FakePeerConnection[] = [];
    const guest = makeManager(
      "guest",
      transport,
      "guest-p",
      "guest-s",
      "Guest",
      makeStream().stream,
      guestPcs,
    );

    guest.start();
    transport.receive(
      envelope("join-accepted", "host-p", "host-s", "guest-p", {
        displayName: "Host",
      }),
    );
    expect(guestPcs).toHaveLength(1);

    transport.receive(
      envelope("ice", "host-p", "host-s", "guest-p", {
        candidate: "early-candidate",
        sdpMid: "0",
        sdpMLineIndex: 0,
      }),
    );
    expect(guestPcs[0].remoteDescription).toBeNull();
    expect(guestPcs[0].addedCandidates).toHaveLength(0);

    transport.receive(
      envelope("offer", "host-p", "host-s", "guest-p", {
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

  it("rolls back as the polite host when offers collide", async () => {
    const transport = new MockSignalingTransport();
    const hostPcs: FakePeerConnection[] = [];
    const host = makeManager(
      "host",
      transport,
      "host-p",
      "host-s",
      "Host",
      makeStream().stream,
      hostPcs,
    );

    host.start();
    transport.receive(
      envelope("join-request", "guest-p", "guest-s", "host", {
        displayName: "Guest",
      }),
    );
    transport.receive(
      envelope("ready", "guest-p", "guest-s", "host-p", {
        displayName: "Guest",
      }),
    );
    await flush();

    expect(hostPcs).toHaveLength(1);
    expect(hostPcs[0].signalingState).toBe("have-local-offer");

    transport.receive(
      envelope("offer", "guest-p", "guest-s", "host-p", {
        type: "offer",
        sdp: "colliding-offer",
      }),
    );
    await flush();

    expect(hostPcs[0].rollbackCount).toBe(1);
    expect(hostPcs[0].remoteDescription?.type).toBe("offer");
    expect(hostPcs[0].remoteDescription?.sdp).toBe("colliding-offer");
    expect(transport.sentTypes()).toContain("answer");
  });

  it("ignores a colliding offer as the impolite guest", async () => {
    const transport = new MockSignalingTransport();
    const guestPcs: FakePeerConnection[] = [];
    const guest = makeManager(
      "guest",
      transport,
      "guest-p",
      "guest-s",
      "Guest",
      makeStream().stream,
      guestPcs,
    );

    guest.start();
    transport.receive(
      envelope("join-accepted", "host-p", "host-s", "guest-p", {
        displayName: "Host",
      }),
    );
    transport.receive(
      envelope("ready", "host-p", "host-s", "guest-p", {
        displayName: "Host",
      }),
    );
    await flush();

    expect(guestPcs[0].signalingState).toBe("have-local-offer");

    transport.receive(
      envelope("offer", "host-p", "host-s", "guest-p", {
        type: "offer",
        sdp: "host-collision",
      }),
    );
    await flush();

    expect(guestPcs[0].rollbackCount).toBe(0);
    expect(guestPcs[0].remoteDescription).toBeNull();
    expect(transport.sentTypes()).not.toContain("answer");
  });

  it("re-runs the ready handshake after signaling reconnects", async () => {
    const hostTransport = new MockSignalingTransport();
    const guestTransport = new MockSignalingTransport();
    hostTransport.connect(guestTransport);

    const host = makeManager(
      "host",
      hostTransport,
      "host-p",
      "host-s",
      "Host",
      makeStream().stream,
      [],
    );
    const guest = makeManager(
      "guest",
      guestTransport,
      "guest-p",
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

  it("toggles microphone and camera tracks", () => {
    const transport = new MockSignalingTransport();
    const media = makeStream(false, false);
    const manager = makeManager(
      "host",
      transport,
      "host-p",
      "host-s",
      "Host",
      media.stream,
      [],
    );

    expect(manager.getSnapshot().muted).toBe(true);
    expect(manager.getSnapshot().cameraOff).toBe(true);

    expect(manager.toggleMic()).toBe(false);
    expect(media.audio.enabled).toBe(true);
    expect(manager.getSnapshot().muted).toBe(false);

    expect(manager.toggleCamera()).toBe(false);
    expect(media.video.enabled).toBe(true);
    expect(manager.getSnapshot().cameraOff).toBe(false);
  });

  it("keeps tracks alive for StrictMode cleanup and stops them on leave", () => {
    const media = makeStream();
    const transport = new MockSignalingTransport();
    const manager = makeManager(
      "host",
      transport,
      "host-p",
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
      "host-2",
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
      "host-p",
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
    expect(host.getSnapshot().message).toBe("Waiting for someone to join.");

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
      "host-p",
      "host-s",
      "Host",
      null,
      hostPcs,
    );
    const guest = makeManager(
      "guest",
      guestTransport,
      "guest-p",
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
