import { afterEach, describe, expect, it, vi } from "vitest";
import type { Room, RoomPeer } from "@freeappstore/sdk";
import {
  CHUNK_DATA_BYTES,
  FallbackSignalingTransport,
  FasRoomTransport,
  LocalDevRoomTransport,
  MAX_SIGNAL_BYTES,
  type SignalEnvelope,
  type SignalingConnectionState,
  SessionTracker,
  SignalDecoder,
  encodeSignal,
  isLoopbackHost,
  splitUtf8,
  utf8Size,
} from "./signaling";
import { MockSignalingTransport } from "../test/mockSignalingTransport";

function envelope(
  type: SignalEnvelope["type"],
  from: string,
  sessionId: string,
  sentAt: number,
  payload: unknown = {},
): SignalEnvelope {
  return { v: 1, to: "peer", from, sessionId, sentAt, type, payload };
}

function chunkFrames(serialized: string, from: string, sessionId: string): string[] {
  const parts = splitUtf8(serialized, CHUNK_DATA_BYTES);
  return parts.map((data, index) =>
    JSON.stringify({
      v: 1,
      to: "peer",
      from,
      sessionId,
      sentAt: 1,
      type: "chunk",
      payload: { id: "manual", index, total: parts.length, data },
    }),
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe("signal chunking", () => {
  it("leaves small messages as one frame", () => {
    const message = envelope("offer", "a", "s1", 1, { sdp: "v=0" });
    const frames = encodeSignal(message);
    expect(frames).toHaveLength(1);
    expect(utf8Size(frames[0])).toBeLessThanOrEqual(MAX_SIGNAL_BYTES);
    expect(new SignalDecoder().push(frames[0])).toEqual([message]);
  });

  it("splits a large SDP into bounded UTF-8 frames and reassembles it", () => {
    const sdp = `v=0\r\n${"a".repeat(14000)}🎥${"b".repeat(4000)}`;
    const message = envelope("offer", "a", "s1", 2, { sdp });
    const frames = encodeSignal(message);

    expect(frames.length).toBeGreaterThan(1);
    for (const frame of frames) {
      expect(utf8Size(frame)).toBeLessThanOrEqual(MAX_SIGNAL_BYTES);
      expect((JSON.parse(frame) as SignalEnvelope).type).toBe("chunk");
    }

    const decoder = new SignalDecoder();
    const output = [...frames].reverse().flatMap((frame) => decoder.push(frame));
    expect(output).toEqual([message]);
    expect((output[0].payload as { sdp: string }).sdp).toBe(sdp);
  });

  it("accepts duplicate chunks without duplicating the message", () => {
    const message = envelope("offer", "a", "s1", 3, { sdp: "x".repeat(10000) });
    const frames = encodeSignal(message);
    const decoder = new SignalDecoder();

    const output = [...frames, ...frames].flatMap((frame) => decoder.push(frame));
    expect(output).toEqual([message]);
  });

  it("rejects a malformed chunk index or total", () => {
    const decoder = new SignalDecoder();
    const badIndex = JSON.stringify({
      v: 1,
      to: "peer",
      from: "a",
      sessionId: "s1",
      sentAt: 1,
      type: "chunk",
      payload: { id: "bad", index: 2, total: 2, data: "{}" },
    });
    const badTotal = JSON.stringify({
      v: 1,
      to: "peer",
      from: "a",
      sessionId: "s1",
      sentAt: 1,
      type: "chunk",
      payload: { id: "bad", index: 0, total: 0, data: "{}" },
    });
    expect(decoder.push(badIndex)).toEqual([]);
    expect(decoder.push(badTotal)).toEqual([]);
    expect(decoder.push("not json")).toEqual([]);
  });

  it("drops a sequence whose chunks disagree about the total", () => {
    const decoder = new SignalDecoder();
    const base = {
      v: 1,
      to: "peer",
      from: "a",
      sessionId: "s1",
      sentAt: 1,
      type: "chunk",
    };
    expect(
      decoder.push({
        ...base,
        payload: { id: "conflict", index: 0, total: 2, data: '{"v":1,' },
      }),
    ).toEqual([]);
    expect(
      decoder.push({
        ...base,
        payload: { id: "conflict", index: 1, total: 3, data: "}" },
      }),
    ).toEqual([]);
  });

  it("does not emit an incomplete sequence", () => {
    const message = envelope("answer", "b", "s2", 4, { sdp: "y".repeat(10000) });
    const frames = encodeSignal(message);
    const decoder = new SignalDecoder();
    const output = frames.slice(0, -1).flatMap((frame) => decoder.push(frame));
    expect(output).toEqual([]);
  });

  it("rejects a reassembled envelope attributed to another sender", () => {
    const inner = JSON.stringify(envelope("offer", "attacker", "s1", 5, { sdp: "v=0" }));
    const frames = chunkFrames(inner, "a", "s1");
    const decoder = new SignalDecoder();
    expect(frames.flatMap((frame) => decoder.push(frame))).toEqual([]);
  });

  it("expires partial sequences", () => {
    vi.useFakeTimers();
    const message = envelope("offer", "a", "s1", 6, { sdp: "z".repeat(10000) });
    const frames = encodeSignal(message);
    const decoder = new SignalDecoder(1000);

    expect(decoder.push(frames[0])).toEqual([]);
    vi.advanceTimersByTime(1001);
    expect(frames.slice(1).flatMap((frame) => decoder.push(frame))).toEqual([]);
  });
});

describe("stale session filtering", () => {
  it("ignores messages from a session replaced by a newer hello", () => {
    const tracker = new SessionTracker();
    expect(tracker.accept(envelope("hello", "a", "s1", 1))).toBe(true);
    expect(tracker.accept(envelope("offer", "a", "s1", 2))).toBe(true);
    expect(tracker.accept(envelope("hello", "a", "s2", 3))).toBe(true);
    expect(tracker.accept(envelope("offer", "a", "s1", 4))).toBe(false);
    expect(tracker.accept(envelope("offer", "a", "s2", 5))).toBe(true);
  });

  it("does not downgrade to an older hello", () => {
    const tracker = new SessionTracker();
    tracker.accept(envelope("hello", "a", "s2", 10));
    tracker.accept(envelope("hello", "a", "s1", 5));
    expect(tracker.accept(envelope("answer", "a", "s2", 11))).toBe(true);
    expect(tracker.accept(envelope("answer", "a", "s1", 12))).toBe(false);
  });

  it("accepts first contact from an unknown participant", () => {
    const tracker = new SessionTracker();
    expect(tracker.accept(envelope("join-request", "guest", "g1", 1))).toBe(true);
  });
});

class FakeSdkRoom {
  state: SignalingConnectionState = "connecting";
  peers: RoomPeer[] = [];
  denied = false;
  isReconnecting = false;
  closed = false;
  private readonly stateListeners = new Set<(state: SignalingConnectionState) => void>();

  onMessage(): () => void {
    return () => {};
  }

  onPeers(listener: (peers: RoomPeer[]) => void): () => void {
    listener(this.peers);
    return () => {};
  }

  onConnectionState(listener: (state: SignalingConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.state);
    return () => this.stateListeners.delete(listener);
  }

  send(): void {}

  emitState(state: SignalingConnectionState): void {
    this.state = state;
    for (const listener of this.stateListeners) listener(state);
  }

  close(): void {
    this.closed = true;
    this.state = "closed";
  }
}

describe("localhost fallback signaling", () => {
  it("recognizes loopback hostnames only", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("group-meetings.freeappstore.online")).toBe(false);
    expect(isLoopbackHost("freeappstore.online")).toBe(false);
  });

  it("classifies FasRoomTransport failure reasons from SDK room state", () => {
    const unpublishedRoom = new FakeSdkRoom();
    const unpublished = new FasRoomTransport(unpublishedRoom as unknown as Room);
    unpublishedRoom.emitState("error");
    expect(unpublished.failureKind).toBe("unpublished");

    const deniedRoom = new FakeSdkRoom();
    const denied = new FasRoomTransport(deniedRoom as unknown as Room);
    deniedRoom.denied = true;
    deniedRoom.emitState("error");
    expect(denied.failureKind).toBe("denied");

    const reconnectingRoom = new FakeSdkRoom();
    const reconnecting = new FasRoomTransport(reconnectingRoom as unknown as Room);
    reconnectingRoom.isReconnecting = true;
    reconnectingRoom.emitState("error");
    expect(reconnecting.failureKind).toBe("disconnected");

    const authRoom = new FakeSdkRoom();
    const unauthorized = new FasRoomTransport(authRoom as unknown as Room);
    authRoom.emitState("closed");
    expect(unauthorized.failureKind).toBe("unauthorized");
    unauthorized.close();
  });

  it("switches to fallback only when primary fails before opening as unpublished", () => {
    const primary = new MockSignalingTransport();
    primary.state = "connecting";
    const fallback = new MockSignalingTransport();
    fallback.state = "open";
    const onFallback = vi.fn();

    const transport = new FallbackSignalingTransport({
      primary,
      createFallback: () => fallback,
      onFallback,
    });
    const states: SignalingConnectionState[] = [];
    transport.onState((state) => states.push(state));

    primary.failureKind = "unpublished";
    primary.setState("error");

    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(primary.closed).toBe(true);
    expect(transport.state).toBe("open");
    expect(states).toEqual(["connecting", "open"]);

    const msg = envelope("hello", "host-1", "s1", 10, { displayName: "Host" });
    transport.send(msg);
    expect(fallback.sent).toEqual([msg]);

    transport.close();
    expect(fallback.closed).toBe(true);
  });

  it("does not fall back for denied rooms or after primary already opened", () => {
    const deniedPrimary = new MockSignalingTransport();
    deniedPrimary.state = "connecting";
    const createDeniedFallback = vi.fn(() => new MockSignalingTransport());
    const deniedTransport = new FallbackSignalingTransport({
      primary: deniedPrimary,
      createFallback: createDeniedFallback,
    });
    deniedPrimary.failureKind = "denied";
    deniedPrimary.setState("error");
    expect(createDeniedFallback).not.toHaveBeenCalled();
    expect(deniedTransport.state).toBe("error");
    deniedTransport.close();

    const openedPrimary = new MockSignalingTransport();
    openedPrimary.state = "connecting";
    const createOpenedFallback = vi.fn(() => new MockSignalingTransport());
    const openedTransport = new FallbackSignalingTransport({
      primary: openedPrimary,
      createFallback: createOpenedFallback,
    });
    openedPrimary.setState("open");
    openedPrimary.failureKind = "unpublished";
    openedPrimary.setState("error");
    expect(createOpenedFallback).not.toHaveBeenCalled();
    expect(openedTransport.state).toBe("error");
    openedTransport.close();
  });

  it("relays envelopes across LocalDevRoomTransport instances via BroadcastChannel", async () => {
    const received: SignalEnvelope[] = [];
    const a = new LocalDevRoomTransport("room12345678", {
      disableEventSource: true,
    });
    const b = new LocalDevRoomTransport("room12345678", {
      disableEventSource: true,
    });
    b.onEnvelope((env) => received.push(env));

    expect(a.state).toBe("open");
    expect(b.state).toBe("open");

    const msg = envelope("hello", "host-1", "s1", 1, { displayName: "Host" });
    a.send(msg);
    await vi.waitFor(() => {
      expect(received).toEqual([msg]);
    });

    a.close();
    b.close();
  });
});
