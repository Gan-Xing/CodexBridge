# Weixin Slash Commands

This document describes the current text-first slash command surface for the WeChat bridge.

## Locale

Slash-command replies now go through the shared i18n layer.

- Supported locales:
  - `zh-CN`
  - `en`
- Command-level precedence: `/lang` value overrides scope override and environment default for that scope/session.
- Default locale: `zh-CN`
- Override with:
  - `CODEXBRIDGE_LOCALE=zh-CN`
  - `CODEXBRIDGE_LOCALE=en`

Example:

```bash
CODEXBRIDGE_LOCALE=en npm run weixin:serve
```

## Design Rule

The WeChat bridge is not a strict shell CLI.
It borrows the most useful CLI help conventions while staying chat-friendly:

- `/helps` shows the full command catalog
- `/helps <command>` shows one command in detail
- every slash command supports `-h`, `--help`, `-help`, and `-helps`
- every command has a short form. Send `/h` to see the catalog and `/h <command>` for action shortcuts. For example, `/dl -r 15` means `/delivery resend 15`. The slash sent by itself retains its keepalive behavior.
- `/lang` and `/lang <zh|en>` to switch reply language for this scope (higher priority than env).
- thread browsing is index-first on WeChat, so `/open 2` is preferred over copying raw thread ids
- before the bot reaches roughly 10 consecutive replies, the user can proactively send a single `/` to break the WeChat-side frequency limit; it is swallowed by the bridge, not forwarded to Codex, and does not create a reply

<details>
<summary>All command shortcuts</summary>

<!-- command-shortcuts:start -->
| Command | Shortcut |
| --- | --- |
| `/new` | `/n` |
| `/threads` | `/th` |
| `/open` | `/o` |
| `/status` | `/st` |
| `/cloud` | `/cl` |
| `/stop` | `/sp` |
| `/steer` | `/su` |
| `/answer` | `/an` |
| `/voice` | `/vc` |
| `/retry` | `/rt` |
| `/delivery` | `/dl` |
| `/helps` | `/h` |
| `/usage` | `/us` |
| `/login` | `/lg` |
| `/uploads` | `/up` |
| `/search` | `/se` |
| `/next` | `/nx` |
| `/prev` | `/pv` |
| `/peek` | `/pk` |
| `/rename` | `/rn` |
| `/reconnect` | `/rc` |
| `/restart` | `/rs` |
| `/provider` | `/pd` |
| `/models` | `/ms` |
| `/model` | `/m` |
| `/personality` | `/psn` |
| `/instructions` | `/ins` |
| `/fast` | `/f` |
| `/plan` | `/pl` |
| `/experimental` | `/exp` |
| `/compact` | `/cp` |
| `/goal` | `/gl` |
| `/review` | `/rv` |
| `/skills` | `/sk` |
| `/plugins` | `/pg` |
| `/apps` | `/ap` |
| `/mcp` | `/mc` |
| `/use` | `/u` |
| `/automation` | `/auto` |
| `/agent` | `/ag` |
| `/weibo` | `/wb` |
| `/assistant` | `/as` |
| `/log` | `/lo` |
| `/todo` | `/td` |
| `/remind` | `/rmd` |
| `/note` | `/nt` |
| `/permissions` | `/perm` |
| `/allow` | `/al` |
| `/deny` | `/dn` |
| `/lang` | `/ln` |
<!-- command-shortcuts:end -->

Use `/nc` for `/new --cloud`. The availability of `/ag` and `/gl` follows the agent and goals feature settings.

</details>

## Fast Start

```text
/helps
/h
/ 
/st
/login
/lg
/login list
/review
/rv
/review base main
/review commit HEAD~1
/skills
/sk
/skills search 新闻
/skills show 1
/plugins
/pg
/pg search 日记
/pg show 1
/auto
/auto add 每30分钟检查一次系统状态，有变化发送给我
/auto confirm
/auto list
/auto rename 1 晚间部署巡检
/auto del 1
/as 今天修复了 /pg search 日记召回太宽的问题 #CodexBridge
/as 明天上午10点提醒我给王总回电话
/as ok
/as 给王总回电话这件事已经完成了
/as ok
/log 今天测试微信桥接，发现插件搜索需要更高相关度
/todo 检查服务器磁盘空间
/todo done 1
/remind 每周一早上9点提醒我看项目进度
/note Notion 适合结构化日志，Google Drive 适合导出归档
/stop
/sp
/provider
/pd
/threads
/th
/search bridge
/se bridge
/next
/nx
/prev
/pv
/open 2
/o 2
/peek 2
/pk 2
/rename 2 微信桥接排障
/rn 2 微信桥接排障
/model
/m
/model 1
/model gpt-5.4
/model default
/models
/ms
/experimental
/exp list
/experimental on memories
/lang zh
/
/personality
/psn pragmatic
/instructions
/instructions 以后回答更简短一点，并默认用中文回复微信文本消息。
/permissions
/perm
/allow
/al
/allow 1
/allow 2
/deny
/dn
/retry
/rt
```

## Command Catalog

### `/helps`, `/help`, and `/h`

Show all slash commands, or show help for one command.

Examples:

```text
/helps
/helps threads
/help open
/h
```

### Local keepalive pulse: `/`

Use a single `/` proactively before the bot reaches roughly 10 consecutive replies, so you can break the WeChat-side frequency limit before normal commands continue.

