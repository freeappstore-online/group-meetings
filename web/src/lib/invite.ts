export type CallRole = "host" | "guest";

export interface LobbyDraft {
  roomId: string;
  role: CallRole;
  displayName: string;
}

const DRAFT_KEY = "group-meetings:lobby-draft";
const PARTICIPANT_KEY_PREFIX = "group-meetings:participant:";

/** Generates a 16-byte URL-safe random room ID (128 bits of entropy). */
export function createRoomId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Returns a stable per-tab participant ID for a room so refreshes reuse the
 * same participant identity (while sessionId changes per mount/reload).
 */
export function getOrCreateTabParticipantId(roomId: string): string {
  const key = `${PARTICIPANT_KEY_PREFIX}${roomId}`;
  try {
    const existing = sessionStorage.getItem(key);
    if (existing && /^[a-f0-9]{16,64}$/.test(existing)) return existing;
    const created = createRoomId();
    sessionStorage.setItem(key, created);
    return created;
  } catch {
    return createRoomId();
  }
}

/** Extracts the room ID from `/room/<id>` or returns null if not on a room route. */
export function parseRoomIdFromPath(pathname: string): string | null {
  const match = pathname.match(/^\/room\/([a-zA-Z0-9_-]{8,64})$/);
  return match ? match[1] : null;
}

/** Extracts a room ID whether the user pasted a full URL or just the raw ID. */
export function extractRoomId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  try {
    const url = new URL(trimmed);
    return parseRoomIdFromPath(url.pathname);
  } catch {
    return /^[a-zA-Z0-9_-]{8,64}$/.test(trimmed) ? trimmed : null;
  }
}

export function buildInviteUrl(roomId: string): string {
  return `${window.location.origin}/room/${roomId}`;
}

export function saveLobbyDraft(draft: LobbyDraft): void {
  sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
}

export function loadLobbyDraft(roomId: string): LobbyDraft | null {
  const raw = sessionStorage.getItem(DRAFT_KEY);
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as Partial<LobbyDraft>;
    if (
      parsed.roomId === roomId &&
      (parsed.role === "host" || parsed.role === "guest") &&
      typeof parsed.displayName === "string"
    ) {
      return {
        roomId: parsed.roomId,
        role: parsed.role,
        displayName: parsed.displayName,
      };
    }
    return null;
  } catch {
    return null;
  }
}
