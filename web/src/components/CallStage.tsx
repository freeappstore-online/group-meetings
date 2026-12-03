import { useEffect, useMemo, useRef, useState } from "react";
import { pwa } from "../fas-capabilities/pwa";
import { Icon, type IconName } from "./icons";
import {
  type ConnectionLogEntry,
  ConnectionLogger,
} from "../lib/debugLog";
import { fas } from "../lib/fas";
import {
  type CallRole,
  buildInviteUrl,
  createRoomId,
  getOrCreateTabParticipantId,
} from "../lib/invite";
import {
  type CallSnapshot,
  type CallStatus,
  type RemoteParticipantSnapshot,
  MAX_PARTICIPANTS,
  PeerCallManager,
} from "../lib/peerCallManager";
import { createRoomSignalingTransport } from "../lib/signaling";

const STATUS_LABEL: Record<CallStatus, string> = {
  idle: "Starting",
  waiting: "Waiting for others",
  connecting: "Connecting",
  connected: "Connected",
  "peer-left": "Someone left",
  "room-full": "Meeting full",
  "signaling-error": "Connection problem",
  "media-error": "Device problem",
  ended: "Call ended",
};

const STATUS_DOT: Record<CallStatus, string> = {
  idle: "bg-neutral-400",
  waiting: "bg-amber-400",
  connecting: "bg-sky-400",
  connected: "bg-emerald-400",
  "peer-left": "bg-amber-400",
  "room-full": "bg-red-400",
  "signaling-error": "bg-red-400",
  "media-error": "bg-amber-400",
  ended: "bg-neutral-400",
};

const TERMINAL_STATUSES = new Set<CallStatus>([
  "room-full",
  "signaling-error",
  "ended",
]);

function initialSnapshot(role: CallRole, stream: MediaStream | null): CallSnapshot {
  const audio = stream?.getAudioTracks()[0];
  const video = stream?.getVideoTracks()[0];
  return {
    status: "connecting",
    message: null,
    participants: [],
    remoteName: null,
    remoteStream: null,
    localStream: stream,
    pendingMedia: null,
    muted: audio ? !audio.enabled : true,
    cameraOff: video ? !video.enabled : true,
    role,
    maxParticipants: MAX_PARTICIPANTS,
    transportLabel: "Connecting",
    transportState: "connecting",
  };
}

function initials(name: string | null): string {
  const value = (name ?? "").trim();
  if (!value) return "?";
  return value
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part.slice(0, 1).toUpperCase())
    .join("");
}

