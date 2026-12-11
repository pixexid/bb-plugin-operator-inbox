import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { registerCli } from "./cli.js";
import { z } from "zod";
import {
  INBOX_CHANGED_CHANNEL,
  fileContextSchema,
  operatorMessageSchema,
  operatorMessagesInputSchema,
  replyInputSchema,
  rpcContract,
} from "./contract.js";
import {
  FIRE_URL_PATTERN,
  MAX_WAKE_ATTEMPTS,
  buildFireText,
  configProblem,
  createWakeScheduler,
  fireClaudeTask,
  type PendingManagerMessage,
} from "./manager.js";

type Message = z.infer<typeof operatorMessageSchema>;
type MessageRow = {
  id: number;
  project_id: string;
  sender_thread_id: string;
  sender_title: string | null;
  severity: Message["severity"];
  body: string;
  created_at_ms: number;
  read_at_ms: number | null;
  archived_at_ms: number | null;
  reply_text: string | null;
  reply_accepted_at_ms: number | null;
  reply_delivery: Message["replyDelivery"];
  recipient: Message["recipient"];
  reply_by: Message["replyBy"];
  wake_state: Message["wakeState"];
};

type LastWake = { atMs: number; outcome: "sent" | "retry" | "failed"; httpStatus: number | null; detail: string | null; messageIds: number[] };

const messageBodyGuidance = "Text must be concise, decision-first Markdown. Separate multi-part requests with blank lines and bullets or numbered items.";
const managerToolInstructions = [
  "Use this when you need a decision, direction or review from the Manager (Claude, who coordinates bb's agents for the operator) to keep going.",
  "The Manager answers in this thread, usually within a few minutes; carry on with work that does not depend on the answer.",
  "Do not send routine progress. State the decision first, give your recommendation, and include the evidence needed to answer.",
  "The Manager passes anything that needs the operator's own approval (spending money, publishing, production deploys, merges) to the operator.",
  messageBodyGuidance,
].join(" ");
const messageToolInput = z.object({
  severity: z.enum(["routine", "needs-decision", "urgent"]),
  text: z.string().trim().min(1).max(16_000).describe(messageBodyGuidance),
}).strict();

function toMessage(row: MessageRow): Message {
  return {
    messageId: row.id,
    projectId: row.project_id,
    senderThreadId: row.sender_thread_id,
    senderTitle: row.sender_title,
    severity: row.severity,
    text: row.body,
    createdAtMs: row.created_at_ms,
    readAtMs: row.read_at_ms,
    archivedAtMs: row.archived_at_ms,
    replyText: row.reply_text,
    replyAcceptedAtMs: row.reply_accepted_at_ms,
    replyDelivery: row.reply_delivery,
    recipient: row.recipient,
    replyBy: row.reply_by,
    wakeState: row.wake_state,
  };
}

function getMessage(db: Database.Database, projectId: string, messageId: number): Message {
  const row = db.prepare("SELECT * FROM messages WHERE project_id = ? AND id = ?").get(projectId, messageId) as MessageRow | undefined;
  if (!row) throw new Error("Operator Inbox message not found in this project");
  return toMessage(row);
}

function getMessageById(db: Database.Database, messageId: number): Message {
  const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(messageId) as MessageRow | undefined;
  if (!row) throw new Error(`Operator Inbox message #${messageId} not found`);
  return toMessage(row);
}

const fireUrlSchema = z.string().refine((value) => value.trim() === "" || FIRE_URL_PATTERN.test(value.trim()), {
  message: "Paste the fire URL from the Claude scheduled task's API trigger: https://api.anthropic.com/v1/claude_code/routines/trig_…/fire",
});

