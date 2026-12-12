import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { CHROME_MENU_EVENT, CHROME_MENU_REQUEST_EVENT, parseChromeMenu } from "../chrome-menu.js";
import sessionHud, {
	type ChromeLayout,
	ChromePopup,
	ChromeSheet,
	chromeTargetAt,
	codexAccountIdFromToken,
	HOVER_LEAVE_DELAY_MS,
	HOVER_OPEN_DELAY_MS,
	labelHotspots,
	modelLabelSegments,
	modelPopupItems,
	OTHER_MODELS_VALUE,
	popupPosition,
	popupWidth,
	SHEET_MAX_WIDTH,
	thinkingPopupItems,
	translateChromeMouseEvent,
} from "../pi-session-hud.js";
import { ansiFallbackTheme } from "./theme-fixture.js";

// The HUD resolves Pi's compaction reserve from the agent dir, so the suite gets its own.
const agentDir = mkdtempSync(join(tmpdir(), "pi-session-hud-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const globalSettingsPath = join(agentDir, "settings.json");
after(() => rmSync(agentDir, { recursive: true, force: true }));

function writeGlobalSettings(settings: unknown) {
	writeFileSync(globalSettingsPath, JSON.stringify(settings), "utf-8");
}

/** Tests that are not about compaction keep auto-compaction off, so the footer shows the provider window. */
const NO_COMPACTION_SETTINGS = { compaction: { enabled: false } };
writeGlobalSettings(NO_COMPACTION_SETTINGS);

const fakeTui = {
	requestRender() {},
	terminal: { columns: 120, rows: 40 },
	focused: null as unknown,
	overlays: 0,
	getFocusedComponent() { return this.focused; },
	setFocus(component: unknown) {
		const previous = this.focused as { focused?: boolean } | null;
		if (previous && "focused" in previous) previous.focused = false;
		this.focused = component;
		const next = component as { focused?: boolean } | null;
		if (next && "focused" in next) next.focused = true;
	},
	hasOverlay() { return this.overlays > 0; },
};

/** A button press at a screen cell, as the terminal sends it. */
function press(screenX: number, screenY: number) {
	process.stdin.emit("data", `\x1b[<0;${screenX + 1};${screenY + 1}M`);
}
// Watching presses starts stdin flowing, which would keep the test process alive.
after(() => process.stdin.pause());

function mouse(overrides: Partial<TuiMouseEvent>): TuiMouseEvent {
	return {
		type: "click",
		button: "left",
		x: 0,
		y: 0,
		screenX: 0,
		screenY: 0,
		width: 60,
		height: 3,
		shift: false,
		alt: false,
		ctrl: false,
		...overrides,
	};
}

function layout(overrides: Partial<ChromeLayout> = {}): ChromeLayout {
	return { width: 60, innerWidth: 58, bottomIndex: 2, lineCount: 3, hotspots: [], ...overrides };
}

const reasoningModel = { id: "gpt-5.6-sol", reasoning: true };
const plainModel = { id: "gpt-5.6-sol", reasoning: false };

test("thinking off stays visible and clickable on reasoning models, like Pi's footer", () => {
	assert.deepEqual(modelLabelSegments(reasoningModel, "off", "off"), [
		{ text: "gpt-5.6-sol", target: "model" },
		{ text: " • " },
		{ text: "thinking off", target: "thinking" },
	]);
	assert.deepEqual(modelLabelSegments(plainModel, "off", "off"), [{ text: "gpt-5.6-sol", target: "model" }]);
	assert.deepEqual(modelLabelSegments(plainModel, "medium", "off"), [{ text: "gpt-5.6-sol", target: "model" }]);
});

test("hotspots follow segment widths from the label start and clip at the visible limit", () => {
	const segments = modelLabelSegments(reasoningModel, "medium", "off");
	assert.deepEqual(labelHotspots(segments, 0, 38, 59), [
		{ row: 0, start: 38, end: 49, target: "model" },
		{ row: 0, start: 52, end: 58, target: "thinking" },
	]);
	// A truncated label exposes only the columns that were actually drawn.
	assert.deepEqual(labelHotspots(segments, 0, 38, 54), [
		{ row: 0, start: 38, end: 49, target: "model" },
		{ row: 0, start: 52, end: 54, target: "thinking" },
	]);
	assert.deepEqual(labelHotspots(segments, 0, 38, 45), [{ row: 0, start: 38, end: 45, target: "model" }]);
});

test("chrome targets resolve on their own border row only", () => {
	const hotspots = [
		...labelHotspots(modelLabelSegments(reasoningModel, "medium", "off"), 0, 38, 59),
		...labelHotspots([{ text: "44% left", target: "usage" }], 2, 50, 58),
	];
	const chrome = layout({ hotspots });
	assert.equal(chromeTargetAt(chrome, 38, 0), "model");
	assert.equal(chromeTargetAt(chrome, 48, 0), "model");
	assert.equal(chromeTargetAt(chrome, 49, 0), undefined);
	assert.equal(chromeTargetAt(chrome, 55, 0), "thinking");
	assert.equal(chromeTargetAt(chrome, 58, 0), undefined);
	assert.equal(chromeTargetAt(chrome, 40, 1), undefined);
	assert.equal(chromeTargetAt(chrome, 55, 1), undefined);
	assert.equal(chromeTargetAt(chrome, 55, 2), "usage");
	assert.equal(chromeTargetAt(chrome, 49, 2), undefined);
});

test("mouse events shift one column inside the frame and stay put on autocomplete rows", () => {
	const chrome = layout({ bottomIndex: 2, lineCount: 6 });
	const framed = translateChromeMouseEvent(mouse({ x: 10, y: 1, height: 6 }), chrome);
	assert.equal(framed.x, 9);
	assert.equal(framed.y, 1);
	assert.equal(framed.width, 58);
	assert.equal(framed.height, 6);

	const autocomplete = translateChromeMouseEvent(mouse({ x: 10, y: 4, height: 6 }), chrome);
	assert.equal(autocomplete.x, 10);
	assert.equal(autocomplete.y, 4);

	const wrapped = translateChromeMouseEvent(mouse({ x: 10, y: 3, height: 5 }), layout({ bottomIndex: undefined, lineCount: 5 }));
	assert.equal(wrapped.x, 9);
	assert.equal(wrapped.y, 2);
	assert.equal(wrapped.height, 3);
});

test("reads the Codex account id from the OAuth access token claims", () => {
	const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "acct_123" } };
	const token = `hdr.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
	assert.equal(codexAccountIdFromToken(token), "acct_123");
	assert.equal(codexAccountIdFromToken("sk-not-a-jwt"), undefined);
	assert.equal(codexAccountIdFromToken("a.!!!.c"), undefined);
});

type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;

type FakeModel = { id: string; provider: string; api: string; contextWindow: number; reasoning: boolean; thinkingLevelMap?: Record<string, string> };
type FakePopup = { component: ChromePopup | ChromeSheet; options: unknown };

function installHud(
	thinking: string,
	options: { oauth?: boolean; capturePress?: boolean; reasoning?: boolean; scoped?: Array<{ model: FakeModel; thinkingLevel?: string }>; hasUI?: boolean; cwd?: string; sessionName?: string; exec?: (command: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }> } = {},
) {
	const handlers = new Map<string, Handler[]>();
	const actions: string[] = [];
	const forwarded: TuiMouseEvent[] = [];
	const popups: FakePopup[] = [];
	const changes: string[] = [];
	const notices: string[] = [];
	const fakeEditor = {
		actionHandlers: new Map<string, () => void>([
			["app.model.select", () => actions.push("model")],
			["app.thinking.cycle", () => actions.push("thinking")],
		]),
		render: (_width: number) => ["────", " text ", "────"],
		handleMouse: (event: TuiMouseEvent) => {
			forwarded.push(event);
			return event.type === "press" ? (options.capturePress ? { handled: true, capture: true } : undefined) : { handled: true, focus: true };
		},
		handleInput(_data: string) {},
		invalidate() {},
		getText: () => "",
		setText() {},
	};
	let editorFactory: ((tui: unknown, theme: unknown, keybindings: unknown) => typeof fakeEditor) | undefined;
	const statuses = new Map<string, string>();
	const footerData = { getExtensionStatuses: () => statuses, getGitBranch: () => "main", onBranchChange: () => () => {} };
	let footerFactory: ((tui: unknown, theme: unknown, footerData: unknown) => { render(width: number): string[] }) | undefined;
	const busHandlers = new Map<string, Array<(data: unknown) => void>>();
	const emitted: string[] = [];
	const bus = {
		on: (channel: string, handler: (data: unknown) => void) => {
			busHandlers.set(channel, [...(busHandlers.get(channel) ?? []), handler]);
			return () => busHandlers.set(channel, (busHandlers.get(channel) ?? []).filter((h) => h !== handler));
		},
		emit: (channel: string, data: unknown) => {
			emitted.push(channel);
			for (const handler of busHandlers.get(channel) ?? []) handler(data);
		},
	};
	const pi = {
		on: (event: string, handler: Handler) => { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
		events: bus,
		exec: options.exec ?? (async () => ({ code: 1, stdout: "", stderr: "" })),
		registerCommand() {},
		getThinkingLevel: () => thinking,
		setThinkingLevel: (level: string) => { thinking = level; changes.push(`thinking:${level}`); },
		setModel: async (next: FakeModel) => { model = next; changes.push(`model:${next.provider}/${next.id}`); return next.provider !== "unauthenticated"; },
		getSessionName: () => options.sessionName ?? "",
	};
	let model: FakeModel = { id: "gpt-5.6-sol", provider: "openai-codex", api: "openai-codex-responses", contextWindow: 272_000, reasoning: options.reasoning ?? true };
	const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "acct_123" } };
	const token = `hdr.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
	const footerTheme = ansiFallbackTheme();
	// Pi creates a fresh ExtensionContext object for every event it emits.
	const createCtx = () => ({
		hasUI: options.hasUI ?? true,
		cwd: options.cwd ?? "/tmp",
		model,
		isProjectTrusted: () => true,
		getContextUsage: () => null,
		sessionManager: { getBranch: () => [] },
		modelRegistry: {
			isUsingOAuth: () => options.oauth === true,
			getApiKeyForProvider: async () => token,
		},
		scopedModels: options.scoped ?? [],
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setFooter: (factory: typeof footerFactory) => { footerFactory = factory; },
			notify: (message: string) => { notices.push(message); },
			getEditorComponent: () => () => fakeEditor,
			setEditorComponent: (factory: typeof editorFactory) => { editorFactory = factory; },
			custom: (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: string | undefined) => void) => ChromePopup, opts: unknown) =>
				new Promise<string | undefined>((resolve) => {
					// Like Pi: an overlay takes focus unless nonCapturing, and hiding it restores the editor.
					const preFocus = fakeTui.focused;
					const component = factory(fakeTui, {}, {}, (value) => {
						fakeTui.overlays--;
						if (fakeTui.focused === component) fakeTui.setFocus(preFocus);
						else component.focused = false;
						resolve(value);
					});
					fakeTui.overlays++;
					if (!(opts as { overlayOptions?: { nonCapturing?: boolean } }).overlayOptions?.nonCapturing) fakeTui.setFocus(component);
					popups.push({ component, options: opts });
				}),
		},
	});

	sessionHud(pi as any);
	const fire = async (event: string, data: unknown = {}) => {
		const ctx = createCtx();
		for (const handler of handlers.get(event) ?? []) await handler(data, ctx);
	};
	const selectModel = async (next: typeof model) => {
		model = next;
		await fire("model_select");
	};
	const renderFooter = (width: number) => footerFactory!(fakeTui, footerTheme, footerData).render(width).map((line) => strip(line).replace(/ +/g, " ").trim()).join("\n");
	return { fire, selectModel, createCtx, handlers, editorFactory: () => editorFactory!, fakeEditor, actions, forwarded, popups, changes, notices, bus, emitted, statuses, renderFooter };
}

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => { resolve = r; });
	return { promise, resolve };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("clicking the model id without a scope opens Pi's selector; other clicks reach the editor", async () => {
	const hud = installHud("medium");
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		const lines = editor.render(60);
		assert.equal(lines.length, 3);
		assert.match(lines[0]!, /─ gpt-5\.6-sol • medium ╮\x1b\[0m$/);

		// " gpt-5.6-sol • medium " is 22 columns wide, so the label starts at column 38.
		assert.equal(editor.handleMouse(mouse({ x: 40, y: 0 }))?.handled, true);
		assert.deepEqual(hud.actions, ["model"]);
		assert.equal(hud.popups.length, 0);
		assert.equal(hud.forwarded.length, 0);

		// Anything else reaches the wrapped editor in its own coordinate space.
		editor.handleMouse(mouse({ x: 5, y: 1 }));
		editor.handleMouse(mouse({ x: 20, y: 0 }));
		editor.handleMouse(mouse({ x: 55, y: 0, button: "right" }));
		assert.deepEqual(hud.forwarded.map((event) => [event.x, event.y, event.width]), [[4, 1, 58], [19, 0, 58], [54, 0, 58]]);
		assert.deepEqual(hud.actions, ["model"]);
	} finally {
		await hud.fire("session_shutdown");
	}
});

