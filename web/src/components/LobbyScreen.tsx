import { useEffect, useRef, useState } from "react";
import { PageHeader } from "@freeappstore/sdk/ui";
import type { CallRole } from "../lib/invite";
import { buildInviteUrl } from "../lib/invite";
import {
  type MediaFailure,
  useLocalMedia,
} from "../hooks/useLocalMedia";
import { Icon } from "./icons";

export type SignInProvider = "github" | "google" | "apple";

export interface LobbyJoinPayload {
  displayName: string;
  stream: MediaStream | null;
}

export interface LobbyScreenProps {
  roomId: string;
  role: CallRole;
  initialDisplayName: string;
  accountName?: string | null;
  onDisplayNameChange?: (name: string) => void;
  onJoin: (payload: LobbyJoinPayload) => void;
  onBack: () => void;
  signedIn?: boolean;
  onSignIn?: (provider: SignInProvider, displayName: string) => void;
}

const PROVIDERS: Array<{ id: SignInProvider; label: string }> = [
  { id: "github", label: "GitHub" },
  { id: "google", label: "Google" },
  { id: "apple", label: "Apple" },
];

function failureSteps(failure: MediaFailure): string[] {
  switch (failure.code) {
    case "denied":
      return [
        "Open the site controls (lock or camera icon) in the browser address bar.",
        "Allow camera and microphone for this site, then reload if the browser asks.",
        "Choose Try again.",
      ];
    case "not-found":
      return [
        "Connect a camera or microphone, or pick another device below.",
        "Choose Try again after the device appears.",
      ];
    case "in-use":
      return [
        "Close other apps or tabs that are using the camera or microphone.",
        "Choose Try again.",
      ];
    case "unsupported":
      return [
        "Open this page in a current version of Chrome, Edge, Safari, or Firefox.",
        "Make sure the page is served over HTTPS.",
      ];
    default:
      return ["Check that the device is connected and not busy.", "Choose Try again."];
  }
}

