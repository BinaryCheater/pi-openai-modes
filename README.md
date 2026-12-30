# pi-openai-modes

Two independent, session-only switches for [Pi](https://pi.dev): `/fast` requests priority service and `/persistent` gives GPT-6.3 Astra a deadline instead of a fixed reasoning effort. **Both are off by default.**

## Try it

With Pi 1.12.0 and an existing `openai` or `openai-codex` login, load the extension for one invocation:

```sh
pi -e git:github.com/BinaryCheater/pi-openai-modes
```

Select a model in Pi, then run any of these commands separately:

| Check | Enable | Disable |
| --- | --- | --- |
| `/fast` | `/fast on` | `/fast off` |
| `/persistent` | `/persistent on` | `/persistent off` |

For example, select `openai-codex/gpt-6.3-astra`, enter `/persistent on`, then send your task. Add `/fast on` if you also want to request priority service. A bare command reports the requested setting without toggling it. Commands do not start a model turn.

In Orca structured chats, `/fast` and `/persistent` open a picker showing the current setting. Choose **On** or **Off**, or dismiss to leave it unchanged. Explicit `on` and `off` commands apply immediately without a dialog. Other clients keep Pi's regular notifications. The picker uses Pi's UI channel, not a message in the model's context.

To keep the extension installed, run `pi install git:github.com/BinaryCheater/pi-openai-modes` in your shell. To remove it, run `pi remove git:github.com/BinaryCheater/pi-openai-modes`. Restart Pi or use `/reload` after changing installed packages.

## What changes

- **Fast** sets `service_tier` to `priority` on OpenAI and OpenAI Codex Responses requests. When off, it leaves Pi's tier alone rather than forcing `default`.
- **Persistent** only targets `gpt-6.3-astra`. It removes fixed effort from the request and thinking-level updates, requests a `24h` deadline, and includes the hosted `clock` tool and encrypted reasoning for replay. Pi's thinking setting is unchanged and applies again when you switch Persistent off.
- Both switches reset on model/provider change, tree navigation, session replacement or reload. Preferences and timing data stay in memory.
- No new Pi tools, provider registrations, system prompt edits, credential access, background requests or runtime dependencies. The extension uses Pi's existing transport. See [the full extension](index.ts).

## Limits

These are **requests**, not confirmation of server support, speed or price. Either mode may increase usage or cost. A model, endpoint or subscription may reject or ignore a setting. The extension doesn't retry at another tier. OpenAI's [Persistent reasoning](https://developers.openai.com/api/docs/guides/persistent-reasoning) is in beta. The 24 hours are an upper bound per turn, including tool waits, not a keep-alive or a promise that Pi will run for that long. Existing timeouts still apply.

Pi can omit clock events from the transcript. While a run is active, the extension remembers timing items and restores them next to surviving messages, reasoning items or tool calls. If history editing or compaction makes the observed deadline impossible to restore, it warns and turns **only Persistent** off instead of requesting a new deadline. It also declines incompatible `truncation` requests. Timing state is discarded when the run settles. No recovery across restarts or guarantee of compatibility with third-party compactors.

## Verify locally

With Node.js 22.19+ and `pi` on `PATH`, run `npm test` from the checkout. No `npm install` is needed. The tests exercise the hooks, then start isolated Pi RPC sessions for both providers against a loopback SSE server. Pi reads a temporary fixture, sends the result back with the original deadline, and returns to normal reasoning after both switches are disabled. These checks don't test live entitlements, WebSocket reconnection or a specific RPC client's UI.
