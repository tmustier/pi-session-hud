/** Compact context footer and editor chrome for Pi. */

import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
	type AppKeybinding,
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	type ReadonlyFooterDataProvider,
	type ScopedModel,
	type Theme,
	type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {
	type Color,
	type Component,
	mixColors,
	type SelectItem,
	SelectList,
	type SelectListTheme,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	matchesKey,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	AUTO_COMPACT_POLICY_EVENT,
	AUTO_COMPACT_POLICY_REQUEST_EVENT,
	effectiveContextPercent,
	effectiveContextWindow,
	isContextWindowCapped,
	parseAutoCompactPolicySnapshot,
	sameModel,
	type AutoCompactPolicySnapshot,
	type ModelIdentity,
} from "./auto-compact-limit.js";
import {
	CHROME_MENU_EVENT,
	CHROME_MENU_REQUEST_EVENT,
	type ChromeMenu,
	type ChromeMenuExtend,
	type ChromeMenuItem,
	parseChromeMenu,
	resolveChromeMenu,
} from "./chrome-menu.js";
import {
	bindingThreshold,
	type CompactionSettingsReader,
	nativeCompactionThreshold,
	readCompactionSettings,
} from "./native-compaction-limit.js";

import { bindingWeeklyWindow, modelLimitFor, parseSubscriptionUsageFromHeaders, SUPPORTED_SUBSCRIPTION_USAGE_PROVIDERS, type SubscriptionUsage, type UsageWindow } from "./subscription-usage.js";
import { getUsageCollector } from "./usage-collector.js";

const FAST_MODE_STATUS_KEY = "fast-mode";
const CONTEXT_BAR_WIDTH = 6;
const SESSION_FALLBACK_WORDS = 8;
const EDITOR_GUTTER_WIDTH = 1;
const FOOTER_GUTTER_WIDTH = EDITOR_GUTTER_WIDTH;
const ONE_WEEK_MINUTES = 7 * 24 * 60;
const FIVE_HOURS_MINUTES = 5 * 60;
const ONE_WEEK_MS = ONE_WEEK_MINUTES * 60 * 1000;
const FIVE_HOURS_MS = FIVE_HOURS_MINUTES * 60 * 1000;
const SUBSCRIPTION_USAGE_PROBE_INTERVAL_MS = 5 * 60 * 1000;
const SUBSCRIPTION_USAGE_PROBE_MIN_INTERVAL_MS = 60 * 1000;
const GIT_COMMAND_TIMEOUT_MS = 2000;
const MODEL_SELECT_ACTION: AppKeybinding = "app.model.select";
/** Model popup entry that opens Pi's full model selector; model values always contain "/". */
export const OTHER_MODELS_VALUE = "other";
const POPUP_MAX_ROWS = 12;
const POPUP_PADDING_X = 1;
/**
 * Below this editor width the top border is one tap target that opens every setting in a
 * single sheet: three one-row labels side by side are too small to hit with a finger.
 */
// agent-default (not a user rule): 2026-12-12
export const SHEET_MAX_WIDTH = 60;
/** Hover waits this long so a pointer crossing the label does not flash a popup. */
export const HOVER_OPEN_DELAY_MS = 120;
/** Grace after the pointer reaches a popup edge; the cells beyond it send no events. */
export const HOVER_LEAVE_DELAY_MS = 250;
const MENU_TARGET_PREFIX = "menu:";
const MENU_VALUE_SEPARATOR = "\u0000";
/** Mirrors the descriptions in Pi's thinking selector. */
const THINKING_LEVEL_DESCRIPTIONS: Record<string, string> = {
	off: "No reasoning",
	minimal: "Very brief reasoning (~1k tokens)",
	low: "Light reasoning (~2k tokens)",
	medium: "Moderate reasoning (~8k tokens)",
	high: "Deep reasoning (~16k tokens)",
	xhigh: "Extra-high reasoning (~32k tokens)",
	max: "Maximum reasoning",
};

const RESET = "\x1b[0m";

const CONTEXT_COLOR_REFERENCE_WINDOW = 272_000;
const CONTEXT_WARNING_LEVELS = {
	yellow: CONTEXT_COLOR_REFERENCE_WINDOW * 0.25,
	amber: CONTEXT_COLOR_REFERENCE_WINDOW * 0.40,
	red: CONTEXT_COLOR_REFERENCE_WINDOW * 0.60,
};

export type ContextBand = "healthy" | "yellow" | "amber" | "red";
/** Built-in popups, or `menu:<id>` for one registered by another extension. */
export type ChromeTarget = "model" | "thinking" | "usage" | "sheet" | `menu:${string}`;
export type LabelSegment = { text: string; target?: ChromeTarget };
export type ChromeHotspot = { row: number; start: number; end: number; target: ChromeTarget };
/** Geometry of the last rendered editor chrome, used to route mouse input. */
export type ChromeLayout = {
	width: number;
	innerWidth: number;
	/** The top border opens the sheet; set when the editor is narrower than SHEET_MAX_WIDTH. */
	sheet?: boolean;
	/** Row of the editor's bottom border, or undefined when the HUD wrapped every editor row. */
	bottomIndex: number | undefined;
	lineCount: number;
	hotspots: ChromeHotspot[];
};
type GitRefresh = "idle" | "running" | "queued";
type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;
type InstalledEditor = {
	factory: EditorFactory;
	previousFactory: EditorFactory | undefined;
	disable: () => void;
};
export type { UsageWindow, SubscriptionUsage } from "./subscription-usage.js";

function fmtTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
	return `${n}`;
}

function clamp(n: number, min: number, max: number): number {
	return Math.min(Math.max(n, min), max);
}

function effectiveWarningLevels(contextWindow: number) {
	if (contextWindow <= 0 || contextWindow >= CONTEXT_COLOR_REFERENCE_WINDOW) {
		return CONTEXT_WARNING_LEVELS;
	}

	const scale = contextWindow / CONTEXT_COLOR_REFERENCE_WINDOW;
	return {
		yellow: CONTEXT_WARNING_LEVELS.yellow * scale,
		amber: CONTEXT_WARNING_LEVELS.amber * scale,
		red: CONTEXT_WARNING_LEVELS.red * scale,
	};
}

export function contextBand(percent: number | null, tokens: number | null, contextWindow: number): ContextBand {
	if (percent === null) return "healthy";

	const value = tokens !== null
		? Math.max(0, tokens)
		: contextWindow > 0
			? (clamp(percent, 0, 100) / 100) * contextWindow
			: clamp(percent, 0, 100);
	const levels = tokens !== null || contextWindow > 0
		? effectiveWarningLevels(contextWindow)
		: { yellow: 25, amber: 40, red: 60 };

	if (value >= levels.red) return "red";
	if (value >= levels.amber) return "amber";
	if (value >= levels.yellow) return "yellow";
	return "healthy";
}

function displayPath(cwd: string): string {
	const home = process.env.HOME || "";
	if (home && cwd.startsWith(home)) {
		const rel = cwd.slice(home.length);
		return rel ? `~${rel}` : "~";
	}
	return cwd;
}

function normalizeText(text: string): string {
	return text.replace(/[\r\n\t]/g, " ").replace(/\s+/g, " ").trim();
}

function firstWords(text: string, maxWords = SESSION_FALLBACK_WORDS): string {
	const words = normalizeText(text).split(" ").filter(Boolean);
	if (words.length <= maxWords) return words.join(" ");
	return `${words.slice(0, maxWords).join(" ")}…`;
}

function textFromMessageContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => part?.type === "text" && typeof part.text === "string" ? part.text : "")
		.join(" ");
}

function extractFirstUserText(ctx: ExtensionContext): string | null {
	try {
		const sessionManager = ctx.sessionManager as any;
		const entries: any[] = sessionManager.getBranch?.() ?? sessionManager.getEntries?.() ?? [];
		for (const entry of entries) {
			if (entry?.type !== "message" || entry.message?.role !== "user") continue;
			const text = normalizeText(textFromMessageContent(entry.message.content));
			if (text) return text;
		}
	} catch {
		// Best-effort fallback only.
	}
	return null;
}

function fitLine(line: string, width: number): string {
	if (width <= 0) return "";
	const truncated = truncateToWidth(line, width, "…", false);
	return `${truncated}${RESET}${" ".repeat(Math.max(0, width - visibleWidth(truncated)))}`;
}

function fitLeftRight(left: string, right: string, width: number): string {
	if (!right) return fitLine(left, width);
	if (width <= 0) return "";

	const rightWidth = visibleWidth(right);
	if (rightWidth + 1 >= width) return fitLine(`${left} ${right}`, width);

	const leftWidth = width - rightWidth - 1;
	const leftFit = truncateToWidth(left, leftWidth, "…", false);
	const padding = " ".repeat(Math.max(1, width - visibleWidth(leftFit) - rightWidth));
	return `${leftFit}${padding}${right}${RESET}`;
}

function visibleFits(line: string, width: number): boolean {
	return visibleWidth(line) <= width;
}

function fitsLeftRight(left: string, right: string, width: number): boolean {
	if (!right) return visibleFits(left, width);
	return visibleWidth(left) + visibleWidth(right) + 1 <= width;
}

function padAnsiLine(line: string, width: number): string {
	if (width <= 0) return "";
	const fitted = visibleWidth(line) > width ? truncateToWidth(line, width, "…", false) : line;
	return `${fitted}${RESET}${" ".repeat(Math.max(0, width - visibleWidth(fitted)))}`;
}

type BorderLayout = { line: string; rightStart: number; rightWidth: number };