- it is treated as a local keepalive pulse by the bridge
- it is not forwarded to Codex
- it does not create a new reply, task, or record
- its purpose is to let the user proactively break the WeChat-side consecutive bot-message throttle
- only a bare single `/` counts as this pulse; commands like `/retry` keep their normal command meaning

Example:

```text
/
```

### `/status`, `/where`, and `/st`

Show the current scope binding, provider profile, Codex thread, access settings, and active-turn state.

During a local task, `/st` and `/st -d` also show what needs your attention. Use `/answer` to review pending questions and `/allow` to review approval requests. When Codex provides progress, you can see completed steps, the current step, how many files changed this turn, and a short update from a running MCP task. The bridge omits missing fields and clears the summary when the turn ends. It does not post a new message for every step or send the file diff in the status reply.

The plan counter uses Codex's `update_plan` tool. In the tested CLI versions, a host operator who wants the tool can set `tools.update_plan.enabled = true` at the top level of the service's Codex `config.toml` before any table header. If the file already has a `[tools.update_plan]` table, edit its `enabled` value instead. Use an idle restart after changing the file. The model decides when to report steps. The bridge leaves this setting unchanged.

Examples:

```text
/status
/where
/st
```

### `/usage` and `/us`

Use `/us` in a local DM. If you have a Cloud thread selected, return to the local thread with `/o -l`.

| Section | How to read it |
| --- | --- |
| Local account quota | The host DM authorized for local login can see the account and the reported 5-hour or weekly limits. Reset times appear only when supplied. Other DMs cannot see the host identity or quota through `/us` or `/st`. |
| Thread usage | Only the selected thread is queried. Credits and estimated USD describe the same estimate. Native USD is shown separately when reported. Do not add these amounts together. |
| Goal budget | Codex reports tokens used, the total limit and elapsed time when available. The remaining count stops at zero even if the last turn used more. |

If billing is unavailable, the bridge can show the latest cumulative token count reported for the thread on this connection. The local count expires on disconnect or account change. Missing prices and reset times stay unavailable. An account-wide total is never substituted for a thread estimate. If you switch accounts during a request, check the selection and send `/us` again.

### `/delivery`

Show pending text replies and interrupted requests for this WeChat conversation. Status and confirmation replies follow the chat's `/lang` setting. The bridge records incoming message IDs before advancing the poll cursor. After a restart it resumes unsent text chunks and skips chunks already acknowledged by WeChat.

| Command | When to use it |
| --- | --- |
| `/delivery` | Look up the reply number or interrupted-request reference in the current conversation. |
| `/delivery confirm <number>` | You received the chunk whose acknowledgement is missing. The bridge can continue with the remaining text. |
| `/delivery resend <number>` | You checked the chat and the chunk is missing. Ask the bridge to send it again. |
| `/delivery dismiss <reference>` | You checked what an interrupted request already did. Acknowledge the interruption, then send a fresh request if further work is needed. |

While a reply is generated, WeChat shows the typing indicator. Check the visible reply before requesting a resend. If a request was interrupted during execution, check its effects before sending it again.

### Local notifications

Use these commands on the bridge host. Restart the updated service and send a DM to the bot first. Run the CLI as the same OS user, with the same state directory and bot account as the service.

```bash
npm run weixin:outbox
npm run weixin:notify -- --scope <DM_ID> --title "Build" --text "Tests passed"
npm run weixin:notify -- --scope <DM_ID> --file ./report.txt
npm run weixin:outbox -- --account <BOT_ID> --state-dir /path/to/state --scope <DM_ID>
```

- Replace the placeholders with the values from your installation. `outbox` lists known DM identifiers and the last 100 notification records without message bodies. Treat the output as private. Use `--account` when switching bots. The CLI accepts `--state-dir` or `CODEXBRIDGE_STATE_DIR`.
- Only DMs seen with a context token after upgrading are eligible. Group messages cannot register a recipient. Omit `--scope` only when the sole known DM is the QR scanner or the sole allowlisted user. The running service rechecks its DM policy before sending.
- Use either `--text` or a regular UTF-8 `--file` (up to 16 KiB). The title and body together may contain up to 4000 Unicode code points. Slash commands inside notifications are sent as text. Prefer a private file for sensitive content because command arguments may appear in process listings.
- The CLI writes to the account's existing SQLite journal. It does not start another bot, take the service lock or open a network listener. A successful enqueue returns an ID and `pending`. The running service checks every two seconds, even during long polls. If it is stopped, queued work resumes on startup. Keep the state directory private.
- `delivered` means the chunks were acknowledged or manually confirmed. Missing context or an explicit -2 puts a notification in `waiting` until a fresh DM. Session expiry requires reauthorization. Other explicit rejections retry after a minute and stop at three attempts. Disallowed recipients and exhausted retries become `failed`. An uncertain receipt becomes `unknown`. Check the chat and use `/delivery confirm <id>` or `/delivery resend <id>` there. Sending a new notify command creates a separate request.

### `/cloud`

From a WeChat DM accepted by the bot, send `/lg -c` and complete device sign-in with the Codex account you want to use. The bridge can reuse its host Codex login in the original QR scanner’s DM when the operator has explicitly granted that WeChat ID shared access. Each other user, including a scanner without this grant, signs in independently. Send `/lg -c -s` to check the active account for your DM.

The bridge stores personal Codex credentials under its service user, in a separate directory for each bot and DM. If users can run local shell commands as that service user, they share its filesystem permissions. Use separate operating-system users or instances when giving local execution to mutually untrusted users.

