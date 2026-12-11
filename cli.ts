import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";

type Row = {
  id: number;
  project_id: string;
  sender_thread_id: string;
  sender_title: string | null;
  severity: string;
  body: string;
  created_at_ms: number;
  read_at_ms: number | null;
  archived_at_ms: number | null;
  reply_text: string | null;
  reply_accepted_at_ms: number | null;
  reply_by: string | null;
  recipient: string;
  wake_state: string | null;
};

export type CliDeps = {
  db: Database.Database;
  reply(messageId: number, text: string): Promise<{ messageId: number; senderThreadId: string; replyDelivery: string | null; replyAcceptedAtMs: number | null }>;
  wake(): void;
  retryFailed(): number;
  status(): Promise<{ enabled: boolean; fireUrlSet: boolean; tokenSet: boolean; problem: string | null; lastWake: unknown }>;
};

const USAGE = `Usage: bb operator-inbox <command>

Commands:
  list [--manager] [--unanswered] [--archived] [--limit N] [--json]
                          List Inbox messages across all projects, newest first
  show <messageId> [--json]
                          Show one message in full
  reply <messageId> <text…>
                          Answer as the Manager; delivered to the sender thread once
  wake                    Retry waking Claude Duet for unanswered Manager messages
  status [--json]         Show whether Claude Duet wake is set up (never prints the token)
`;

function shape(row: Row) {
  return {
    messageId: row.id,
    projectId: row.project_id,
    recipient: row.recipient,
    senderThreadId: row.sender_thread_id,
    senderTitle: row.sender_title,
    severity: row.severity,
    text: row.body,
    createdAt: new Date(row.created_at_ms).toISOString(),
    read: row.read_at_ms !== null,
    archived: row.archived_at_ms !== null,
    answered: row.reply_accepted_at_ms !== null,
    replyBy: row.reply_by,
    replyText: row.reply_text,
    wakeState: row.wake_state,
  };
}

function oneLine(text: string, max = 100): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function parseId(value: string | undefined): number | null {
  if (!value || !/^\d{1,12}$/.test(value)) return null;
  const id = Number(value);
  return id > 0 ? id : null;
}

const ok = (stdout: string) => ({ exitCode: 0, stdout: stdout.endsWith("\n") ? stdout : `${stdout}\n` });
const fail = (stderr: string, exitCode = 1) => ({ exitCode, stderr: stderr.endsWith("\n") ? stderr : `${stderr}\n` });