function layoutHorizontalBorder(
	left: string,
	right: string,
	width: number,
	border: (text: string) => string,
	leftCorner: string,
	rightCorner: string,
	fill: (text: string) => string = border,
): BorderLayout {
	if (width <= 0) return { line: "", rightStart: 0, rightWidth: 0 };
	if (width === 1) return { line: border(leftCorner), rightStart: 1, rightWidth: 0 };

	let leftText = left;
	let rightText = right;
	const fixedWidth = 2;
	const minimumGap = leftText && rightText ? 3 : 0;

	while (
		fixedWidth + visibleWidth(leftText) + visibleWidth(rightText) + minimumGap > width &&
		visibleWidth(rightText) > 0
	) {
		rightText = truncateToWidth(rightText, Math.max(0, visibleWidth(rightText) - 1), "");
	}
	while (
		fixedWidth + visibleWidth(leftText) + visibleWidth(rightText) + minimumGap > width &&
		visibleWidth(leftText) > 0
	) {
		leftText = truncateToWidth(leftText, Math.max(0, visibleWidth(leftText) - 1), "");
	}

	const rightWidth = visibleWidth(rightText);
	const gapWidth = Math.max(0, width - fixedWidth - visibleWidth(leftText) - rightWidth);
	return {
		line: `${border(leftCorner)}${leftText}${fill("─".repeat(gapWidth))}${rightText}${border(rightCorner)}${RESET}`,
		rightStart: width - 1 - rightWidth,
		rightWidth,
	};
}

function fitHorizontalBorder(
	left: string,
	right: string,
	width: number,
	border: (text: string) => string,
	leftCorner: string,
	rightCorner: string,
	fill: (text: string) => string = border,
): string {
	return layoutHorizontalBorder(left, right, width, border, leftCorner, rightCorner, fill).line;
}

function stripAnsi(text: string): string {
	return text
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b_[\s\S]*?(?:\x07|\x1b\\)/g, "");
}

type SpeedMode = "off" | "fast" | "ultrafast";

export interface LabelModel {
	id: string;
	reasoning: boolean;
}

export type MenuLabel = { id: string; label: string; clickable: boolean };

export function menuTarget(id: string): ChromeTarget {
	return `${MENU_TARGET_PREFIX}${id}`;
}

export function menuIdFromTarget(target: ChromeTarget): string | undefined {
	return target.startsWith(MENU_TARGET_PREFIX) ? target.slice(MENU_TARGET_PREFIX.length) : undefined;
}

export function modelLabelSegments(
	model: LabelModel,
	thinking: string,
	speedMode: SpeedMode,
	menus: readonly MenuLabel[] = [],
): LabelSegment[] {
	const segments: LabelSegment[] = [];
	const speedMenu = menus.find((menu) => menu.id === FAST_MODE_STATUS_KEY);
	// The controlling extension supplies the choices; the HUD never owns the speed setting.
	if (speedMenu) {
		segments.push({ text: speedMenu.label, ...(speedMenu.clickable ? { target: menuTarget(speedMenu.id) } : {}) }, { text: " • " });
	} else if (speedMode !== "off") {
		// Use a single-column text glyph so the TUI and terminal agree on border width.
		segments.push({ text: `↯ ${speedMode} • ` });
	}
	segments.push({ text: model.id, target: "model" });
	// Match Pi's footer: only reasoning models get a thinking segment, and "off" stays
	// visible so a click can turn thinking back on.
	if (model.reasoning) segments.push({ text: " • " }, { text: thinking === "off" ? "thinking off" : thinking, target: "thinking" });
	for (const menu of menus) {
		if (menu.id === FAST_MODE_STATUS_KEY) continue;
		segments.push({ text: " • " }, { text: menu.label, ...(menu.clickable ? { target: menuTarget(menu.id) } : {}) });
	}
	return segments;
}

/**
 * Column ranges (end exclusive) of clickable label segments laid out from `start`,
 * clipped to `limit` so truncated labels only expose their visible columns.
 */
export function labelHotspots(segments: LabelSegment[], row: number, start: number, limit: number): ChromeHotspot[] {
	const hotspots: ChromeHotspot[] = [];
	let column = start;
	for (const segment of segments) {
		const segmentStart = column;
		column += visibleWidth(segment.text);
		const end = Math.min(column, limit);
		if (segment.target && end > segmentStart) hotspots.push({ row, start: segmentStart, end, target: segment.target });
	}
	return hotspots;
}

export function chromeTargetAt(layout: ChromeLayout, x: number, y: number): ChromeTarget | undefined {
	return layout.hotspots.find((hotspot) => hotspot.row === y && x >= hotspot.start && x < hotspot.end)?.target;
}

// ---- Editor chrome popups ----

type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;