function formatLogTime(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}:${String(date.getSeconds()).padStart(2, "0")}.${String(date.getMilliseconds()).padStart(3, "0")}`;
}

function placeholderCopy(
  status: CallStatus,
  remoteName: string | null,
  message: string | null,
  maxParticipants: number,
): { title: string; body: string } {
  const other = remoteName ?? "participants";
  switch (status) {
    case "waiting":
      return {
        title: "Waiting for others to join",
        body: `Share the invite link. Up to ${maxParticipants} people can join this room.`,
      };
    case "connecting":
      return {
        title: `Connecting to ${other}`,
        body: "Setting up direct, encrypted media connections.",
      };
    case "connected":
      return {
        title: "Connected",
        body: "Video will appear when participants turn on their cameras.",
      };
    case "peer-left":
      return {
        title: "Everyone else left",
        body: "You can stay in the room in case they rejoin.",
      };
    case "room-full":
      return {
        title: "This meeting is full",
        body: message ?? `Up to ${maxParticipants} people are already in this meeting.`,
      };
    case "signaling-error":
      return {
        title: "We could not connect",
        body: message ?? "The meeting connection dropped. Leave and try again.",
      };
    case "media-error":
      return {
        title: "Check your devices",
        body: message ?? "The camera or microphone is not available.",
      };
    case "ended":
      return {
        title: "Call ended",
        body: message ?? "You left the meeting.",
      };
    default:
      return {
        title: "Starting the call",
        body: "Opening a secure signaling room.",
      };
  }
}

export interface CallStageProps {
  roomId: string;
  role: CallRole;
  displayName: string;
  stream: MediaStream | null;
  onLocalStreamChange?: (stream: MediaStream | null) => void;
  onLeave: () => void;
}

export function CallStage({
  roomId,
  role,
  displayName,
  stream,
  onLocalStreamChange,
  onLeave,
}: CallStageProps) {
  const [snapshot, setSnapshot] = useState<CallSnapshot>(() =>
    initialSnapshot(role, stream),
  );
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle");
  const [peerLeftDismissed, setPeerLeftDismissed] = useState(false);
  const [usingLocalRelay, setUsingLocalRelay] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logsCopied, setLogsCopied] = useState(false);
  const [logEntries, setLogEntries] = useState<readonly ConnectionLogEntry[]>([]);
  const logger = useMemo(() => new ConnectionLogger(), []);
  const participantId = useMemo(() => getOrCreateTabParticipantId(roomId), [roomId]);
  const [sessionId, setSessionId] = useState(() => createRoomId());
  const managerRef = useRef<PeerCallManager | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    setLogEntries([...logger.getEntries()]);
    return logger.subscribe(() => {
      setLogEntries([...logger.getEntries()]);
    });
  }, [logger]);

  useEffect(() => {
    setUsingLocalRelay(false);
    const currentSessionId = createRoomId();
    setSessionId(currentSessionId);

    const manager = createManager(currentSessionId);
    if (!manager) {
      setSnapshot({
        ...initialSnapshot(role, stream),
        status: "signaling-error",
        message: "Could not open this meeting room. Leave and try again.",
      });
      return;
    }

    managerRef.current = manager;
    const unsubscribe = manager.subscribe(() => setSnapshot(manager.getSnapshot()));
    setSnapshot(manager.getSnapshot());
    manager.start();

    return () => {
      unsubscribe();
      manager.dispose();
      if (managerRef.current === manager) managerRef.current = null;
    };

    function createManager(currentSession: string): PeerCallManager | null {
      try {
        const transport = createRoomSignalingTransport(fas, roomId, {
          logger,
          onLocalFallback: () => setUsingLocalRelay(true),
        });
        return new PeerCallManager({
          transport,
          role,
          participantId,
          sessionId: currentSession,
          displayName,
          localStream: stream,
          maxParticipants: MAX_PARTICIPANTS,
          logger,
        });
      } catch (error) {
        logger.error(
          "signaling",
          "Failed creating signaling transport / PeerCallManager",
          error instanceof Error ? error.message : String(error),
        );
        return null;
      }
    }
  }, [displayName, logger, participantId, role, roomId, stream]);

  useEffect(() => {
    return pwa.addBusyGuard(() => true);
  }, []);

  useEffect(() => {
    if (localVideoRef.current) localVideoRef.current.srcObject = snapshot.localStream;
    onLocalStreamChange?.(snapshot.localStream);
  }, [snapshot.localStream, onLocalStreamChange]);

  useEffect(() => {
    if (snapshot.status !== "peer-left") setPeerLeftDismissed(false);
  }, [snapshot.status]);

  useEffect(() => {
    if (copyState === "idle") return;
    const timer = window.setTimeout(() => setCopyState("idle"), 2500);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  useEffect(() => {
    if (!logsCopied) return;
    const timer = window.setTimeout(() => setLogsCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [logsCopied]);

  const copyInvite = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(buildInviteUrl(roomId));
      setCopyState("copied");
    } catch {
      setCopyState("error");
    }
  };

  const copyLogs = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(logger.formatText());
      setLogsCopied(true);
    } catch {
      setLogsCopied(false);
    }
  };

  const handleLeave = () => {
    const manager = managerRef.current;
    managerRef.current = null;
    manager?.leave();
    onLeave();
  };

  const hasLocalAudio =
    snapshot.localStream?.getAudioTracks().some((track) => track.readyState !== "ended") ??
    false;
  const hasLocalVideo =
    snapshot.localStream?.getVideoTracks().some((track) => track.readyState !== "ended") ??
    false;
  const mediaWarning = !hasLocalAudio && !hasLocalVideo
    ? "No camera or microphone is connected yet. Tap Mic or Camera below to grant permission."
    : !hasLocalAudio
      ? "No microphone is connected yet. Tap Mic below to grant permission."
      : !hasLocalVideo
        ? "No camera is connected yet. Tap Camera below to grant permission."
        : null;
  const copyLabel =
    copyState === "copied" ? "Copied" : copyState === "error" ? "Copy failed" : "Copy invite";
  const showTerminalOverlay =
    TERMINAL_STATUSES.has(snapshot.status) ||
    (snapshot.status === "peer-left" && !peerLeftDismissed);
  const placeholder = placeholderCopy(
    snapshot.status,
    snapshot.remoteName,
    snapshot.message,
    snapshot.maxParticipants,
  );
  const participantCount = snapshot.participants.length + 1;
  const errorOrWarnCount = logEntries.filter(
    (entry) => entry.level === "error" || entry.level === "warn",
  ).length;

  return (
    <main className="mx-auto w-full max-w-7xl px-3 pb-16 pt-4 sm:px-6 sm:pb-20 sm:pt-6">
      <section className="relative overflow-hidden rounded-2xl border border-neutral-800 bg-[radial-gradient(circle_at_top,#172554_0%,#0a0a0a_62%)] p-3 text-white shadow-xl sm:p-5">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-sky-300">
              Group Meetings
            </p>
            <h1 className="mt-0.5 truncate text-lg font-semibold sm:text-xl">
              {displayName}’s meeting
            </h1>
            <p className="mt-0.5 truncate text-xs text-neutral-400">
              Room {roomId.slice(0, 8)} · {role === "host" ? "Host" : "Guest"} ·{" "}
              {participantCount}/{snapshot.maxParticipants} in room
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span
              role="status"
              aria-live="polite"
              className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1.5 text-[11px] font-medium text-neutral-200"
            >
              <span className={`h-2 w-2 rounded-full ${STATUS_DOT[snapshot.status]}`} />
              {STATUS_LABEL[snapshot.status]}
            </span>
            <button
              type="button"
              onClick={() => void copyInvite()}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-white/15 bg-white/5 px-3 py-1.5 text-[11px] font-medium text-neutral-200 hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-900"
              aria-label="Copy invite link"
            >
              <Icon name={copyState === "copied" ? "check" : "copy"} size={15} />
              <span aria-live="polite">{copyLabel}</span>
            </button>
          </div>
        </header>

        {mediaWarning ? (
          <p
            role="status"
            className="mt-3 flex items-start gap-2 rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs text-amber-100"
          >
            <Icon
              name={!hasLocalAudio && !hasLocalVideo ? "camera-off" : !hasLocalAudio ? "mic-off" : "camera-off"}
              size={16}
              className="mt-0.5 shrink-0"
            />
            {mediaWarning}
          </p>
        ) : null}

        {snapshot.message && !TERMINAL_STATUSES.has(snapshot.status) ? (
          <p role="status" className="mt-2 text-xs text-neutral-400">
            {snapshot.message}
          </p>
        ) : null}

        <div className="relative mt-3 min-h-[340px] w-full overflow-hidden rounded-xl border border-white/10 bg-neutral-900 p-2 sm:min-h-[380px] sm:p-3">
          {snapshot.participants.length > 0 ? (
            <div
              className={`grid h-full gap-2 sm:gap-3 ${
                snapshot.participants.length === 1
                  ? "grid-cols-1"
                  : "grid-cols-1 sm:grid-cols-2"
              }`}
            >
              {snapshot.participants.map((participant) => (
                <RemoteTile
                  key={participant.participantId}
                  participant={participant}
                  single={snapshot.participants.length === 1}
                />
              ))}
            </div>
          ) : (
            <div className="flex min-h-[320px] flex-col items-center justify-center gap-3 rounded-lg bg-[radial-gradient(circle_at_center,#1f2937,#111827)] px-4 text-center sm:min-h-[360px]">
              <span className="relative flex h-20 w-20 items-center justify-center rounded-full bg-white/10 text-xl font-semibold text-white">
                {initials(displayName)}
                {snapshot.status === "waiting" ? (
                  <span className="absolute -bottom-0.5 -right-0.5 h-4 w-4 animate-pulse rounded-full bg-amber-400 ring-4 ring-neutral-900" />
                ) : null}
              </span>
              <div>
                <p className="text-sm font-medium text-neutral-100 sm:text-base">
                  {placeholder.title}
                </p>
                <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-neutral-400">
                  {placeholder.body}
                </p>
              </div>
              {snapshot.status === "waiting" ? (
                <button
                  type="button"
                  onClick={() => void copyInvite()}
                  className="inline-flex min-h-10 items-center gap-2 rounded-md border border-white/15 bg-white/10 px-3 py-2 text-xs font-semibold text-white hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-900"
                >
                  <Icon name={copyState === "copied" ? "check" : "copy"} size={16} />
                  {copyLabel}
                </button>
              ) : null}
            </div>
          )}

          <div className="absolute bottom-3 right-3 z-10 w-24 overflow-hidden rounded-lg border border-white/20 bg-neutral-800 shadow-lg sm:bottom-5 sm:right-5 sm:w-40">
            <div className="relative aspect-video">
              <video
                ref={localVideoRef}
                autoPlay
                muted
                playsInline
                aria-label="Your camera preview"
                className={`h-full w-full object-cover [transform:scaleX(-1)] ${
                  snapshot.cameraOff || !hasLocalVideo ? "opacity-0" : ""
                }`}
              />
              {snapshot.cameraOff || !hasLocalVideo ? (
                <div className="absolute inset-0 flex items-center justify-center bg-neutral-800">
                  <span className="flex h-9 w-9 items-center justify-center rounded-full bg-white/10 text-xs font-semibold text-white sm:h-11 sm:w-11 sm:text-sm">
                    {initials(displayName)}
                  </span>
                </div>
              ) : null}
              <span className="absolute bottom-1 left-1 max-w-[calc(100%-1rem)] truncate rounded bg-black/55 px-1.5 py-0.5 text-[9px] font-medium text-white sm:text-[10px]">
                <span className="sm:hidden">You</span>
                <span className="hidden sm:inline">{displayName} (you)</span>
              </span>
              {snapshot.muted ? (
                <span className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-full bg-red-500 text-white">
                  <Icon name="mic-off" size={12} />
                </span>
              ) : null}
            </div>
          </div>

          {showTerminalOverlay ? (
            <TerminalOverlay
              status={snapshot.status}
              message={snapshot.message}
              role={role}
              maxParticipants={snapshot.maxParticipants}
              onLeave={handleLeave}
              onStay={() => setPeerLeftDismissed(true)}
            />
          ) : null}
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11px] text-neutral-400">
          <p>
            {snapshot.status === "connected"
              ? `Connected with ${snapshot.remoteName ?? "participants"}`
              : "Media travels directly between participants; the room carries setup messages only."}
          </p>
          <p>
            {usingLocalRelay
              ? `Local dev relay · Up to ${snapshot.maxParticipants} people · STUN only`
              : `${snapshot.transportLabel} · Up to ${snapshot.maxParticipants} people · STUN only`}
          </p>
        </div>

        <div className="mt-3 rounded-2xl border border-white/10 bg-neutral-900/85 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] shadow-lg backdrop-blur">
          <div className="mx-auto flex w-full max-w-lg items-stretch justify-center gap-1 sm:max-w-none sm:gap-2">
            <ControlButton
              icon={snapshot.muted ? "mic-off" : "mic"}
              label={snapshot.pendingMedia === "audio" ? "Asking…" : "Mic"}
              ariaLabel={snapshot.muted ? "Unmute microphone" : "Mute microphone"}
              pressed={!snapshot.muted}
              disabled={snapshot.pendingMedia === "audio"}
              tone={snapshot.muted ? "off" : "default"}
              onClick={() => void managerRef.current?.toggleMic()}
            />
            <ControlButton
              icon={snapshot.cameraOff ? "camera-off" : "camera"}
              label={snapshot.pendingMedia === "video" ? "Asking…" : "Camera"}
              ariaLabel={snapshot.cameraOff ? "Turn camera on" : "Turn camera off"}
              pressed={!snapshot.cameraOff}
              disabled={snapshot.pendingMedia === "video"}
              tone={snapshot.cameraOff ? "off" : "default"}
              onClick={() => void managerRef.current?.toggleCamera()}
            />
            <ControlButton
              icon={copyState === "copied" ? "check" : "copy"}
              label={copyState === "copied" ? "Copied" : "Invite"}
              ariaLabel="Copy invite link"
              onClick={() => void copyInvite()}
            />
            <ControlButton
              icon="terminal"
              label={errorOrWarnCount > 0 ? `Logs (${errorOrWarnCount})` : "Logs"}
              ariaLabel={logsOpen ? "Hide connection logs" : "Show connection logs"}
              pressed={logsOpen}
              onClick={() => setLogsOpen((prev) => !prev)}
            />
            <ControlButton
              icon="phone-off"
              label="Leave"
              ariaLabel="Leave the meeting"
              tone="leave"
              onClick={handleLeave}
            />
          </div>
        </div>

        {logsOpen ? (
          <section
            aria-label="Connection debug logs"
            className="mt-3 rounded-xl border border-white/10 bg-neutral-950/90 p-3 text-xs text-neutral-200"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2">
              <div className="min-w-0">
                <p className="font-semibold text-white">Connection debug logs</p>
                <p className="truncate font-mono text-[11px] text-neutral-400">
                  transport={snapshot.transportLabel} ({snapshot.transportState}) · self={participantId.slice(0, 8)} · session={sessionId.slice(0, 8)}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void copyLogs()}
                  className="rounded-md border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] font-medium text-neutral-200 hover:bg-white/10"
                >
                  {logsCopied ? "Copied" : "Copy logs"}
                </button>
                <button
                  type="button"
                  onClick={() => logger.clear()}
                  className="rounded-md border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] font-medium text-neutral-200 hover:bg-white/10"
                >
                  Clear
                </button>
              </div>
            </div>
            <div className="mt-2 max-h-56 overflow-y-auto font-mono text-[11px] leading-relaxed">
              {logEntries.length === 0 ? (
                <p className="py-3 text-center text-neutral-500">No connection events logged yet.</p>
              ) : (
                logEntries.map((entry) => (
                  <div
                    key={entry.id}
                    className={`border-b border-white/5 py-1 last:border-b-0 ${
                      entry.level === "error"
                        ? "text-red-300"
                        : entry.level === "warn"
                          ? "text-amber-300"
                          : "text-neutral-300"
                    }`}
                  >
                    <span className="text-neutral-500">{formatLogTime(entry.at)}</span>{" "}
                    <span className="rounded bg-white/10 px-1 py-0.5 text-[10px] text-sky-300">
                      {entry.scope}
                    </span>{" "}
                    <span>{entry.message}</span>
                    {entry.details ? (
                      <span className="text-neutral-400"> · {entry.details}</span>
                    ) : null}
                  </div>
                ))
              )}
            </div>
          </section>
        ) : null}
      </section>
    </main>
  );
}

function RemoteTile({
  participant,
  single,
}: {
  participant: RemoteParticipantSnapshot;
  single: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [needsTap, setNeedsTap] = useState(false);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.srcObject = participant.stream;
    if (!participant.stream) {
      setNeedsTap(false);
      return;
    }

    let cancelled = false;
    void video
      .play()
      .then(() => {
        if (!cancelled) setNeedsTap(false);
      })
      .catch(() => {
        if (!cancelled) setNeedsTap(true);
      });
    return () => {
      cancelled = true;
    };
  }, [participant.stream]);

  const retryPlay = () => {
    const video = videoRef.current;
    if (!video) return;
    void video
      .play()
      .then(() => setNeedsTap(false))
      .catch(() => setNeedsTap(true));
  };

  const stateDot =
    participant.connectionState === "connected"
      ? "bg-emerald-400"
      : participant.connectionState === "failed"
        ? "bg-red-400"
        : "bg-sky-400";

  return (
    <div
      className={`relative overflow-hidden rounded-xl border border-white/10 bg-neutral-950 ${
        single ? "aspect-video min-h-[300px]" : "aspect-video min-h-[180px]"
      }`}
    >
      {participant.stream ? (
        <>
          <video
            ref={videoRef}
            autoPlay
            playsInline
            aria-label={`${participant.displayName}’s video`}
            className={`h-full w-full object-cover ${
              participant.hasVideo ? "" : "opacity-0"
            }`}
          />
          {!participant.hasVideo ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[radial-gradient(circle_at_center,#1f2937,#111827)] text-center">
              <span className="flex h-16 w-16 items-center justify-center rounded-full bg-white/10 text-lg font-semibold text-white">
                {initials(participant.displayName)}
              </span>
              <p className="text-sm font-medium text-neutral-200">
                {participant.displayName}
              </p>
              <p className="text-xs text-neutral-400">
                {participant.connectionState === "connected"
                  ? "Camera is off"
                  : `Media ${participant.connectionState}…`}
              </p>
            </div>
          ) : null}
        </>
      ) : (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[radial-gradient(circle_at_center,#1f2937,#111827)] text-center">
          <span className="flex h-16 w-16 items-center justify-center rounded-full bg-white/10 text-lg font-semibold text-white">
            {initials(participant.displayName)}
          </span>
          <p className="text-sm font-medium text-neutral-200">
            {participant.displayName}
          </p>
          <p className="text-xs text-neutral-400">
            {participant.connectionState === "failed"
              ? "Connection failed"
              : "Connecting media…"}
          </p>
        </div>
      )}

      <span className="absolute bottom-2 left-2 inline-flex items-center gap-1.5 rounded bg-black/60 px-2 py-1 text-[11px] font-medium text-white backdrop-blur-sm">
        <span className={`h-1.5 w-1.5 rounded-full ${stateDot}`} />
        {participant.displayName}
      </span>

      {needsTap && participant.stream ? (
        <button
          type="button"
          onClick={retryPlay}
          className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-neutral-950/70 text-sm font-semibold text-white backdrop-blur-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white"
          aria-label={`Play ${participant.displayName}’s audio and video`}
        >
          <span className="flex h-12 w-12 items-center justify-center rounded-full bg-white/15">
            <Icon name="video" size={22} />
          </span>
          Tap to play
        </button>
      ) : null}
    </div>
  );
}

interface ControlButtonProps {
  icon: IconName;
  label: string;
  ariaLabel: string;
  onClick: () => void;
  pressed?: boolean;
  disabled?: boolean;
  tone?: "default" | "off" | "leave";
}

function ControlButton({
  icon,
  label,
  ariaLabel,
  onClick,
  pressed,
  disabled = false,
  tone = "default",
}: ControlButtonProps) {
  const tones = {
    default: "bg-white/10 text-white hover:bg-white/15",
    off: "bg-red-500/90 text-white hover:bg-red-500",
    leave: "bg-red-500 text-white hover:bg-red-600",
  } as const;

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-pressed={pressed}
      title={ariaLabel}
      className={`flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-xl px-1.5 py-2 text-[10px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-900 disabled:cursor-wait disabled:opacity-60 sm:min-w-[76px] sm:flex-none sm:px-3 sm:text-[11px] ${tones[tone]}`}
    >
      <Icon name={icon} size={20} />
      <span className="max-w-full truncate">{label}</span>
    </button>
  );
}

interface TerminalOverlayProps {
  status: CallStatus;
  message: string | null;
  role: CallRole;
  maxParticipants: number;
  onLeave: () => void;
  onStay: () => void;
}

function TerminalOverlay({
  status,
  message,
  role,
  maxParticipants,
  onLeave,
  onStay,
}: TerminalOverlayProps) {
  const content =
    status === "room-full"
      ? {
          icon: "users" as const,
          title: "This meeting is full",
          body:
            message ??
            `Up to ${maxParticipants} people are already in this meeting. Ask the host for another time.`,
        }
      : status === "signaling-error"
        ? {
            icon: "link" as const,
            title: "We could not connect",
            body: message ?? "The meeting connection dropped. Leave and try again.",
          }
        : status === "peer-left"
          ? {
              icon: "users" as const,
              title: "Everyone else left",
              body:
                role === "host"
                  ? "You can stay in the room in case they rejoin, or leave the meeting."
                  : "You can wait for someone to rejoin, or leave the meeting.",
            }
          : {
              icon: "phone-off" as const,
              title: "Call ended",
              body: message ?? "You left the meeting.",
            };

  return (
    <div className="absolute inset-0 z-30 flex items-center justify-center bg-neutral-950/80 p-3 backdrop-blur-sm">
      <div className="w-full max-w-sm rounded-xl border border-white/10 bg-neutral-900 p-5 text-center shadow-2xl">
        <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-white/10 text-white">
          <Icon name={content.icon} size={22} />
        </span>
        <h2 className="mt-3 text-base font-semibold text-white">{content.title}</h2>
        <p className="mt-1 text-xs leading-relaxed text-neutral-400">{content.body}</p>
        <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:justify-center">
          {status === "signaling-error" ? (
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex min-h-10 items-center justify-center rounded-md bg-white px-4 py-2 text-xs font-semibold text-neutral-900 hover:bg-neutral-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-900"
            >
              Try again
            </button>
          ) : null}
          {status === "peer-left" ? (
            <button
              type="button"
              onClick={onStay}
              className="inline-flex min-h-10 items-center justify-center rounded-md bg-white px-4 py-2 text-xs font-semibold text-neutral-900 hover:bg-neutral-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-900"
            >
              Keep waiting
            </button>
          ) : null}
          <button
            type="button"
            onClick={onLeave}
            className="inline-flex min-h-10 items-center justify-center rounded-md border border-white/15 bg-white/5 px-4 py-2 text-xs font-semibold text-white hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-900"
          >
            {status === "ended" || status === "room-full" ? "Back to home" : "Leave"}
          </button>
        </div>
      </div>
    </div>
  );
}
