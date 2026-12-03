import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { type User } from "@freeappstore/sdk";
import { type NavItem, Shell } from "@freeappstore/sdk/ui";
import { CallStage } from "./components/CallStage";
import { Icon } from "./components/icons";
import {
  type LobbyJoinPayload,
  type SignInProvider,
  LobbyScreen,
} from "./components/LobbyScreen";
import { fas } from "./lib/fas";
import {
  type CallRole,
  createRoomId,
  extractRoomId,
  loadLobbyDraft,
  parseRoomIdFromPath,
  saveLobbyDraft,
} from "./lib/invite";

// Keep the historical App export for tests and integrations that share the
// single SDK instance with the rest of the app.
export { fas };

const NAV: NavItem[] = [
  {
    label: "Meetings",
    href: "/",
    title: "Group Meetings",
    icon: <Icon name="video" size={20} />,
  },
];

const ABOUT = "Group browser video meetings for up to 3 people on FreeAppStore.";

interface JoinedCall {
  displayName: string;
  stream: MediaStream | null;
}

export default function App() {
  const [path, setPath] = useState<string>(() => window.location.pathname);
  const [joined, setJoined] = useState<JoinedCall | null>(null);
  const [user, setUser] = useState<User | null>(fas.auth.user);
  const activeCallStreamRef = useRef<MediaStream | null>(null);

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

  useEffect(() => {
    // Browser back/forward or any other path change can unmount the call
    // without going through navigate(). Stop the camera and mic whenever the
    // joined call goes away.
    return () => {
      joined?.stream?.getTracks().forEach((track) => track.stop());
      activeCallStreamRef.current?.getTracks().forEach((track) => track.stop());
      activeCallStreamRef.current = null;
    };
  }, [joined]);

  const stopJoinedStream = () => {
    joined?.stream?.getTracks().forEach((track) => track.stop());
    activeCallStreamRef.current?.getTracks().forEach((track) => track.stop());
    activeCallStreamRef.current = null;
    setJoined(null);
  };

  const handleCallStreamChange = useCallback((nextStream: MediaStream | null) => {
    activeCallStreamRef.current = nextStream;
  }, []);

  const navigate = (href: string) => {
    stopJoinedStream();
    window.history.pushState(null, "", href);
    setPath(window.location.pathname);
  };

  const roomId = parseRoomIdFromPath(path);
  const draft = roomId ? loadLobbyDraft(roomId) : null;
  const role: CallRole = draft?.role ?? "guest";
  const accountName = user?.login?.trim() || null;
  const initialDisplayName = draft?.displayName?.trim()
    ? draft.displayName
    : (accountName ?? "");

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
    });
  };

  const handleSignIn = (provider: SignInProvider, displayName: string) => {
    if (!roomId) return;
    // sessionStorage survives the OAuth redirect in this tab, so the invite,
    // role, and current name come back exactly as the person left them.
    saveLobbyDraft({ roomId, role, displayName });
    fas.auth.signIn(provider);
  };

  return (
    <Shell app={fas} appName="group-meetings" nav={NAV} onNavigate={navigate} about={ABOUT}>
      {roomId ? (
        joined ? (
          <CallStage
            roomId={roomId}
            role={role}
            displayName={joined.displayName}
            stream={joined.stream}
            onLocalStreamChange={handleCallStreamChange}
            onLeave={() => navigate("/")}
          />
        ) : (
          <LobbyScreen
            roomId={roomId}
            role={role}
            initialDisplayName={initialDisplayName}
            accountName={accountName}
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
            Group meetings · up to 3 people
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
            <div className="grid h-full grid-cols-3 gap-2">
              <div className="flex items-center justify-center rounded-lg bg-white/10">
                <span className="flex h-11 w-11 items-center justify-center rounded-full bg-white/15 text-sm font-semibold text-white">
                  AC
                </span>
              </div>
              <div className="flex items-center justify-center rounded-lg bg-white/10">
                <span className="flex h-11 w-11 items-center justify-center rounded-full bg-white/10 text-sm font-semibold text-white/90">
                  JM
                </span>
              </div>
              <div className="flex items-center justify-center rounded-lg bg-white/5">
                <span className="flex h-11 w-11 items-center justify-center rounded-full bg-white/10 text-sm font-semibold text-white/75">
                  SK
                </span>
              </div>
            </div>
          </div>
          <div className="mt-3 flex items-center justify-between text-[11px] text-neutral-400">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-mint" />
              Camera check before you join
            </span>
            <span>Up to 3 people</span>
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