export function modelKey(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

export function modelPopupItems(scoped: readonly ScopedModel[], current: ModelIdentity | undefined): SelectItem[] {
	const items: SelectItem[] = scoped.map(({ model }) => ({
		value: modelKey(model),
		label: `${current && sameModel(model, current) ? "✓ " : "  "}${model.id}`,
		description: model.provider,
	}));
	items.push({ value: OTHER_MODELS_VALUE, label: "  Other…", description: "all models" });
	return items;
}

export function thinkingPopupItems(levels: readonly string[], current: string): SelectItem[] {
	return levels.map((level) => ({
		value: level,
		label: `${level === current ? "✓ " : "  "}${level}`,
		description: THINKING_LEVEL_DESCRIPTIONS[level],
	}));
}

/** Rows contributed by another extension, namespaced so they cannot collide with built-in values. */
export function menuPopupItems(menuId: string, items: readonly ChromeMenuItem[], current: string | undefined): SelectItem[] {
	return items.map((item) => ({
		value: menuItemValue(menuId, item.value),
		label: `${item.value === current ? "✓ " : "  "}${item.label}`,
		...(item.description !== undefined ? { description: item.description } : {}),
	}));
}

export function menuItemValue(menuId: string, value: string): string {
	return `${MENU_TARGET_PREFIX}${menuId}${MENU_VALUE_SEPARATOR}${value}`;
}

export function parseMenuItemValue(value: string): { menuId: string; value: string } | undefined {
	if (!value.startsWith(MENU_TARGET_PREFIX)) return undefined;
	const separator = value.indexOf(MENU_VALUE_SEPARATOR);
	if (separator === -1) return undefined;
	return { menuId: value.slice(MENU_TARGET_PREFIX.length, separator), value: value.slice(separator + 1) };
}

function widestLabel(items: readonly SelectItem[]): number {
	return Math.max(0, ...items.map((item) => visibleWidth(item.label)));
}

/** Total popup width including frame and padding, sized so no label or description truncates. */
export function popupWidth(items: readonly SelectItem[], maxWidth: number): number {
	const descriptions = Math.max(0, ...items.map((item) => visibleWidth(item.description ?? "")));
	// SelectList: two-column prefix, primary column with a two-column gap, description, two columns of slack.
	// It only renders descriptions when wider than 40 columns.
	const list = 2 + widestLabel(items) + 2 + descriptions + 2;
	const inner = descriptions > 0 ? Math.max(41, list) : list;
	return Math.min(maxWidth, inner + 2 + 2 * POPUP_PADDING_X);
}

export function popupRows(itemCount: number): number {
	return Math.min(itemCount, POPUP_MAX_ROWS) + (itemCount > POPUP_MAX_ROWS ? 1 : 0);
}

/** Place a popup above the editor frame with its right edge on the frame's right edge. */
export function popupPosition(
	anchor: { screenX: number; screenY: number; x: number; y: number },
	editorWidth: number,
	size: { width: number; height: number },
	terminal: { columns: number; rows: number },
	aboveScreenRow?: number,
): { row: number; col: number } {
	const editorLeft = anchor.screenX - anchor.x;
	const editorTop = anchor.screenY - anchor.y;
	return {
		row: Math.max(0, (aboveScreenRow ?? editorTop) - size.height),
		col: Math.max(0, Math.min(editorLeft + editorWidth - size.width, terminal.columns - size.width)),
	};
}

type PopupTheme = { fg(color: ThemeColor, text: string): string };

/** Same mapping as Pi's own selectors, but from the theme Pi hands extensions. */
function selectListTheme(theme: PopupTheme): SelectListTheme {
	return {
		selectedPrefix: (text) => theme.fg("accent", text),
		selectedText: (text) => theme.fg("accent", text),
		description: (text) => theme.fg("muted", text),
		scrollInfo: (text) => theme.fg("muted", text),
		noMatch: (text) => theme.fg("muted", text),
	};
}

/** Where a pointer move landed on a popup. Cells beyond the top, left and right edges send no events. */
export type PopupPointer = "inside" | "edge";

/** What the editor chrome needs from any popup it opens. */
export interface ChromeOverlay extends Component {
	onPointer: ((at: PopupPointer) => void) | undefined;
	/** Show the close control; set once the popup is pinned. */
	closable: boolean;
	close(value?: string): void;
}

/** Drawn in a pinned popup's top border, so touch has a way out that needs no Escape key. */
const POPUP_CLOSE_LABEL = " × ";

/** The close control and the corner after it. */
function isPopupCloseHit(event: TuiMouseEvent): boolean {
	return event.y === 0 && event.x >= event.width - 1 - visibleWidth(POPUP_CLOSE_LABEL);
}

export type ScreenCell = { screenX: number; screenY: number };

/**
 * Button presses in a chunk of terminal input, as zero-based screen cells. Pointer motion
 * and wheel reports are not presses.
 */
export function mousePresses(data: string): ScreenCell[] {
	const presses: ScreenCell[] = [];
	for (const match of data.matchAll(/\x1b\[<(\d+);(\d+);(\d+)M/g)) {
		if ((Number(match[1]) & (32 | 64)) === 0) presses.push({ screenX: Number(match[2]) - 1, screenY: Number(match[3]) - 1 });
	}
	return presses;
}

/**
 * Watch every button press, wherever it lands. Pi's fullscreen TUI consumes mouse input
 * before extension input listeners run and gives no event for a press that hits nothing
 * interactive, so this reads the terminal's input stream alongside Pi.
 */
function watchMousePresses(onPress: (press: ScreenCell) => void): () => void {
	const listener = (chunk: unknown) => {
		for (const press of mousePresses(String(chunk))) onPress(press);
	};
	process.stdin.on("data", listener);
	return () => { process.stdin.off("data", listener); };
}

function popupPointerAt(event: TuiMouseEvent): PopupPointer {
	return event.x === 0 || event.y === 0 || event.x === event.width - 1 ? "edge" : "inside";
}

function framePopup(title: string, body: readonly string[], width: number, border: (text: string) => string, theme: PopupTheme, closable: boolean): string[] {
	const inner = Math.max(1, width - 2 - 2 * POPUP_PADDING_X);
	const pad = " ".repeat(POPUP_PADDING_X);
	const lines = [fitHorizontalBorder(theme.fg("accent", ` ${title} `), closable ? theme.fg("muted", POPUP_CLOSE_LABEL) : "", width, border, "╭", "╮")];
	for (const line of body) lines.push(`${border("│")}${pad}${padAnsiLine(line, inner)}${pad}${border("│")}`);
	lines.push(fitHorizontalBorder("", "", width, border, "╰", "╯"));
	return lines;
}

/** Total width of a framed popup showing `lines` without truncation. */
export function infoPopupWidth(lines: readonly string[], maxWidth: number): number {
	return Math.min(maxWidth, Math.max(0, ...lines.map(visibleWidth)) + 2 + 2 * POPUP_PADDING_X);
}

function wrappedInfoPopupLines(lines: readonly string[], width: number): string[] {
	const inner = Math.max(1, width - 2 - 2 * POPUP_PADDING_X);
	return lines.flatMap((line) => {
		const wrapped = wrapTextWithAnsi(line, inner);
		return wrapped.length > 0 ? wrapped : [""];
	});
}

/** Total popup height after wrapping its read-only lines at `width`. */
export function infoPopupHeight(lines: readonly string[], width: number): number {
	return wrappedInfoPopupLines(lines, width).length + 2;
}

/** Framed read-only lines rendered as a TUI overlay; rendered once per width, closes itself on blur or Escape. */
export class InfoPopup implements ChromeOverlay {
	private closed = false;
	private _focused = false;
	private rendered: { width: number; closable: boolean; lines: string[] } | undefined;
	onPointer: ((at: PopupPointer) => void) | undefined;
	closable = false;

	constructor(
		private readonly title: string,
		private readonly lines: readonly string[],
		private readonly border: (text: string) => string,
		private readonly theme: PopupTheme,
		private readonly done: () => void,
	) {}

	get focused(): boolean {
		return this._focused;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	set focused(value: boolean) {
		this._focused = value;
		if (!value) queueMicrotask(() => { if (!this._focused) this.close(); });
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.done();
	}

	render(width: number): string[] {
		if (this.rendered?.width !== width || this.rendered.closable !== this.closable) {
			this.rendered = { width, closable: this.closable, lines: framePopup(this.title, wrappedInfoPopupLines(this.lines, width), width, this.border, this.theme, this.closable) };
		}
		return this.rendered.lines;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) this.close();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
		if (event.type === "move") this.onPointer?.(popupPointerAt(event));
		else if (event.type === "click" && this.closable && isPopupCloseHit(event)) this.close();
		return { handled: true, render: false };
	}

	invalidate(): void {
		this.rendered = undefined;
	}
}

/** Framed single-column list rendered as a TUI overlay; closes itself on blur. */
export class ChromePopup implements ChromeOverlay {
	private readonly list: SelectList;
	private readonly rows: number;
	private closed = false;
	private _focused = false;
	/** Set by the owner to watch hover; the bottom edge borders the editor, which reports its own moves. */
	onPointer: ((at: PopupPointer) => void) | undefined;
	closable = false;

	constructor(
		private readonly title: string,
		items: SelectItem[],
		preselect: string | undefined,
		private readonly border: (text: string) => string,
		private readonly theme: PopupTheme,
		private readonly done: (value: string | undefined) => void,
	) {
		const primary = widestLabel(items) + 2;
		this.list = new SelectList(items, Math.min(items.length, POPUP_MAX_ROWS), selectListTheme(theme), {
			minPrimaryColumnWidth: primary,
			maxPrimaryColumnWidth: primary,
		});
		this.rows = popupRows(items.length);
		const index = items.findIndex((item) => item.value === preselect);
		if (index !== -1) this.list.setSelectedIndex(index);
		this.list.onSelect = (item) => this.close(item.value);
		this.list.onCancel = () => this.close(undefined);
	}

	get focused(): boolean {
		return this._focused;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	set focused(value: boolean) {
		this._focused = value;
		// Clicking anywhere that takes focus dismisses the popup. Defer past the TUI's
		// focus bookkeeping, which is still running when this setter fires.
		if (!value) queueMicrotask(() => { if (!this._focused) this.close(undefined); });
	}

	close(value: string | undefined): void {
		if (this.closed) return;
		this.closed = true;
		this.done(value);
	}

	render(width: number): string[] {
		const inner = Math.max(1, width - 2 - 2 * POPUP_PADDING_X);
		return framePopup(this.title, this.list.render(inner).slice(0, this.rows), width, this.border, this.theme, this.closable);
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "move") {
			this.onPointer?.(popupPointerAt(event));
			return { handled: true, render: false };
		}
		if (event.type === "click" && this.closable && isPopupCloseHit(event)) {
			this.close(undefined);
			return { handled: true };
		}
		const inner = event.width - 2 - 2 * POPUP_PADDING_X;
		const x = event.x - 1 - POPUP_PADDING_X;
		const y = event.y - 1;
		if (x < 0 || x >= inner || y < 0 || y >= this.rows) return { handled: true, render: false };
		return this.list.handleMouse({ ...event, x, y, width: inner, height: this.rows }) ?? { handled: true, render: false };
	}

	invalidate(): void {
		this.list.invalidate();
	}
}

export type SheetSection = { target: ChromeTarget; title: string; items: readonly SelectItem[] };
type SheetLine = { header: string } | { section: number; item: number };

/**
 * Every setting on the input border as one full-width list, a titled section per label.
 * Resolves with "<section>:<item>" for the row that was picked.
 */
export class ChromeSheet implements ChromeOverlay {
	private readonly lines: SheetLine[] = [];
	/** Per section, so long model ids do not push the thinking descriptions off a narrow sheet. */
	private readonly labelWidths: number[];
	private selected: number;
	private scroll = 0;
	private closed = false;
	private _focused = false;
	onPointer: ((at: PopupPointer) => void) | undefined;
	closable = true;

	constructor(
		private readonly sections: readonly SheetSection[],
		/** Body rows that fit above the editor right now; the rest scroll. */
		private readonly rowsAvailable: () => number,
		private readonly border: (text: string) => string,
		private readonly theme: PopupTheme,
		private readonly done: (value: string | undefined) => void,
	) {
		sections.forEach((section, index) => {
			this.lines.push({ header: section.title });
			section.items.forEach((_item, item) => this.lines.push({ section: index, item }));
		});
		this.labelWidths = sections.map((section) => widestLabel(section.items));
		this.selected = this.lines.findIndex((line) => "item" in line);
	}

	get focused(): boolean {
		return this._focused;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	set focused(value: boolean) {
		this._focused = value;
		if (!value) queueMicrotask(() => { if (!this._focused) this.close(undefined); });
	}

	close(value?: string): void {
		if (this.closed) return;
		this.closed = true;
		this.done(value);
	}

	/** Body rows drawn: every line, or as many as fit. */
	get visibleRows(): number {
		return Math.max(1, Math.min(this.lines.length, this.rowsAvailable()));
	}

	private get maxScroll(): number {
		return Math.max(0, this.lines.length - this.visibleRows);
	}

	private pick(index: number): void {
		const line = this.lines[index];
		if (line && "item" in line) this.close(`${line.section}:${line.item}`);
	}

	private moveSelection(step: 1 | -1): void {
		for (let index = this.selected + step; index >= 0 && index < this.lines.length; index += step) {
			if ("item" in this.lines[index]!) {
				this.selected = index;
				// Keep a section's header on screen with its first row.
				this.scroll = clamp(this.scroll, index - this.visibleRows + 1, Math.max(0, index - 1));
				return;
			}
		}
	}

	render(width: number): string[] {
		const inner = Math.max(1, width - 2 - 2 * POPUP_PADDING_X);
		const pad = " ".repeat(POPUP_PADDING_X);
		this.scroll = clamp(this.scroll, 0, this.maxScroll);
		const body = this.lines.slice(this.scroll, this.scroll + this.visibleRows).map((line, offset) => {
			if ("header" in line) return this.theme.fg("muted", line.header);
			const item = this.sections[line.section]!.items[line.item]!;
			const isSelected = this.scroll + offset === this.selected;
			const label = `${isSelected ? "→ " : "  "}${item.label}${" ".repeat(this.labelWidths[line.section]! - visibleWidth(item.label))}`;
			const description = item.description ? `  ${this.theme.fg("muted", item.description)}` : "";
			return `${isSelected ? this.theme.fg("accent", label) : label}${description}`;
		});
		const below = this.lines.length - this.scroll - body.length;
		const more = [this.scroll > 0 ? `↑ ${this.scroll} more` : "", below > 0 ? `↓ ${below} more` : ""].filter(Boolean).join(" · ");
		return [
			fitHorizontalBorder("", this.theme.fg("muted", POPUP_CLOSE_LABEL), width, this.border, "╭", "╮"),
			...body.map((line) => `${this.border("│")}${pad}${padAnsiLine(line, inner)}${pad}${this.border("│")}`),
			fitHorizontalBorder(more ? this.theme.fg("dim", ` ${more} `) : "", "", width, this.border, "╰", "╯"),
		];
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) this.close(undefined);
		else if (matchesKey(data, "up")) this.moveSelection(-1);
		else if (matchesKey(data, "down")) this.moveSelection(1);
		else if (matchesKey(data, "enter")) this.pick(this.selected);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
		if (event.type === "wheel" && event.wheelDelta) {
			const scroll = clamp(this.scroll + event.wheelDelta, 0, this.maxScroll);
			const moved = scroll !== this.scroll;
			this.scroll = scroll;
			return { handled: true, render: moved };
		}
		if (event.type !== "click" || event.button !== "left") return { handled: true, render: false };
		if (isPopupCloseHit(event)) this.close(undefined);
		else if (event.y >= 1 && event.y <= this.visibleRows) this.pick(this.scroll + event.y - 1);
		return { handled: true };
	}

	invalidate(): void {}
}

/**
 * Map a mouse event on the HUD chrome back onto the editor it wraps: framed rows
 * sit one column right of the editor's own render, autocomplete rows below the
 * bottom border are not indented, and a fully wrapped editor is one row lower.
 */
export function translateChromeMouseEvent(event: TuiMouseEvent, layout: ChromeLayout): TuiMouseEvent {
	if (layout.bottomIndex === undefined) {
		return { ...event, x: event.x - EDITOR_GUTTER_WIDTH, y: event.y - 1, width: layout.innerWidth, height: layout.lineCount - 2 };
	}
	const framed = event.y <= layout.bottomIndex;
	return { ...event, x: framed ? event.x - EDITOR_GUTTER_WIDTH : event.x, width: layout.innerWidth, height: layout.lineCount };
}

export { codexAccountIdFromToken } from "./subscription-usage.js";

function isEditorBorderLine(line: string): boolean {
	const plain = stripAnsi(line);
	return plain.includes("─") && /^[─ ↑↓0-9more]+$/.test(plain);
}

function findBottomBorderIndex(lines: string[]): number | undefined {
	for (let i = lines.length - 1; i > 0; i--) {
		if (isEditorBorderLine(lines[i] ?? "")) return i;
	}
	return undefined;
}

function scrollIndicator(line: string): string {
	return stripAnsi(line).match(/[↑↓] \d+ more/)?.[0] ?? "";
}

function parseGitShortstat(stdout: string): { added: number; removed: number } {
	const added = Number(stdout.match(/(\d+) insertions?\(\+\)/)?.[1] ?? 0);
	const removed = Number(stdout.match(/(\d+) deletions?\(-\)/)?.[1] ?? 0);
	return { added, removed };
}

function numberFrom(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

function formatResetCountdown(resetAtMs: number, now = Date.now()): string {
	const remainingMs = Math.max(0, resetAtMs - now);
	const totalHours = remainingMs === 0 ? 0 : Math.ceil(remainingMs / (60 * 60 * 1000));
	const days = Math.floor(totalHours / 24);
	const hours = totalHours % 24;
	return `${days}d${String(hours).padStart(2, "0")}h`;
}

/** Countdown in hours and minutes for the 5-hour window, where days would be meaningless. */
export function formatShortCountdown(resetAtMs: number, now: number): string {
	const totalMinutes = Math.max(0, Math.ceil((resetAtMs - now) / (60 * 1000)));
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	return hours > 0 ? `${hours}h${String(minutes).padStart(2, "0")}m` : `${minutes}m`;
}

/**
 * How far usage sits from a straight line through the window, in percentage points:
 * positive when more has been used than the elapsed share of the window (ahead), negative when less (behind).
 */
export function usagePace(window: UsageWindow, windowMs: number, now: number): number | undefined {
	if (!window.resetAtMs) return undefined;
	const elapsed = clamp(1 - (window.resetAtMs - now) / windowMs, 0, 1);
	return Math.round(window.usedPercent - elapsed * 100);
}

type UsagePopupTheme = { fg(color: ThemeColor, text: string): string };

/** One line per window: `Weekly: 38% used (12% ahead) | resets in 4d18h`, columns aligned across lines. */
export function usagePopupLines(usage: SubscriptionUsage, now: number, theme: UsagePopupTheme, model?: { id: string; name?: string }): string[] {
	const scoped = modelLimitFor(usage, model);
	const rows = [
		{ label: "Weekly:", window: usage, windowMs: ONE_WEEK_MS, countdown: formatResetCountdown },
		...(scoped ? [{ label: `${scoped.label} weekly:`, window: scoped as UsageWindow, windowMs: ONE_WEEK_MS, countdown: formatResetCountdown }] : []),
		...(usage.fiveHour ? [{ label: "5h:", window: usage.fiveHour, windowMs: FIVE_HOURS_MS, countdown: formatShortCountdown }] : []),
	].map(({ label, window, windowMs, countdown }) => {
		const pace = usagePace(window, windowMs, now);
		const paceText = pace === undefined ? "" : pace === 0 ? "on pace" : `${Math.abs(pace)}% ${pace > 0 ? "ahead" : "behind"}`;
		const paceColor: ThemeColor = pace === undefined || pace === 0 ? "muted" : pace > 0 ? "error" : "success";
		return {
			label,
			used: `${String(Math.round(clamp(window.usedPercent, 0, 100))).padStart(3)}% used`,
			pace: paceText,
			paceColor,
			reset: window.resetAtMs ? `resets in ${countdown(window.resetAtMs, now)}` : "",
		};
	});
	const labelWidth = Math.max(...rows.map((row) => row.label.length));
	const paceWidth = Math.max(...rows.map((row) => row.pace.length + 2));
	return rows.map((row) => {
		let line = `${row.label.padEnd(labelWidth)} ${row.used}`;
		if (row.pace) line += ` (${theme.fg(row.paceColor, row.pace)})${" ".repeat(paceWidth - row.pace.length - 2)}`;
		if (row.reset) line += ` ${theme.fg("muted", `| ${row.reset}`)}`;
		return line;
	});
}

function sessionCost(ctx: ExtensionContext | null): number {
	if (!ctx) return 0;
	try {
		const sessionManager = ctx.sessionManager as any;
		const entries: any[] = sessionManager.getBranch?.() ?? sessionManager.getEntries?.() ?? [];
		return entries.reduce((total, entry) => {
			if (entry?.type !== "message" || entry.message?.role !== "assistant") return total;
			return total + (numberFrom(entry.message.usage?.cost?.total) ?? 0);
		}, 0);
	} catch {
		return 0;
	}
}

function isUsingSubscriptionAuth(ctx: ExtensionContext | null): boolean {
	return Boolean(ctx?.model && ctx.modelRegistry.isUsingOAuth(ctx.model));
}

export { parseCodexSubscriptionUsagePayload, parseAnthropicSubscriptionUsagePayload, parseCodexBarSubscriptionUsagePayload } from "./subscription-usage.js";

export default function (pi: ExtensionAPI) {
	const usageCollector = getUsageCollector(pi);
	let enabled = true;
	let contextPercent: number | null = null;
	let contextTokens: number | null = null;
	let contextWindow = 0;
	let providerContextWindow = 0;
	let gitAdded = 0;
	let gitRemoved = 0;
	let gitDirty = false;
	/** "queued": a refresh was requested while one ran, so one rerun follows it. */
	let gitRefresh: GitRefresh = "idle";
	let subscriptionProbeTimer: ReturnType<typeof setInterval> | null = null;
	let currentCtx: ExtensionContext | null = null;
	let firstUserText: string | null = null;
	let footerTui: TUI | null = null;
	let editorTui: TUI | null = null;
	let installedEditor: InstalledEditor | null = null;
	let latestSubscriptionUsage: SubscriptionUsage | null = null;
	let lastSubscriptionProbeAt = 0;
	/** True only between install and teardown; never installed without a UI. */
	let running = false;
	// Pi builds a fresh ExtensionContext per event, so async work compares this
	// generation instead of ctx identity to detect a replaced session.
	let sessionGeneration = 0;
	let autoCompactPolicy: AutoCompactPolicySnapshot | null = null;
	let compactionSettings: CompactionSettingsReader | null = null;
	let lastRequestSpeedMode: SpeedMode = "off";
	let extensionSpeedMode: SpeedMode | null = null;

	function selectedModelIdentity(ctx: ExtensionContext | null): ModelIdentity | undefined {
		const model = ctx?.model;
		return model ? { api: model.api, provider: model.provider, id: model.id } : undefined;
	}

	const unregisterAutoCompactPolicy = pi.events.on(AUTO_COMPACT_POLICY_EVENT, (data) => {
		const snapshot = parseAutoCompactPolicySnapshot(data);
		const currentModel = selectedModelIdentity(currentCtx);
		if (!snapshot || !currentModel || !sameModel(snapshot.model, currentModel)) return;
		autoCompactPolicy = snapshot;
		refreshContext();
		requestChromeRender();
	});

	function requestAutoCompactPolicy(ctx: ExtensionContext) {
		autoCompactPolicy = null;
		const model = selectedModelIdentity(ctx);
		if (!model) return;
		pi.events.emit(AUTO_COMPACT_POLICY_REQUEST_EVENT, { protocolVersion: 1, model });
	}

	// Menus other extensions add to the input border; see chrome-menu.ts for the protocol.
	const chromeMenus = new Map<string, ChromeMenu>();
	const unregisterChromeMenus = pi.events.on(CHROME_MENU_EVENT, (data) => {
		const menu = parseChromeMenu(data);
		if (!menu) return;
		if ("remove" in menu) chromeMenus.delete(menu.id);
		else chromeMenus.set(menu.id, menu);
		requestChromeRender();
	});

	function chromeMenuLabels(): MenuLabel[] {
		const labels: MenuLabel[] = [];
		for (const menu of chromeMenus.values()) {
			if (menu.label) labels.push({ id: menu.id, label: menu.label, clickable: menu.onClick !== undefined || typeof menu.items === "function" || (menu.items?.length ?? 0) > 0 });
		}
		return labels;
	}

	function chromeMenuExtensions(extend: ChromeMenuExtend): SelectItem[] {
		const items: SelectItem[] = [];
		for (const menu of chromeMenus.values()) {
			if (menu.extend !== extend) continue;
			const resolved = resolveChromeMenu(menu);
			items.push(...menuPopupItems(menu.id, resolved.items, resolved.current));
		}
		return items;
	}

	/** The row of an `extend` menu that is current, and so stands in for the built-in choice. */
	function extendedCurrent(extend: ChromeMenuExtend): { menu: ChromeMenu; item: ChromeMenuItem } | undefined {
		for (const menu of chromeMenus.values()) {
			if (menu.extend !== extend) continue;
			const resolved = resolveChromeMenu(menu);
			const item = resolved.items.find((entry) => entry.value === resolved.current);
			if (item) return { menu, item };
		}
		return undefined;
	}

	function isStaleExtensionError(err: unknown): boolean {
		const message = err instanceof Error ? err.message : String(err ?? "");
		return message.includes("stale after session replacement");
	}

	function refreshContext(ctx: ExtensionContext | null = currentCtx) {
		if (!ctx) return;

		if (!firstUserText) firstUserText = extractFirstUserText(ctx);

		const usage = ctx.getContextUsage();
		providerContextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
		contextTokens = usage?.tokens ?? null;
		contextWindow = effectiveContextWindow(providerContextWindow, bindingThreshold(
			autoCompactPolicy?.thresholdTokens,
			nativeCompactionThreshold(compactionSettings, ctx.model, providerContextWindow),
		));
		contextPercent = effectiveContextPercent(
			usage?.percent ?? null,
			contextTokens,
			providerContextWindow,
			contextWindow,
		);
	}

	function clearSubscriptionProbe() {
		if (!subscriptionProbeTimer) return;
		clearInterval(subscriptionProbeTimer);
		subscriptionProbeTimer = null;
	}

	function updateSubscriptionUsage(usage: SubscriptionUsage | null | undefined) {
		if (!usage) return;
		// Response headers carry no model-scoped limits; keep the last probe's until the next probe.
		const previous = latestSubscriptionUsage;
		latestSubscriptionUsage = !usage.modelLimits && previous?.provider === usage.provider && previous.modelLimits
			? { ...usage, modelLimits: previous.modelLimits }
			: usage;
		requestChromeRender();
	}

	async function refreshSubscriptionUsage(ctx: ExtensionContext | null = currentCtx, force = false) {
		const provider = ctx?.model?.provider;
		if (
			!ctx ||
			!running ||
			!SUPPORTED_SUBSCRIPTION_USAGE_PROVIDERS.has(provider ?? "") ||
			!isUsingSubscriptionAuth(ctx) ||
			(!force && (usageCollector.backgroundPaused || Date.now() - lastSubscriptionProbeAt < SUBSCRIPTION_USAGE_PROBE_MIN_INTERVAL_MS))
		) return;

		lastSubscriptionProbeAt = Date.now();
		const generation = sessionGeneration;
		const observation = await usageCollector.refresh(ctx, provider!).catch(() => null);
		const usage = observation?.usage ?? null;
		// A probe started before a model switch must not overwrite the new provider's quota.
		if (!running || generation !== sessionGeneration || provider !== currentCtx?.model?.provider) return;
		// A missing/failed optional CodexBar must not leave its last quota looking current.
		if (provider === "openai" && !usage) {
			latestSubscriptionUsage = null;
			requestChromeRender();
		} else {
			updateSubscriptionUsage(usage);
		}
	}

	async function refreshGit(ctx: ExtensionContext | null = currentCtx) {
		if (!ctx || !running) return;
		if (gitRefresh !== "idle") {
			gitRefresh = "queued";
			return;
		}

		gitRefresh = "running";
		const generation = sessionGeneration;
		try {
			const cwd = ctx.cwd;
			// Status does not depend on the git-crypt check; only the diff does.
			const statusPromise = pi.exec(
				"git",
				["status", "--porcelain"],
				{ cwd, timeout: GIT_COMMAND_TIMEOUT_MS },
			).catch(() => undefined);
			const configResult = await pi.exec(
				"git",
				["config", "--local", "--get", "filter.git-crypt.clean"],
				{ cwd, timeout: GIT_COMMAND_TIMEOUT_MS },
			).catch(() => undefined);
			if (!running || generation !== sessionGeneration) return;
			const dirtyOnly = configResult?.code === 0 && Boolean(configResult.stdout.trim());

			const diffPromise = dirtyOnly
				? Promise.resolve(undefined)
				: pi.exec(
					"git",
					["diff", "--shortstat", "HEAD"],
					{ cwd, timeout: GIT_COMMAND_TIMEOUT_MS },
				).catch(() => undefined);
			const [statusResult, diffResult] = await Promise.all([statusPromise, diffPromise]);

			if (!running || generation !== sessionGeneration) return;
			const valid = statusResult?.code === 0 && (dirtyOnly || diffResult?.code === 0);
			const parsed = valid ? parseGitShortstat(diffResult?.stdout ?? "") : { added: 0, removed: 0 };
			gitAdded = parsed.added;
			gitRemoved = parsed.removed;
			gitDirty = valid && Boolean(statusResult?.stdout.trim());
			footerTui?.requestRender();
		} finally {
			// A concurrent call may have queued a rerun; TypeScript cannot see that across the await.
			const refreshAgain = (gitRefresh as GitRefresh) === "queued";
			gitRefresh = "idle";
			if (refreshAgain) void refreshGit();
		}
	}

	function currentModelLabelSegments(): LabelSegment[] {
		const model = currentCtx?.model;
		if (!model) return [];
		return modelLabelSegments(model, pi.getThinkingLevel(), extensionSpeedMode ?? lastRequestSpeedMode, chromeMenuLabels()).map((segment) => {
			const standIn = segment.target === "model" || segment.target === "thinking" ? extendedCurrent(segment.target) : undefined;
			return standIn ? { ...segment, text: standIn.item.label.trim() } : segment;
		});
	}

	function syncExtensionStatuses(footerData: ReadonlyFooterDataProvider): string[] {
		const statuses = footerData.getExtensionStatuses();
		const status = statuses.get(FAST_MODE_STATUS_KEY);
		const text = status === undefined ? "" : stripAnsi(status).trim().toLowerCase();
		const mode = text.match(/^⚡ (ultrafast|fast)(?:\s|$)/)?.[1];
		const observedSpeedMode: SpeedMode = !/\bn\/a\b/.test(text) && (mode === "fast" || mode === "ultrafast") ? mode : "off";
		const previousSpeedMode = extensionSpeedMode;
		// Once a controller has published a status, removing it means off, not stale request fallback.
		if (status !== undefined || extensionSpeedMode !== null) extensionSpeedMode = observedSpeedMode;
		if (extensionSpeedMode !== previousSpeedMode) editorTui?.requestRender();

		// Keep backend diagnostics; only dedupe n/a when the controlling menu shows it.
		const hideSpeedStatus = /^⚡ (?:fast|ultrafast)$/.test(text)
			|| (Boolean(chromeMenus.get(FAST_MODE_STATUS_KEY)?.label) && /^⚡ (?:fast|ultrafast) n\/a$/.test(text));
		return [...statuses.entries()]
			.filter(([key, value]) => value && (key !== FAST_MODE_STATUS_KEY || !hideSpeedStatus))
			.map(([, value]) => normalizeText(value));
	}

	function currentSubscriptionUsage(): SubscriptionUsage | null {
		if (!currentCtx || !isUsingSubscriptionAuth(currentCtx) || !latestSubscriptionUsage) return null;
		return currentCtx.model?.provider === latestSubscriptionUsage.provider ? latestSubscriptionUsage : null;
	}

	/** Bottom-right label: subscription quota (clickable, it has a popup) or session cost on API-key billing. */
	function inputUsageSegments(theme: Theme): LabelSegment[] {
		const subscriptionUsage = currentSubscriptionUsage();
		if (subscriptionUsage) {
			const weekly = bindingWeeklyWindow(subscriptionUsage, currentCtx?.model);
			return [{ text: theme.fg("muted", `${Math.round(100 - weekly.usedPercent)}% left`), target: "usage" }];
		}
		if (isUsingSubscriptionAuth(currentCtx)) return [];
		const cost = sessionCost(currentCtx);
		return [{ text: theme.fg("muted", `$${cost.toFixed(cost < 1 ? 3 : 2)}`) }];
	}

	function joinFooterDetails(parts: string[], theme: Theme): string {
		return parts.filter(Boolean).join(` ${theme.fg("muted", "•")} `);
	}

	/**
	 * Right side of the footer: the HUD's own provider detail, preceded by the extension statuses
	 * that fit beside it, in order. Statuses are ancillary and must not push the detail out.
	 */
	function footerRight(statuses: string[], detail: string, left: string, width: number, theme: Theme): string {
		const room = width - visibleWidth(left) - 1;
		const kept: string[] = [];
		for (const status of statuses) {
			if (visibleWidth(joinFooterDetails([...kept, status, detail], theme)) <= room) kept.push(status);
		}
		return joinFooterDetails([...kept, detail], theme);
	}

	function requestChromeRender() {
		footerTui?.requestRender();
		editorTui?.requestRender();
	}

	function renderFooter(
		width: number,
		footerData: ReadonlyFooterDataProvider,
		theme: Theme,
	): string[] {
		if (!running) return [""];
		try {
			refreshContext();
			const extensionStatuses = syncExtensionStatuses(footerData);

			const band = contextBand(contextPercent, contextTokens, providerContextWindow);
			const { success, warning } = theme.colors;
			// The theme has no token between success and warning. Palette indices are drawn by the
			// terminal itself, and a blend would replace them with a guess.
			const bandColors: Record<ContextBand, ThemeColor | Color> = {
				healthy: "success",
				yellow: success.kind === "indexed" || warning.kind === "indexed" ? "warning" : mixColors(success, warning, 0.5),
				amber: "warning",
				red: "error",
			};
			const paint = (text: string) => theme.style(text, { fg: bandColors[band] });
			const filled = contextPercent === null ? 0 : Math.round((clamp(contextPercent, 0, 100) / 100) * CONTEXT_BAR_WIDTH);
			const bar = `${paint("█".repeat(filled))}${theme.fg("dim", "░".repeat(CONTEXT_BAR_WIDTH - filled))}`;
			const pct = contextPercent === null ? "?" : `${Math.round(contextPercent)}%`;
			const tokUsed = contextTokens === null ? "?" : fmtTokens(contextTokens);
			const capIndicator = isContextWindowCapped(providerContextWindow, contextWindow) ? theme.fg("muted", "↓") : "";
			const contextFull = `${bar} ${paint(`${pct} ${tokUsed}/${fmtTokens(contextWindow)}`)}${capIndicator}`;
			const contextCompact = `${bar} ${paint(`${pct} ${tokUsed}`)}`;

			const cwd = currentCtx?.cwd ?? process.cwd();
			const branch = footerData.getGitBranch();
			const diffCounts: string[] = [];
			if (gitAdded > 0) diffCounts.push(theme.fg("toolDiffAdded", `+${gitAdded}`));
			if (gitRemoved > 0) diffCounts.push(theme.fg("toolDiffRemoved", `-${gitRemoved}`));
			const diffStats = diffCounts.length > 0 ? ` ${diffCounts.join(" ")}` : gitDirty ? ` ${theme.fg("dim", "~")}` : "";
			const location = `${displayPath(cwd)}${branch ? ` (${branch})` : ""}${diffStats}`;
			const locationCompact = branch ? `(${branch})${diffStats}` : (diffStats.trim() || displayPath(cwd));
			const sessionName = normalizeText(pi.getSessionName() ?? "");
			const isFallbackSessionLabel = !sessionName && Boolean(firstUserText);
			const sessionLabelRaw = sessionName || (firstUserText ? firstWords(firstUserText) : "");
			const sessionLabel = sessionLabelRaw
				? theme.fg(isFallbackSessionLabel ? "muted" : "text", sessionLabelRaw)
				: "";
			const divider = theme.fg("muted", "│");
			const sessionDivider = theme.fg("muted", "|");
			const gutter = " ".repeat(FOOTER_GUTTER_WIDTH);
			const fullLeftBase = `${gutter}${contextFull} ${divider} ${location}`;
			const compactLeftBase = `${gutter}${contextCompact} ${divider} ${location}`;
			const fullLeft = sessionLabel ? `${fullLeftBase} ${sessionDivider} ${sessionLabel}` : fullLeftBase;
			const compactLeft = sessionLabel ? `${compactLeftBase} ${sessionDivider} ${sessionLabel}` : compactLeftBase;
			const subscriptionUsage = currentSubscriptionUsage();
			const provider = currentCtx?.model?.provider ?? "";
			const weekly = subscriptionUsage ? bindingWeeklyWindow(subscriptionUsage, currentCtx?.model) : undefined;
			const resetIn = weekly?.resetAtMs ? formatResetCountdown(weekly.resetAtMs) : "";
			const weeklyName = weekly?.label ? `${weekly.label} weekly` : "weekly";
			const detailFull = provider ? theme.fg("muted", resetIn ? `${provider} ${weeklyName} reset in ${resetIn}  ` : provider) : "";
			const detailCompact = resetIn ? theme.fg("muted", `${resetIn}  `) : "";
			const line = (left: string, detail: string) =>
				fitLeftRight(left, footerRight(extensionStatuses, detail, left, width, theme), width);

			if (fitsLeftRight(fullLeft, detailFull, width)) return [line(fullLeft, detailFull)];
			if (fitsLeftRight(compactLeft, detailCompact, width)) return [line(compactLeft, detailCompact)];
			// The countdown outranks the session label; with no countdown the label truncates below.
			if (detailCompact && fitsLeftRight(compactLeftBase, detailCompact, width)) return [line(compactLeftBase, detailCompact)];
			// Narrower still, the footer stays on one row: rows are scarce on a phone, more so
			// with its keyboard up. The session label truncates first, then the path goes.
			if (visibleFits(compactLeftBase, width)) return [fitLine(compactLeft, width)];
			const narrowLeftBase = `${gutter}${contextCompact} ${divider} ${locationCompact}`;
			return [fitLine(sessionLabel ? `${narrowLeftBase} ${sessionDivider} ${sessionLabel}` : narrowLeftBase, width)];
		} catch (err) {
			if (isStaleExtensionError(err)) return [""];
			throw err;
		}
	}

	function install(ctx: ExtensionContext) {
		if (!ctx.hasUI || !enabled) return;
		sessionGeneration++;
		currentCtx = ctx;
		firstUserText = null;
		lastRequestSpeedMode = "off";
		extensionSpeedMode = null;
		compactionSettings = readCompactionSettings(ctx.cwd, ctx.isProjectTrusted());
		refreshContext(ctx);
		requestAutoCompactPolicy(ctx);
		pi.events.emit(CHROME_MENU_REQUEST_EVENT, { protocolVersion: 1 });

		running = true;
		void refreshGit(ctx);
		clearSubscriptionProbe();
		latestSubscriptionUsage = null;
		void refreshSubscriptionUsage(ctx, true);
		subscriptionProbeTimer = setInterval(() => {
			void refreshSubscriptionUsage();
		}, SUBSCRIPTION_USAGE_PROBE_INTERVAL_MS);
		ctx.ui.setFooter((tui, theme, footerData) => {
			footerTui = tui;
			const unsubscribeBranch = footerData.onBranchChange(() => tui.requestRender());
			return {
				render: (width: number) => renderFooter(width, footerData, theme),
				invalidate() {},
				dispose() {
					running = false;
					footerTui = null;
					clearSubscriptionProbe();
					unsubscribeBranch();
				},
			};
		});

		const previousFactory = ctx.ui.getEditorComponent();
		let editorActive = true;
		// Set by the editor factory so disabling the chrome also takes its popup down.
		let dismissPopup: (() => void) | null = null;
		const editorFactory: EditorFactory = (tui, theme, keybindings) => {
			editorTui = tui;
			const hudTheme = ctx.ui.theme;
			const editor = previousFactory?.(tui, theme, keybindings)
				?? new CustomEditor(tui, theme, keybindings, { paddingX: EDITOR_GUTTER_WIDTH });
			const renderEditor = editor.render.bind(editor);
			const handleEditorMouse = editor.handleMouse?.bind(editor);
			const actionHandlers = "actionHandlers" in editor && editor.actionHandlers instanceof Map
				? editor.actionHandlers as Map<AppKeybinding, () => void>
				: undefined;
			const setPaddingX = editor.setPaddingX?.bind(editor);
			if (setPaddingX) {
				editor.setPaddingX = (padding) => setPaddingX(Math.max(EDITOR_GUTTER_WIDTH, padding));
				editor.setPaddingX(EDITOR_GUTTER_WIDTH);
			}
			let chromeLayout: ChromeLayout | null = null;
			let hotspotPressed = false;
			// The label the pointer last hovered. A touch tap arrives with no pointer motion
			// before it, which is how a tap is told from a mouse click on the same label.
			let hoveredTarget: ChromeTarget | undefined;
			// A hover popup shows without focus and follows the pointer; a click on its label
			// pins it (focus, keyboard navigation) until it is dismissed.
			let activePopup: { target: ChromeTarget; pinned: boolean; close: () => void; pin: () => void } | null = null;
			let hoverOpen: { target: ChromeTarget; timer: ReturnType<typeof setTimeout> } | undefined;
			let hoverLeaveTimer: ReturnType<typeof setTimeout> | undefined;

			function chromeTargetForEvent(layout: ChromeLayout, event: TuiMouseEvent): ChromeTarget | undefined {
				return event.button === "left" ? chromeTargetAt(layout, event.x, event.y) : undefined;
			}

			function cancelHoverOpen() {
				if (hoverOpen) clearTimeout(hoverOpen.timer);
				hoverOpen = undefined;
			}

			function cancelHoverLeave() {
				if (hoverLeaveTimer !== undefined) clearTimeout(hoverLeaveTimer);
				hoverLeaveTimer = undefined;
			}

			function closeHoverPopup() {
				cancelHoverLeave();
				if (activePopup && !activePopup.pinned) activePopup.close();
			}

			function launchPopup(target: ChromeTarget, event: TuiMouseEvent, layout: ChromeLayout, pinned: boolean) {
				// Nothing awaits a mouse handler, so report failures instead of leaking a rejection.
				openChromePopup(target, event, layout, pinned).catch((err: unknown) => {
					if (!isStaleExtensionError(err)) currentCtx?.ui.notify(err instanceof Error ? err.message : String(err), "error");
				});
			}

			/** Pointer moved over the editor: open, swap or dismiss hover popups. */
			function handleChromeHover(target: ChromeTarget | undefined, event: TuiMouseEvent, layout: ChromeLayout) {
				if (!target) {
					cancelHoverOpen();
					closeHoverPopup();
					return;
				}
				cancelHoverLeave();
				if (activePopup?.pinned) return;
				if (activePopup?.target === target) {
					cancelHoverOpen();
					return;
				}
				if (hoverOpen?.target === target) return;
				cancelHoverOpen();
				// Another extension's dialog may be up; hovering must not stack a popup on it.
				if (!activePopup && tui.hasOverlay()) return;
				const timer = setTimeout(() => {
					hoverOpen = undefined;
					if (!editorActive || !chromeLayout || activePopup?.pinned) return;
					activePopup?.close();
					launchPopup(target, event, layout, false);
				}, HOVER_OPEN_DELAY_MS);
				hoverOpen = { target, timer };
			}

			/** Pointer moved over the popup itself; only its top, left and right edges lead off-screen for us. */
			function handlePopupPointer(at: PopupPointer) {
				hoveredTarget = undefined;
				cancelHoverOpen();
				cancelHoverLeave();
				if (at === "edge" && activePopup && !activePopup.pinned) {
					hoverLeaveTimer = setTimeout(() => {
						hoverLeaveTimer = undefined;
						closeHoverPopup();
					}, HOVER_LEAVE_DELAY_MS);
				}
			}

			function openAllModelsSelector() {
				actionHandlers?.get(MODEL_SELECT_ACTION)?.();
				// Pi opens its selector on the scoped list when a scope is configured; the
				// popup already covered that list, so switch to "all" as its Tab key does.
				// getFocusedComponent is on Pi's TUI class but not the TUI interface; setScope is
				// the selector's own method. Either missing simply leaves the scoped list open.
				const focused = (tui as { getFocusedComponent?: () => unknown }).getFocusedComponent?.();
				const selector = focused as { setScope?: (scope: "all" | "scoped") => void } | null | undefined;
				selector?.setScope?.("all");
			}

			type PopupSpec = { title: string; items: SelectItem[]; preselect: string | undefined };

			function popupSpec(target: ChromeTarget, ctx: ExtensionContext, model: NonNullable<ExtensionContext["model"]>): PopupSpec | undefined {
				const menuId = menuIdFromTarget(target);
				if (menuId !== undefined) {
					const menu = chromeMenus.get(menuId);
					if (!menu) return undefined;
					const resolved = resolveChromeMenu(menu);
					if (resolved.items.length === 0) return undefined;
					return {
						title: menu.title ?? menu.label ?? menu.id,
						items: menuPopupItems(menu.id, resolved.items, resolved.current),
						preselect: resolved.current === undefined ? undefined : menuItemValue(menu.id, resolved.current),
					};
				}
				const thinking = pi.getThinkingLevel();
				const builtIn: ChromeMenuExtend = target === "model" ? "model" : "thinking";
				// A current extension row stands in for the built-in choice, so no built-in row is checked.
				const standIn = extendedCurrent(builtIn);
				const items = builtIn === "model"
					? modelPopupItems(ctx.scopedModels, standIn ? undefined : model)
					: thinkingPopupItems(getSupportedThinkingLevels(model), standIn ? "" : thinking);
				items.push(...chromeMenuExtensions(builtIn));
				const preselect = standIn ? menuItemValue(standIn.menu.id, standIn.item.value) : builtIn === "model" ? modelKey(model) : thinking;
				return { title: builtIn === "model" ? "Model" : "Thinking", items, preselect };
			}

			async function applyPopupChoice(target: ChromeTarget, value: string, ctx: ExtensionContext): Promise<void> {
				const contributed = parseMenuItemValue(value);
				if (contributed) {
					await chromeMenus.get(contributed.menuId)?.onSelect?.(contributed.value);
					return;
				}
				if (target === "thinking") {
					await extendedCurrent("thinking")?.menu.onDeselect?.();
					pi.setThinkingLevel(value as ThinkingLevel);
					return;
				}
				if (value === OTHER_MODELS_VALUE) {
					openAllModelsSelector();
					return;
				}
				const picked = ctx.scopedModels.find((entry) => modelKey(entry.model) === value);
				if (!picked) return;
				await extendedCurrent("model")?.menu.onDeselect?.();
				if (!(await pi.setModel(picked.model))) {
					ctx.ui.notify(`No credentials configured for ${picked.model.provider}`, "error");
					return;
				}
				// A scope entry like provider/id:high carries its own level, as Pi's model cycling applies it.
				if (picked.thinkingLevel) pi.setThinkingLevel(picked.thinkingLevel);
			}

			async function openChromePopup(target: ChromeTarget, event: TuiMouseEvent, layout: ChromeLayout, pinned: boolean): Promise<void> {
				const ctx = currentCtx;
				const model = ctx?.model;
				if (!ctx || !model) return;
				if (target === "model" && ctx.scopedModels.length === 0) {
					// No scope configured: Pi's selector already opens on all models. Only a click goes there.
					if (pinned) actionHandlers?.get(MODEL_SELECT_ACTION)?.();
					return;
				}
				const border = editor.borderColor?.bind(editor) ?? ((text: string) => hudTheme.fg("accent", text));
				let width: number;
				let height: number;
				let create: (done: (value: string | undefined) => void) => ChromeOverlay;
				let sheetSections: SheetSection[] | undefined;
				let sheetDone: ((value: string | undefined) => void) | undefined;
				// Only the sheet changes height after it opens.
				let currentHeight: (() => number) | undefined;
				if (target === "sheet") {
					// One section per label. The model comes first because the rest depend on it: the
					// speed and thinking choices are the current model's, and a model with no speed
					// choices has no speed label, so no section.
					const sections: SheetSection[] = [];
					const segments = currentModelLabelSegments();
					for (const segment of [...segments.filter((entry) => entry.target === "model"), ...segments.filter((entry) => entry.target !== "model")]) {
						if (!segment.target) continue;
						const spec = segment.target === "model" && ctx.scopedModels.length === 0
							? { title: "Model", items: [{ value: OTHER_MODELS_VALUE, label: "  All models…" }] }
							: popupSpec(segment.target, ctx, model);
						if (spec) sections.push({ target: segment.target, title: spec.title, items: spec.items });
					}
					if (sections.length === 0) return;
					sheetSections = sections;
					width = layout.width;
					// The rows above the editor, less the sheet's own frame. Read on every frame: a
					// phone keyboard opening halves them while the sheet is up.
					const editorFromBottom = tui.terminal.rows - (event.screenY - event.y);
					const sheet = new ChromeSheet(sections, () => tui.terminal.rows - editorFromBottom - 2, border, hudTheme, (value) => sheetDone?.(value));
					currentHeight = () => sheet.visibleRows + 2;
					height = currentHeight();
					create = (done) => {
						sheetDone = done;
						return sheet;
					};
				} else if (target === "usage") {
					const usage = currentSubscriptionUsage();
					if (!usage) return;
					const lines = usagePopupLines(usage, Date.now(), hudTheme, currentCtx?.model);
					width = infoPopupWidth(lines, tui.terminal.columns);
					height = infoPopupHeight(lines, width);
					create = (done) => new InfoPopup("Usage", lines, border, hudTheme, () => done(undefined));
				} else {
					const spec = popupSpec(target, ctx, model);
					if (!spec) return;
					width = popupWidth(spec.items, tui.terminal.columns);
					height = popupRows(spec.items.length) + 2;
					create = (done) => new ChromePopup(spec.title, spec.items, spec.preselect, border, hudTheme, done);
				}
				// Model and thinking popups sit above the frame. Usage is targeted from the
				// bottom border, so keep its popup adjacent even when a narrow editor wraps.
				const { row, col } = popupPosition(
					event,
					layout.width,
					{ width, height },
					tui.terminal,
					target === "usage" ? event.screenY : undefined,
				);

				// The editor sits at the bottom of the terminal, so when the terminal resizes (a phone
				// keyboard opening takes half its rows) the popup keeps its distance from the bottom
				// right corner. Pi reads these options on every frame.
				const overlayOptions = { row, col, width, nonCapturing: !pinned };
				const fromBottom = tui.terminal.rows - row - height;
				const fromRight = tui.terminal.columns - col;
				const place = () => {
					if (currentHeight) height = currentHeight();
					overlayOptions.row = Math.max(0, tui.terminal.rows - fromBottom - height);
					overlayOptions.col = Math.max(0, tui.terminal.columns - fromRight);
				};
				let popup: ChromeOverlay | undefined;
				const choice = ctx.ui.custom<string | undefined>((_tui, _theme, _keybindings, done) => {
					const created = create(done);
					created.onPointer = handlePopupPointer;
					created.closable = pinned;
					const render = created.render.bind(created);
					created.render = (renderWidth) => {
						place();
						return render(renderWidth);
					};
					popup = created;
					return created;
				}, { overlay: true, overlayOptions });
				const opened = {
					target,
					pinned,
					close: () => popup?.close(),
					pin: () => {
						opened.pinned = true;
						cancelHoverLeave();
						if (popup) {
							popup.closable = true;
							tui.setFocus(popup);
						}
					},
				};
				activePopup = opened;
				// A pinned popup only closes itself when something else takes focus, and a tap on
				// the transcript takes none. Watch presses so a tap anywhere outside dismisses it.
				const editorFromRight = tui.terminal.columns - (event.screenX - event.x);
				const editorFromBottom = tui.terminal.rows - (event.screenY - event.y);
				const stopWatchingPresses = watchMousePresses((press) => {
					if (!opened.pinned) return;
					place();
					const { row: top, col: left } = overlayOptions;
					const insidePopup = press.screenX >= left && press.screenX < left + width && press.screenY >= top && press.screenY < top + height;
					// A press on a label is the editor's: it toggles this popup or swaps to another.
					const editorLeft = tui.terminal.columns - editorFromRight;
					const editorTop = tui.terminal.rows - editorFromBottom;
					const onLabel = chromeLayout !== null && chromeTargetAt(chromeLayout, press.screenX - editorLeft, press.screenY - editorTop) !== undefined;
					if (!insidePopup && !onLabel) popup?.close();
				});
				let value: string | undefined;
				try {
					value = await choice;
				} finally {
					stopWatchingPresses();
					if (activePopup === opened) activePopup = null;
				}
				if (value === undefined) return;
				if (!sheetSections) {
					await applyPopupChoice(target, value, ctx);
					return;
				}
				const [section, item] = value.split(":").map(Number);
				const picked = sheetSections[section!]!;
				await applyPopupChoice(picked.target, picked.items[item!]!.value, ctx);
			}

			editor.handleMouse = (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
				const layout = chromeLayout;
				if (!editorActive || !layout || layout.width !== event.width) return handleEditorMouse?.(event);

				// Own the whole gesture from a hotspot press so the wrapped editor cannot
				// capture it first; Pi synthesizes the click on release at the same cell.
				if (event.type === "press" && chromeTargetForEvent(layout, event)) {
					hotspotPressed = true;
					return { handled: true };
				}
				if (hotspotPressed && (event.type === "drag" || event.type === "release")) {
					hotspotPressed = event.type === "drag";
					return { handled: true, render: false };
				}
				if (event.type === "move") {
					// The sheet has no hover preview; only the labels do.
					const at = chromeTargetAt(layout, event.x, event.y);
					const target = at === "sheet" ? undefined : at;
					hoveredTarget = target;
					handleChromeHover(target, event, layout);
					if (target) return { handled: true, render: false };
				} else if (event.type === "click") {
					const at = chromeTargetForEvent(layout, event);
					if (at) {
						cancelHoverOpen();
						const menuId = menuIdFromTarget(at);
						const menu = menuId === undefined ? undefined : chromeMenus.get(menuId);
						// On a narrow top border a tap opens the sheet wherever it lands. A label the
						// pointer hovered first keeps its own popup, as does a label that only acts.
						const actsDirectly = menu?.onClick !== undefined && resolveChromeMenu(menu).items.length === 0;
						const target = layout.sheet && event.y === 0 && hoveredTarget !== at && !actsDirectly ? "sheet" : at;
						// Hovering previews the rows, so a mouse click can act directly. A tap has no
						// preview, so it opens the rows instead; a menu without rows always acts.
						const onClick = menu && (hoveredTarget === target || resolveChromeMenu(menu).items.length === 0) ? menu.onClick : undefined;
						if (onClick) {
							cancelHoverLeave();
							activePopup?.close();
							Promise.resolve().then(onClick).catch((err: unknown) => {
								if (!isStaleExtensionError(err)) currentCtx?.ui.notify(err instanceof Error ? err.message : String(err), "error");
							});
							return { handled: true };
						}
						// A hotspot press does not move focus, so an open popup survives until here:
						// a hover popup pins, a pinned one toggles closed, the other label swaps.
						const open = activePopup;
						if (open?.target === target && !open.pinned) {
							open.pin();
							return { handled: true };
						}
						open?.close();
						if (open?.target !== target) launchPopup(target, event, layout, true);
						return { handled: true };
					}
				}
				return handleEditorMouse?.(translateChromeMouseEvent(event, layout));
			};

			dismissPopup = () => {
				cancelHoverOpen();
				cancelHoverLeave();
				activePopup?.close();
			};

			// Typing while a hover popup is up means the pointer merely rests there; get out of the way.
			const handleEditorInput = editor.handleInput.bind(editor);
			editor.handleInput = (data: string) => {
				cancelHoverOpen();
				closeHoverPopup();
				return handleEditorInput(data);
			};


			editor.render = (width: number): string[] => {
				if (!editorActive || width < 4) {
					chromeLayout = null;
					return renderEditor(width);
				}
				// A new width means the labels moved, and usually that another device attached.
				if (chromeLayout?.width !== width) hoveredTarget = undefined;

				try {
					const innerWidth = Math.max(1, width - 2);
					const lines = renderEditor(innerWidth);
					const border = editor.borderColor?.bind(editor) ?? ((text: string) => hudTheme.fg("accent", text));
					const bottomIndex = isEditorBorderLine(lines[0] ?? "")
						? findBottomBorderIndex(lines)
						: undefined;
					const topIndicator = bottomIndex === undefined ? "" : scrollIndicator(lines[0] ?? "");
					const bottomIndicator = bottomIndex === undefined ? "" : scrollIndicator(lines[bottomIndex] ?? "");
					const labelSegments = currentModelLabelSegments();
					const modelLabel = labelSegments.map((segment) => segment.text).join("");
					const usageSegments = inputUsageSegments(hudTheme);
					const usageMetric = usageSegments.map((segment) => segment.text).join("");
					const topLeft = topIndicator ? hudTheme.fg("dim", ` ${topIndicator} `) : "";
					const bottomLeft = bottomIndicator ? hudTheme.fg("dim", ` ${bottomIndicator} `) : "";
					const topRight = modelLabel ? hudTheme.fg("accent", ` ${modelLabel} `) : "";
					const bottomRight = usageMetric ? ` ${usageMetric} ` : "";
					const top = layoutHorizontalBorder(topLeft, topRight, width, border, "╭", "╮");
					const bottom = layoutHorizontalBorder(bottomLeft, bottomRight, width, border, "╰", "╯");
					const rendered = [top.line];

					for (let i = bottomIndex === undefined ? 0 : 1; i < lines.length; i++) {
						const line = lines[i] ?? "";
						if (i === bottomIndex) {
							rendered.push(bottom.line);
						} else if (bottomIndex !== undefined && i > bottomIndex) {
							rendered.push(fitLine(line, width));
						} else {
							rendered.push(`${border("│")}${padAnsiLine(line, innerWidth)}${border("│")}`);
						}
					}
					const bottomRow = bottomIndex ?? rendered.length;
					if (bottomIndex === undefined) rendered.push(bottom.line);

					// Each label sits one column after rightStart (its leading pad) and ends before the corner.
					const sheet = width < SHEET_MAX_WIDTH && labelSegments.some((segment) => segment.target);
					chromeLayout = {
						width,
						innerWidth,
						sheet,
						bottomIndex,
						lineCount: rendered.length,
						hotspots: [
							...labelHotspots(labelSegments, 0, top.rightStart + 1, top.rightStart + top.rightWidth),
							...labelHotspots(usageSegments, bottomRow, bottom.rightStart + 1, bottom.rightStart + bottom.rightWidth),
							// Last, so a label under the pointer is still found first.
							...(sheet ? [{ row: 0, start: 0, end: width, target: "sheet" as const }] : []),
						],
					};
					return rendered;
				} catch (err) {
					chromeLayout = null;
					if (isStaleExtensionError(err)) return renderEditor(width);
					throw err;
				}
			};
			return editor;
		};
		installedEditor = {
			factory: editorFactory,
			previousFactory,
			disable: () => {
				editorActive = false;
				dismissPopup?.();
			},
		};
		ctx.ui.setEditorComponent(editorFactory);
	}

	function refreshAndRender(ctx: ExtensionContext) {
		currentCtx = ctx;
		refreshContext(ctx);
		requestChromeRender();
	}

	/** Undo install; returns the editor it wrapped so a toggle can hand the slot back. */
	function teardown(): InstalledEditor | null {
		const editor = installedEditor;
		sessionGeneration++;
		running = false;
		clearSubscriptionProbe();
		editor?.disable();
		installedEditor = null;
		footerTui = null;
		editorTui = null;
		return editor;
	}

	pi.on("session_start", async (_event, ctx) => { install(ctx); });
	pi.on("session_shutdown", async () => {
		unregisterAutoCompactPolicy();
		unregisterChromeMenus();
		teardown();
	});
	pi.on("agent_start", async (_event, ctx) => { refreshAndRender(ctx); });
	pi.on("before_provider_request", (event, ctx) => {
		currentCtx = ctx;
		const payload = event.payload;
		let speedMode: SpeedMode = "off";
		if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
			const serviceTier = "service_tier" in payload ? payload.service_tier : undefined;
			if (serviceTier === "ultrafast") speedMode = "ultrafast";
			else if (serviceTier === "priority" || ("speed" in payload && payload.speed === "fast")) speedMode = "fast";
		}
		if (speedMode === lastRequestSpeedMode) return;
		lastRequestSpeedMode = speedMode;
		if (running) editorTui?.requestRender();
	});
	pi.on("agent_end", async (_event, ctx) => {
		refreshAndRender(ctx);
		void refreshGit(ctx);
		void refreshSubscriptionUsage(ctx);
	});
	pi.on("after_provider_response", async (event, ctx) => {
		currentCtx = ctx;
		const usage = parseSubscriptionUsageFromHeaders(ctx.model?.provider, event.headers);
		updateSubscriptionUsage(usage);
	});
	pi.on("tool_call", async (_event, ctx) => { refreshAndRender(ctx); });
	pi.on("tool_result", async (_event, ctx) => { refreshAndRender(ctx); });
	pi.on("turn_end", async (_event, ctx) => { refreshAndRender(ctx); });
	pi.on("thinking_level_select", async () => { requestChromeRender(); });
	pi.on("model_select", async (_event, ctx) => {
		currentCtx = ctx;
		lastRequestSpeedMode = "off";
		refreshContext(ctx);
		requestAutoCompactPolicy(ctx);
		if (latestSubscriptionUsage?.provider !== ctx.model?.provider) latestSubscriptionUsage = null;
		void refreshSubscriptionUsage(ctx, true);
		requestChromeRender();
	});

	async function toggleSessionHud(ctx: ExtensionContext) {
		enabled = !enabled;
		if (enabled) {
			install(ctx);
			ctx.ui.notify("Session HUD enabled", "info");
		} else {
			const editor = teardown();
			ctx.ui.setFooter(undefined);
			if (editor && ctx.ui.getEditorComponent() === editor.factory) {
				ctx.ui.setEditorComponent(editor.previousFactory);
			}
			ctx.ui.notify("Session HUD disabled", "info");
		}
	}

	pi.registerCommand("hud", {
		description: "Toggle the session HUD",
		handler: async (_args, ctx) => {
			await toggleSessionHud(ctx);
		},
	});

	pi.registerCommand("status", {
		description: "Toggle the session HUD (alias for /hud)",
		handler: async (_args, ctx) => {
			await toggleSessionHud(ctx);
		},
	});

	pi.registerCommand("header", {
		description: "Toggle the session HUD (alias for /hud)",
		handler: async (_args, ctx) => {
			await toggleSessionHud(ctx);
		},
	});
}
