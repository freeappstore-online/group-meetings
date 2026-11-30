import { initApp } from "@freeappstore/sdk";

// One SDK instance for the whole app: Shell, auth, rooms, and data all share
// the same session and OAuth callback handling.
export const fas = initApp({ appId: "group-meetings" });
