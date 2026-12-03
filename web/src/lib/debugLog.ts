export type LogLevel = "info" | "warn" | "error";

export type LogScope =
  | "auth"
  | "signaling"
  | "mesh"
  | "webrtc"
  | "ice"
  | "media";

export interface ConnectionLogEntry {
  id: number;
  at: number;
  level: LogLevel;
  scope: LogScope;
  message: string;
  details?: string;
}

function formatTime(at: number): string {
  const date = new Date(at);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

export function summarizeSdp(sdp?: string): string {
  if (!sdp) return "no-sdp";
  const lines = sdp.split(/\r?\n/);
  const media = lines
    .filter((line) => line.startsWith("m="))
    .map((line) => line.slice(2).split(" ")[0]);
  return `${sdp.length}B m=[${media.join(",") || "none"}]`;
}

export function summarizeCandidate(candidate?: string | null): string {
  if (!candidate) return "end-of-candidates";
  const typMatch = candidate.match(/\btyp\s+(\S+)/);
  const protoMatch = candidate.match(/^candidate:\S+\s+\d+\s+(\S+)/);
  const type = typMatch?.[1] ?? "unknown";
  const proto = protoMatch?.[1]?.toLowerCase() ?? "?";
  return `${proto}/${type}`;
}

export class ConnectionLogger {
  private readonly entries: ConnectionLogEntry[] = [];
  private readonly listeners = new Set<() => void>();
  private nextId = 1;

  constructor(
    private readonly maxEntries = 250,
    private readonly consoleOutput = typeof console !== "undefined",
  ) {}

  log(
    level: LogLevel,
    scope: LogScope,
    message: string,
    details?: string,
  ): void {
    const entry: ConnectionLogEntry = {
      id: this.nextId++,
      at: Date.now(),
      level,
      scope,
      message,
      details,
    };
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }

    if (this.consoleOutput) {
      const prefix = `[group-meetings][${scope}] ${message}`;
      const args = details ? [prefix, details] : [prefix];
      if (level === "error") console.error(...args);
      else if (level === "warn") console.warn(...args);
      else console.info(...args);
    }

    for (const listener of this.listeners) listener();
  }

  info(scope: LogScope, message: string, details?: string): void {
    this.log("info", scope, message, details);
  }

  warn(scope: LogScope, message: string, details?: string): void {
    this.log("warn", scope, message, details);
  }

  error(scope: LogScope, message: string, details?: string): void {
    this.log("error", scope, message, details);
  }

  getEntries(): readonly ConnectionLogEntry[] {
    return this.entries;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  clear(): void {
    this.entries.length = 0;
    for (const listener of this.listeners) listener();
  }

  formatText(): string {
    return this.entries
      .map((entry) => {
        const base = `${formatTime(entry.at)} [${entry.level.toUpperCase()}][${entry.scope}] ${entry.message}`;
        return entry.details ? `${base} (${entry.details})` : base;
      })
      .join("\n");
  }
}
