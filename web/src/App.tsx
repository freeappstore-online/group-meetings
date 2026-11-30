import { type FormEvent, useEffect, useState } from "react";
import { initApp } from "@freeappstore/sdk";
import { type NavItem, PageHeader, Shell } from "@freeappstore/sdk/ui";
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
    icon: <Icon d="M15 10l4.55-2.28A1 1 0 0 1 21 8.62v6.76a1 1 0 0 1-1.45.9L15 14M5 18h8a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2z" />,
  },
];

const ABOUT = "One-to-one browser video meetings on FreeAppStore.";

export default function App() {
  const [path, setPath] = useState<string>(() => window.location.pathname);

  useEffect(() => {
    const sync = () => setPath(window.location.pathname);
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  const navigate = (href: string) => {
    window.history.pushState(null, "", href);
    setPath(window.location.pathname);
  };

  const roomId = parseRoomIdFromPath(path);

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

  return (
    <Shell app={fas} appName="group-meetings" nav={NAV} onNavigate={navigate} about={ABOUT}>
      <div className="mx-auto w-full max-w-4xl p-4 sm:p-8">
        {roomId ? (
          <LobbyPlaceholder roomId={roomId} onBack={() => navigate("/")} />
        ) : (
          <LandingScreen
            onCreateMeeting={handleCreateMeeting}
            onOpenInvite={handleOpenInvite}
          />
        )}
      </div>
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
    <main className="space-y-6">
      <PageHeader
        title="Video meetings"
        description="Start a quick one-to-one call or open an invite link. No sign-in needed to check your camera and mic."
      />

      <section className="rounded-lg border border-line bg-panel p-5 space-y-4">
        <h2 className="text-lg font-semibold text-ink">Start a new meeting</h2>
        <button
          type="button"
          onClick={onCreateMeeting}
          className="rounded-md bg-accent px-4 py-2.5 text-sm font-semibold text-white hover:bg-accent-hover focus:outline-none focus:ring-2 focus:ring-accent"
        >
          New meeting link
        </button>
      </section>

      <section className="rounded-lg border border-line bg-panel p-5">
        <form onSubmit={handleSubmit} className="space-y-3">
          <label htmlFor="invite-input" className="block text-sm font-medium text-ink">
            Join with an invite link or code
          </label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              id="invite-input"
              type="text"
              value={inviteInput}
              onChange={(e) => setInviteInput(e.currentTarget.value)}
              placeholder="https://.../room/..."
              className="flex-1 rounded-md border border-line-strong bg-paper px-3 py-2 text-sm text-ink"
            />
            <button
              type="submit"
              className="rounded-md border border-line-strong bg-paper px-4 py-2 text-sm font-medium text-ink hover:bg-paper-deep"
            >
              Open lobby
            </button>
          </div>
          {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
        </form>
      </section>
    </main>
  );
}

/** Temporary placeholder — we replace this with real LobbyScreen in Step 2. */
function LobbyPlaceholder({ roomId, onBack }: { roomId: string; onBack: () => void }) {
  const draft = loadLobbyDraft(roomId);
  const role: CallRole = draft?.role ?? "guest";

  return (
    <main className="space-y-4">
      <PageHeader
        title="Meeting lobby"
        description={`Room ${roomId.slice(0, 8)}… (${role})`}
      />
      <p className="text-sm text-muted">
        Step 1 routing works! In Step 2 we’ll add the camera preview, mic meter, and device pickers here.
      </p>
      <button
        type="button"
        onClick={onBack}
        className="rounded-md border border-line-strong px-3 py-2 text-sm text-ink"
      >
        Back
      </button>
    </main>
  );
}

function Icon({ d }: { d: string }) {
  return (
    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  );
}
