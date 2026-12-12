// Manager relay: wakes Claude Duet (a Claude scheduled task with an API trigger)
// when an agent sends a Manager message. The task's run reads the pending
// messages through bb's MCP server and answers with `bb operator-inbox reply`.

export const FIRE_URL_PATTERN = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9]{6,64}\/fire$/;
export const FIRE_TEXT_MAX_CHARS = 65_536;
/** The fire endpoint allows 30 fires per hour per task, so one fire per 2 minutes stays inside it. */
export const WAKE_COOLDOWN_MS = 120_000;
export const WAKE_TIMEOUT_MS = 20_000;
export const MAX_WAKE_ATTEMPTS = 3;
const MESSAGE_EXCERPT_CHARS = 4_000;

export type WakeConfig = { enabled: boolean; fireUrl: string | undefined; token: string | undefined };

export type PendingManagerMessage = {
  messageId: number;
  projectId: string;
  senderThreadId: string;
  senderTitle: string | null;
  severity: string;
  text: string;
  createdAtMs: number;
};

export type WakeOutcome =
  | { kind: "sent"; httpStatus: number; sessionUrl: string | null }
  /** Worth another try later: network error, timeout, 429 or 5xx. */
  | { kind: "retry"; httpStatus: number | null; error: string; retryAfterMs: number | null }
  /** Needs a settings fix: bad URL or token, paused task, missing access. */
  | { kind: "failed"; httpStatus: number | null; error: string };

export function configProblem(config: WakeConfig): string | null {
  if (!config.enabled) return "Claude Duet wake is off in Operator Inbox settings.";
  if (!config.fireUrl || !FIRE_URL_PATTERN.test(config.fireUrl.trim())) return "The Claude scheduled task fire URL is missing or not a https://api.anthropic.com/v1/claude_code/routines/trig_…/fire address.";
  if (!config.token || !config.token.trim()) return "The Claude scheduled task API token is missing.";
  return null;
}

function excerpt(text: string): string {
  return text.length <= MESSAGE_EXCERPT_CHARS ? text : `${text.slice(0, MESSAGE_EXCERPT_CHARS)}\n[…cut; read it whole with: bb operator-inbox show <id>]`;
}

/** Plain text for the fire request. The task's saved prompt says how to act on it. */
export function buildFireText(messages: PendingManagerMessage[]): string {
  const header = [
    `bb Operator Inbox: ${messages.length} Manager message${messages.length === 1 ? "" : "s"} waiting.`,
    "List every unanswered one with: bb operator-inbox list --manager --unanswered --json",
    "Read a sender thread with: bb thread show <senderThreadId>",
    "Answer with: bb operator-inbox reply <messageId> \"<text>\" (delivered to the sender thread)",
    "",
  ].join("\n");
  let body = "";
  let shown = 0;
  for (const message of messages) {
    const block = [
      `--- Message #${message.messageId} (${message.severity})`,
      `project: ${message.projectId}`,
      `sender thread: ${message.senderThreadId}${message.senderTitle ? ` (${message.senderTitle})` : ""}`,
      `sent: ${new Date(message.createdAtMs).toISOString()}`,
      "",
      excerpt(message.text),
      "",
    ].join("\n");
    if (header.length + body.length + block.length > FIRE_TEXT_MAX_CHARS - 200) {
      body += `--- ${messages.length - shown} more not shown; use the list command.\n`;
      break;
    }
    body += block;
    shown += 1;
  }
  return `${header}${body}`.slice(0, FIRE_TEXT_MAX_CHARS);
}

function retryAfterMs(response: Response): number | null {
  const value = response.headers.get("retry-after");
  if (!value) return null;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, 3_600_000) : null;
}

async function errorText(response: Response): Promise<string> {
  try {
    const body = await response.json() as { error?: { type?: unknown; message?: unknown } };
    const type = typeof body.error?.type === "string" ? body.error.type : "error";
    const message = typeof body.error?.message === "string" ? body.error.message.slice(0, 300) : "";
    return `${response.status} ${type}${message ? `: ${message}` : ""}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}

export async function fireClaudeTask(
  config: { fireUrl: string; token: string },
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<WakeOutcome> {
  let response: Response;
  try {
    response = await fetchImpl(config.fireUrl.trim(), {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.token.trim()}`,
        "anthropic-version": "2026-10-21",
        "anthropic-beta": "experimental-cc-routine-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
      redirect: "error",
    });
  } catch (error) {
    return { kind: "retry", httpStatus: null, error: error instanceof Error ? error.message.slice(0, 300) : "Network error", retryAfterMs: null };
  }
  if (response.ok) {
    let sessionUrl: string | null = null;
    try {
      const body = await response.json() as { claude_code_session_url?: unknown };
      if (typeof body.claude_code_session_url === "string" && body.claude_code_session_url.startsWith("https://claude.ai/")) sessionUrl = body.claude_code_session_url;
    } catch {
      // A started session matters more than its link.
    }
    return { kind: "sent", httpStatus: response.status, sessionUrl };
  }
  const error = await errorText(response);
  if (response.status === 429 || response.status >= 500) return { kind: "retry", httpStatus: response.status, error, retryAfterMs: retryAfterMs(response) };
  return { kind: "failed", httpStatus: response.status, error };
}

export type WakeScheduler = {
  /** Ask for a wake: fires now, or once the cooldown since the last fire ends. */
  request(): void;
  dispose(): void;
};

/**
 * Coalesces wake requests: at most one fire per cooldown, and a request made
 * during the cooldown becomes one trailing fire, so no message waits for the
 * next unrelated one. `run` decides what to send and reports when to retry.
 */
export function createWakeScheduler(options: {
  run: () => Promise<{ retryAfterMs: number | null } | void>;
  now?: () => number;
  cooldownMs?: number;
  onError?: (error: unknown) => void;
}): WakeScheduler {
  const now = options.now ?? Date.now;
  const cooldownMs = options.cooldownMs ?? WAKE_COOLDOWN_MS;
  let lastFireAt: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const schedule = (delayMs: number) => {
    if (disposed || timer) return;
    timer = setTimeout(() => { timer = null; void fire(); }, Math.max(0, delayMs));
  };
  const fire = async () => {
    if (disposed) return;
    lastFireAt = now();
    try {
      const result = await options.run();
      if (result && result.retryAfterMs !== null) schedule(Math.max(result.retryAfterMs, cooldownMs));
    } catch (error) {
      options.onError?.(error);
    }
  };
  return {
    request() {
      if (disposed || timer) return;
      const elapsed = lastFireAt === null ? Infinity : now() - lastFireAt;
      if (elapsed >= cooldownMs) void fire();
      else schedule(cooldownMs - elapsed);
    },
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
