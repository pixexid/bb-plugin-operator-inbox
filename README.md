# Operator Inbox

**A place for agent questions that should not get lost in a thread.**

When several agents are working across projects, the next decision can be buried
in a long conversation. Operator Inbox brings those requests into one BB panel,
with the sender, project, supporting links, and a reply field together. Review
an artifact, answer the agent, and return to your work.

![BB navigation with the Inbox icon showing an unread count badge, and the Inbox panel open beside the thread list](assets/op-inbox.jpeg)

[Watch updated demo (MP4)](https://github.com/pixexid/bb-plugin-operator-inbox/releases/download/v0.1.9/op-inbox.mp4)

## Install

Requires BB **0.46.0 or newer** with Plugin SDK **0.6.37 or newer**. Uses the published SDK; no custom
BB build or bb-collab setup is required.

```sh
bb plugin install https://github.com/pixexid/bb-plugin-operator-inbox
```

Review and confirm the installation prompt. Open **Inbox** in BB's navigation.
Agents receive the `send_operator_inbox_message` tool in new sessions.

The Inbox navigation icon shows a badge with the count of unread, unarchived
messages across all projects. Clicking it opens Inbox. The count goes down as
you mark a message read, send a reply, or archive it, and the badge disappears
only when it reaches zero.
Each thread also has an **Inbox** side-panel action scoped to that thread's
project.

## Keep decisions moving

Use Inbox when an agent needs an approval, a choice between options, missing
information, or a review of something concrete. It is especially useful when
you are moving between projects or letting several agents work independently.
A useful message states the decision first, recommends a next step, and links
to the evidence needed to answer it.

Keep routine progress in the working thread. Agents should solve recoverable
problems themselves and finish the work they are already authorized to do
before asking you to decide. Fewer, better requests make the unread count useful.

- **Read:** expand a card to read it; click its header or chevron again to
  collapse it. Messages stay unread until you explicitly use **Mark read** or
  send a reply.
- **Inspect:** open linked images, reports, or web pages using BB's native
  file preview and browser preference. Inbox stays available beside the panel.
- **Reply:** send an answer directly to the original sender thread. Drafts
  survive panel and tab switches for the current BB session. Each message accepts
  one reply. Press **Enter** to send or **Shift+Enter** for a new line;
  continue a longer conversation through **Open sender thread**.
- **Organize:** filter by project and archive handled messages from the
  expanded card actions. Archived messages stay hidden until you choose
  **Show archived**.
- **Feedback:** archive and reply confirmations, plus archive, reply, and
  mark-read errors, appear as BB's native toasts without inserting feedback rows
  that shift the controls. Inbox load errors remain inline.

Cards stay newest-first by creation time. Reading, replying, and archiving do
not reorder the remaining messages. Reading or archiving is **not approval**
and sends no receipt to the agent; only your explicit reply sends text.

## Teach your agents when to use it

Add the following to your **BB-wide `AGENTS.md`** for all projects, or to a
**project's `AGENTS.md`** for a narrower policy. Installing the plugin exposes
the tool; these instructions tell agents how you want it used. The plugin does
not rewrite your instructions or enforce an approval workflow for you.

```markdown
## Operator Inbox

Use send_operator_inbox_message when you need human approval, a decision,
clarification, or review. Send from the thread that owns the request so the
reply returns to the right agent.

- Complete already-authorized work and resolve routine problems before asking.
- Send one concise needs-decision message: decision needed, recommended option,
  relevant evidence/artifact links, and what remains blocked.
- Use urgent only when delay risks time-sensitive harm. Use routine only for
  durable information the operator explicitly wants; keep ordinary progress
  and completion updates in the working thread.
- Do not duplicate the request in chat or send repeated reminders. After
  sending, say "WAITING: operator response in Inbox" and wait for the reply.
- Continue independent authorized work where possible. An unread/read state,
  an archive action, or silence is never approval.
- Include Markdown links to verified URLs and absolute artifact paths. Do not
  send credentials; use the configured secret-handling mechanism instead.
- If the tool is unavailable, report that blocker rather than claiming delivery.
```

### Example tool call

```json
{
  "severity": "needs-decision",
  "text": "Approve the homepage direction? I recommend option B for clearer navigation.\n\n- [Compare designs](https://example.com/design-review)\n\nThe implementation is ready; publishing is waiting for your approval."
}
```

Replace example links with real evidence. Use `[Screenshot](/absolute/path/image.png)`
or `[Report](/absolute/path/REPORT.md)` for local artifacts, rather than embedding
images. Local files open only when the sender's native host context can be
validated; unavailable or unsafe targets remain inert text.

BB supplies the project and sender-thread identity automatically. The tool
accepts only `severity` (`routine`, `needs-decision`, or `urgent`) and `text`.

Replies use BB's thread messaging API. A successful send means BB accepted the
reply as `sent`, `queued`, or `deferred`; it does not prove the agent has read
or acted on it. Inbox is a communication surface, not a task scheduler or an
automatic approval executor.

## Manager messages (Claude Duet)

Agents get a second tool, `send_manager_message`, for questions the Manager
should answer rather than you. The Manager is Claude in Claude Duet, acting as
the coordinator of your bb agents. A Manager message is stored in Inbox like any
other message, marked **To Manager**, so you can always see it and answer it
yourself. When Claude Duet wake is set up, the plugin also starts a Claude
scheduled task through its API trigger. That run reads the waiting messages
through bb's MCP server and answers with `bb operator-inbox reply`, which
delivers the reply to the sender thread as "Manager reply to Inbox message #N".

How fast each direction is:

- **bb to Claude:** the task starts within seconds of the message. Requests
  that arrive within two minutes of a fire are folded into one more fire when
  the two minutes are up (the endpoint allows 30 fires per hour per task).
  Network errors, 429 and 5xx are retried up to three times; a refused token or
  URL marks the messages **Claude wake failed** and leaves them for you.
- **Claude to bb:** each reply is one MCP call, delivered at once.

### Set up

1. In bb, enable the **MCP server** plugin and sign in to bb connect, then run
   `bb mcp status` and add the remote address as a custom connector in Claude.
2. Create the Claude scheduled task that acts as Manager, add an **API**
   trigger to it at claude.ai/code/routines and generate its token.
3. In Settings → Plugins → Operator Inbox, turn on **Wake Claude Duet for
   Manager messages**, paste the fire URL and the token.
4. Check with `bb operator-inbox status`.

### CLI

```sh
bb operator-inbox list [--manager] [--unanswered] [--archived] [--limit N] [--json]
bb operator-inbox show <messageId> [--json]
bb operator-inbox reply <messageId> <text…>   # once per message, as the Manager
bb operator-inbox wake                        # retry failed wakes
bb operator-inbox status [--json]             # never prints the token
```

The CLI has the same trust as any `bb` command on this machine: any agent or
MCP client that can run `bb` can read Inbox and answer a message. Each message
still accepts only one reply, from you or the Manager, whichever comes first.

## Security

- BB plugins are full-trust server code; install only sources you trust.
- Messages and mutations are scoped by the project id captured by BB.
- Agent-authored Markdown is treated as untrusted. Raw HTML is escaped, unsafe
  URL schemes are rejected, and Markdown images render as alt text instead of
  loading remote image beacons.
- The plugin makes no third-party network requests unless you turn on
  **Wake Claude Duet for Manager messages**. Then, and only for messages sent
  with `send_manager_message`, it POSTs to the Claude scheduled task fire URL
  you entered (only `https://api.anthropic.com/v1/claude_code/routines/trig_…/fire`
  is accepted), at most once every two minutes. It has no webhooks, inbound
  routes, background workers, schedules, or polling services.
- The scheduled task token is a secret setting: kept in a 0600 file by bb,
  never stored in the database, sent to the app, or printed by the CLI. It can
  only start that one Claude task.

## Data behavior

Messages live in the plugin-owned SQLite database at
`<bb-data-dir>/plugins/operator-inbox/data.db`. Read, archive, and accepted
reply state are durable across reloads and upgrades. Archiving retains a
message; the plugin has no automatic retention, export, or compatibility
migration from bb-collab state. Back up or remove `data.db` using the same data
handling policy as the rest of your BB installation.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
```

`npm run verify` runs typecheck, tests, and `bb plugin build` together.

Message bodies and replies use the existing ReactMarkdown parser with image alt text and escaped raw HTML. HTTP(S) links use BB's UrlLink and its browser preference. Validated local artifacts use button controls calling BB's native experimental_openFilePreview, with no browser href to leak through modified clicks, context menus, or dragging. These controls use normal button keyboard activation; they do not provide the native FileLink context menu.

Sender identity comes from the stored message and native thread/environment/storage APIs, never from the currently selected project or a thread id embedded in a path. Missing or unsafe local targets stay selectable inert text. Workspace and sender-storage paths use their native targets; other absolute paths, including another thread's report, use the verified sender host.

File preview uses an experimental public SDK API and may need updates as BB evolves. Tests exercise the real parser and native navigation intents; installed-client panels require live verification.

## License

MIT
