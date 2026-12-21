# pi-session-hud

`pi-session-hud` replaces [Pi](https://github.com/earendil-works/pi)'s multi-line footer with one compact context/location/session line and gives the input box Amp-style chrome: model and thinking level in the top border, your remaining weekly quota (or session cost) in the bottom border, and provider/reset detail on the footer's right edge.

![Session HUD editor chrome and footer](https://raw.githubusercontent.com/tmustier/pi-session-hud/main/assets/hud-chrome.png)

```text
╭────────────────────── ↯ ultrafast • gpt-6-astra • medium ╮
│ prompt text wraps inside a one-column gutter              │
╰────────────────────────────────────────────── 44% left ╯
 ██░░░░ 36% 98k/272k │ ~/projects/pi-session-hud (main) +12 -3 | Simplify HUD…     openai-codex weekly reset in 3d04h
```

Only the context bar/text, git diff stats, session label, and usage metric use colour, so the line stays scannable. Every colour comes from Pi's active theme, so with Pi's default `system` theme the HUD matches your terminal palette and follows its light/dark switches. The stock footer's separate cwd row, activity status, extension status row, and background fill are gone.

## What it shows

The footer line, left to right:

- colour-coded context usage bar, percentage, and used/window token counts; when compaction triggers before the provider window, the limit shows that trigger point with a down arrow such as `250k↓`
- current working directory and git branch
- git diff stats (`+x -y`, or `~` when dirty); git-crypt repositories show dirty state without line counts
- session name, or the first few words of the first user message when unnamed
- right edge: active extension statuses followed by provider detail, for example `openai-codex weekly reset in 3d04h`, or just the provider name on API-key billing; a Fast or Ultrafast status is promoted to the editor border instead of duplicated here

The editor border:

- top right: current model and thinking level, for example `gpt-5.6-sol • medium`; when acceleration is active, `↯ fast` or `↯ ultrafast` appears first. Like Pi's own footer, reasoning models show `thinking off` when thinking is off, and models without thinking support show only the model id
- in Pi's fullscreen TUI mode (`--tui-mode fullscreen` or the `tuiMode` setting), both labels open a small popup above the input box:
  - the model id lists the session's scoped models (`--models` or the `enabledModels` setting, the same set as `/scoped-models`) with the current one checked, plus `Other…`, which opens Pi's full model selector on the all scope; with no scope configured a click goes straight to Pi's selector
  - the thinking level lists the levels the current model supports, with the current one checked
  - hovering a label shows its popup without taking focus: click a row to pick, or keep typing and it gets out of the way; it follows the pointer to the other label and closes when the pointer leaves
  - clicking or tapping a label pins the popup: the arrow keys and Enter work, and it stays until you pick, press Escape, click the label again, click the `×` in its top border, or click anywhere outside it
- other extensions can add their own labels and popup rows next to these; see [Chrome menus for other extensions](#chrome-menus-for-other-extensions)
- bottom right: `44% left` weekly subscription quota, or session cost (`$0.042`) when using API-key billing
  - the quota opens a read-only popup on hover or click, one line per window the provider reports: `Weekly: 60% used (10% ahead) | resets in 3d12h`, plus a `5h:` line when there is a 5-hour window (Anthropic; Codex plans without one show only the weekly line), and a line such as `Fable weekly:` when the selected model has its own weekly limit. `% left` then shows whichever weekly limit leaves less
  - the pace compares what you have used with how much of the window has elapsed: `12% ahead` (red) means 12 points more used than a steady burn would have reached by now, `12% behind` (green) means 12 points less, `on pace` when they match
- one-column input gutter with word wrapping inside a full rounded border; scroll indicators (`↑ 3 more`) stay visible in the border

## Install

Requires Pi 1.1.0 or newer for the optional subscription retry extension and its lifecycle hooks.

Install from npm:

```bash
pi install npm:@tmustier/pi-session-hud
```

Or from GitHub:

```bash
pi install git:github.com/tmustier/pi-session-hud
```

Try it for one run without installing:

```bash
pi -e npm:@tmustier/pi-session-hud
```

For local development from a clone:

```bash
pi -e ./pi-session-hud.ts
```

To persist a local clone, symlink it into Pi's auto-discovered extensions directory (`ln -s ~/pi-session-hud/pi-session-hud.ts ~/.pi/agent/extensions/`) or add it to `~/.pi/agent/settings.json`:

```json
{
  "extensions": ["~/pi-session-hud/pi-session-hud.ts"]
}
```

## Use

The HUD installs itself on session start and survives `/reload`, `/resume`, and model switches.

- `/hud` toggles the HUD on and off (restoring Pi's stock footer and editor)
- `/status` and `/header` are aliases

How to read the numbers:

- context colours use the theme's success colour, then a blend of success and warning, then warning, then error (green → yellow-green → amber → red in most palettes). When the terminal reports no colours, Pi's palette indices are used as-is and the second band uses warning. Thresholds are calibrated to a GPT-5.5-sized (272k) window and applied as absolute token counts on larger windows, so 1M-token models start warning at the same real usage instead of staying green too long
- the displayed window is where the session actually runs out. Pi compacts when `contextTokens > contextWindow - compaction.reserveTokens`, so the HUD reads `compaction` from Pi's settings, including `modelOverrides` for the active model and any project settings, and shows that trigger point. A 1M-token model with a 750k reserve reads `98k/250k↓`, with the percentage recalculated against 250k
- with [`pi-auto-compact`](https://github.com/tmustier/pi-auto-compact) v0.1.2 or newer loaded, its configured threshold is resolved too, and whichever limit binds first is displayed
- context colours keep their established fixed token thresholds even when the displayed window is capped; the cap changes the denominator and percentage, not the colour band
- the HUD keeps Pi's provider context window when no limit binds below it: auto-compaction disabled, no auto-compact policy, or a reserve and threshold that leave the full window usable
- `?` in the context slot means Pi has no fresh usage data yet, for example right after compaction
- named sessions use the theme's text colour; the unnamed fallback (first words of your first message) is muted
- `↯ fast` and `↯ ultrafast` distinguish the selected processing modes. The HUD reads the `fast-mode` extension status immediately, including statuses with reported-backend metadata, and passively observes `service_tier: "priority"`, `service_tier: "ultrafast"` or `speed: "fast"` as a fallback. A status marked `n/a` is not shown as accelerated
- with Vibes' owned fast-mode extension loaded, clicking the speed label (`standard`, `↯ fast` or `↯ ultrafast`) cycles Standard → Fast → Ultrafast → Standard on Astra, or Standard → Fast → Standard on other supported models. Hover the label to open the Speed popup and click a row to choose Standard, Fast or Ultrafast; the controlling extension supplies only the modes supported by the current model. Astra offers all three; other supported OpenAI models offer Standard and Fast. The choice updates `/fast` and its saved setting immediately
- the HUD does not send speed patches or maintain a second speed setting. Without a controlling extension's Chrome menu, the indicator is read-only; older fast-mode extensions continue to work
- the standard extension-status path is independent of package and request-hook order; payload-only integrations update the indicator on the next provider request and still need their payload patch to run before the HUD's observation hook
- `44% left` is your weekly subscription quota remaining; it appears when Pi is authenticated via OpenAI Codex or Anthropic subscription OAuth, via the `claude-code` provider, or via OpenAI ChatGPT OAuth with the CodexBar workaround below
- for provider `claude-code` (which runs Claude Code rather than calling Anthropic itself), the HUD reads Claude Code's own stored login (the macOS keychain item `Claude Code-credentials`, or `.credentials.json` in the Claude config dir, honouring `PI_CLAUDE_CODE_CONFIG_DIR`/`CLAUDE_CONFIG_DIR`) and queries the same Anthropic usage endpoint. It never refreshes that token; if it has expired, the quota stays absent until Claude Code's next request refreshes it
- for provider `openai` with ChatGPT OAuth, the HUD uses a hacky workaround: it runs `codexbar usage --provider codex --source oauth --json --no-credits`. This requires [CodexBar](https://github.com/steipete/CodexBar) on `PATH` with a working Codex connection; the HUD does not install it or start a new login. The number is account-wide quota for CodexBar's selected account, which may differ from Pi's account, and does not describe any Pi-specific app limit. Without a successful reading, the quota stays absent; API-key sessions do not use CodexBar
- quota comes from a background probe of the provider usage endpoint (or CodexBar for `openai`) at session start, after model switches, and every 5 minutes, plus provider rate-limit headers on each response when the transport exposes them (OpenAI Codex only does so on the SSE transport, not the default WebSocket transport); if neither is available the metric simply stays absent
- on API-key billing the bottom border shows Pi's calculated session cost instead, with no popup

The HUD and auto-compact communicate through Pi's shared extension event bus. The HUD does not read or duplicate auto-compact's configuration rules. Pi's own compaction settings are read through Pi's `SettingsManager`, so model overrides, the project merge and defaults stay Pi's. They are read once per session, so a settings edit applies on the next session or after `/reload`. Run `/reload` after installing or changing either extension.

Git state refreshes at session start and after each agent run, not while idle.

### Touch

On a touch screen, such as Rex on iPhone, a tap is a click with no pointer movement before it, so nothing depends on hover:

- a tap on any label opens its popup pinned. That includes the speed label: a mouse click cycles it because hover already shows the choices, and a tap opens the choices instead
- a pinned popup closes on a tap on its `×` or anywhere outside it
- an open popup stays above the input box when the keyboard opens or closes and the terminal changes size

When the input box is narrower than 60 columns, a tap anywhere on its top border opens one full-width sheet instead, with a titled section for each label. The model comes first, since the speed and thinking choices are the current model's; a model with no speed choices has no speed section:

```text
╭──────────────────────────────────────────── × ╮
│ Model                                         │
│ → ✓ gpt-6.3-astra     openai-codex            │
│     gpt-6.1-sol       openai-codex            │
│     Other…            all models              │
│ Thinking                                      │
│   ✓ low      Light reasoning (~2k tokens)     │
│     medium   Moderate reasoning (~8k tokens)  │
╰ ↓ 3 more ─────────────────────────────────────╯
╭────────────────────────── gpt-6.3-astra • low ╮
```

- three one-row labels side by side are hard to hit with a finger; the whole border row is not
- tap a row to pick it. When the sheet is taller than the room above the input box, drag to scroll it; it refits when the keyboard opens or closes
- the arrow keys, Enter and Escape work too
- with a mouse, a label you hover first still opens its own popup, and the bottom-border quota keeps its own popup at every width

Mouse clicks are only delivered in Pi's fullscreen TUI mode; in regular mode the terminal owns the scrollback and Pi does not capture mouse input. Hover needs pointer-motion reporting, which Pi turns off inside tmux, zellij and screen to keep those multiplexers responsive; there the model and thinking popups still open on click. Without hover, a click on the speed label opens its choices, as a tap does.

## Optional subscription retry waiting

The package includes a separate `rate-limit-retry.ts` extension. Waiting is off unless you configure a provider. It works without the HUD, and `/hud` does not toggle it. Use Pi's extension selection to exclude either extension independently.

Create `~/.pi/agent/pi-rate-limit-retry.json` (or place the file in your `PI_CODING_AGENT_DIR`):

```json
{
  "enabled": true,
  "providers": {
    "anthropic": { "behavior": "wait-until-reset" },
    "openai-codex": { "behavior": "wait-until-reset" },
    "openai": {
      "behavior": "wait-until-reset",
      "allowCodexBarInference": true
    }
  }
}
```

Include only the providers you want to wait for. Omitted providers and `"behavior": "normal-retry"` keep Pi's ordinary retries. For `openai`, `allowCodexBarInference` explicitly permits using CodexBar's selected account after Pi reports a rate limit. Its account can differ from Pi's, so the notice labels that reset as inferred. Without that option, CodexBar readings do not trigger waiting. API-key sessions never use subscription waiting.

Run `/reload` after editing the file. `/rate-limit-retry` or `/rate-limit-retry status` shows the current policies. `/rate-limit-retry off` cancels a current wait and disables waiting for this session; `on` enables the configured policies again. A missing or invalid file leaves waiting off.

After a rate-limit failure, the extension requests fresh usage. If an unrounded usage value is 100% and has a future reset time, it displays a notice above the editor:

```text
Your Anthropic subscription has reached its 5-hour usage limit.
Pi will retry after usage resets at 19:21 GMT today.
Resets in 47 minutes. Esc to cancel waiting.
```

The reset time uses your local timezone, including daylight saving time. Escape, an SDK/RPC abort, a model switch, session replacement or reload cancels waiting. Follow-up messages keep Pi's normal queueing behaviour; press Escape first to cancel a wait. Cancelling does not submit another user prompt. The native retry path retains Pi's short backoff after the reset. Explicit subscription errors that Pi would not retry use its public settlement continuation hook instead. Both paths respect `retry.enabled` and the same `retry.maxRetries` budget.

If both five-hour and weekly windows are exhausted, the extension refreshes at the earliest reset and checks whether another window still blocks access. It does not assume that the windows reset together. Missing usage, unknown restrictions, failed refreshes and missing reset times fall back to Pi's normal failure handling. Billing and workplace-admin limits do not trigger subscription waiting. The current readers cover the general weekly and five-hour windows, not every possible model-specific allowance.

Successful model requests add no quota fetch. While waiting, the spinner is hidden, a single timer wakes for minute-level countdown changes or the reset, and the HUD's periodic quota probes are paused. Pi stays running and retains its memory. No parking behaviour changes are included, and waiting is not restored after process exit.

For local development, load the retry extension explicitly with `pi -e ./rate-limit-retry.ts`. Add `-e ./pi-session-hud.ts` if you also want the HUD.

## Chrome menus for other extensions

An extension can put its own label in the input border, with a popup, or append rows to the model or thinking popup. It talks to the HUD over Pi's extension event bus, so neither extension imports the other and load order does not matter. `chrome-menu.ts` exports the event names and types.

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const REQUEST = "pi-session-hud:chrome-menu-request:v1";
const MENU = "pi-session-hud:chrome-menu:v1";

export default function (pi: ExtensionAPI) {
	let mode = "high";
	const publish = () => pi.events.emit(MENU, {
		protocolVersion: 1,
		id: "pi-dial",                 // stable key; re-emitting replaces the menu
		label: `dial ${mode}`,         // border segment, after the thinking level
		title: "Dial mode",            // popup title (defaults to the label)
		items: [                       // popup rows, or a function called when the popup opens
			{ value: "medium", label: "medium", description: "balanced" },
			{ value: "ultra", label: "ultra", description: "everything" },
		],
		current: () => mode,           // row shown with a check mark
		onSelect: (value: string) => { mode = value; publish(); },
	});
	pi.events.on(REQUEST, publish);  // the HUD asks on install, in case it loaded after you
	pi.on("session_start", async () => { publish(); });
}
```

- `onClick` handles a mouse click on the label directly instead of pinning its popup; hovering still previews the rows. Vibes uses it to cycle the supported speed modes. A tap, or a click where hover is unavailable, opens the rows instead when the menu has any
- a label without `items` or `onClick` is informational: it is drawn but not clickable
- `extend: "model"` or `extend: "thinking"` appends the rows to that built-in popup instead; `onSelect` still receives the row's own `value`
- when an `extend` menu's `current` is one of its own rows, that row stands in for the built-in choice: it is the checked row, no built-in row is checked, and its label replaces the model id or thinking level on the border. Use it for a mode that takes the place of the thinking level. Picking a built-in row then calls `onDeselect` before applying the row; throw from it to refuse, and the message is shown
- `{ protocolVersion: 1, id, remove: true }` withdraws a menu
- malformed payloads are ignored; the HUD re-renders the border whenever a menu changes
- the reserved `fast-mode` menu is placed before the model id, replaces the passive speed indicator and suppresses the duplicate footer status; its controller remains responsible for supported choices and persistence

On narrow terminals the footer stays on one row. The right-side reset detail shrinks to just the countdown (`3d04h`), which displaces the session label while it fits and then disappears; after that the session label truncates, and when the path no longer fits beside the context bar the branch and diff stats stand in for it: `██░░░░ 37% 149k │ (main) ~ | Simplify HUD…`.

## Changelog

See [`CHANGELOG.md`](./CHANGELOG.md) for the full history. Pi 1.5 and later show
short startup notices from [`UPDATE_NOTES.md`](./UPDATE_NOTES.md). The first
launch is silent; `collapseChangelog` reduces notices to one line per package.

Pi cannot filter notes by loaded extensions, so startup notes cover only changes
affecting both the HUD and retry extension. When releasing, add short notes for
meaningful shared changes or required actions under released `## [x.y.z]`
headings. Leave out entries for releases that do not need a notice.

## Releasing

Releases publish from GitHub Actions through npm trusted publishing, with
provenance; no npm token is involved. To release:

1. Merge a pull request to `main` that bumps `version` in `package.json` and
   `package-lock.json` and dates the `CHANGELOG.md` entry.
2. Tag that commit and push the tag: `git tag v<version> && git push origin v<version>`.

[`publish.yml`](.github/workflows/publish.yml) checks that the tag matches
`package.json`, is on `main` and is not yet published, runs the checks and
tests, then publishes in the `npm` environment. Only that workflow file, in this
repository and environment, can publish the package, and npm refuses tokens for it.