Send `/th -c` to browse that account’s Codex Cloud threads, including ones started elsewhere. To continue a thread labelled **Cloud #2**, send `/o -c 2` and then your question. The bridge opens the same Cloud thread by its UUID. Numbers are scoped to the DM and Codex identity. Browsing pages leaves your current conversation selected. Regular ChatGPT chat history stays in ChatGPT.

| Full command | Shortcut | Effect |
| --- | --- | --- |
| `/login --cloud` | `/lg -c` | Start device sign-in for your own Codex account. |
| `/login --cloud status` | `/lg -c -s` | Check your Cloud login or pending device sign-in. |
| `/login --cloud cancel` | `/lg -c -x` | Cancel an unfinished device sign-in. |
| `/login --cloud logout` | `/lg -c -out` | Disconnect your DM’s personal Cloud login. Sign in with `/lg -c` to bind another account. |
| `/threads --cloud` | `/th -c` | Open or refresh the first page. An asterisk marks the selected thread. |
| `/threads --cloud next` | `/th -c -nx` | View the next Cloud page. |
| `/threads --cloud prev` | `/th -c -pv` | Return to the preceding Cloud page. |
| `/open --cloud 2` | `/o -c 2` | Select Cloud #2. Further text continues that thread. |
| `/new --cloud [task]` | `/nc [task]` | Prepare a Cloud session. The first text task creates the thread. Include the task to submit immediately. |
| `/status` | `/st` | See the destination of the next message along with local status. |
| `/status --cloud [number]` | `/st -c [number]` | Show the latest state this bridge recorded. Omit the number for the selected thread. |
| `/cloud result [number]` | `/cl -r [number]` | Read the last successful reply the bridge saved. |
| `/new --cloud --image [prompt]` | `/nc -i [prompt]` | Wait for a screenshot before creating a new Cloud thread. |
| `/cloud reply --image [prompt]` | `/cl -q -i [prompt]` | Wait for a screenshot for the selected Cloud conversation. |
| `/cloud confirm <code>` | `/cl -ok <code>` | Submit the reviewed images and prompt together. |
| `/cloud cancel` | `/cl -x` | Clear pending Cloud images and their prompt. |
| `/models --cloud` | `/ms -c` | List the account's Cloud models. |
| `/model --cloud` | `/m -c` | Check the selected Cloud thread's saved model and reasoning effort. |
| `/open --local` | `/o -l` | Return to the previous local conversation. A previously submitted Cloud task can continue. |

Local threads keep their own numbers and navigation. Use `/o 2` to open local thread 2, `/nx` and `/pv` to page through local threads, and `/n [directory]` to create a local thread. The Cloud forms `/cloud list`, `/cl -ls -nx`, `/cl -ls -pv`, `/cloud open <number>`, `/cloud reply <prompt>` and `/cloud local` remain available. Use `/cl -h` for all Cloud action shortcuts.

A prompt can contain command flags. To start a prompt with a flag, send `/nc -- --help 是什么意思？`.

#### Send screenshots to Cloud

1. Start with `/nc -i`, or choose an environment and a prompt with `/nc -e <environment-id> -i Explain this error`. To continue Cloud #2, first send `/o -c 2`, then `/cl -q -i Explain this error`.
2. Send up to four static PNG or JPEG images using WeChat's image picker. If you already have a Cloud target selected, you can send the pictures first and the prompt in a separate message. A later text message replaces the pending prompt. Additional images join the same batch.
3. Check the account label, project or environment for a new thread, or the Cloud number and UUID for an existing thread. Verify the count and prompt preview. Each edit changes the confirmation code. Send `/cl -ok <code>` using the latest code. Only the originating DM can confirm.
4. Review the pending submission with `/st -c`. Cancel with `/cl -x`. A changed login or destination, restart or five minutes of inactivity invalidates the draft. If an image fails to load or the draft expires, resend the images or cancel before sending text alone.

Cloud image submission needs a CLI with `--image` on the relevant command. The bridge checks the file contents even when WeChat saves an image as `.bin`. It uses the existing FFmpeg tool to decode one frame, remove source metadata and limit the long edge to 2048 pixels. The decoder accepts up to 20 million pixels. Animated images, files sent as documents, audio and video are unsupported. Crop a long page or split it into screenshots if necessary. Before and after conversion, the combined base64 data URLs and UTF-8 prompt must fit within 3.75 MiB minus 8 KiB reserved for request metadata.

Crop or obscure private information **before** sending a screenshot to WeChat. The bridge removes the downloaded image after taking its in-memory snapshot. On confirmation, it writes private CLI input files until the CLI announces the thread or exits. It cleans up leftover staging directories on the next service startup. WeChat messages, delivery receipts, saved replies and any content already submitted to Cloud have separate retention. Cancellation only discards pending uploads.

#### Choose a Cloud model and reasoning effort

| Goal | Example |
| --- | --- |
| List model IDs, reasoning levels and image support for the signed-in account | `/ms -c` |
| Read the selected Cloud thread's saved model and effort | `/m -c` |
| Create a thread with a model and optional effort | `/nc -m <model> -r high Review the failing checks` |
| Prepare a screenshot for a specific project and model | `/nc -e <environment-id> -m <model> -i Diagnose the screenshot` |
| Change the selected Cloud thread's effort with the next task | `/cl -q -r low Summarize the result` |