function MediaAlert({
  kind,
  failure,
}: {
  kind: "microphone" | "camera";
  failure: MediaFailure;
}) {
  return (
    <div
      role="alert"
      className="rounded-lg border border-warning/40 bg-warning-soft p-3 text-sm text-ink"
    >
      <p className="font-semibold">
        {kind === "microphone" ? "Microphone needs attention" : "Camera needs attention"}
      </p>
      <p className="mt-1 text-muted">{failure.message}</p>
      <ol className="mt-2 list-decimal space-y-1 pl-5 text-muted">
        {failureSteps(failure).map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
    </div>
  );
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function LobbyScreen({
  roomId,
  role,
  initialDisplayName,
  accountName = null,
  onDisplayNameChange,
  onJoin,
  onBack,
  signedIn = true,
  onSignIn,
}: LobbyScreenProps) {
  const media = useLocalMedia();
  const [displayName, setDisplayName] = useState(
    () => initialDisplayName || accountName || "",
  );
  const [nameError, setNameError] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showSignIn, setShowSignIn] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const copyTimer = useRef<number | null>(null);
  const editedNameRef = useRef(Boolean(initialDisplayName.trim()));

  useEffect(() => {
    if (
      accountName &&
      !editedNameRef.current &&
      !displayName.trim()
    ) {
      setDisplayName(accountName);
    }
  }, [accountName, displayName]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = media.stream;
  }, [media.stream]);

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  const inviteUrl = buildInviteUrl(roomId);

  const copyInvite = async () => {
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopied(true);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  const handleName = (value: string) => {
    editedNameRef.current = true;
    setDisplayName(value);
    setNameError(false);
    onDisplayNameChange?.(value);
  };

  const joinWith = (stream: MediaStream | null) => {
    const name = displayName.trim();
    if (!name) {
      setNameError(true);
      nameRef.current?.focus();
      return;
    }
    onJoin({ displayName: name, stream });
  };

  const handlePrimary = () => {
    if (!signedIn && onSignIn) {
      setShowSignIn(true);
      return;
    }
    joinWith(media.releaseStream());
  };

  const skipDevices = () => {
    if (!signedIn && onSignIn) {
      setShowSignIn(true);
      return;
    }
    media.stop();
    joinWith(null);
  };

  const requesting = media.status === "requesting";
  const checked = media.status === "ready";
  const micPercent = Math.round(media.micLevel * 100);
  const micLive = media.hasAudio && !media.audioError;

  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-5 sm:px-6 sm:py-8">
      <button
        type="button"
        onClick={onBack}
        className="mb-4 inline-flex items-center gap-2 rounded-md px-2 py-1 text-sm font-medium text-muted hover:bg-paper-deep hover:text-ink focus:outline-none focus:ring-2 focus:ring-accent"
      >
        <Icon name="arrow-left" size={18} />
        Back to meetings
      </button>

      <PageHeader
        title="Ready to join?"
        description={
          <>
            Room <span className="font-mono text-ink">{roomId.slice(0, 12)}</span> ·{" "}
            {role === "host" ? "You started this meeting" : "You were invited to this meeting"}
          </>
        }
      />

      <div className="mt-5 grid gap-5 lg:grid-cols-[minmax(0,1.45fr)_minmax(320px,1fr)]">
        <section aria-label="Camera preview" className="space-y-3">
          <div className="relative aspect-video overflow-hidden rounded-2xl border border-line bg-neutral-950 shadow-lg">
            <video
              ref={videoRef}
              autoPlay
              muted
              playsInline
              aria-label="Muted camera preview"
              className={`h-full w-full object-cover [transform:scaleX(-1)] ${
                media.hasVideo ? "opacity-100" : "opacity-0"
              }`}
            />
            {!media.hasVideo ? (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[radial-gradient(circle_at_50%_35%,#1f2937,#030712)] p-6 text-center text-neutral-300">
                <span className="flex h-20 w-20 items-center justify-center rounded-full bg-white/10 text-2xl font-semibold text-white">
                  {initials(displayName || "You")}
                </span>
                <p className="text-sm font-medium text-white">
                  {requesting ? "Starting your camera…" : "Camera is off"}
                </p>
                <p className="max-w-xs text-xs text-neutral-400">
                  {checked
                    ? "You can join without a camera and turn it on later."
                    : "Check your camera and mic to see yourself before joining."}
                </p>
              </div>
            ) : null}

            <div className="absolute inset-x-3 bottom-3 flex flex-wrap items-center gap-2">
              <span className="inline-flex max-w-[70%] items-center gap-2 rounded-full bg-black/65 px-3 py-1.5 text-xs font-medium text-white backdrop-blur">
                <span className="truncate">{displayName.trim() || "Your name"}</span>
                {role === "host" ? (
                  <span className="rounded-full bg-white/15 px-1.5 py-0.5 text-[10px] uppercase tracking-wide">
                    Host
                  </span>
                ) : null}
              </span>
              <span
                className={`inline-flex h-7 w-7 items-center justify-center rounded-full ${
                  micLive ? "bg-white/15 text-white" : "bg-red-500 text-white"
                }`}
                title={micLive ? "Microphone is on" : "Microphone is off"}
              >
                <Icon name={micLive ? "mic" : "mic-off"} size={15} />
              </span>
            </div>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <button
              type="button"
              onClick={() => void media.requestAccess()}
              disabled={requesting}
              className="inline-flex items-center justify-center gap-2 rounded-md border border-line-strong bg-panel px-4 py-2.5 text-sm font-semibold text-ink hover:bg-paper-deep focus:outline-none focus:ring-2 focus:ring-accent disabled:cursor-wait disabled:opacity-60"
            >
              <Icon name={requesting ? "camera" : checked ? "camera" : "video"} size={18} />
              {requesting
                ? "Starting devices…"
                : checked
                  ? "Check again"
                  : "Check camera and mic"}
            </button>
            {checked ? (
              <p className="text-xs text-muted">
                {media.hasAudio || media.hasVideo
                  ? "Devices are ready. You join muted with the camera off."
                  : "No devices available. You can still join and listen."}
              </p>
            ) : null}
          </div>

          {media.audioError ? (
            <MediaAlert kind="microphone" failure={media.audioError} />
          ) : null}
          {media.videoError ? <MediaAlert kind="camera" failure={media.videoError} /> : null}

          {checked ? (
            <div className="grid gap-3 rounded-lg border border-line bg-panel p-3 sm:grid-cols-2">
              <label className="block text-sm">
                <span className="mb-1 block font-medium text-ink">Microphone</span>
                <select
                  value={media.audioDeviceId ?? ""}
                  onChange={(event) => {
                    if (event.currentTarget.value) {
                      void media.selectAudioDevice(event.currentTarget.value);
                    }
                  }}
                  disabled={media.audioDevices.length === 0}
                  className="w-full rounded-md border border-line-strong bg-paper px-2.5 py-2 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-accent disabled:opacity-60"
                >
                  {media.audioDevices.length === 0 ? (
                    <option value="">No microphone found</option>
                  ) : null}
                  {media.audioDevices.map((device, index) => (
                    <option key={device.deviceId || index} value={device.deviceId}>
                      {device.label || `Microphone ${index + 1}`}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block text-sm">
                <span className="mb-1 block font-medium text-ink">Camera</span>
                <select
                  value={media.videoDeviceId ?? ""}
                  onChange={(event) => {
                    if (event.currentTarget.value) {
                      void media.selectVideoDevice(event.currentTarget.value);
                    }
                  }}
                  disabled={media.videoDevices.length === 0}
                  className="w-full rounded-md border border-line-strong bg-paper px-2.5 py-2 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-accent disabled:opacity-60"
                >
                  {media.videoDevices.length === 0 ? (
                    <option value="">No camera found</option>
                  ) : null}
                  {media.videoDevices.map((device, index) => (
                    <option key={device.deviceId || index} value={device.deviceId}>
                      {device.label || `Camera ${index + 1}`}
                    </option>
                  ))}
                </select>
              </label>

              <div className="sm:col-span-2">
                <div className="mb-1 flex items-center justify-between text-xs text-muted">
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    <Icon name="mic" size={14} />
                    Mic level
                  </span>
                  <span>{micLive ? (micPercent > 4 ? "Hearing you" : "Try speaking") : "Mic off"}</span>
                </div>
                <div
                  role="meter"
                  aria-label="Microphone level"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={micLive ? micPercent : 0}
                  className="h-2 overflow-hidden rounded-full bg-paper-deep"
                >
                  <div
                    className="h-full rounded-full bg-mint transition-[width] duration-75"
                    style={{ width: `${micLive ? Math.max(2, micPercent) : 0}%` }}
                  />
                </div>
              </div>
            </div>
          ) : null}
        </section>

        <section
          aria-label="Join meeting"
          className="h-fit rounded-2xl border border-line bg-paper p-4 shadow-sm sm:p-5"
        >
          <div className="mb-4 flex items-center gap-2">
            <span className="flex h-9 w-9 items-center justify-center rounded-full bg-accent-soft text-accent-deep">
              <Icon name="users" size={18} />
            </span>
            <div>
              <h2 className="text-base font-semibold text-ink">Join the meeting</h2>
              <p className="text-xs text-muted">Up to 3 people per room.</p>
            </div>
          </div>

          <label className="block text-sm">
            <span className="mb-1 block font-medium text-ink">Your name</span>
            <input
              ref={nameRef}
              type="text"
              value={displayName}
              onChange={(event) => handleName(event.currentTarget.value)}
              onBlur={() => {
                const trimmed = displayName.trim();
                if (trimmed !== displayName) handleName(trimmed);
              }}
              maxLength={60}
              autoComplete="name"
              placeholder="e.g. Alex Chen"
              aria-invalid={nameError}
              aria-describedby={nameError ? "name-error" : undefined}
              className="w-full rounded-md border border-line-strong bg-paper px-3 py-2.5 text-sm text-ink placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent"
            />
          </label>
          {nameError ? (
            <p id="name-error" role="alert" className="mt-1 text-sm text-danger">
              Enter a name so the other person knows who joined.
            </p>
          ) : null}

          <div className="mt-4">
            <span className="mb-1 block text-sm font-medium text-ink">Invite link</span>
            <div className="flex gap-2">
              <input
                type="text"
                readOnly
                value={inviteUrl}
                aria-label="Invite link"
                onFocus={(event) => event.currentTarget.select()}
                className="min-w-0 flex-1 rounded-md border border-line bg-panel px-2.5 py-2 text-xs text-muted focus:outline-none focus:ring-2 focus:ring-accent"
              />
              <button
                type="button"
                onClick={() => void copyInvite()}
                className="inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-panel px-3 py-2 text-xs font-semibold text-ink hover:bg-paper-deep focus:outline-none focus:ring-2 focus:ring-accent"
              >
                <Icon name={copied ? "check" : "copy"} size={15} />
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
          </div>

          {showSignIn ? (
            <div className="mt-4 rounded-lg border border-line bg-panel p-3">
              <p className="text-sm font-semibold text-ink">Sign in to join this call</p>
              <p className="mt-1 text-xs text-muted">
                Your name and this room are saved. You will come back here after signing in.
              </p>
              <div className="mt-3 grid gap-2">
                {PROVIDERS.map((provider) => (
                  <button
                    key={provider.id}
                    type="button"
                    onClick={() => onSignIn?.(provider.id, displayName.trim())}
                    className="rounded-md border border-line-strong bg-paper px-3 py-2 text-sm font-semibold text-ink hover:bg-paper-deep focus:outline-none focus:ring-2 focus:ring-accent"
                  >
                    Continue with {provider.label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <div className="mt-4 space-y-2">
            <button
              type="button"
              onClick={handlePrimary}
              disabled={requesting}
              className="w-full rounded-md bg-accent px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-accent-hover focus:outline-none focus:ring-2 focus:ring-accent focus:ring-offset-2 focus:ring-offset-paper disabled:cursor-wait disabled:opacity-60"
            >
              {signedIn ? "Join meeting" : "Sign in to join"}
            </button>
            {!checked ? (
              <button
                type="button"
                onClick={skipDevices}
                className="w-full rounded-md px-3 py-2 text-xs font-medium text-muted underline-offset-2 hover:text-ink hover:underline focus:outline-none focus:ring-2 focus:ring-accent"
              >
                Join without camera or mic
              </button>
            ) : (
              <p className="text-center text-[11px] leading-relaxed text-muted">
                You enter muted with the camera off. Turn them on from the call controls.
              </p>
            )}
          </div>

          <p className="mt-4 flex items-start gap-2 rounded-md bg-paper-deep p-2.5 text-[11px] leading-relaxed text-muted">
            <Icon name="shield" size={14} className="mt-0.5 shrink-0" />
            <span>
              The invite link is the key to this room. Share it only with the people you want
              to meet.
            </span>
          </p>
        </section>
      </div>
    </main>
  );
}