const scopedFable: FakeModel = { id: "claude-fable-5", provider: "anthropic", api: "anthropic-messages", contextWindow: 200_000, reasoning: true };
const scopedAstra: FakeModel = { id: "gpt-6-astra", provider: "openai-codex", api: "openai-codex-responses", contextWindow: 400_000, reasoning: true };

test("clicking the model id with a scope pops up the scoped models above the frame, plus Other", async () => {
	const hud = installHud("medium", { scoped: [{ model: scopedFable, thinkingLevel: "high" }, { model: scopedAstra }] });
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		editor.render(60);
		// The editor frame starts at screen column 3, row 30.
		editor.handleMouse(mouse({ x: 40, y: 0, screenX: 43, screenY: 30 }));
		await settle();
		assert.deepEqual(hud.actions, []);
		assert.equal(hud.popups.length, 1);

		const { component, options } = hud.popups[0]!;
		const width = popupWidth(modelPopupItems([{ model: scopedFable, thinkingLevel: "high" as never }, { model: scopedAstra }] as never, undefined), 120);
		assert.deepEqual(options, { overlay: true, overlayOptions: { row: 30 - 5, col: 3 + 60 - width, width, nonCapturing: false } });
		const rows = component.render(width).map(strip);
		assert.equal(rows.length, 5);
		assert.match(rows[0]!, /^╭ Model ─+ × ╮$/);
		assert.match(rows[1]!, /^│ →   claude-fable-5\s+anthropic\s+│$/);
		assert.match(rows[2]!, /^│     gpt-6-astra\s+openai-codex\s+│$/);
		assert.match(rows[3]!, /^│     Other…\s+all models\s+│$/);
		assert.match(rows[4]!, /^╰─+╯$/);

		// Clicking the second row selects it: the model switches and inherits no scoped level.
		component.handleMouse(mouse({ type: "press", x: 4, y: 2, width, height: 5 }));
		component.handleMouse(mouse({ type: "click", x: 4, y: 2, width, height: 5 }));
		await settle();
		assert.deepEqual(hud.changes, ["model:openai-codex/gpt-6-astra"]);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("a scoped model with its own level applies that level after switching", async () => {
	const hud = installHud("medium", { scoped: [{ model: scopedFable, thinkingLevel: "high" }] });
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		editor.render(60);
		editor.handleMouse(mouse({ x: 40, y: 0 }));
		await settle();
		hud.popups[0]!.component.handleInput("\r");
		await settle();
		assert.deepEqual(hud.changes, ["model:anthropic/claude-fable-5", "thinking:high"]);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("Other opens Pi's model selector and switches it to the all scope", async () => {
	const hud = installHud("medium", { scoped: [{ model: scopedFable }] });
	await hud.fire("session_start");
	const scopes: string[] = [];
	fakeTui.focused = { setScope: (scope: string) => scopes.push(scope) };
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		editor.render(60);
		editor.handleMouse(mouse({ x: 40, y: 0 }));
		await settle();
		const popup = hud.popups[0]!.component;
		popup.handleInput("\x1b[B"); // down to Other…
		popup.handleInput("\r");
		await settle();
		assert.deepEqual(hud.actions, ["model"]);
		assert.deepEqual(scopes, ["all"]);
		assert.deepEqual(hud.changes, []);
	} finally {
		fakeTui.focused = null;
		await hud.fire("session_shutdown");
	}
});

test("clicking the thinking level pops up the model's supported levels with the current one checked", async () => {
	const hud = installHud("medium");
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		editor.render(60);
		editor.handleMouse(mouse({ x: 55, y: 0 }));
		await settle();
		assert.equal(hud.popups.length, 1);
		const width = popupWidth(thinkingPopupItems(["off", "minimal", "low", "medium", "high"], "medium"), 120);
		assert.equal((hud.popups[0]!.options as { overlayOptions: { width: number } }).overlayOptions.width, width);
		const rows = hud.popups[0]!.component.render(width).map(strip);
		assert.match(rows[0]!, /^╭ Thinking ─+ × ╮$/);
		assert.deepEqual(rows.slice(1, -1).map((row) => row.replace(/\s+/g, " ").trim()), [
			"│ off No reasoning │",
			"│ minimal Very brief reasoning (~1k tokens) │",
			"│ low Light reasoning (~2k tokens) │",
			"│ → ✓ medium Moderate reasoning (~8k tokens) │",
			"│ high Deep reasoning (~16k tokens) │",
		]);

		hud.popups[0]!.component.handleInput("\x1b[B");
		hud.popups[0]!.component.handleInput("\r");
		await settle();
		assert.deepEqual(hud.changes, ["thinking:high"]);
		assert.deepEqual(hud.actions, []);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("clicking the open popup's label closes it and the other label swaps popups", async () => {
	const hud = installHud("medium", { scoped: [{ model: scopedFable }] });
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		editor.render(60);
		editor.handleMouse(mouse({ x: 40, y: 0 }));
		await settle();
		assert.equal(hud.popups.length, 1);
		assert.equal(hud.popups[0]!.component.focused, true);

		editor.handleMouse(mouse({ x: 40, y: 0 }));
		await settle();
		assert.equal(hud.popups[0]!.component.focused, false);
		assert.equal(hud.popups.length, 1);

		editor.handleMouse(mouse({ x: 40, y: 0 }));
		await settle();
		editor.handleMouse(mouse({ x: 55, y: 0 }));
		await settle();
		assert.equal(hud.popups.length, 3);
		assert.equal(hud.popups[1]!.component.focused, false);
		assert.equal(hud.popups[2]!.component.focused, true);
		assert.match(strip(hud.popups[2]!.component.render(50)[0]!), /Thinking/);
		assert.deepEqual(hud.changes, []);
	} finally {
		await hud.fire("session_shutdown");
		// Tearing the chrome down takes an open popup with it.
		assert.equal(hud.popups[2]!.component.isClosed, true);
	}
});

test("a popup closes itself when something else takes focus", async () => {
	let result: string | undefined | "open" = "open";
	const popup = new ChromePopup("Model", [{ value: "a", label: "a" }], "a", (t) => t, { fg: (_c, t) => t }, (value) => { result = value; });
	popup.focused = true;
	popup.focused = false;
	assert.equal(result, "open");
	await Promise.resolve();
	assert.equal(result, undefined);
});

test("popup items and geometry", () => {
	const items = thinkingPopupItems(["off", "low", "xhigh"], "low");
	assert.deepEqual(items.map((item) => [item.value, item.label]), [["off", "  off"], ["low", "✓ low"], ["xhigh", "  xhigh"]]);

	const models = modelPopupItems([{ model: scopedFable as never }, { model: scopedAstra as never, thinkingLevel: "low" as never }], scopedAstra);
	assert.deepEqual(models.map((item) => [item.value, item.label, item.description]), [
		["anthropic/claude-fable-5", "  claude-fable-5", "anthropic"],
		["openai-codex/gpt-6-astra", "✓ gpt-6-astra", "openai-codex"],
		[OTHER_MODELS_VALUE, "  Other…", "all models"],
	]);

	// Wide enough for the longest label and description without truncation (SelectList only
	// draws descriptions above 40 columns), but never wider than the terminal.
	assert.equal(popupWidth(models, 120), Math.max(41, 2 + 16 + 2 + 18 + 2) + 2 + 2);
	assert.equal(popupWidth(models, 30), 30);
	assert.equal(popupWidth([{ value: "a", label: "a" }], 120), 2 + 1 + 2 + 0 + 2 + 2 + 2);

	// Right edge on the frame's right edge, bottom edge on the row above the frame; clamped to the terminal.
	assert.deepEqual(popupPosition({ screenX: 43, screenY: 30, x: 40, y: 0 }, 60, { width: 20, height: 5 }, { columns: 120, rows: 40 }), { row: 25, col: 43 });
	assert.deepEqual(popupPosition({ screenX: 43, screenY: 3, x: 40, y: 0 }, 60, { width: 80, height: 5 }, { columns: 70, rows: 40 }), { row: 0, col: 0 });
});

test("git status starts without waiting for the git-crypt config check", async () => {
	const calls: string[] = [];
	const config = deferred<{ code: number; stdout: string; stderr: string }>();
	const hud = installHud("medium", {
		exec: (command, args) => {
			calls.push(args[0]!);
			if (args[0] === "config") return config.promise;
			if (args[0] === "status") return Promise.resolve({ code: 0, stdout: " M file\n", stderr: "" });
			return Promise.resolve({ code: 0, stdout: " 1 file changed, 2 insertions(+), 1 deletion(-)\n", stderr: "" });
		},
	});
	await hud.fire("session_start");
	try {
		assert.deepEqual([...calls].sort(), ["config", "status"]);
		config.resolve({ code: 1, stdout: "", stderr: "" });
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual([...calls].sort(), ["config", "diff", "status"]);
		assert.match(hud.renderFooter(200), /\+2 -1/);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("without a UI the HUD never installs, so agent turns run no git or quota probes", async () => {
	const calls: string[] = [];
	const hud = installHud("medium", {
		oauth: true,
		hasUI: false,
		exec: async (command) => { calls.push(command); return { code: 0, stdout: "", stderr: "" }; },
	});
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async () => { calls.push("fetch"); return new Response("{}"); }) as typeof fetch;
	try {
		await hud.fire("session_start");
		await hud.fire("agent_end");
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(calls, []);
	} finally {
		globalThis.fetch = realFetch;
		await hud.fire("session_shutdown");
	}
});

test("git refreshes requested while one runs collapse into a single rerun", async () => {
	const statuses: Array<ReturnType<typeof deferred<{ code: number; stdout: string; stderr: string }>>> = [];
	const hud = installHud("medium", {
		exec: (_command, args) => {
			if (args[0] !== "status") return Promise.resolve({ code: 1, stdout: "", stderr: "" });
			const status = deferred<{ code: number; stdout: string; stderr: string }>();
			statuses.push(status);
			return status.promise;
		},
	});
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	await hud.fire("session_start");
	try {
		await hud.fire("agent_end");
		await hud.fire("agent_end");
		assert.equal(statuses.length, 1);
		statuses[0]!.resolve({ code: 0, stdout: "", stderr: "" });
		await settle();
		assert.equal(statuses.length, 2);
		statuses[1]!.resolve({ code: 0, stdout: "", stderr: "" });
		await settle();
		assert.equal(statuses.length, 2);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("keeps a subscription usage probe result even when other events fire while it is in flight", async () => {
	const originalFetch = globalThis.fetch;
	let releaseProbe!: () => void;
	const probeReleased = new Promise<void>((resolve) => { releaseProbe = resolve; });
	const requests: string[] = [];
	globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
		requests.push(String(url));
		assert.equal(new Headers(init?.headers).get("chatgpt-account-id"), "acct_123");
		await probeReleased;
		return Response.json({
			rate_limit: { primary_window: { used_percent: 37, limit_window_seconds: 7 * 24 * 60 * 60, reset_at: 4_102_444_800 } },
		});
	}) as typeof fetch;

	const hud = installHud("medium", { oauth: true });
	try {
		await hud.fire("session_start");
		const editor = hud.editorFactory()(fakeTui, {}, {});
		assert.doesNotMatch(editor.render(60).at(-1)!, /% left/);

		// A new prompt starts before the probe answers; the answer must still land.
		await hud.fire("agent_start");
		releaseProbe();
		await new Promise((resolve) => setTimeout(resolve, 0));

		assert.deepEqual(requests, ["https://chatgpt.com/backend-api/wham/usage"]);
		assert.match(editor.render(60).at(-1)!, /63% left ╯/);
	} finally {
		globalThis.fetch = originalFetch;
		await hud.fire("session_shutdown");
	}
});

test("discards a probe from the previous provider that finishes after a model switch", async () => {
	const originalFetch = globalThis.fetch;
	const codexProbe = deferred<void>();
	const anthropicProbe = deferred<void>();
	globalThis.fetch = (async (url: string | URL | Request) => {
		if (String(url).includes("chatgpt.com")) {
			await codexProbe.promise;
			return Response.json({ rate_limit: { primary_window: { used_percent: 37, limit_window_seconds: 604_800 } } });
		}
		await anthropicProbe.promise;
		return Response.json({ seven_day: { utilization: 20, resets_at: "2100-01-01T00:00:00Z" } });
	}) as typeof fetch;

	const hud = installHud("medium", { oauth: true });
	try {
		await hud.fire("session_start");
		const editor = hud.editorFactory()(fakeTui, {}, {});
		await hud.selectModel({ id: "claude-opus-5", provider: "anthropic", api: "anthropic-messages", contextWindow: 200_000, reasoning: true });

		anthropicProbe.resolve();
		await settle();
		assert.match(editor.render(60).at(-1)!, /80% left ╯/);

		// The older Codex probe answers last; it belongs to a provider no longer selected.
		codexProbe.resolve();
		await settle();
		assert.match(editor.render(60).at(-1)!, /80% left ╯/);
	} finally {
		globalThis.fetch = originalFetch;
		await hud.fire("session_shutdown");
	}
});

test("owns the press on a hotspot so a wrapped editor that captures presses cannot take the click", async () => {
	const hud = installHud("medium", { capturePress: true });
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		editor.render(60);

		assert.equal(editor.handleMouse(mouse({ type: "press", x: 40, y: 0 }))?.handled, true);
		assert.equal(editor.handleMouse(mouse({ type: "release", x: 40, y: 0 }))?.handled, true);
		assert.equal(editor.handleMouse(mouse({ type: "click", x: 40, y: 0 }))?.handled, true);
		assert.deepEqual(hud.actions, ["model"]);
		assert.equal(hud.forwarded.length, 0);

		// Presses elsewhere still reach the wrapped editor so it can capture its own gestures.
		assert.equal(editor.handleMouse(mouse({ type: "press", x: 5, y: 1 }))?.capture, true);
		assert.deepEqual(hud.forwarded.map((event) => [event.type, event.x, event.y]), [["press", 4, 1]]);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("clicking thinking off on a reasoning model still opens the thinking popup", async () => {
	const hud = installHud("off");
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		const top = editor.render(60)[0]!;
		assert.match(top, /gpt-5\.6-sol • thinking off ╮/);

		// " gpt-5.6-sol • thinking off " is 28 columns wide, so the label starts at column 32.
		editor.handleMouse(mouse({ x: 50, y: 0 }));
		await settle();
		assert.deepEqual(hud.actions, []);
		assert.match(strip(hud.popups[0]!.component.render(50)[1]!), /→ ✓ off/);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("a model without thinking support only exposes the model hotspot", async () => {
	const hud = installHud("medium", { reasoning: false });
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		editor.render(60);

		// " gpt-5.6-sol " is 13 columns wide, so the label starts at column 47.
		editor.handleMouse(mouse({ x: 50, y: 0 }));
		editor.handleMouse(mouse({ x: 58, y: 0 }));
		await settle();
		assert.deepEqual(hud.actions, ["model"]);
		assert.equal(hud.popups.length, 0);
		assert.equal(hud.forwarded.length, 1);
	} finally {
		await hud.fire("session_shutdown");
	}
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hover = (x: number, y = 0) => mouse({ type: "move", button: "none", x, y });

test("hovering a label opens its popup without taking focus; a click then pins it", async () => {
	const hud = installHud("medium", { scoped: [{ model: scopedFable }] });
	await hud.fire("session_start");
	fakeTui.focused = hud.fakeEditor;
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		editor.render(60);
		assert.deepEqual(editor.handleMouse(hover(40)), { handled: true, render: false });
		assert.equal(hud.popups.length, 0);
		await wait(HOVER_OPEN_DELAY_MS + 20);
		assert.equal(hud.popups.length, 1);
		const { component, options } = hud.popups[0]!;
		assert.equal((options as { overlayOptions: { nonCapturing: boolean } }).overlayOptions.nonCapturing, true);
		assert.equal(component.focused, false);
		assert.equal(fakeTui.focused, hud.fakeEditor);

		// Resting on the label does not reopen or re-render anything.
		editor.handleMouse(hover(41));
		await wait(HOVER_OPEN_DELAY_MS + 20);
		assert.equal(hud.popups.length, 1);

		editor.handleMouse(mouse({ x: 41, y: 0 }));
		await settle();
		assert.equal(hud.popups.length, 1);
		assert.equal(component.focused, true);
		assert.equal(fakeTui.focused, component);

		// Pinned: moving over the editor no longer dismisses it; keys navigate the list.
		editor.handleMouse(hover(10, 1));
		await settle();
		assert.equal(component.focused, true);
		component.handleInput("\r");
		await settle();
		assert.deepEqual(hud.changes, ["model:anthropic/claude-fable-5"]);
		assert.equal(fakeTui.focused, hud.fakeEditor);
	} finally {
		fakeTui.focused = null;
		await hud.fire("session_shutdown");
	}
});

test("a pointer merely crossing the label does not flash a popup", async () => {
	const hud = installHud("medium", { scoped: [{ model: scopedFable }] });
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		editor.render(60);
		editor.handleMouse(hover(40));
		editor.handleMouse(hover(20));
		await wait(HOVER_OPEN_DELAY_MS + 20);
		assert.equal(hud.popups.length, 0);
		// Moves elsewhere still reach the editor, translated like clicks.
		assert.deepEqual(hud.forwarded.map((event) => [event.type, event.x]), [["move", 19]]);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("a hover popup follows the pointer: swaps on the other label, closes on the editor, the popup's edge, or a keypress", async () => {
	const hud = installHud("medium", { scoped: [{ model: scopedFable }] });
	await hud.fire("session_start");
	fakeTui.focused = hud.fakeEditor;
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		editor.render(60);
		const open = async (x: number) => {
			editor.handleMouse(hover(x));
			await wait(HOVER_OPEN_DELAY_MS + 20);
			return hud.popups[hud.popups.length - 1]!.component;
		};
		const closedCount = () => hud.popups.filter((popup) => popup.component.isClosed).length;

		const model = await open(40);
		const thinking = await open(55);
		assert.equal(hud.popups.length, 2);
		assert.equal(model.isClosed, true);
		assert.match(strip(thinking.render(50)[0]!), /Thinking/);

		editor.handleMouse(hover(10, 1));
		assert.equal(thinking.isClosed, true);

		// Edge cells lead off-screen, where no events reach us: close after a grace period
		// unless the pointer comes back inside.
		const edgy = await open(40);
		edgy.handleMouse(mouse({ type: "move", button: "none", x: 0, y: 2, width: 40, height: 5 }));
		edgy.handleMouse(mouse({ type: "move", button: "none", x: 5, y: 2, width: 40, height: 5 }));
		await wait(HOVER_LEAVE_DELAY_MS + 20);
		assert.equal(edgy.isClosed, false);
		edgy.handleMouse(mouse({ type: "move", button: "none", x: 5, y: 0, width: 40, height: 5 }));
		await wait(HOVER_LEAVE_DELAY_MS + 20);
		assert.equal(edgy.isClosed, true);

		const typed = await open(40);
		editor.handleInput("x");
		assert.equal(typed.isClosed, true);
		assert.equal(closedCount(), hud.popups.length);
		assert.equal(fakeTui.focused, hud.fakeEditor);
		assert.deepEqual(hud.changes, []);
	} finally {
		fakeTui.focused = null;
		await hud.fire("session_shutdown");
	}
});

test("hover does not stack a popup on another extension's overlay, and never opens Pi's selector", async () => {
	const hud = installHud("medium");
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		editor.render(60);
		// No scope: a click goes to Pi's selector, but hovering must not.
		editor.handleMouse(hover(40));
		await wait(HOVER_OPEN_DELAY_MS + 20);
		assert.deepEqual(hud.actions, []);

		fakeTui.overlays = 1;
		editor.handleMouse(hover(55));
		await wait(HOVER_OPEN_DELAY_MS + 20);
		assert.equal(hud.popups.length, 0);
	} finally {
		fakeTui.overlays = 0;
		await hud.fire("session_shutdown");
	}
});

test("another extension can add its own label and popup to the chrome over pi.events", async () => {
	const hud = installHud("medium");
	const selected: string[] = [];
	// Registered before the HUD installs: the HUD asks for menus on install and the extension re-emits.
	hud.bus.on(CHROME_MENU_REQUEST_EVENT, () => {
		hud.bus.emit(CHROME_MENU_EVENT, {
			protocolVersion: 1,
			id: "pi-dial",
			label: "ultra",
			title: "Dial mode",
			items: [
				{ value: "medium", label: "medium", description: "balanced" },
				{ value: "ultra", label: "ultra", description: "everything" },
			],
			current: "ultra",
			onSelect: (value: string) => { selected.push(value); },
		});
	});
	await hud.fire("session_start");
	try {
		assert.ok(hud.emitted.includes(CHROME_MENU_REQUEST_EVENT));
		const editor = hud.editorFactory()(fakeTui, {}, {});
		const lines = editor.render(60);
		assert.match(strip(lines[0]!), /─ gpt-5\.6-sol • medium • ultra ╮$/);

		// " gpt-5.6-sol • medium • ultra " is 30 columns wide, so ultra starts at column 53.
		editor.handleMouse(mouse({ x: 54, y: 0 }));
		await settle();
		assert.equal(hud.popups.length, 1);
		const popup = hud.popups[0]!.component;
		const width = (hud.popups[0]!.options as { overlayOptions: { width: number } }).overlayOptions.width;
		const rows = popup.render(width).map(strip);
		assert.match(rows[0]!, /^╭ Dial mode ─+ × ╮$/);
		assert.deepEqual(rows.slice(1, -1).map((row) => row.replace(/\s+/g, " ").trim()), [
			"│ medium balanced │",
			"│ → ✓ ultra everything │",
		]);
		popup.handleInput("\x1b[A");
		popup.handleInput("\r");
		await settle();
		assert.deepEqual(selected, ["medium"]);
		assert.deepEqual(hud.changes, []);

		// Re-emitting with the same id replaces the menu; a removal drops the label.
		hud.bus.emit(CHROME_MENU_EVENT, { protocolVersion: 1, id: "pi-dial", label: "medium", items: [] });
		assert.match(strip(editor.render(60)[0]!), /• medium • medium ╮$/);
		// No rows any more: the label stays but is not a hotspot.
		editor.handleMouse(mouse({ x: 55, y: 0 }));
		await settle();
		assert.equal(hud.popups.length, 1);
		hud.bus.emit(CHROME_MENU_EVENT, { protocolVersion: 1, id: "pi-dial", remove: true });
		assert.match(strip(editor.render(60)[0]!), /─ gpt-5\.6-sol • medium ╮$/);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("speed statuses promote supported tiers but retain backend reports and unsupported diagnostics in the footer", async () => {
	const hud = installHud("medium");
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		for (const [status, prefix, footerText] of [
			["⚡ fast", "↯ fast • ", ""],
			["\x1b[33m⚡\x1b[0m\x1b[2m fast\x1b[0m", "↯ fast • ", ""],
			["⚡ fast (reported: priority)", "↯ fast • ", "reported: priority"],
			["⚡ ultrafast", "↯ ultrafast • ", ""],
			["⚡ ultrafast (reported: default)", "↯ ultrafast • ", "reported: default"],
			["⚡ n/a", "", "n/a"],
			["⚡ fast n/a", "", "n/a"],
			["⚡ ultrafast n/a", "", "n/a"],
		]) {
			hud.statuses.set("fast-mode", status);
			const footer = hud.renderFooter(200);
			assert.ok(strip(editor.render(80)[0]!).endsWith(` ${prefix}gpt-5.6-sol • medium ╮`));
			if (footerText) assert.ok(footer.includes(footerText));
			else assert.doesNotMatch(footer, /fast/);
		}
		hud.bus.emit(CHROME_MENU_EVENT, { protocolVersion: 1, id: "fast-mode", label: "↯ ultrafast n/a" });
		assert.doesNotMatch(hud.renderFooter(200), /n\/a/);
		assert.match(strip(editor.render(80)[0]!), /↯ ultrafast n\/a • gpt-5\.6-sol/);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("provider request speed is a fallback until a controller publishes a status", async () => {
	const hud = installHud("medium");
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		for (const [payload, prefix] of [
			[{ service_tier: "ultrafast" }, "↯ ultrafast • "],
			[{ service_tier: "priority" }, "↯ fast • "],
			[{ speed: "fast" }, "↯ fast • "],
			[{ service_tier: "default" }, ""],
		]) {
			await hud.fire("before_provider_request", { payload });
			assert.ok(strip(editor.render(80)[0]!).endsWith(` ${prefix}gpt-5.6-sol • medium ╮`));
		}
		await hud.fire("before_provider_request", { payload: { service_tier: "ultrafast" } });
		await hud.fire("model_select");
		assert.doesNotMatch(strip(editor.render(80)[0]!), /↯/);
		hud.statuses.set("fast-mode", "⚡ fast n/a");
		hud.renderFooter(200);
		await hud.fire("before_provider_request", { payload: { service_tier: "ultrafast" } });
		assert.doesNotMatch(strip(editor.render(80)[0]!), /↯/);
		hud.statuses.delete("fast-mode");
		hud.renderFooter(200);
		assert.doesNotMatch(strip(editor.render(80)[0]!), /↯/);
	} finally {
		await hud.fire("session_shutdown");
	}
});

for (const modes of [["off", "fast"], ["off", "fast", "ultrafast"]]) {
	test(`speed clicks delegate the ${modes.length}-mode cycle; hover offers only the published choices`, async () => {
		const hud = installHud("medium");
		await hud.fire("session_start");
		if (modes.length === 3) await hud.selectModel(scopedAstra);
		let mode = modes.at(-1)!;
		let clicks = 0;
		const publish = () => hud.bus.emit(CHROME_MENU_EVENT, {
			protocolVersion: 1, id: "fast-mode", title: "Speed",
			label: mode === "off" ? "standard" : `↯ ${mode}`,
			items: modes.map((value) => ({ value, label: value === "off" ? "Standard" : value === "fast" ? "Fast" : "Ultrafast" })),
			current: mode,
			onClick: () => { clicks++; mode = modes[(modes.indexOf(mode) + 1) % modes.length]!; publish(); },
			onSelect: (value: string) => { mode = value; publish(); },
		});
		publish();
		try {
			const editor = hud.editorFactory()(fakeTui, {}, {});
			const atLabel = (type: "click" | "move") => {
				const line = strip(editor.render(80)[0]!);
				return mouse({ type, button: type === "move" ? "none" : "left", x: line.indexOf(mode === "off" ? "standard" : `↯ ${mode}`) + 2, y: 0, width: 80 });
			};
			// A mouse always reports motion onto the label before it can click there.
			editor.handleMouse(atLabel("move"));
			editor.handleMouse(atLabel("click"));
			await settle();
			assert.equal(mode, "off");
			assert.equal(hud.popups.length, 0);
			editor.handleMouse(atLabel("move"));
			editor.handleMouse(atLabel("click"));
			await wait(HOVER_OPEN_DELAY_MS + 20);
			assert.equal(mode, "fast");
			assert.equal(hud.popups.length, 0, "click cancels a pending hover menu");
			editor.handleMouse(atLabel("move"));
			await wait(HOVER_OPEN_DELAY_MS + 20);
			assert.equal(hud.popups.length, 1);
			assert.equal(hud.popups[0]!.component.focused, false);
			editor.handleMouse(atLabel("click"));
			await settle();
			assert.equal(mode, modes.length === 3 ? "ultrafast" : "off");
			assert.equal(hud.popups[0]!.component.isClosed, true, "click cycles rather than pinning a preview");
			editor.handleMouse(atLabel("move"));
			await wait(HOVER_OPEN_DELAY_MS + 20);
			const popup = hud.popups.at(-1)!.component;
			assert.equal(popup.render(50).length, modes.length + 2);
			popup.handleMouse(mouse({ x: 5, y: 2, width: 50, height: modes.length + 2 }));
			await settle();
			assert.equal(mode, "fast", "the hover menu still selects an explicit mode");
			assert.equal(clicks, 3, "row selection does not invoke the direct click callback");
			hud.bus.emit(CHROME_MENU_EVENT, { protocolVersion: 1, id: "info", label: "3 tabs" });
			hud.statuses.set("fast-mode", "⚡ fast (reported: default)");
			assert.match(hud.renderFooter(200), /reported: default/);
			assert.ok(strip(editor.render(80)[0]!).endsWith(` ↯ fast • ${hud.createCtx().model.id} • medium • 3 tabs ╮`));
			hud.statuses.set("fast-mode", "⚡ fast");
			assert.doesNotMatch(hud.renderFooter(200), /fast/);
		} finally {
			await hud.fire("session_shutdown");
		}
	});
}

test("direct-click-only labels are hotspots and callback failures are reported", async () => {
	const hud = installHud("medium");
	await hud.fire("session_start");
	hud.bus.emit(CHROME_MENU_EVENT, { protocolVersion: 1, id: "fast-mode", label: "standard", onClick: async () => { throw new Error("toggle failed"); } });
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		const line = strip(editor.render(80)[0]!);
		editor.handleMouse(mouse({ x: line.indexOf("standard") + 2, y: 0, width: 80 }));
		await settle();
		assert.deepEqual(hud.notices, ["toggle failed"]);
		assert.equal(hud.popups.length, 0);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("a label without rows is informational only, and malformed menus are ignored", async () => {
	const hud = installHud("medium");
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		hud.bus.emit(CHROME_MENU_EVENT, { protocolVersion: 1, id: "info", label: "3 tabs" });
		hud.bus.emit(CHROME_MENU_EVENT, { protocolVersion: 2, id: "future", label: "nope", items: [] });
		hud.bus.emit(CHROME_MENU_EVENT, { protocolVersion: 1, id: "", label: "nope" });
		hud.bus.emit(CHROME_MENU_EVENT, { protocolVersion: 1, id: "bad", label: 42 });
		hud.bus.emit(CHROME_MENU_EVENT, { protocolVersion: 1, id: "bad-click", label: "nope", onClick: "nope" });
		const line = strip(editor.render(60)[0]!);
		assert.match(line, /─ gpt-5\.6-sol • medium • 3 tabs ╮$/);
		assert.doesNotMatch(line, /nope/);
		// " gpt-5.6-sol • medium • 3 tabs " is 31 columns wide, so "3 tabs" starts at column 52.
		editor.handleMouse(mouse({ x: 54, y: 0 }));
		await settle();
		assert.equal(hud.popups.length, 0);
		assert.deepEqual(hud.forwarded.map((event) => event.x), [53]);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("an extension can append rows to the built-in model popup and receives their selection", async () => {
	const hud = installHud("medium", { scoped: [{ model: scopedFable }] });
	await hud.fire("session_start");
	const selected: string[] = [];
	let mode = "high";
	hud.bus.emit(CHROME_MENU_EVENT, {
		protocolVersion: 1,
		id: "pi-dial",
		extend: "model",
		items: () => [{ value: "ultra", label: `Mode: ${mode}`, description: "pi-dial" }],
		current: () => mode,
		onSelect: async (value: string) => { mode = value; selected.push(value); },
	});
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		assert.match(strip(editor.render(60)[0]!), /─ gpt-5\.6-sol • medium ╮$/);
		editor.handleMouse(mouse({ x: 40, y: 0 }));
		await settle();
		const popup = hud.popups[0]!.component;
		const rows = popup.render(50).map(strip).slice(1, -1).map((row) => row.replace(/\s+/g, " ").trim());
		assert.deepEqual(rows, ["│ → claude-fable-5 anthropic │", "│ Other… all models │", "│ Mode: high pi-dial │"]);
		popup.handleInput("\x1b[B");
		popup.handleInput("\x1b[B");
		popup.handleInput("\r");
		await settle();
		assert.deepEqual(selected, ["ultra"]);
		assert.deepEqual(hud.changes, []);
		assert.deepEqual(hud.actions, []);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("chrome menu payloads are validated", () => {
	assert.equal(parseChromeMenu({ protocolVersion: 1, id: "x", extend: "footer" }), undefined);
	assert.equal(parseChromeMenu({ protocolVersion: 1, id: "x", onSelect: "nope" }), undefined);
	assert.equal(parseChromeMenu({ protocolVersion: 1, id: "x", onDeselect: "nope" }), undefined);
	assert.deepEqual(parseChromeMenu({ protocolVersion: 1, id: "x", remove: true }), { protocolVersion: 1, id: "x", remove: true });
	const parsed = parseChromeMenu({ protocolVersion: 1, id: "x", label: "L", items: [{ value: "a", label: "A" }, { value: 1, label: "bad" }, "junk"] });
	assert.deepEqual(parsed, { protocolVersion: 1, id: "x", label: "L", items: [{ value: "a", label: "A" }] });
});

test("a pending hover open follows the pointer to the label it ends on", async () => {
	const hud = installHud("medium", { scoped: [{ model: scopedFable }] });
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		editor.render(60);
		// Sliding from the model id onto the thinking level within the delay opens thinking, once.
		editor.handleMouse(hover(40));
		await wait(HOVER_OPEN_DELAY_MS / 2);
		editor.handleMouse(hover(55));
		await wait(HOVER_OPEN_DELAY_MS + 20);
		assert.equal(hud.popups.length, 1);
		assert.match(strip(hud.popups[0]!.component.render(50)[0]!), /Thinking/);

		// Sliding to the model id and back onto the open popup's label cancels the swap.
		editor.handleMouse(hover(40));
		await wait(HOVER_OPEN_DELAY_MS / 2);
		editor.handleMouse(hover(55));
		await wait(HOVER_OPEN_DELAY_MS + 20);
		assert.equal(hud.popups.length, 1);
		assert.equal(hud.popups[0]!.component.isClosed, false);
	} finally {
		await hud.fire("session_shutdown");
	}
});

/** Serve a Codex usage probe: half the week gone at 37% used, 80% of the 5-hour window gone at 90%. */
function serveUsageProbe() {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async () => Response.json({
		rate_limit: {
			primary_window: { used_percent: 90, limit_window_seconds: 5 * 3600, reset_at: (Date.now() + 3600 * 1000 - 1000) / 1000 },
			secondary_window: { used_percent: 37, limit_window_seconds: 7 * 24 * 3600, reset_at: (Date.now() + 84 * 3600 * 1000 - 1000) / 1000 },
		},
	})) as typeof fetch;
	return () => { globalThis.fetch = originalFetch; };
}

test("the quota label on the bottom border opens a read-only usage popup on hover, pinned by a click, closed by Escape", async () => {
	const restoreFetch = serveUsageProbe();
	const hud = installHud("medium", { oauth: true });
	fakeTui.focused = hud.fakeEditor;
	try {
		await hud.fire("session_start");
		await settle();
		const editor = hud.editorFactory()(fakeTui, {}, {});
		const lines = editor.render(60);
		assert.match(strip(lines[2]!), /─ 63% left ╯$/);

		// " 63% left " is 10 columns wide, so the label spans columns 50-57 of the bottom border.
		editor.handleMouse(hover(49, 2));
		assert.deepEqual(hud.forwarded.map((event) => [event.x, event.y]), [[48, 2]], "the border itself is not a hotspot");
		assert.deepEqual(editor.handleMouse(mouse({ type: "move", button: "none", x: 52, y: 2, screenX: 55, screenY: 30 })), { handled: true, render: false });
		await wait(HOVER_OPEN_DELAY_MS + 20);
		assert.equal(hud.popups.length, 1);
		const { component, options } = hud.popups[0]!;
		const overlay = (options as { overlayOptions: { row: number; width: number; nonCapturing: boolean } }).overlayOptions;
		assert.equal(overlay.nonCapturing, true);
		assert.equal(overlay.row, 26, "the four-row popup ends directly above the usage label");
		assert.equal(fakeTui.focused, hud.fakeEditor);
		const rows = component.render(overlay.width).map(strip);
		assert.equal(rows.length, 4);
		assert.match(rows[0]!, /^╭ Usage ─+╮$/);
		assert.equal(rows[1], "│ Weekly:  37% used (13% behind) | resets in 3d12h │");
		assert.equal(rows[2], "│ 5h:      90% used (10% ahead)  | resets in 1h00m │");

		editor.handleMouse(mouse({ x: 52, y: 2 }));
		await settle();
		assert.equal(fakeTui.focused, component);
		assert.equal(component.isClosed, false);
		component.handleInput("\x1b");
		await settle();
		assert.equal(component.isClosed, true);
		assert.equal(fakeTui.focused, hud.fakeEditor);
		assert.deepEqual(hud.changes, []);
		assert.deepEqual(hud.actions, []);
	} finally {
		fakeTui.focused = null;
		restoreFetch();
		await hud.fire("session_shutdown");
	}
});

test("the session-cost label has no popup: clicks on it reach the editor", async () => {
	const hud = installHud("medium");
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		assert.match(strip(editor.render(60)[2]!), /─ \$0\.000 ╯$/);
		editor.handleMouse(mouse({ x: 54, y: 2 }));
		await settle();
		assert.equal(hud.popups.length, 0);
		assert.deepEqual(hud.forwarded.map((event) => [event.x, event.y]), [[53, 2]]);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("response headers feed both windows: Anthropic as 0-1 fractions, Codex by window length", async () => {
	const hud = installHud("medium", { oauth: true });
	const fire = async (headers: Record<string, string>) => {
		const ctx = hud.createCtx();
		for (const handler of hud.handlers.get("after_provider_response") ?? []) await handler({ headers }, ctx);
	};
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		await fire({
			"x-codex-primary-used-percent": "90",
			"x-codex-primary-window-minutes": "300",
			"x-codex-primary-reset-at": String(Math.floor(Date.now() / 1000) + 3600 - 1),
			"x-codex-secondary-used-percent": "37",
			"x-codex-secondary-window-minutes": "10080",
			"x-codex-secondary-reset-at": String(Math.floor(Date.now() / 1000) + 84 * 3600 - 1),
		});
		assert.match(strip(editor.render(60)[2]!), /─ 63% left ╯$/);
		editor.handleMouse(mouse({ x: 52, y: 2 }));
		await settle();
		let rows = hud.popups.at(-1)!.component.render(80).map(strip);
		assert.match(rows[1]!, /^│ Weekly:  37% used \(13% behind\) \| resets in 3d12h/);
		assert.match(rows[2]!, /^│ 5h:      90% used \(10% ahead\)  \| resets in 1h00m/);
		hud.popups.at(-1)!.component.close(undefined);
		await settle();

		await hud.selectModel({ id: "claude-opus-5", provider: "anthropic", api: "anthropic-messages", contextWindow: 1_000_000, reasoning: true });
		await fire({
			"anthropic-ratelimit-unified-5h-utilization": "0.28",
			"anthropic-ratelimit-unified-5h-reset": String(Math.floor(Date.now() / 1000) + 3600 - 1),
			"anthropic-ratelimit-unified-7d-utilization": "0.19",
			"anthropic-ratelimit-unified-7d-reset": String(Math.floor(Date.now() / 1000) + 84 * 3600 - 1),
			"anthropic-ratelimit-unified-status": "allowed",
		});
		assert.match(strip(editor.render(60)[2]!), /─ 81% left ╯$/);
		editor.handleMouse(mouse({ x: 52, y: 2 }));
		await settle();
		rows = hud.popups.at(-1)!.component.render(80).map(strip);
		assert.match(rows[1]!, /^│ Weekly:  19% used \(31% behind\) \| resets in 3d12h/);
		assert.match(rows[2]!, /^│ 5h:      28% used \(52% behind\) \| resets in 1h00m/);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("extension statuses yield to the weekly reset countdown instead of pushing it off the footer", async () => {
	const hud = installHud("medium", { oauth: true });
	await hud.fire("session_start");
	try {
		const ctx = hud.createCtx();
		for (const handler of hud.handlers.get("after_provider_response") ?? []) {
			await handler({ headers: {
				"x-codex-primary-used-percent": "49",
				"x-codex-primary-window-minutes": "10080",
				"x-codex-primary-reset-at": String(Math.floor(Date.now() / 1000) + (4 * 24 + 17) * 3600 + 30 * 60),
			} }, ctx);
		}
		hud.statuses.set("mcp", "🔌 MCP: 19 servers enabled");
		hud.statuses.set("google", "Google Workspace: 2 accounts connected");
		hud.statuses.set("micro", "micro ○ idle (offline)");

		// Roomy: everything, in order.
		assert.equal(
			hud.renderFooter(170),
			"░░░░░░ ? ?/272k │ /tmp (main) 🔌 MCP: 19 servers enabled • Google Workspace: 2 accounts connected • micro ○ idle (offline) • openai-codex weekly reset in 4d18h",
		);
		// One column short of everything: the countdown stays and the last status goes.
		assert.equal(
			hud.renderFooter(160),
			"░░░░░░ ? ?/272k │ /tmp (main) 🔌 MCP: 19 servers enabled • Google Workspace: 2 accounts connected • openai-codex weekly reset in 4d18h",
		);
		// A status that does not fit is skipped; a later, shorter one still shows.
		assert.equal(
			hud.renderFooter(130),
			"░░░░░░ ? ?/272k │ /tmp (main) 🔌 MCP: 19 servers enabled • micro ○ idle (offline) • openai-codex weekly reset in 4d18h",
		);
		assert.equal(hud.renderFooter(100), "░░░░░░ ? ?/272k │ /tmp (main) 🔌 MCP: 19 servers enabled • openai-codex weekly reset in 4d18h");
		// No status fits: the HUD's own detail is still there, in full.
		assert.equal(hud.renderFooter(70), "░░░░░░ ? ?/272k │ /tmp (main) openai-codex weekly reset in 4d18h");
		// Compact tier: bare countdown, still ahead of any status.
		assert.equal(hud.renderFooter(50), "░░░░░░ ? ? │ /tmp (main) 4d18h");
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("shows the point where Pi's own compaction triggers as the context window", async () => {
	writeGlobalSettings({
		compaction: {
			reserveTokens: 16_384,
			modelOverrides: { "openai-codex/gpt-5.6-sol": { reserveTokens: 22_000 } },
		},
	});
	const hud = installHud("medium", {});
	await hud.fire("session_start");
	try {
		assert.equal(hud.renderFooter(80), "░░░░░░ ? ?/250k↓ │ /tmp (main) openai-codex");
	} finally {
		writeGlobalSettings(NO_COMPACTION_SETTINGS);
		await hud.fire("session_shutdown");
	}
});

test("a tap, which arrives with no pointer motion, opens the speed choices instead of cycling", async () => {
	const hud = installHud("medium");
	await hud.fire("session_start");
	let mode = "fast";
	let clicks = 0;
	const publish = () => hud.bus.emit(CHROME_MENU_EVENT, {
		protocolVersion: 1, id: "fast-mode", title: "Speed", label: mode === "off" ? "standard" : `↯ ${mode}`,
		items: [{ value: "off", label: "Standard" }, { value: "fast", label: "Fast" }],
		current: mode,
		onClick: () => { clicks++; },
		onSelect: (value: string) => { mode = value; publish(); },
	});
	publish();
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		const line = strip(editor.render(80)[0]!);
		editor.handleMouse(mouse({ x: line.indexOf("↯ fast") + 2, y: 0, width: 80 }));
		await settle();
		assert.equal(clicks, 0);
		assert.equal(hud.popups.length, 1);
		const popup = hud.popups[0]!.component;
		assert.equal(popup.focused, true);
		assert.deepEqual(popup.render(30).map(strip).slice(1, -1).map((row) => row.replace(/\s+/g, " ").trim()), ["│ Standard │", "│ → ✓ Fast │"]);
		popup.handleMouse(mouse({ x: 5, y: 1, width: 30, height: 4 }));
		await settle();
		assert.equal(mode, "off");
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("a pinned popup shows a close control and a tap on it closes the popup; a hover preview has none", async () => {
	const hud = installHud("medium");
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		editor.render(60);
		editor.handleMouse(mouse({ type: "move", button: "none", x: 55, y: 0 }));
		await wait(HOVER_OPEN_DELAY_MS + 20);
		const preview = hud.popups[0]!.component;
		const width = (hud.popups[0]!.options as { overlayOptions: { width: number } }).overlayOptions.width;
		assert.match(strip(preview.render(width)[0]!), /^╭ Thinking ─+╮$/);
		editor.handleMouse(mouse({ x: 55, y: 0 }));
		assert.match(strip(preview.render(width)[0]!), /^╭ Thinking ─+ × ╮$/);

		// The row below the control is an ordinary list row, not a second close target.
		preview.handleMouse(mouse({ x: width - 3, y: 0, width, height: 9 }));
		await settle();
		assert.equal(preview.isClosed, true);
		assert.deepEqual(hud.changes, []);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("a press outside a pinned popup closes it; presses inside it or on a label do not", async () => {
	const hud = installHud("medium");
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		editor.render(60);
		// The editor frame starts at screen column 3, row 30; the thinking label is at x 52-57.
		editor.handleMouse(mouse({ x: 55, y: 0, screenX: 58, screenY: 30 }));
		await settle();
		const popup = hud.popups[0]!.component;
		const { row, col, width } = (hud.popups[0]!.options as { overlayOptions: { row: number; col: number; width: number } }).overlayOptions;
		press(col + 2, row + 1);
		press(3 + 40, 30);
		await settle();
		assert.equal(popup.isClosed, false);
		// Pointer motion and wheel reports are not presses.
		process.stdin.emit("data", "\x1b[<35;1;1M\x1b[<64;1;1M\x1b[<0;1;1m");
		assert.equal(popup.isClosed, false);
		press(10, 5);
		assert.equal(popup.isClosed, true);
		await settle();
		assert.equal(process.stdin.listenerCount("data"), 0);
		assert.deepEqual(hud.changes, []);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("a hover preview ignores presses elsewhere, as before", async () => {
	const hud = installHud("medium");
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		editor.render(60);
		editor.handleMouse(mouse({ type: "move", button: "none", x: 55, y: 0 }));
		await wait(HOVER_OPEN_DELAY_MS + 20);
		press(10, 5);
		assert.equal(hud.popups[0]!.component.isClosed, false);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("a narrow footer stays on one row: the session label truncates first, then the path goes", async () => {
	const hud = installHud("medium", { cwd: "/srv/projects/pi-session-hud", sessionName: "Make the HUD work on a phone" });
	await hud.fire("session_start");
	try {
		assert.equal(hud.renderFooter(80), "░░░░░░ ? ? │ /srv/projects/pi-session-hud (main) | Make the HUD work on a phone");
		assert.equal(hud.renderFooter(60), "░░░░░░ ? ? │ /srv/projects/pi-session-hud (main) | Make th…");
		// The path alone no longer fits beside the context bar, so the branch stands in for it.
		assert.equal(hud.renderFooter(44), "░░░░░░ ? ? │ (main) | Make the HUD work on…");
		assert.equal(hud.renderFooter(20), "░░░░░░ ? ? │ (main…");
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("a popup keeps its place above the editor when the terminal resizes, as when a phone keyboard opens", async () => {
	const hud = installHud("medium");
	await hud.fire("session_start");
	const full = { ...fakeTui.terminal };
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		editor.render(60);
		// The editor frame starts at screen column 3, row 30 of 40; the thinking label is at x 52-57.
		editor.handleMouse(mouse({ x: 55, y: 0, screenX: 58, screenY: 30 }));
		await settle();
		const popup = hud.popups[0]!.component;
		const placed = (hud.popups[0]!.options as { overlayOptions: { row: number; col: number; width: number } }).overlayOptions;
		const before = { ...placed };
		popup.render(before.width);
		assert.deepEqual({ ...placed }, before);

		// The keyboard takes 21 rows: the editor moves up with the bottom of the terminal, and so does the popup.
		fakeTui.terminal.rows = full.rows - 21;
		popup.render(before.width);
		assert.equal(placed.row, before.row - 21);
		assert.equal(placed.col, before.col);

		// Presses are judged against where the popup is now, not where it opened.
		press(before.col + 2, before.row - 21 + 1);
		assert.equal(popup.isClosed, false);
		press(before.col + 2, before.row + 1);
		assert.equal(popup.isClosed, true);
	} finally {
		fakeTui.terminal.rows = full.rows;
		await hud.fire("session_shutdown");
	}
});

const sheetRows = (component: { render(width: number): string[] }, width: number) =>
	component.render(width).map((row) => strip(row).replace(/\s+/g, " ").trim());

test("on a narrow editor a tap anywhere on the top border opens every setting in one sheet", async () => {
	const hud = installHud("medium", { scoped: [{ model: scopedFable }, { model: scopedAstra }] });
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		const width = SHEET_MAX_WIDTH - 10;
		editor.render(width);
		// The editor frame starts at screen column 0, row 30. The tap lands on bare border.
		editor.handleMouse(mouse({ x: 4, y: 0, screenX: 4, screenY: 30, width }));
		await settle();
		assert.equal(hud.popups.length, 1);
		assert.equal(hud.forwarded.length, 0);
		const { component, options } = hud.popups[0]!;
		assert.deepEqual(options, { overlay: true, overlayOptions: { row: 30 - 12, col: 0, width, nonCapturing: false } });
		const rows = sheetRows(component, width);
		assert.match(rows[0]!, /^╭─+ × ╮$/);
		assert.match(rows.at(-1)!, /^╰─+╯$/);
		assert.deepEqual(rows.slice(1, -1), [
			"│ Model │",
			"│ → claude-fable-5 anthropic │",
			"│ gpt-6-astra openai-codex │",
			"│ Other… all models │",
			"│ Thinking │",
			"│ off No reasoning │",
			"│ minimal Very brief reasoning (~1k tokens) │",
			"│ low Light reasoning (~2k tokens) │",
			"│ ✓ medium Moderate reasoning (~8k tokens) │",
			"│ high Deep reasoning (~16k tokens) │",
		]);

		// A section title is not a row; the row under it is.
		component.handleMouse(mouse({ x: 6, y: 5, width, height: 12 }));
		assert.equal(component.isClosed, false);
		component.handleMouse(mouse({ x: 6, y: 10, width, height: 12 }));
		await settle();
		assert.deepEqual(hud.changes, ["thinking:high"]);

		// A tap on a label opens the sheet too, and a row from another section applies there.
		const line = strip(editor.render(width)[0]!);
		editor.handleMouse(mouse({ x: line.indexOf("medium") + 1, y: 0, screenY: 30, width }));
		await settle();
		assert.ok(hud.popups[1]!.component instanceof ChromeSheet);
		hud.popups[1]!.component.handleMouse(mouse({ x: 6, y: 3, width, height: 12 }));
		await settle();
		assert.deepEqual(hud.changes, ["thinking:high", "model:openai-codex/gpt-6-astra"]);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("a label the pointer hovered first keeps its own popup on a narrow editor; a wide border is not a target", async () => {
	const hud = installHud("medium");
	await hud.fire("session_start");
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		const width = SHEET_MAX_WIDTH - 10;
		const at = strip(editor.render(width)[0]!).indexOf("medium") + 1;
		editor.handleMouse(mouse({ type: "move", button: "none", x: at, y: 0, width }));
		editor.handleMouse(mouse({ x: at, y: 0, width }));
		await settle();
		assert.ok(hud.popups[0]!.component instanceof ChromePopup);
		hud.popups[0]!.component.close(undefined);

		// Hovering bare border previews nothing.
		editor.handleMouse(mouse({ type: "move", button: "none", x: 4, y: 0, width }));
		await wait(HOVER_OPEN_DELAY_MS + 20);
		assert.equal(hud.popups.length, 1);

		editor.render(SHEET_MAX_WIDTH);
		const forwarded = hud.forwarded.length;
		editor.handleMouse(mouse({ x: 4, y: 0, width: SHEET_MAX_WIDTH }));
		await settle();
		assert.equal(hud.popups.length, 1);
		assert.equal(hud.forwarded.length, forwarded + 1);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("a sheet taller than the room above the editor scrolls by wheel and refits when the terminal resizes", async () => {
	const hud = installHud("medium", { scoped: [{ model: scopedFable }, { model: scopedAstra }] });
	await hud.fire("session_start");
	const full = { ...fakeTui.terminal };
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		const width = SHEET_MAX_WIDTH - 10;
		editor.render(width);
		// Editor at row 30 of 40. With the keyboard up the terminal has 19 rows and the editor is at
		// row 9, leaving 7 of the sheet's 10 lines.
		editor.handleMouse(mouse({ x: 4, y: 0, screenY: 30, width }));
		await settle();
		const { component } = hud.popups[0]!;
		const placed = (hud.popups[0]!.options as { overlayOptions: { row: number } }).overlayOptions;
		fakeTui.terminal.rows = 19;
		let rows = sheetRows(component, width);
		assert.equal(rows.length, 9);
		assert.equal(placed.row, 0);
		assert.equal(rows[1], "│ Model │");
		assert.match(rows.at(-1)!, /^╰ ↓ 3 more ─+╯$/);

		// A finger drag arrives as wheel events; a flick sends far more than there are rows.
		for (let i = 0; i < 40; i++) component.handleMouse(mouse({ type: "wheel", button: "none", wheelDelta: 1, x: 6, y: 3, width, height: 9 }));
		rows = sheetRows(component, width);
		assert.equal(rows[7], "│ high Deep reasoning (~16k tokens) │");
		assert.match(rows.at(-1)!, /^╰ ↑ 3 more ─+╯$/);
		// Rows are picked by where they are drawn now.
		component.handleMouse(mouse({ x: 6, y: 7, width, height: 9 }));
		await settle();
		assert.deepEqual(hud.changes, ["thinking:high"]);
	} finally {
		fakeTui.terminal.rows = full.rows;
		await hud.fire("session_shutdown");
	}
});

test("the sheet is keyboard navigable: arrows skip section titles, Enter picks, Escape closes", () => {
	const picked: Array<string | undefined> = [];
	const sections = [
		{ target: "model" as const, title: "Model", items: [{ value: "a", label: "  a" }] },
		{ target: "thinking" as const, title: "Thinking", items: [{ value: "low", label: "  low" }, { value: "high", label: "  high" }] },
	];
	const sheet = new ChromeSheet(sections, () => 10, (text) => text, { fg: (_color, text) => text }, (value) => picked.push(value));
	sheet.handleInput("\x1b[A");
	sheet.handleInput("\x1b[B");
	assert.equal(sheetRows(sheet, 30)[4], "│ → low │");
	sheet.handleInput("\x1b[B");
	sheet.handleInput("\x1b[B");
	sheet.handleInput("\r");
	assert.deepEqual(picked, ["1:1"]);

	const dismissed: Array<string | undefined> = [];
	new ChromeSheet(sections, () => 10, (text) => text, { fg: (_color, text) => text }, (value) => dismissed.push(value)).handleInput("\x1b");
	assert.deepEqual(dismissed, [undefined]);
});

test("the sheet lists the model first, then what depends on it; a speed menu that is withdrawn leaves no section", async () => {
	const hud = installHud("medium", { scoped: [{ model: scopedFable }] });
	await hud.fire("session_start");
	hud.bus.emit(CHROME_MENU_EVENT, { protocolVersion: 1, id: "fast-mode", title: "Speed", label: "standard", current: "off", items: [{ value: "off", label: "Standard" }, { value: "fast", label: "Fast" }] });
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		const width = SHEET_MAX_WIDTH - 10;
		const titles = async () => {
			// The border still reads speed first.
			editor.render(width);
			editor.handleMouse(mouse({ x: 4, y: 0, screenY: 30, width }));
			await settle();
			const sheet = hud.popups.at(-1)!.component;
			const rows = sheetRows(sheet, width).filter((row) => /^│ (Model|Speed|Thinking) │$/.test(row));
			sheet.close(undefined);
			await settle();
			return rows;
		};
		assert.match(strip(editor.render(width)[0]!), /─ standard • gpt-5\.6-sol • medium ╮$/);
		assert.deepEqual(await titles(), ["│ Model │", "│ Speed │", "│ Thinking │"]);
		// What a speed controller does when the current model has no speed choices.
		hud.bus.emit(CHROME_MENU_EVENT, { protocolVersion: 1, id: "fast-mode", remove: true });
		assert.deepEqual(await titles(), ["│ Model │", "│ Thinking │"]);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("an extension row can stand in for the thinking level: it is the current row and the border label, until a level is picked", async () => {
	const hud = installHud("medium");
	await hud.fire("session_start");
	let persistent = false;
	const calls: string[] = [];
	const publish = () => hud.bus.emit(CHROME_MENU_EVENT, {
		protocolVersion: 1,
		id: "persistent",
		extend: "thinking",
		items: () => [{ value: "persistent", label: "persistent", description: "Works until done" }],
		current: () => persistent ? "persistent" : undefined,
		onSelect: () => { calls.push("select"); persistent = true; publish(); },
		onDeselect: () => { calls.push("deselect"); persistent = false; publish(); },
	});
	publish();
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		const open = async () => {
			const at = strip(editor.render(60)[0]!).lastIndexOf(" • ") + 4;
			editor.handleMouse(mouse({ x: at, y: 0 }));
			await settle();
			const popup = hud.popups.at(-1)!.component;
			return { popup, rows: popup.render(60).map(strip).slice(1, -1).map((row) => row.replace(/\s+/g, " ").trim()) };
		};
		assert.match(strip(editor.render(60)[0]!), /─ gpt-5\.6-sol • medium ╮$/);
		let { popup, rows } = await open();
		assert.deepEqual(rows.slice(3), ["│ → ✓ medium Moderate reasoning (~8k tokens) │", "│ high Deep reasoning (~16k tokens) │", "│ persistent Works until done │"]);
		popup.handleMouse(mouse({ x: 6, y: 6, width: 60, height: 8 }));
		await settle();
		assert.deepEqual(calls, ["select"]);
		assert.deepEqual(hud.changes, []);

		// It replaces the level on the border, still opens the thinking popup, and no level is checked.
		assert.match(strip(editor.render(60)[0]!), /─ gpt-5\.6-sol • persistent ╮$/);
		({ popup, rows } = await open());
		assert.deepEqual(rows.slice(3), ["│ medium Moderate reasoning (~8k tokens) │", "│ high Deep reasoning (~16k tokens) │", "│ → ✓ persistent Works until done │"]);

		// Picking a level leaves the mode first, then applies the level.
		popup.handleMouse(mouse({ x: 6, y: 5, width: 60, height: 8 }));
		await settle();
		assert.deepEqual(calls, ["select", "deselect"]);
		assert.deepEqual(hud.changes, ["thinking:high"]);
		assert.match(strip(editor.render(60)[0]!), /─ gpt-5\.6-sol • high ╮$/);
	} finally {
		await hud.fire("session_shutdown");
	}
});

test("a level is not applied when the mode it would replace refuses to be left", async () => {
	const hud = installHud("medium");
	await hud.fire("session_start");
	hud.bus.emit(CHROME_MENU_EVENT, {
		protocolVersion: 1, id: "persistent", extend: "thinking", current: "persistent",
		items: [{ value: "persistent", label: "persistent" }],
		onDeselect: () => { throw new Error("Stop the current turn first."); },
	});
	try {
		const editor = hud.editorFactory()(fakeTui, {}, {});
		const at = strip(editor.render(60)[0]!).indexOf("persistent") + 1;
		editor.handleMouse(mouse({ x: at, y: 0 }));
		await settle();
		hud.popups[0]!.component.handleMouse(mouse({ x: 6, y: 5, width: 60, height: 8 }));
		await settle();
		assert.deepEqual(hud.changes, []);
		assert.deepEqual(hud.notices, ["Stop the current turn first."]);
	} finally {
		await hud.fire("session_shutdown");
	}
});
