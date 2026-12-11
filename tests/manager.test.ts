import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIRE_TEXT_MAX_CHARS, buildFireText, createWakeScheduler, fireClaudeTask } from "../manager.js";
import plugin from "../server.js";

const FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_01ABCDEFGHJKLMNOPQRSTUVW/fire";
const TOKEN = "sk-ant-oat01-test-token";

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function host(settings: Record<string, string | boolean> = {}) {
  const get = vi.fn(async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, title: "Styles worker" }));
  const send = vi.fn(async () => ({ ok: true as const, delivery: "sent" as const }));
  const fixture = createFakePluginHost({ pluginId: "operator-inbox", settings, sdk: { threads: { get, send } } });
  plugin(fixture.bb);
  return { ...fixture, get, send };
}

const wired = { managerWakeEnabled: true, managerFireUrl: FIRE_URL, managerFireToken: TOKEN };

async function askManager(fixture: ReturnType<typeof host>, text = "Which palette should the release use?", threadId = "thread-styles") {
  return fixture.harness.behavior.callAgentTool("send_manager_message", { severity: "needs-decision", text }, { projectId: "project-a", threadId });
}

async function flush() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

describe("Manager messages", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("stores a Manager message and says so when Claude Duet wake is not set up", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const fixture = host();
    await expect(askManager(fixture)).resolves.toContain("Stored Manager message #1. Claude Duet is not set up to wake");
    expect(fetchMock).not.toHaveBeenCalled();
    const { messages } = await fixture.harness.behavior.callRpc("operatorMessages", { projectIds: ["project-a"] }) as { messages: Array<Record<string, unknown>> };
    expect(messages[0]).toEqual(expect.objectContaining({ recipient: "manager", wakeState: "off", replyBy: null, senderTitle: "Styles worker" }));
    await fixture.harness.lifecycle.dispose();
  });

  it("keeps operator messages as before and never wakes Claude Duet for them", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const fixture = host(wired);
    await fixture.harness.behavior.callAgentTool("send_operator_inbox_message", { severity: "routine", text: "FYI" }, { projectId: "project-a", threadId: "t" });
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    const { messages } = await fixture.harness.behavior.callRpc("operatorMessages", { projectIds: ["project-a"] }) as { messages: Array<Record<string, unknown>> };
    expect(messages[0]).toEqual(expect.objectContaining({ recipient: "operator", wakeState: null }));
    await fixture.harness.lifecycle.dispose();
  });

  it("fires the Claude scheduled task with the pending message and marks it sent", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { type: "routine_fire", claude_code_session_id: "session_1", claude_code_session_url: "https://claude.ai/code/session_1" }));
    vi.stubGlobal("fetch", fetchMock);
    const fixture = host(wired);
    await expect(askManager(fixture)).resolves.toContain("asked Claude Duet to answer");
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(FIRE_URL);
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual(expect.objectContaining({ authorization: `Bearer ${TOKEN}`, "anthropic-version": "2026-10-21", "content-type": "application/json" }));
    const body = JSON.parse(String(init.body)) as { text: string };
    expect(Object.keys(body)).toEqual(["text"]);
    expect(body.text).toContain("Message #1 (needs-decision)");
    expect(body.text).toContain("sender thread: thread-styles (Styles worker)");
    expect(body.text).toContain("Which palette should the release use?");
    expect(body.text).toContain("bb operator-inbox reply <messageId>");
    const { messages } = await fixture.harness.behavior.callRpc("operatorMessages", { projectIds: ["project-a"] }) as { messages: Array<Record<string, unknown>> };
    expect(messages[0]).toEqual(expect.objectContaining({ wakeState: "sent" }));
    const status = await fixture.harness.behavior.runCli(["status", "--json"]);
    expect(JSON.parse(status.stdout)).toEqual(expect.objectContaining({ enabled: true, fireUrlSet: true, tokenSet: true, problem: null, lastWake: expect.objectContaining({ outcome: "sent", detail: "https://claude.ai/code/session_1", messageIds: [1] }) }));
    expect(status.stdout).not.toContain(TOKEN);
    await fixture.harness.lifecycle.dispose();
  });

  it("marks messages failed without retrying when the token is refused", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(401, { type: "error", error: { type: "authentication_error", message: "bad token" } }));
    vi.stubGlobal("fetch", fetchMock);
    const fixture = host(wired);
    await askManager(fixture);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { messages } = await fixture.harness.behavior.callRpc("operatorMessages", { projectIds: ["project-a"] }) as { messages: Array<Record<string, unknown>> };
    expect(messages[0]).toEqual(expect.objectContaining({ wakeState: "failed" }));
    const status = JSON.parse((await fixture.harness.behavior.runCli(["status", "--json"])).stdout);
    expect(status.lastWake).toEqual(expect.objectContaining({ outcome: "failed", httpStatus: 401, detail: "401 authentication_error: bad token" }));
    await fixture.harness.lifecycle.dispose();
  });

  it("rejects a fire URL that is not the Claude scheduled task endpoint", async () => {
    const fixture = host();
    await expect(fixture.harness.behavior.setSettings({ managerFireUrl: "https://example.com/hook" })).rejects.toThrow();
    await fixture.harness.behavior.setSettings({ managerFireUrl: FIRE_URL });
    await fixture.harness.lifecycle.dispose();
  });

  it("answers a Manager message once from the CLI and labels it as the Manager's reply", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(200, {})));
    const fixture = host(wired);
    await askManager(fixture);
    await flush();
    const listed = await fixture.harness.behavior.runCli(["list", "--manager", "--unanswered", "--json"]);
    expect(JSON.parse(listed.stdout).messages).toEqual([expect.objectContaining({ messageId: 1, recipient: "manager", answered: false })]);

    const replied = await fixture.harness.behavior.runCli(["reply", "1", "Use", "the", "warm", "palette."]);
    expect(replied.exitCode).toBe(0);
    expect(fixture.send).toHaveBeenCalledWith({
      threadId: "thread-styles",
      mode: "auto",
      input: [{ type: "text", text: "Manager reply to Inbox message #1:\n\nUse the warm palette.", mentions: [] }],
    });
    const again = await fixture.harness.behavior.runCli(["reply", "1", "Second answer"]);
    expect(again.exitCode).toBe(1);
    expect(again.stderr).toContain("already has a reply");
    expect(fixture.send).toHaveBeenCalledTimes(1);

    const shown = await fixture.harness.behavior.runCli(["show", "1", "--json"]);
    expect(JSON.parse(shown.stdout)).toEqual(expect.objectContaining({ answered: true, replyBy: "manager", replyText: "Use the warm palette." }));
    expect(JSON.parse((await fixture.harness.behavior.runCli(["list", "--manager", "--unanswered", "--json"])).stdout).messages).toEqual([]);
    await fixture.harness.lifecycle.dispose();
  });

  it("refuses malformed CLI input", async () => {
    const fixture = host();
    expect((await fixture.harness.behavior.runCli(["reply", "abc", "hi"])).exitCode).toBe(2);
    expect((await fixture.harness.behavior.runCli(["reply", "1"])).exitCode).toBe(2);
    expect((await fixture.harness.behavior.runCli(["reply", "99", "hi"])).stderr).toContain("not found");
    expect((await fixture.harness.behavior.runCli(["list", "--bogus"])).exitCode).toBe(2);
    expect((await fixture.harness.behavior.runCli(["nope"])).exitCode).toBe(2);
    expect((await fixture.harness.behavior.runCli([])).stdout).toContain("Usage: bb operator-inbox");
    await fixture.harness.lifecycle.dispose();
  });
});

