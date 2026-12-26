# Chat Timestamps

Shows when each chat message was sent and received, directly in BB's thread
timeline. BB stores a `createdAt` for every timeline row but never prints it;
this plugin puts it back on screen.

## What it does

Every timeline row wrapper BB renders carries `data-timeline-row-id`. The
plugin's backend reads the thread timeline over `bb.sdk.threads.timeline` and
returns `{ rowId → createdAt }`; the frontend pairs that with the rows on
screen and portals a small `<time>` above each message — right-aligned over
your own messages, left-aligned over the agent's. Hover it for the full date.

## Install

```
bb plugin install /path/to/bb-plugin-chat-timestamps --yes
```

Timestamps appear immediately, with no page reload. Disabling the plugin
removes every injected element the same way.

## Settings

Configure in **Settings → Plugins → Chat Timestamps**, or from a shell:

```
bb plugin config chat-timestamps
bb plugin config chat-timestamps set format relative
bb plugin config chat-timestamps unset format
```

| Setting  | Values | Default | Meaning |
| -------- | ------ | ------- | ------- |
| `format` | `time`, `time-with-seconds`, `date-and-time`, `relative` | `time` | How the time is written. All formats follow the browser locale; `relative` re-renders every 30 seconds. |
| `scope`  | `messages`, `all-rows` | `messages` | `messages` stamps only chat messages. `all-rows` also stamps tool, command, file and system rows. |

Both settings take effect live — no plugin reload needed.

## How it behaves

- **Streaming turns** — DOM changes are coalesced (150 ms) before the plugin
  touches anything, so a running turn does not thrash.
- **Long threads** — `threads.timeline` returns one page. When rows scroll into
  view that the loaded pages do not explain, the plugin continues from the last
  page it read (up to 10 extra pages) and then stops asking. Rows a running turn
  adds at the end reread only the newest page, at most every 2 seconds.
- **Other threads on screen** — a side chat's rows belong to a different thread,
  so they have no stamp and are not retried after the first backfill attempt.
- **Cleanup** — disable, reload, or window teardown removes every container the
  plugin created; nothing is left in the host DOM.

## Development

```
npm install
npm run typecheck
npm test                # paging rules, on Node 24 or later
bb plugin build         # dist/server.js, dist/app.js, dist/app.css
bb plugin dev           # rebuild + reload on save
```

`server.ts` is the RPC backend, `app.tsx` is the frontend. The frontend
registers a single `experimental_appOverlay`: an app-wide React owner that can
read the current thread (`useBbContext`) and call the backend (`useRpc`), which
a content script cannot do. It renders nothing itself — all of its output goes
through portals into containers it creates inside BB's own message columns.

Those containers carry `data-bb-plugin-root` / `data-bb-plugin="chat-timestamps"`,
because `bb plugin build` scopes every Tailwind utility to that attribute; a
container created outside a host-rendered plugin root would otherwise get no
styling at all.
