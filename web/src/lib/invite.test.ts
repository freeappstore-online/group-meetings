// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import {
  buildInviteUrl,
  createRoomId,
  extractRoomId,
  getOrCreateTabParticipantId,
  loadLobbyDraft,
  parseRoomIdFromPath,
  saveLobbyDraft,
} from "./invite";

beforeEach(() => sessionStorage.clear());

describe("room IDs and invite links", () => {
  it("creates 128-bit hex room IDs without collisions", () => {
    const ids = new Set(Array.from({ length: 64 }, () => createRoomId()));
    expect(ids.size).toBe(64);
    for (const id of ids) expect(id).toMatch(/^[a-f0-9]{32}$/);
  });

  it("parses only room routes", () => {
    expect(parseRoomIdFromPath("/room/abcdef1234567890")).toBe("abcdef1234567890");
    expect(parseRoomIdFromPath("/")).toBeNull();
    expect(parseRoomIdFromPath("/room/short")).toBeNull();
    expect(parseRoomIdFromPath("/room/abcdef1234567890/extra")).toBeNull();
  });

  it("accepts a pasted URL or a raw code", () => {
    expect(extractRoomId("https://meet.example/room/abcdef1234567890")).toBe(
      "abcdef1234567890",
    );
    expect(extractRoomId("  abcdef1234567890  ")).toBe("abcdef1234567890");
    expect(extractRoomId("not a room")).toBeNull();
    expect(extractRoomId("")).toBeNull();
  });

  it("builds an invite from the current origin", () => {
    expect(buildInviteUrl("abcdef1234567890")).toBe(
      `${window.location.origin}/room/abcdef1234567890`,
    );
  });
});

describe("lobby draft restoration", () => {
  it("restores the room, role, and name saved before an OAuth redirect", () => {
    saveLobbyDraft({
      roomId: "abcdef1234567890",
      role: "guest",
      displayName: "Alex Chen",
    });

    expect(loadLobbyDraft("abcdef1234567890")).toEqual({
      roomId: "abcdef1234567890",
      role: "guest",
      displayName: "Alex Chen",
    });
  });

  it("ignores a draft for another room or a malformed payload", () => {
    saveLobbyDraft({
      roomId: "abcdef1234567890",
      role: "host",
      displayName: "Sam",
    });
    expect(loadLobbyDraft("ffffffffffffffff")).toBeNull();

    sessionStorage.setItem("group-meetings:lobby-draft", "{not json");
    expect(loadLobbyDraft("abcdef1234567890")).toBeNull();
  });

  it("persists a stable per-tab participantId per room", () => {
    const first = getOrCreateTabParticipantId("abcdef1234567890");
    const second = getOrCreateTabParticipantId("abcdef1234567890");
    const otherRoom = getOrCreateTabParticipantId("1234567890abcdef");
    expect(first).toBe(second);
    expect(first).not.toBe(otherRoom);
  });
});
