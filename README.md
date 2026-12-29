# Pi Sidelane

Ask a question while Pi works, or open a second Pi for a task that needs tools. Nothing is forwarded to the original session unless you ask.

```text
/iside Why did the last build fail?
/iside What would that change affect?
/side Inspect the failing test. Report only; don't change files.
```

In the new pane, use `/side --send` to return its last completed answer, or `/side --send The fixture is out of date.` to send just that sentence.

## Install from a checkout

Tested with Pi 1.12.0 and Node 24. Requires Node 22.19 or newer. Install the checkout on each machine that runs Pi. Disable other extensions that register `/side` or `/iside` first.

```sh
pi install /absolute/path/to/pi-sidelane
```

Reload Pi when idle. Install for the current user, not just a single invocation with `-e`: a new pane starts a fresh `pi` process and needs the same extension. Both `pi` and `tmux` must be on the shell's search path to open a pane automatically. No separate API key, index service or background model is required.

## Inline questions

- `/iside <question>` opens a bordered panel above the editor. The title shows the question, and the answer streams as Markdown. Follow up with another `/iside <question>`. A trailing `?` on ordinary input does not change its destination.
- While the main agent works, the panel uses at most half the terminal height. It follows the stream, then shows the beginning of the answer unless you scrolled away. When the answer exceeds the preview or more text arrived just before you stopped it, press **Ctrl+O** (or your configured tool expansion key) to open the reader. If the key is unbound, use `/iside` without arguments.
- `/iside` opens the thread at the latest question. Scroll with arrows, Page Up/Down, Home or End. Esc, Enter, `q` or the expansion key closes the reader. Typing other text returns it to the editor without submitting it. In fullscreen mode, scroll either view with the mouse wheel, click the line count to expand or click ✕ to dismiss.
- With the editor focused, **Esc** stops just the inline answer and holds the last preview in place. Open the reader to see any text that arrived before the next refresh. Press Esc again to close the panel. Rapid repeats within 500 ms are ignored so they don't interrupt the main task. A stopped answer isn't used in follow-ups. `/iside --clear` cancels and forgets the thread.
- An inline question makes a separate, billable request to the selected model with the current reasoning setting. Sidelane supplies **no tools**, does not run an agent loop and rejects a returned tool call. A tool-free answer cannot verify the current state of your machine.
- The request quotes selected text from the effective session projection, including recent tool output and summaries, plus earlier inline questions and answers. It does not replay the main system prompt, tool arguments, hidden reasoning or images as separate inputs. Long text is clipped. A summary or log can itself contain sensitive data. Use only a model you trust with that context.
- The eight most recent completed exchanges stay in memory, outside the main transcript. Changing branches or reloading clears the thread. Usage, when available, is recorded separately while idle. No cache hit or cost reduction is assumed.

## Independent sessions

`/side [prompt]` copies the active branch into a new saved session. Send a normal message in the original session first so Pi has saved it and can receive replies after restart. In tmux it opens a pane on the right without taking focus. Otherwise it prints a launch command for another terminal. Use `/side -- <prompt>` to pass literal text starting with an option. The initial prompt travels in a private file beside the new session, not on the command line. The child consumes it before submitting it as plain text. A bare `/side` waits for input.

**A side is not a sandbox.** It is a regular Pi process in the same working directory with its own context and normal tools. Isolate concurrent writes yourself. The copy includes pre-compaction history and edits on the selected path; the model sees Pi's context projection, not the raw file. This can take substantial disk space. Later turns and inline Q&A aren't copied. Cloning doesn't transfer authorization or stop jobs in the parent.

`/side --send [text]` queues an explicit follow-up for the original saved session. With no text, it requires an idle child and its own completed, still-visible answer. The parent waits until idle; if closed, resume **that parent session** to receive the note. Reload both ends after an upgrade. Messages are local files in the Pi agent directory until receipt. They can start a new turn. Treat them as potentially stale information, not permission to act. Use one interactive process per saved session; don't move session files with messages in flight.

Only open trusted session files. The full-copy marker is a consistency check, not authentication. A host integration can use `fullClone()` from `src/clone.ts` to verify the copied path before reusing an inherited checkpoint. Sidelane does not replace Pi's compactor, read a parent file to rebuild a missing prefix, or grant an additional context window.

## Development

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run test:tmux
```

The last test requires Pi and tmux. It uses a private tmux socket, a disposable workspace, synthetic sessions and a loopback model stub. It checks the panel, reader, streaming and cancellation in regular and fullscreen modes while the main turn is busy, a model returning an unexpected tool call, normal tools in the child, and follow-up delivery after a restart. It does not contact a live model. Do not include real sessions, private logs or credentials in test fixtures or bug reports.

## License

[MIT](LICENSE). The panel interactions, branch-copy and local message workflows and integration tests are adapted from [pi-aside](https://github.com/purboo/pi-aside) and its local extensions. Sidelane runs independently; it does not load pi-aside.