export default function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      sender_thread_id TEXT NOT NULL,
      sender_title TEXT,
      severity TEXT NOT NULL CHECK (severity IN ('routine', 'needs-decision', 'urgent')),
      body TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      read_at_ms INTEGER,
      archived_at_ms INTEGER,
      reply_text TEXT,
      reply_accepted_at_ms INTEGER,
      reply_delivery TEXT CHECK (reply_delivery IN ('sent', 'queued', 'deferred'))
    );
    CREATE INDEX messages_project_created ON messages(project_id, created_at_ms DESC);
    CREATE INDEX messages_project_unread ON messages(project_id, read_at_ms, archived_at_ms);`,
    `ALTER TABLE messages ADD COLUMN recipient TEXT NOT NULL DEFAULT 'operator' CHECK (recipient IN ('operator', 'manager'));
    ALTER TABLE messages ADD COLUMN reply_by TEXT CHECK (reply_by IN ('operator', 'manager'));
    ALTER TABLE messages ADD COLUMN wake_state TEXT CHECK (wake_state IN ('pending', 'sent', 'failed', 'off'));
    ALTER TABLE messages ADD COLUMN wake_attempts INTEGER NOT NULL DEFAULT 0;
    UPDATE messages SET reply_by = 'operator' WHERE reply_accepted_at_ms IS NOT NULL;
    CREATE INDEX messages_manager_wake ON messages(recipient, wake_state);`,
  ]);

  const settings = bb.settings.define({
    managerWakeEnabled: {
      type: "boolean",
      label: "Wake Claude Duet for Manager messages",
      description: "When an agent sends a Manager message, start the Claude scheduled task below so Claude can answer it through bb's MCP server.",
      default: false,
    },
    managerFireUrl: {
      type: "string",
      label: "Claude scheduled task fire URL",
      description: "From the task's API trigger at claude.ai/code/routines.",
      experimental_schema: fireUrlSchema,
    },
    managerFireToken: {
      type: "string",
      label: "Claude scheduled task API token",
      description: "The token from Generate token. It can only start that one task.",
      secret: true,
    },
  });

  const publishChange = (projectId: string) => bb.realtime.publish(INBOX_CHANGED_CHANNEL, { projectId });
  const updateTimestamp = (column: "read_at_ms" | "archived_at_ms", projectId: string, messageId: number) => {
    db.prepare(`UPDATE messages SET ${column} = COALESCE(${column}, ?) WHERE project_id = ? AND id = ?`).run(Date.now(), projectId, messageId);
    const message = getMessage(db, projectId, messageId);
    publishChange(projectId);
    return message;
  };
  const replies = new Map<string, Promise<Message>>();

  const senderTitleOf = async (threadId: string) => {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      return typeof thread.title === "string" && thread.title.trim() ? thread.title : null;
    } catch {
      return null; // The durable thread id is enough for navigation when title lookup is unavailable.
    }
  };
  const insertMessage = (input: { projectId: string; threadId: string; senderTitle: string | null; severity: Message["severity"]; text: string; recipient: Message["recipient"]; wakeState: Message["wakeState"] }) => {
    const result = db.prepare(`INSERT INTO messages
      (project_id, sender_thread_id, sender_title, severity, body, created_at_ms, recipient, wake_state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(input.projectId, input.threadId, input.senderTitle, input.severity, input.text, Date.now(), input.recipient, input.wakeState);
    publishChange(input.projectId);
    return Number(result.lastInsertRowid);
  };

  const wakeConfig = async () => {
    const values = await settings.get();
    return { enabled: values.managerWakeEnabled, fireUrl: values.managerFireUrl, token: values.managerFireToken };
  };
  const pendingManagerMessages = () => (db.prepare(`SELECT * FROM messages
    WHERE recipient = 'manager' AND wake_state = 'pending' AND reply_accepted_at_ms IS NULL AND archived_at_ms IS NULL
    ORDER BY created_at_ms ASC, id ASC LIMIT 100`).all() as MessageRow[]).map(toMessage);
  const setWakeState = (ids: number[], state: NonNullable<Message["wakeState"]>, countAttempt: boolean) => {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => "?").join(", ");
    db.prepare(`UPDATE messages SET wake_state = ?, wake_attempts = wake_attempts + ? WHERE id IN (${placeholders})`).run(state, countAttempt ? 1 : 0, ...ids);
    for (const projectId of new Set((db.prepare(`SELECT DISTINCT project_id FROM messages WHERE id IN (${placeholders})`).all(...ids) as { project_id: string }[]).map((row) => row.project_id))) publishChange(projectId);
  };
  const recordWake = (wake: LastWake) => bb.storage.kv.set("last-wake", wake);

  const wakeScheduler = createWakeScheduler({
    onError: (error) => bb.log.warn(`Operator Inbox: Claude Duet wake failed: ${error instanceof Error ? error.message : String(error)}`),
    run: async () => {
      const messages = pendingManagerMessages();
      if (messages.length === 0) return;
      const ids = messages.map((message) => message.messageId);
      const config = await wakeConfig();
      const problem = configProblem(config);
      if (problem) {
        setWakeState(ids, "off", false);
        await recordWake({ atMs: Date.now(), outcome: "failed", httpStatus: null, detail: problem, messageIds: ids });
        return;
      }
      const pending: PendingManagerMessage[] = messages.map((message) => ({
        messageId: message.messageId, projectId: message.projectId, senderThreadId: message.senderThreadId,
        senderTitle: message.senderTitle, severity: message.severity, text: message.text, createdAtMs: message.createdAtMs,
      }));
      const outcome = await fireClaudeTask({ fireUrl: config.fireUrl!, token: config.token! }, buildFireText(pending));
      if (outcome.kind === "sent") {
        setWakeState(ids, "sent", true);
        await recordWake({ atMs: Date.now(), outcome: "sent", httpStatus: outcome.httpStatus, detail: outcome.sessionUrl, messageIds: ids });
        return;
      }
      setWakeState(ids, "pending", true);
      const exhausted = (db.prepare(`SELECT id FROM messages WHERE id IN (${ids.map(() => "?").join(", ")}) AND wake_attempts >= ?`).all(...ids, MAX_WAKE_ATTEMPTS) as { id: number }[]).map((row) => row.id);
      const failedIds = outcome.kind === "failed" ? ids : exhausted;
      setWakeState(failedIds, "failed", false);
      await recordWake({ atMs: Date.now(), outcome: outcome.kind, httpStatus: outcome.httpStatus, detail: outcome.error, messageIds: ids });
      bb.log.warn(`Operator Inbox: Claude Duet wake ${outcome.kind}: ${outcome.error}`);
      const stillPending = outcome.kind === "retry" && failedIds.length < ids.length;
      return stillPending ? { retryAfterMs: outcome.retryAfterMs ?? 0 } : undefined;
    },
  });
  bb.onDispose(() => wakeScheduler.dispose());
  // A reload or restart drops the cooldown timer; pick up anything still waiting.
  if (pendingManagerMessages().length > 0) wakeScheduler.request();

  bb.agents.registerTool({
    name: "send_operator_inbox_message",
    description: "Store a message for the human operator in this thread's project-scoped Operator Inbox.",
    instructions: `Use this only when the human operator should see a durable message. Choose routine, urgent, or needs-decision severity. ${messageBodyGuidance}`,
    presentation: { label: { pending: "Sending Operator Inbox message", completed: "Sent Operator Inbox message" } },
    parameters: messageToolInput,
    async execute({ severity, text }, { projectId, threadId }) {
      const senderTitle = await senderTitleOf(threadId);
      const messageId = insertMessage({ projectId, threadId, senderTitle, severity, text, recipient: "operator", wakeState: null });
      return `Stored Operator Inbox message #${messageId} for project ${projectId}.`;
    },
  });

  bb.agents.registerTool({
    name: "send_manager_message",
    description: "Ask the Manager (Claude, who coordinates bb's agents) for a decision or direction; the answer arrives in this thread.",
    instructions: managerToolInstructions,
    presentation: { label: { pending: "Asking the Manager", completed: "Asked the Manager" } },
    parameters: messageToolInput,
    async execute({ severity, text }, { projectId, threadId }) {
      const senderTitle = await senderTitleOf(threadId);
      const problem = configProblem(await wakeConfig());
      const messageId = insertMessage({ projectId, threadId, senderTitle, severity, text, recipient: "manager", wakeState: problem ? "off" : "pending" });
      if (problem) return `Stored Manager message #${messageId}. Claude Duet is not set up to wake (${problem}), so the operator will see it in Inbox and answer there.`;
      wakeScheduler.request();
      return `Stored Manager message #${messageId} and asked Claude Duet to answer. The reply will arrive in this thread; carry on with independent work meanwhile.`;
    },
  });

  const reply = (projectId: string, messageId: number, text: string, by: "operator" | "manager") => {
    const key = `${projectId}:${messageId}`;
    const existing = replies.get(key);
    if (existing) return existing;
    const operation = (async () => {
      const message = getMessage(db, projectId, messageId);
      if (message.replyAcceptedAtMs !== null) return message;
      const label = by === "manager" ? "Manager" : "Operator";
      const accepted = await bb.sdk.threads.send({
        threadId: message.senderThreadId,
        mode: "auto",
        input: [{ type: "text", text: `${label} reply to Inbox message #${message.messageId}:\n\n${text}`, mentions: [] }],
      });
      const acceptedAt = Date.now();
      db.prepare(`UPDATE messages SET reply_text = ?, reply_accepted_at_ms = ?, reply_delivery = ?, reply_by = ?,
        read_at_ms = COALESCE(read_at_ms, ?) WHERE project_id = ? AND id = ? AND reply_accepted_at_ms IS NULL`)
        .run(text, acceptedAt, accepted.delivery, by, acceptedAt, projectId, messageId);
      const updated = getMessage(db, projectId, messageId);
      publishChange(projectId);
      return updated;
    })().finally(() => replies.delete(key));
    replies.set(key, operation);
    return operation;
  };

  bb.rpc.register(rpcContract, {
    async messageFileContext({ projectId, messageId }) {
      const message = getMessage(db, projectId, messageId);
      try {
        const thread = await bb.sdk.threads.get({ threadId: message.senderThreadId, include: "environment" });
        const environment = "environment" in thread ? thread.environment : null;
        if (thread.id !== message.senderThreadId || thread.projectId !== projectId || thread.deletedAt !== null
          || !environment || environment.id !== thread.environmentId || environment.projectId !== projectId
          || environment.status !== "ready") return null;
        const storage = await bb.sdk.threads.storageLocation({ threadId: thread.id });
        if (storage.hostId !== environment.hostId) return null;
        const context = fileContextSchema.safeParse({
          hostId: environment.hostId, environmentId: environment.id, workspacePath: environment.path,
          threadId: thread.id, storageRootPath: storage.storageRootPath,
        });
        return context.success ? context.data : null;
      } catch {
        return null; // Missing native context must never fall back to this plugin's host/cwd.
      }
    },
    operatorMessages(input: z.infer<typeof operatorMessagesInputSchema>) {
      const placeholders = input.projectIds.map(() => "?").join(", ");
      const rows = db.prepare(`SELECT * FROM messages
        WHERE project_id IN (${placeholders}) ${input.includeArchived ? "" : "AND archived_at_ms IS NULL"}
        ORDER BY created_at_ms DESC, id DESC
        LIMIT 256`).all(...input.projectIds) as MessageRow[];
      return { messages: rows.map(toMessage) };
    },
    unreadOperatorMessageCount({ projectIds }) {
      const placeholders = projectIds.map(() => "?").join(", ");
      const row = db.prepare(`SELECT COUNT(*) AS count FROM messages
        WHERE project_id IN (${placeholders}) AND read_at_ms IS NULL AND archived_at_ms IS NULL`).get(...projectIds) as { count: number };
      return { count: row.count };
    },
    markOperatorMessageRead({ projectId, messageId }) {
      return updateTimestamp("read_at_ms", projectId, messageId);
    },
    archiveOperatorMessage({ projectId, messageId }) {
      return updateTimestamp("archived_at_ms", projectId, messageId);
    },
    replyToOperatorMessage(input: z.infer<typeof replyInputSchema>) {
      return reply(input.projectId, input.messageId, input.text, "operator");
    },
  });

  registerCli(bb, {
    db,
    reply: (messageId, text) => {
      const message = getMessageById(db, messageId);
      return reply(message.projectId, messageId, text, "manager");
    },
    wake: () => wakeScheduler.request(),
    retryFailed: () => {
      const ids = (db.prepare(`SELECT id FROM messages WHERE recipient = 'manager' AND wake_state IN ('failed', 'off')
        AND reply_accepted_at_ms IS NULL AND archived_at_ms IS NULL`).all() as { id: number }[]).map((row) => row.id);
      if (ids.length) db.prepare(`UPDATE messages SET wake_state = 'pending', wake_attempts = 0 WHERE id IN (${ids.map(() => "?").join(", ")})`).run(...ids);
      wakeScheduler.request();
      return ids.length;
    },
    status: async () => {
      const config = await wakeConfig();
      return {
        enabled: config.enabled,
        fireUrlSet: Boolean(config.fireUrl && FIRE_URL_PATTERN.test(config.fireUrl.trim())),
        tokenSet: Boolean(config.token && config.token.trim()),
        problem: configProblem(config),
        lastWake: (await bb.storage.kv.get<LastWake>("last-wake")) ?? null,
      };
    },
  });
}
