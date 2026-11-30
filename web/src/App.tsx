import { type ReactNode, useEffect, useState } from "react";
import { ConnectedDraft } from "./components/ConnectedDraft";
import { initApp } from "@freeappstore/sdk";
import { type NavItem, PageHeader, Shell } from "@freeappstore/sdk/ui";

// "group-meetings" is replaced by the CLI scaffold or deployment flow with this app's id.
export const fas = initApp({ appId: "group-meetings" });

// The app's screens. Shell renders them as the topbar navigation: icon + word
// buttons with the current screen highlighted, collapsing to a menu on phones.
// The topbar is for navigation only; the app's name shows in the bottom bar.
// Add one entry per primary screen; `title` becomes the browser tab title.
// Settings and About are not screens: they live behind the topbar's settings
// button (Shell's built-in Profile/Settings page, `about` at its bottom).
const NAV: NavItem[] = [
  { label: "Home", href: "/", title: "group-meetings", icon: <Icon d="M3 10.5 12 3l9 7.5V21h-6v-6H9v6H3z" /> },
  { label: "List", href: "/list", title: "List — group-meetings", icon: <Icon d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" /> },
  { label: "Stats", href: "/stats", title: "Stats — group-meetings", icon: <Icon d="M4 20V10M10 20V4M16 20v-7M22 20H2" /> },
];

// The component for each NAV href. Unknown paths show Home.
const SCREENS: Record<string, () => ReactNode> = { "/": Home, "/list": List, "/stats": Stats };

export default function App() {
  const [path, setPath] = useState(() => window.location.pathname);

  // Keep the screen in step with the browser's back and forward buttons.
  useEffect(() => {
    const sync = () => setPath(window.location.pathname);
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  // Nav clicks switch screens without a page load. Shell scrolls to the top
  // and moves focus to the new screen's PageHeader.
  const navigate = (href: string) => {
    window.history.pushState(null, "", href);
    setPath(window.location.pathname);
  };

  const Screen = SCREENS[path] ?? Home;

  // The 16px bottom bar shows the app's name with "Save to home screen" in a
  // browser tab, and with the app's address once installed.
  return (
    <Shell app={fas} appName={"group-meetings"} nav={NAV} onNavigate={navigate} about={ABOUT}>
      <div className="mx-auto w-full max-w-3xl p-4 sm:p-8">
        <Screen />
      </div>
    </Shell>
  );
}

const ABOUT = "group-meetings is a free app on FreeAppStore.";

// A 20px stroke icon for a nav item. Decorative: the label names the screen.
function Icon({ d }: { d: string }) {
  return (
    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  );
}

function Home() {
  return <><PageHeader title={"Welcome to group-meetings"} description="Editable app-owned starter screen." /><ConnectedDraft app={fas} /></>;
}

function List() {
  return <PageHeader title="List" description="A sample screen. Replace it with one of your app's screens, or remove it from NAV." />;
}

function Stats() {
  return <PageHeader title="Stats" description="A sample screen. Replace it with one of your app's screens, or remove it from NAV." />;
}