export async function runCli(argv: string[], deps: CliDeps) {
  const [command, ...rest] = argv;
  const flags = new Set(rest.filter((arg) => arg.startsWith("--")));
  const json = command === "reply" ? rest[rest.length - 1] === "--json" : flags.has("--json");
  if (!command || command === "help" || command === "--help" || command === "-h" || rest[0] === "--help" || rest[0] === "-h") return ok(USAGE);

  if (command === "list") {
    const known = new Set(["--manager", "--unanswered", "--archived", "--limit", "--json"]);
    const unknown = [...flags].find((flag) => !known.has(flag));
    if (unknown) return fail(`Unknown option ${unknown}\n\n${USAGE}`, 2);
    let limit = 50;
    const limitIndex = rest.indexOf("--limit");
    if (limitIndex >= 0) {
      const parsed = parseId(rest[limitIndex + 1]);
      if (!parsed || parsed > 500) return fail("--limit takes a number from 1 to 500", 2);
      limit = parsed;
    }
    const where = [
      flags.has("--manager") ? "recipient = 'manager'" : null,
      flags.has("--unanswered") ? "reply_accepted_at_ms IS NULL" : null,
      flags.has("--archived") ? null : "archived_at_ms IS NULL",
    ].filter(Boolean);
    const rows = deps.db.prepare(`SELECT * FROM messages ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY created_at_ms DESC, id DESC LIMIT ?`).all(limit) as Row[];
    if (json) return ok(JSON.stringify({ messages: rows.map(shape) }, null, 2));
    if (rows.length === 0) return ok("No messages.");
    return ok(rows.map((row) => `#${row.id}  ${row.recipient === "manager" ? "to Manager" : "to operator"}  ${row.severity}  ${row.reply_accepted_at_ms !== null ? `answered by ${row.reply_by ?? "operator"}` : "unanswered"}  thread ${row.sender_thread_id}${row.sender_title ? ` (${oneLine(row.sender_title, 40)})` : ""}\n    ${oneLine(row.body)}`).join("\n"));
  }

  if (command === "show") {
    const id = parseId(rest.find((arg) => !arg.startsWith("--")));
    if (!id) return fail("Usage: bb operator-inbox show <messageId> [--json]", 2);
    const row = deps.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as Row | undefined;
    if (!row) return fail(`Operator Inbox message #${id} not found`);
    const message = shape(row);
    if (json) return ok(JSON.stringify(message, null, 2));
    return ok([
      `Message #${message.messageId} to ${message.recipient} (${message.severity})`,
      `Project: ${message.projectId}`,
      `Sender thread: ${message.senderThreadId}${message.senderTitle ? ` (${message.senderTitle})` : ""}`,
      `Sent: ${message.createdAt}`,
      "",
      message.text,
      "",
      message.answered ? `Answered by ${message.replyBy ?? "operator"}:\n${message.replyText ?? ""}` : "Not answered yet.",
    ].join("\n"));
  }

  if (command === "reply") {
    const [rawId, ...words] = json ? rest.slice(0, -1) : rest;
    const id = parseId(rawId);
    const text = words.join(" ").trim();
    if (!id || !text) return fail("Usage: bb operator-inbox reply <messageId> <text…>", 2);
    if (text.length > 16_000) return fail("Reply text is limited to 16,000 characters", 2);
    const before = deps.db.prepare("SELECT reply_accepted_at_ms FROM messages WHERE id = ?").get(id) as { reply_accepted_at_ms: number | null } | undefined;
    if (!before) return fail(`Operator Inbox message #${id} not found`);
    if (before.reply_accepted_at_ms !== null) return fail(`Message #${id} already has a reply; each message accepts one. Use bb thread tell for a follow-up.`);
    const replied = await deps.reply(id, text);
    return ok(json
      ? JSON.stringify({ messageId: replied.messageId, senderThreadId: replied.senderThreadId, delivery: replied.replyDelivery }, null, 2)
      : `Reply to #${replied.messageId} accepted by bb (${replied.replyDelivery ?? "accepted"}) for thread ${replied.senderThreadId}.`);
  }

  if (command === "wake") {
    const count = deps.retryFailed();
    deps.wake();
    return ok(count ? `Retrying the Claude Duet wake for ${count} message${count === 1 ? "" : "s"}.` : "Asked for a Claude Duet wake for any unanswered Manager messages.");
  }

  if (command === "status") {
    const status = await deps.status();
    if (json) return ok(JSON.stringify(status, null, 2));
    return ok([
      `Claude Duet wake: ${status.problem ? `not ready (${status.problem})` : "ready"}`,
      `Enabled: ${status.enabled ? "yes" : "no"}  Fire URL: ${status.fireUrlSet ? "set" : "missing"}  Token: ${status.tokenSet ? "set" : "missing"}`,
      `Last wake: ${status.lastWake ? JSON.stringify(status.lastWake) : "none"}`,
    ].join("\n"));
  }

  return fail(`Unknown command ${command}\n\n${USAGE}`, 2);
}

export function registerCli(bb: BbPluginApi, deps: CliDeps) {
  bb.cli.register({
    name: "operator-inbox",
    summary: "Read Operator Inbox messages and answer Manager messages",
    rendersHelp: true,
    commands: [
      { name: "list", summary: "List messages across projects", usage: "bb operator-inbox list [--manager] [--unanswered] [--archived] [--limit N] [--json]" },
      { name: "show", summary: "Show one message", usage: "bb operator-inbox show <messageId> [--json]" },
      { name: "reply", summary: "Answer a message as the Manager", usage: "bb operator-inbox reply <messageId> <text…>" },
      { name: "wake", summary: "Retry waking Claude Duet", usage: "bb operator-inbox wake" },
      { name: "status", summary: "Show the Claude Duet wake setup", usage: "bb operator-inbox status [--json]" },
    ],
    run: (argv) => runCli(argv, deps),
  });
}
