import { type FormEvent, useEffect, useRef, useState } from "react";
import { initApp, type User } from "@freeappstore/sdk";
import { type NavItem, Shell } from "@freeappstore/sdk/ui";
import { Icon } from "./components/icons";
import {
  type LobbyJoinPayload,
  type SignInProvider,
  LobbyScreen,
} from "./components/LobbyScreen";
import {
  type CallRole,
  createRoomId,
  extractRoomId,
  loadLobbyDraft,
  parseRoomIdFromPath,
  saveLobbyDraft,
} from "./lib/invite";

// Single shared SDK instance for the whole app (used by Shell, Auth, and Rooms).
export const fas = initApp({ appId: "group-meetings" });

const NAV: NavItem[] = [
  {
    label: "Meetings",
    href: "/",
    title: "Group Meetings",
    icon: <Icon name="video" size={20} />,
  },
];

const ABOUT = "One-to-one browser video meetings on FreeAppStore.";

interface JoinedPreview {
  displayName: string;
  stream: MediaStream | null;
  muted: boolean;
  cameraOff: boolean;
}

export default function App() {
  const [path, setPath] = useState<string>(() => window.location.pathname);
  const [joined, setJoined] = useState<JoinedPreview | null>(null);
  const [user, setUser] = useState<User | null>(fas.auth.user);

  useEffect(() => {
    let alive = true;
    const unsubscribe = fas.auth.onChange((next) => {
      if (alive) setUser(next);
    });
    // Captures the OAuth callback session once, before the lobby decides
    // whether Join needs a sign-in. Concurrent calls share the same promise.
    void fas.auth.init();
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const sync = () => setPath(window.location.pathname);
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  const stopJoinedStream = () => {
    joined?.stream?.getTracks().forEach((track) => track.stop());
    setJoined(null);
  };

  const navigate = (href: string) => {
    stopJoinedStream();
    window.history.pushState(null, "", href);
    setPath(window.location.pathname);
  };

  const roomId = parseRoomIdFromPath(path);
  const draft = roomId ? loadLobbyDraft(roomId) : null;
  const role: CallRole = draft?.role ?? "guest";

  const handleCreateMeeting = () => {
    const newId = createRoomId();
    saveLobbyDraft({ roomId: newId, role: "host", displayName: "" });
    navigate(`/room/${newId}`);
  };

  const handleOpenInvite = (targetRoomId: string) => {
    const existing = loadLobbyDraft(targetRoomId);
    if (!existing) {
      saveLobbyDraft({ roomId: targetRoomId, role: "guest", displayName: "" });
    }
    navigate(`/room/${targetRoomId}`);
  };

  const handleJoin = (payload: LobbyJoinPayload) => {
    if (!roomId) return;
    saveLobbyDraft({ roomId, role, displayName: payload.displayName });
    // Every call starts muted with the camera off. People opt in from the
    // in-call controls, so a shared screen never exposes them unexpectedly.
    payload.stream?.getAudioTracks().forEach((track) => {
      track.enabled = false;
    });
    payload.stream?.getVideoTracks().forEach((track) => {
      track.enabled = false;
    });
    setJoined({
      displayName: payload.displayName,
      stream: payload.stream,
      muted: true,
      cameraOff: true,
    });
  };

  const handleSignIn = (provider: SignInProvider) => {
    if (!roomId) return;
    // sessionStorage survives the OAuth redirect in this tab, so the invite,
    // role, and name come back exactly as the person left them.
    saveLobbyDraft({ roomId, role, displayName: draft?.displayName ?? "" });
    fas.auth.signIn(provider);
  };

  return (
    <Shell app={fas} appName="group-meetings" nav={NAV} onNavigate={navigate} about={ABOUT}>
      {roomId ? (
        joined ? (
          <CallPreview
            roomId={roomId}
            displayName={joined.displayName}
            stream={joined.stream}
            muted={joined.muted}
            cameraOff={joined.cameraOff}
            onLeave={() => {
              stopJoinedStream();
              navigate("/");
            }}
          />
        ) : (
          <LobbyScreen
            roomId={roomId}
            role={role}
            initialDisplayName={draft?.displayName ?? ""}
            onDisplayNameChange={(displayName) =>
              saveLobbyDraft({ roomId, role, displayName })
            }
            onJoin={handleJoin}
            onBack={() => navigate("/")}
            signedIn={user !== null}
            onSignIn={handleSignIn}
          />
        )
      ) : (
        <LandingScreen
          onCreateMeeting={handleCreateMeeting}
          onOpenInvite={handleOpenInvite}
        />
      )}
    </Shell>
  );
}

interface LandingProps {
  onCreateMeeting: () => void;
  onOpenInvite: (roomId: string) => void;
}

function LandingScreen({ onCreateMeeting, onOpenInvite }: LandingProps) {
  const [inviteInput, setInviteInput] = useState("");
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = extractRoomId(inviteInput);
    if (!parsed) {
      setError("Paste a valid invite link or room ID.");
      return;
    }
    setError(null);
    onOpenInvite(parsed);
  };

  return (
    <main className="mx-auto w-full max-w-4xl px-4 py-8 sm:px-6 sm:py-12">
      <div className="grid items-center gap-8 md:grid-cols-[1.15fr_1fr]">
        <section>
          <p className="inline-flex items-center gap-2 rounded-full bg-accent-soft px-3 py-1 text-xs font-semibold text-accent-deep">
            <Icon name="users" size={14} />
            One-to-one meetings
          </p>
          <h1 className="mt-4 text-3xl font-semibold leading-tight text-ink sm:text-4xl">
            Meet face to face,
            <br />
            without the meeting sprawl.
          </h1>
          <p className="mt-3 max-w-md text-sm leading-relaxed text-muted sm:text-base">
            Start a room, share the invite, and check your camera and mic before anyone
            joins. No downloads and no account needed to look around.
          </p>
          <div className="mt-6 flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              onClick={onCreateMeeting}
              className="inline-flex items-center justify-center gap-2 rounded-md bg-accent px-5 py-3 text-sm font-semibold text-white shadow-sm hover:bg-accent-hover focus:outline-none focus:ring-2 focus:ring-accent focus:ring-offset-2 focus:ring-offset-paper"
            >
              <Icon name="video" size={18} />
              New meeting
            </button>
            <a
              href="#join-code"
              className="inline-flex items-center justify-center gap-2 rounded-md border border-line-strong bg-panel px-5 py-3 text-sm font-semibold text-ink hover:bg-paper-deep focus:outline-none focus:ring-2 focus:ring-accent"
            >
              <Icon name="link" size={18} />
              Join with a code
            </a>
          </div>
        </section>

        <section
          aria-label="Meeting preview"
          className="relative overflow-hidden rounded-2xl border border-line bg-[radial-gradient(circle_at_30%_20%,#1e3a8a,#030712)] p-4 shadow-lg"
        >
          <div className="aspect-video rounded-xl border border-white/10 bg-black/20 p-3">
            <div className="grid h-full grid-cols-2 gap-2">
              <div className="flex items-center justify-center rounded-lg bg-white/10">
                <span className="flex h-12 w-12 items-center justify-center rounded-full bg-white/15 text-sm font-semibold text-white">
                  AC
                </span>
              </div>
              <div className="flex items-center justify-center rounded-lg bg-white/5">
                <span className="flex h-12 w-12 items-center justify-center rounded-full bg-white/10 text-sm font-semibold text-white/80">
                  JM
                </span>
              </div>
            </div>
          </div>
          <div className="mt-3 flex items-center justify-between text-[11px] text-neutral-400">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-mint" />
              Camera check before you join
            </span>
            <span>2 people max</span>
          </div>
        </section>
      </div>

      <section
        id="join-code"
        className="mt-10 rounded-2xl border border-line bg-panel p-5 sm:p-6"
      >
        <h2 className="text-lg font-semibold text-ink">Join with an invite</h2>
        <p className="mt-1 text-sm text-muted">
          Paste the link someone shared with you, or just the room code.
        </p>
        <form onSubmit={handleSubmit} className="mt-4 space-y-3">
          <label htmlFor="invite-input" className="sr-only">
            Invite link or room code
          </label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              id="invite-input"
              type="text"
              value={inviteInput}
              onChange={(event) => setInviteInput(event.currentTarget.value)}
              placeholder="https://…/room/…"
              className="min-w-0 flex-1 rounded-md border border-line-strong bg-paper px-3 py-2.5 text-sm text-ink placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent"
            />
            <button
              type="submit"
              className="rounded-md border border-line-strong bg-paper px-4 py-2.5 text-sm font-semibold text-ink hover:bg-paper-deep focus:outline-none focus:ring-2 focus:ring-accent"
            >
              Open lobby
            </button>
          </div>
          {error ? (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          ) : null}
        </form>
      </section>
    </main>
  );
}

/** Temporary call surface until the WebRTC call stage lands. */
function CallPreview({
  roomId,
  displayName,
  stream,
  muted,
  cameraOff,
  onLeave,
}: {
  roomId: string;
  displayName: string;
  stream: MediaStream | null;
  muted: boolean;
  cameraOff: boolean;
  onLeave: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = stream;
  }, [stream]);

  useEffect(
    () => () => {
      stream?.getTracks().forEach((track) => track.stop());
    },
    [stream],
  );

  return (
    <main className="mx-auto w-full max-w-5xl px-4 py-6 sm:px-6">
      <div className="relative overflow-hidden rounded-2xl border border-neutral-800 bg-neutral-950 p-4 text-white shadow-lg">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold">Meeting lobby preview</h1>
            <p className="text-xs text-neutral-400">
              Room {roomId.slice(0, 12)} · {displayName}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="rounded-full bg-white/10 px-2.5 py-1 font-medium text-neutral-200">
              {muted ? "Muted" : "Mic on"}
            </span>
            <span className="rounded-full bg-white/10 px-2.5 py-1 font-medium text-neutral-200">
              {cameraOff ? "Camera off" : "Camera on"}
            </span>
          </div>
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <div className="relative aspect-video overflow-hidden rounded-xl bg-neutral-900">
            {cameraOff || !stream ? (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-neutral-400">
                <span className="flex h-14 w-14 items-center justify-center rounded-full bg-white/10 text-lg font-semibold text-white">
                  {displayName.slice(0, 1).toUpperCase()}
                </span>
                <span className="text-sm">Camera is off</span>
              </div>
            ) : (
              <video
                ref={videoRef}
                autoPlay
                muted
                playsInline
                className="h-full w-full object-cover [transform:scaleX(-1)]"
              />
            )}
          </div>
          <div className="flex aspect-video items-center justify-center rounded-xl border border-dashed border-neutral-700 text-sm text-neutral-400">
            The other person will appear here
          </div>
        </div>
        <button
          type="button"
          onClick={onLeave}
          className="mt-4 inline-flex items-center gap-2 rounded-md bg-red-500 px-4 py-2.5 text-sm font-semibold text-white hover:bg-red-600 focus:outline-none focus:ring-2 focus:ring-red-300"
        >
          <Icon name="phone-off" size={18} />
          Leave
        </button>
      </div>
    </main>
  );
}