Replace placeholders and example effort levels with values from your own environment and `/ms -c`. Use `--model`, `--effort`, `--env` and `--image` for the long options. Put options before the first prompt word. A new task with an explicit effort requires a model so the bridge can validate that combination. Use `-i` to wait for a screenshot. Without it, a task supplied as text starts immediately.

Cloud saves these settings on the thread. Codex CLI 0.180.0 supports model selection at creation and effort updates on resume. To change models, start a new Cloud thread. The bridge checks the active login, CLI and model catalog before sending explicit settings. For an existing thread it reads the model by UUID. If verification fails, the task stays unsent. After a completed task with explicit settings, the bridge checks what Cloud saved. A mismatch or missing readback does not replay the task. Use `/m -c` to verify.

These commands use a personal Cloud login or the explicitly authorized scanner's host login. Shared-host fallback users can use `/lg -c` for their own catalog. The local `/m` and `/ms` commands continue to manage local models. Plain Cloud follow-ups inherit the remote thread settings. The bridge leaves unrelated projects and accounts unchanged.

#### Host setup and shared access

1. Use a Codex CLI with `--cloud` in `codex exec --help`. Each signed-in user needs Codex Cloud access. A new task also requires access to its GitHub repository or saved Cloud environment. [Official CLI Cloud support](https://github.com/openai/codex/pull/65586)
2. Set the bot’s normal WeChat DM policy for the users who should reach it. Personal Cloud login is available to each of those DM users. For optional sharing of the host Codex login, set `CODEXBRIDGE_CLOUD_ALLOWED_USERS` to comma-separated, exact WeChat sender IDs. When unset, it defaults to the individual IDs in `WEIXIN_ALLOWED_USERS`. A wildcard does not grant host access. An empty value disables this allowlist fallback. A DM using the fallback sees the bridge’s saved sessions for that DM and host identity. Personal login enables that user’s account directory.
3. Optionally set `CODEXBRIDGE_CLOUD_ENV_ID` to a saved Cloud environment. Without it, the CLI uses the GitHub origin of the bridge’s default working directory. A user can choose an accessible environment for a new thread with `/nc -e <id> <task>`. Restart the service after changing its environment. [Service environment example](../../config/examples/weixin.service.env.example)

If the directory is temporarily unavailable, the bridge can show its saved entries. Refresh with `/th -c`. If a task times out or the service restarts during execution, check `/st -c` and the task in Codex Cloud before submitting it again. After checking a failed or interrupted turn, use `/o -c <number>` to resume the saved UUID. If Cloud requests approval or input, handle it there. While Cloud is selected, `/sp` and `/rt` describe the Cloud state. Use `/sp -l` or `/rt -l` for a local execution.

### `/login` and `/lg`

When the scanner’s WeChat ID is explicitly authorized for the host account, `/lg` in that DM manages the host Codex account pool. Use `/login list` to view the saved accounts, `/login <index>` to switch, and `/login cancel` to cancel an unfinished host login.

In other DMs, `/lg` opens personal Cloud sign-in. Any DM user, including the QR scanner, can use the explicit `/lg -c` commands above. Personal logout affects the binding for that WeChat user. The Codex login on the host stays available to its operator.

### `/voice`, `/vc` and `/语音`

WeChat voice notes with a transcript send the text once, without downloading a recording. Speech that resembles a slash command or numeric answer is treated as conversation. Type commands and answers explicitly. Cloud accepts transcripts only.

If WeChat did not provide text, use a local Codex model that accepts both text and audio. If your current provider is an OpenAI-compatible adapter, switch to native Codex with `/pd openai-default` first. Open a local session with `/n` and send one voice note of up to 60 seconds in the same DM.

The bridge verifies the thread and the model's input capabilities before offering a code. Check the thread and model, then send `/vc -ok <code>` within two minutes. Cancel with `/vc -x` or simply send text.

A new note, a change of target, a bridge restart or a Codex disconnect invalidates the old confirmation. A thread created with `/n` but never used may not survive a restart. If the bridge cannot verify it, it will not offer a code or fetch the recording. Check `/st` and, for an empty thread, use `/n` again before resending the note.

Confirmation downloads and decodes the SILK recording in memory. The model service receives WAV audio and may retain it in thread history. The bridge does not save an audio file or include the recording in `/retry`. If processing fails, check the thread and send text as needed.

### `/steer`, `/su` and `/补充`

Add a text instruction to the running local Codex turn from the same WeChat DM.

```text
/补充 只改微信端，保留原来的命令
/steer Keep the public API unchanged
/steer -- /stop is a literal example
```

The bridge checks the current account, chat, session, thread and turn. Acknowledgement means Codex accepted the additional input. It cannot undo an action already taken. Check `/st` before deciding what to do if receipt is uncertain. The bridge never automatically repeats the update or starts a new turn for it.

To start a separate turn, wait for the current one to finish and send an ordinary message. Text sent while busy still gets a busy reply. Attachments cannot be added mid-turn. With Cloud selected, use the Codex client or switch back to local chat with `/o -l` first.

### `/answer`, `/an` and `/回答`

In a local WeChat DM, use `/plan on` before a planning request. If Codex needs a decision, the bridge shows the question and numbered options. Optional questions are available through `/answer` without a push notification.

```text
/回答
/回答 2
/an Keep the existing API
/answer -- 2026
/回答 q1234abcd 1
/answer q9876abcd Leave the docs alone
```

Use the displayed question IDs in place of the examples. When several questions are pending, include the ID with each reply. The bridge collects all answers for a single Codex request and submits them together. Use `--` before a number to send the number itself.

You can send a number alone for one required multiple-choice question in the same DM when no approval is pending. An answer never grants permission. Use `/allow` and `/deny` separately. For free text, always use an answer command so ordinary messages keep their usual behavior.

Questions expire when resolved, stopped, disconnected or finished. Check `/answer` or `/st` if a prompt was missed. An unconfirmed answer is never replayed automatically. Use a trusted Codex client for sensitive input. With Cloud selected, respond there or return to local chat with `/o -l`.

### `/stop` and `/sp`

Request an interrupt for the active Codex turn.
`/stop` is the canonical command shown to WeChat users.

Examples:

```text
/stop
/sp
```

### `/review` and `/rv`

Run a native Codex code review for the current workspace changes.

- `/review` reviews uncommitted changes
- `/review base <branch>` reviews the diff against a base branch
- `/review commit <sha>` reviews the changes introduced by a commit
- `/review custom <instructions>` runs a prompt-driven focused review
- `/review <natural language>` lets Codex route the request to uncommitted, base, commit, or custom review
- the final review text tries to follow the current `/lang` setting
- the bridge returns the native text review result directly to WeChat
- it does not switch the current thread binding

Examples:

```text
/review
/rv
/review base main
/review commit HEAD~1
/review custom 只审查测试目录里的改动
/review 重点看 Agent 状态流转相关改动的回归风险
```

### `/as`, `/log`, `/todo`, `/remind`, and `/note`

Save personal assistant records from WeChat.

- `/as <text>` is the unified natural-language entry for this whole assistant-record group. Codex first decides whether the text should create a new record or manage an existing one. New records are routed to `log`, `todo`, `reminder`, or `note`; existing-record requests are routed to the matching record type and action such as update, complete, cancel, or archive.
- `/log <text>` forces a log record.
- `/todo <text>` forces a todo record. Use `/todo done 1` to complete it.
- `/remind <text>` forces a reminder. Phrases such as `明天上午10点` and `每周一早上9点` are parsed locally.
- `/note <text>` forces a note record.
- Logs and notes are saved directly. `/as` todo/reminder drafts ask for confirmation with `/as ok`.
- `/as edit <change instruction>` refines the pending draft by merging the new instruction back into the original matched record.
- `/as <natural update>` can also update existing records. The bridge asks Codex to route the message as create, update, complete, cancel, or archive. It only targets an existing record when the message clearly refers to the same concrete item; otherwise it creates a new record. Existing-record changes ask Codex to merge the original record with the new instruction and require `/as ok` before writing.
- `/as search <keyword>` searches records in the current WeChat chat.
- `/as show 1` shows full content and attachment paths.
- `/as del 1` archives a record.

Examples:

```text
/as 今天修复了 /pg search 日记召回太宽的问题 #CodexBridge
/as 明天上午10点提醒我给王总回电话
/as ok
/as edit 把王总改成李总，时间改成明天上午11点
/as cancel
/as 给王总回电话这件事已经完成了
/as ok
/as 修马桶发票已经拿回来了
/as edit 备注：还差医药发票不确定
/as ok
/log 今天测试微信桥接，发现插件搜索需要更高相关度
/todo 下周五前整理 CodexBridge 视频脚本 p1
/todo done 1
/remind 每周一早上9点提醒我看项目进度
/note Notion 适合结构化日志，Google Drive 适合导出归档
```

Attachment workflow:

```text
/up
发送一个或多个文件、图片、语音、视频
/as 把这些资料记录为合同附件 #合同
```

When `/up` is active, finishing with `/as`, `/log`, `/todo`, `/remind`, or `/note` archives the staged files into the assistant attachment directory instead of sending the batch to Codex as a normal thread prompt.

Data layout:

```text
~/.codexbridge/runtime/assistant_records.json
~/.codexbridge/assistant/attachments/YYYY/MM/DD/<recordId>/
```

Boundary with `/auto`:

- `/remind` only notifies you at a time.
- `/todo` tracks work you will do.
- `/auto` runs scheduled system work and sends the result back to WeChat.

### `/plan` and `/pl`

Inspect or toggle the current bridge session plan mode.

- `/plan` shows the current mode
- `/plan on` enables native `plan` mode for later turns in the current session
- `/plan off` restores native `default` mode
- `/answer` shows questions during the active turn. The separate `update_plan` checklist tool can report steps in default mode.

Examples:

```text
/plan
/pl
/plan on
/plan off
```

Notes:

- this is a session-level collaboration mode toggle, not an approval flow
- when enabled, later normal messages start in native `plan` mode
- when disabled, later normal messages return to native `default` mode

### `/experimental`, `/experiment`, `/experiments`, and `/exp`

Inspect or change the official global Codex feature flags.

- `/experimental` shows the current global experimental feature state
- `/experimental list` lists visible feature flags from `codex features list`
- `/experimental show <index|featureName>` shows one feature in detail
- `/experimental on <index|featureName>` globally enables one feature
- `/experimental off <index|featureName>` globally disables one feature
- when `goals` is enabled, `/goal` becomes available as an additional slash command

Examples:

```text
/experimental
/exp list
/experimental show memories
/experimental on memories
/experimental off prevent_idle_sleep
```

Notes:

- this command follows the official Codex CLI semantics: it changes the global Codex feature config, not just the current session
- new sessions inherit the new setting automatically
- CodexBridge resets local Codex clients after a change, so the next reply uses the new configuration
- removed and deprecated features are hidden by default

### `/goal`

Check `/experimental list` for `goals`. Select a local persistent thread first with `/n` or `/open`. If the chat is routed to Cloud, return with `/o -l`.

| Send in the DM | Effect |
| --- | --- |
| `/goal` | Read the current objective, native status and reported token budget. |
| `/goal Review failing tests` | Save the objective paused. Use `/goal -- start here` for text beginning with a command word. |
| `/goal start -b 5000` | Let Codex work on the saved goal with a total budget of 5,000 tokens. |
| `/gl -go -b 5000 Review failing tests` | Set the objective and start in one message. |
| `/goal pause` | Stop further work and keep the objective. A running turn may finish. |
| `/goal budget 8000` | Change the total token budget. Use `off` to remove the limit. This does not request a restart. |
| `/goal resume` | Explicitly continue the saved goal. Use `/goal resume -b 8000` to set a new total at the same time. |
| `/goal stop` or `/goal clear` | Remove the goal. Completed actions cannot be undone. |

A budget applies to the whole goal. One turn can exceed the remaining tokens before the native service stops. Check the actual count with `/goal`. Omitting the budget can leave a goal unlimited. `budgetLimited` refers to the goal, while `usageLimited` refers to an upstream usage limit. For a blocked goal with a pending approval, inspect the request with `/allow`.

An active goal can be idle. After a restart the saved goal may have no loaded thread. Reading its status never starts a turn. Check `/perm` before resuming. When an update is unconfirmed, read `/goal` before trying again.

The bridge checks goals started from WeChat every ten seconds. A completion, pause from outside the chat, block, usage limit or unloaded thread produces a short update for the originating DM. It omits the objective. A result already reported in the start reply is not queued again. The delivery journal retains pending notices across restarts. Use `/delivery` to inspect uncertain deliveries.
### `/skills` and `/sk`

Use `/skills` as the management and inspection surface for skills visible to Codex under the active session cwd. The normal way to use a skill is still to tell Codex in natural language which skill to use for which task.

- `/skills` shows the current visible skills
- `/skills search <keyword>` performs a broad relevance match over the visible skills
- `/skills show <index|name>` explains a skill's purpose, path, scope, default prompt, and dependencies
- `/skills on <index|name>` enables the selected skill
- `/skills off <index|name>` disables the selected skill
- `/skills reload` forces a fresh re-scan for the current cwd
- for actual work, directly say things like `use assistant-checkin skill to review my records` in natural language; `/skills` itself is mainly for browsing and management

Examples:

```text
/skills
/sk
/skills search 新闻
/skills show 1
/skills on 2
/skills off 2
/skills reload
```

### `/plugins` and `/pg`

Browse and manage native Codex plugin packages. Search uses a local hybrid matcher: exact/fuzzy text matching over plugin metadata plus bilingual synonym expansion for common needs such as todo, diary, mail, calendar, repository, MCP, and skills. It only shows high-relevance matches, so broad words like logs or notes do not flood unrelated plugin results.

- `/plugins` or `/pg` shows featured plugins
- `/pg search <keyword>` searches plugin names, descriptions, capabilities, bundled Apps, MCP servers, and Skills
- `/pg search <keyword> <page>` opens another search result page
- `/pg list` groups plugins by capability type
- `/pg show <index|name>` explains what the selected plugin provides
- `/pg add <index|name>` installs a plugin package
- `/pg del <index|name>` uninstalls a plugin package
- `/pg alias <index|name> <alias>` sets a short alias for later `/use` or `@alias` calls

Examples:

```text
/plugins
/pg
/pg search 日记
/pg search todo
/pg search gogle drve
/pg search 邮箱 2
/pg list
/pg list 1
/pg show 1
/pg add 1
/pg alias 1 gd
```

### `/automation` and `/auto`

Create and manage scheduled background jobs. Results are always delivered back to the same WeChat chat.

- `/auto <text>` is a natural-language routing entry for this automation group:
  - Codex decides whether the request is creating, editing, deleting, or otherwise managing an automation job
  - matching changes still go through a confirmation draft first
- `/auto add <text>` forces create-draft mode from natural language
- `/auto edit <text>` refines the current pending draft from natural language
- Codex can turn natural language into one or more schedule drafts
- `/auto confirm` persists the job or jobs
- default mode is `standalone`
- `thread` mode reuses the current bound session and requires an existing scope session
- `daily` and `cron` schedules are interpreted in `UTC`

Examples:

```text
/auto
/auto add 每30分钟检查一次系统状态，有变化发送给我
/auto add 每天早上7点调用 news skill 给我发送到微信
/auto add 工作日晚上6点检查部署状态，异常时通知我
/auto add 每天早上8点、中午13点、下午17点半，把待办事项整理后发到微信
/auto confirm
/auto edit 只把时间改成每小时，任务内容不变
/auto cancel
/auto list
/auto show 1
/auto pause 1
/auto resume 1
/auto rename 1 晚间部署巡检
/auto delete 1
/auto del 1
```

### `/new` and `/n`

Create a new bridge session on the current provider profile.
You can optionally pass a working directory.

Examples:

```text
/new
/new /home/ubuntu/dev/CodexBridge
/n
```

### `/provider` and `/pd`

List provider profiles or switch the current scope to another provider profile.

Examples:

```text
/provider
/pd
/provider openai-default
/pd openai-default
/provider DeepSeek
/pd deepseek
/provider minimax
/pd minimax
```

Notes:

- `openai-default` remains the user-facing Codex provider choice.
- When bridge-local Codex Native API is enabled, eligible internal helper tasks
  under `/pd openai-default` may run through the localhost native API
  automatically to avoid polluting the main thread.
- This does **not** introduce a separate user-facing `/provider` choice for the
  localhost native API.

DeepSeek, MiniMax, Qwen, OpenRouter, Kimi, Gemini, iFlow, and custom compatible APIs all use the same generic `openai-compatible` provider path. Adding one should normally be env configuration plus a capability preset, not a new provider plugin.

The OpenAI-compatible adapter follows the CLIProxyAPI-style split:

- provider selection is env/profile configuration
- model differences live in a capability catalog
- thinking/reasoning quirks are translated by model capability, not by a dedicated provider class
- payload quirks use CLIProxyAPI-style rules, including raw JSON values, root paths, protocol/model matching, overrides, defaults, and filters
- stream errors and Gemini-family `usageMetadata` are normalized back into Responses-shaped failures and usage
- `*_MODEL_CATALOG_PATH` can import either a normal array catalog or a CLIProxyAPI `models.json` object and merge token/thinking metadata into runtime capabilities
- transient retry is explicit env configuration, for example `MINIMAX_REQUEST_RETRY=2`, `MINIMAX_RETRY_STATUSES=429,503`, or `CODEX_COMPAT_REQUEST_RETRY=2`
- unavoidable local translator repairs, such as Kimi model alias rewrite and iFlow boolean thinking flags, stay inside the generic adapter layer

### `/models` and `/ms`

List available models for the current provider profile.

- shows the current effective model before the list
- marks the current effective model directly in the list
- keeps provider-default markers where the provider exposes them

Examples:

```text
/models
/ms
```

### `/model` and `/m`

View the current effective model configuration or switch it for the current scope.

- `/model` shows the current provider, effective model, model source, effective reasoning effort, effort source, and supported effort range
- `/model <effort>` updates only the reasoning effort for the current effective model
- `/model <index>` updates the model by the numbered list shown by `/models`
- `/model <modelId>` updates the model for future turns
- `/model <index|modelId> <effort>` updates both together
- `/model default` resets model and reasoning effort back to provider defaults for the session
- changes are session-scoped and take effect on the next turn

Examples:

```text
/model
/m
/model default
/model high
/model 1
/model 1 xhigh
/model gpt-5.4 xhigh
/model gpt-5.4
```

### `/personality [friendly|pragmatic|none]` and `/psn [friendly|pragmatic|none]`

Show or update the personality used for future turns in the current scope.

Examples:

```text
/personality
/psn
/personality pragmatic
/psn none
```

### `/instructions` and `/ins`

View or edit the global Codex custom instructions file backed by `AGENTS.md`.

- `/instructions` shows the current file path, content status, and any pending draft
- `/instructions <natural language>` asks Codex to draft an `AGENTS.md` change from natural language
- `/instructions set <text>` stages a full replacement draft inline
- `/instructions edit` arms the next non-command message as the full replacement draft content
- `/instructions edit <change request>` asks Codex to revise the current pending draft
- `/instructions clear` stages a clear draft instead of removing content immediately
- `/instructions ok` confirms the pending draft, writes `AGENTS.md`, and refreshes Codex sessions
- `/instructions cancel` discards the pending draft or exits pending edit-capture mode

Examples:

```text
/instructions
/ins
/instructions 以后回答更简短一点，并默认用中文回复微信文本消息。
/instructions set Always explain the tradeoffs before editing.
/instructions edit
/instructions edit 把附件规则删掉，但保留工程规范。
/instructions clear
/instructions ok
/instructions cancel
```

### `/fast`

Enable or disable Fast mode for future turns in the current scope.
`/fast` turns on `serviceTier=fast`. `/fast off` forces `serviceTier=flex`.

Examples:

```text
/fast
/fast off
```

### `/threads` and `/th`

Show the first page of threads for the current provider profile.
Each page is rendered as WeChat-friendly text with:

- page number
- current binding marker
- title or alias
- one-line preview
- relative update time
- suggested follow-up commands

`/threads del|restore|pin|unpin` supports two modes:

- explicit indexes or thread ids for deterministic local execution
- natural language for AI-selected batch targets, which always returns a pending draft first and then requires `/threads confirm`

`/threads <natural language>` can also route to the rest of the thread command group, including:

- open a thread
- preview a thread
- rename a thread
- switch between default / all / pinned views
- search or batch-manage related threads

Examples:

```text
/threads
/threads 打开昨天那个发票线程
/threads 先看一下 DailyWork 周报那个线程
/threads 把那个线程改名为微信桥接排障
/threads del 2 3
/threads del 把旧版登录排障线程归档
/threads pin DailyWork 相关线程
/threads confirm
/threads cancel
/threads -h
/th
```

### `/search <text>` and `/se <text>`

Search for relevant threads in natural language.
Bridge sends the current provider thread directory to Codex for semantic selection, then returns a WeChat-friendly candidate list.

Examples:

```text
/search bridge
/search 找昨天那个发票线程
/se bridge
/search 微信
/se 微信
```

### `/next`, `/prev`, `/nx`, and `/pv`

Move through the current thread browser page set.
You must run `/threads` or `/search` first so the current page context exists.

Examples:

```text
/threads
/next
/nx
/prev
/pv
```

### `/open <index|threadId>` and `/o <index|threadId>`

Bind the current WeChat scope to an existing Codex thread.
On WeChat, numeric indexes are the preferred way to open a thread.
After rebinding, CodexBridge also returns a short recent-turn preview from that thread,
so in many cases you can reopen a thread directly without calling `/peek` first.

Examples:

```text
/open 2
/o 2
/open 019d95ad-7166-7ee3-89a3-3bbb50e0fd64
```

### `/peek <index|threadId>` and `/pk <index|threadId>`

Preview the most recent turns from a thread before opening it.

Examples:

```text
/peek 1
/pk 1
/peek 019d95ad-7166-7ee3-89a3-3bbb50e0fd64
```

### `/rename <index|threadId> <alias>` and `/rn <index|threadId> <alias>`

Set a local bridge alias for a thread.
This does not change the provider-side thread id.

Examples:

```text
/rename 2 微信桥接排障
/rn 2 微信桥接排障
/rename 019d95ad-7166-7ee3-89a3-3bbb50e0fd64 CodexBridge
```

### `/permissions [mode]` and `/perm [mode]`

Use `/permissions` to see the selected settings. A change applies from the next local turn and persists until changed. A new thread can inherit these settings.

| Mode | Behavior |
| --- | --- |
| `/perm default-permissions` | Allow workspace writes and route approval requests to you. |
| `/perm auto-review` | Keep workspace restrictions and let Codex review eligible approval requests. |
| `/perm full-access` | Request unrestricted access without approval prompts. This persists beyond one turn. |
| `/perm custom` | Leave the policy, sandbox and reviewer to the Codex profile and current thread. |

`/perm default` remains an alias for manual review. For manual and automatic review, the bridge verifies the reviewer before submitting the next prompt. If verification fails, the bridge withholds the prompt. Check `/permissions`, the managed policy and `npm run codex:check -- --local` on the host. Cloud sessions continue to use their own interactive approvals.

### `/allow [1|2] [index]` and `/al [1|2] [index]`

Handle the approval request that is currently pending during an active turn.
This mirrors the Codex CLI/App-style `1 / 2 / 3` approval flow on WeChat.

- `/allow` shows the current pending approval list
- `/allow 1` approves the first pending request once
- `/allow 2` approves and remembers it for the current session when supported
- if multiple requests are pending, use `/allow 2 2` to answer request `#2`

Examples:

```text
/allow
/al
/allow 1
/allow 2
/allow 2 2
```

Notes:

- use `/permissions` to change settings for subsequent turns
- use `/allow` only for the approval request that is pending right now
- `/allow 2` is session-scoped remembered approval, not a replacement for `/permissions full-access`

### `/deny [index]` and `/dn [index]`

Deny the approval request that is currently pending during an active turn.
This is the clearer replacement for the old `/allow 3` wording.

- `/deny` denies the first pending request
- `/deny 2` denies request `#2` when multiple approvals are pending
- old `/allow 3` remains supported for compatibility, but it is no longer the recommended form

Examples:

```text
/deny
/dn
/deny 2
```

### `/reconnect` and `/rc`

Refresh the current Codex provider session.

Example:

```text
/reconnect
/rc
```

### `/retry` and `/rt`

Retry the previous non-command user request in the same thread.
The bridge refreshes the current Codex session first, then starts a new turn with the previous request snapshot.

- use this after a turn becomes `interrupted`
- this does not resume the old turn in place; it reruns the previous request as a new turn
- if the previous request depended on local attachments that no longer exist, the bridge will refuse the retry and show the missing path

Examples:

```text
/retry
/rt
```

### `/restart` and `/rs`

Queue a restart of the bridge service when the current host supports it.

Example:

```text
/restart
/rs
```

### `/lang`

View or switch the current scope's language.

Examples:

```text
/lang
/lang zh-CN
/lang en
/lang zh
```

### `⭐️ /`

Send a single `/` proactively before the bot reaches roughly 10 consecutive outbound WeChat messages.

- it is treated as a local keepalive pulse by the bridge
- it is not forwarded to Codex
- it does not trigger any reply
- use it to break the current WeChat-side risk-control streak before you stop receiving later Codex messages

## Help Conventions

Each command supports the same help entrypoints.

Examples:

```text
/threads -h
/open --help
/rename -helps
/th -h
/perm --help
```

These forms are equivalent to:

```text
/helps threads
/helps open
/helps rename
```

## Recommended WeChat Workflow

For day-to-day use on WeChat:

1. Run `/threads`
2. Use `/peek 1` or `/peek 2` to inspect candidates
3. Use `/open 1` or `/open 2` to bind the thread
4. Use `/rename 1 <alias>` if you want a stable, readable name
5. Use `/stop` if the current reply needs to be interrupted
6. Use `/permissions` when you need to inspect or change the next-turn access preset
7. Use `/personality` to keep the session tone aligned with how you want Codex to respond
8. Use `/instructions` when you want to draft, confirm, or revise your global custom instructions without leaving WeChat
9. Use `/allow` to approve and `/deny` to reject when Codex asks for approval during the current turn
10. Use `/retry` after an interrupted turn; use `/reconnect` only when you want to refresh the session without rerunning the previous request

This workflow avoids copying raw thread ids and works well in a chat UI without buttons.