describe("wake scheduler", () => {
  afterEach(() => vi.useRealTimers());

  it("fires at once, then folds requests during the cooldown into one trailing fire", async () => {
    vi.useFakeTimers();
    let clock = 0;
    const run = vi.fn(async () => undefined);
    const scheduler = createWakeScheduler({ run, now: () => clock, cooldownMs: 120_000 });
    scheduler.request();
    expect(run).toHaveBeenCalledTimes(1);
    clock = 10_000;
    scheduler.request();
    scheduler.request();
    expect(run).toHaveBeenCalledTimes(1);
    clock = 120_000;
    await vi.advanceTimersByTimeAsync(110_000);
    expect(run).toHaveBeenCalledTimes(2);
    scheduler.dispose();
  });

  it("schedules a retry when the run asks for one, and stops after dispose", async () => {
    vi.useFakeTimers();
    let clock = 0;
    const run = vi.fn(async () => ({ retryAfterMs: 5_000 }));
    const scheduler = createWakeScheduler({ run, now: () => clock, cooldownMs: 60_000 });
    scheduler.request();
    await vi.advanceTimersByTimeAsync(0);
    clock = 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(2);
    scheduler.dispose();
    clock = 200_000;
    await vi.advanceTimersByTimeAsync(200_000);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe("fire request", () => {
  it("treats 429 and 5xx as retryable and reads Retry-After", async () => {
    const limited = await fireClaudeTask({ fireUrl: FIRE_URL, token: TOKEN }, "x", vi.fn(async () => jsonResponse(429, { type: "error", error: { type: "rate_limit_error", message: "slow down" } }, { "retry-after": "30" })) as unknown as typeof fetch);
    expect(limited).toEqual({ kind: "retry", httpStatus: 429, error: "429 rate_limit_error: slow down", retryAfterMs: 30_000 });
    const down = await fireClaudeTask({ fireUrl: FIRE_URL, token: TOKEN }, "x", vi.fn(async () => new Response("oops", { status: 503 })) as unknown as typeof fetch);
    expect(down).toEqual(expect.objectContaining({ kind: "retry", httpStatus: 503 }));
    const offline = await fireClaudeTask({ fireUrl: FIRE_URL, token: TOKEN }, "x", vi.fn(async () => { throw new Error("ENOTFOUND"); }) as unknown as typeof fetch);
    expect(offline).toEqual({ kind: "retry", httpStatus: null, error: "ENOTFOUND", retryAfterMs: null });
  });

  it("ignores a session link that is not on claude.ai", async () => {
    const sent = await fireClaudeTask({ fireUrl: FIRE_URL, token: TOKEN }, "x", vi.fn(async () => jsonResponse(200, { claude_code_session_url: "https://evil.example/x" })) as unknown as typeof fetch);
    expect(sent).toEqual({ kind: "sent", httpStatus: 200, sessionUrl: null });
  });

  it("keeps the fire text under the endpoint's limit", () => {
    const messages = Array.from({ length: 40 }, (_, index) => ({
      messageId: index + 1, projectId: "p", senderThreadId: `t${index}`, senderTitle: null,
      severity: "routine", text: "y".repeat(10_000), createdAtMs: 0,
    }));
    const text = buildFireText(messages);
    expect(text.length).toBeLessThanOrEqual(FIRE_TEXT_MAX_CHARS);
    expect(text).toContain("more not shown; use the list command.");
    expect(text).toContain("[…cut; read it whole with: bb operator-inbox show <id>]");
  });
});
