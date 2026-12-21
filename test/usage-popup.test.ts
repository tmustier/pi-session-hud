import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	formatShortCountdown,
	InfoPopup,
	infoPopupHeight,
	infoPopupWidth,
	parseAnthropicSubscriptionUsagePayload,
	parseCodexSubscriptionUsagePayload,
	usagePace,
	usagePopupLines,
} from "../pi-session-hud.js";
import { bindingWeeklyWindow, modelLimitFor } from "../subscription-usage.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 6, 15, 12, 0, 0);
const tagged = { fg: (color: string, text: string) => `<${color}>${text}</${color}>` };
const plain = { fg: (_color: string, text: string) => text };

test("pace compares usage with the elapsed share of the window", () => {
	// Half the week gone, 60% used: usage is 10 points ahead of time elapsed.
	assert.equal(usagePace({ usedPercent: 60, resetAtMs: NOW + 3.5 * DAY }, 7 * DAY, NOW), 10);
	// Half the week gone, 40% used: usage is 10 points behind time elapsed.
	assert.equal(usagePace({ usedPercent: 40, resetAtMs: NOW + 3.5 * DAY }, 7 * DAY, NOW), -10);
	assert.equal(usagePace({ usedPercent: 50, resetAtMs: NOW + 3.5 * DAY }, 7 * DAY, NOW), 0);
	// No reset time means no pace; skewed reset times clamp to the window.
	assert.equal(usagePace({ usedPercent: 38 }, 7 * DAY, NOW), undefined);
	assert.equal(usagePace({ usedPercent: 10, resetAtMs: NOW + 8 * DAY }, 7 * DAY, NOW), 10);
	assert.equal(usagePace({ usedPercent: 10, resetAtMs: NOW - HOUR }, 7 * DAY, NOW), -90);
});

test("short countdowns round up to the minute and drop an empty hour", () => {
	assert.equal(formatShortCountdown(NOW + 3 * HOUR + 12 * 60 * 1000, NOW), "3h12m");
	assert.equal(formatShortCountdown(NOW + HOUR - 1000, NOW), "1h00m");
	assert.equal(formatShortCountdown(NOW + 42 * 60 * 1000 + 1, NOW), "43m");
	assert.equal(formatShortCountdown(NOW - 1, NOW), "0m");
});

test("usage popup lines align columns and colour the pace by direction", () => {
	const usage = {
		provider: "openai-codex",
		usedPercent: 38,
		resetAtMs: NOW + 3.5 * DAY,
		fiveHour: { usedPercent: 90, resetAtMs: NOW + HOUR },
	};
	assert.deepEqual(usagePopupLines(usage, NOW, tagged), [
		"Weekly:  38% used (<success>12% behind</success>) <muted>| resets in 3d12h</muted>",
		"5h:      90% used (<error>10% ahead</error>)  <muted>| resets in 1h00m</muted>",
	]);
	assert.deepEqual(usagePopupLines({ provider: "anthropic", usedPercent: 50, resetAtMs: NOW + 3.5 * DAY }, NOW, tagged), [
		"Weekly:  50% used (<muted>on pace</muted>) <muted>| resets in 3d12h</muted>",
	]);
	// Without a reset time there is neither pace nor countdown; a 5-hour window without one still lists.
	assert.deepEqual(usagePopupLines({ provider: "anthropic", usedPercent: 5, fiveHour: { usedPercent: 100 } }, NOW, plain), [
		"Weekly:   5% used",
		"5h:     100% used",
	]);
});

test("Codex payloads carry both windows whichever slot they arrive in", () => {
	const usage = parseCodexSubscriptionUsagePayload({
		rate_limit: {
			primary_window: { used_percent: 90, limit_window_seconds: 5 * 3600, reset_at: 1_800_000_000 },
			secondary_window: { used_percent: 37, limit_window_seconds: 7 * 24 * 3600, reset_at: 1_800_500_000 },
		},
	});
	assert.deepEqual(usage, {
		provider: "openai-codex",
		usedPercent: 37,
		resetAtMs: 1_800_500_000_000,
		fiveHour: { usedPercent: 90, resetAtMs: 1_800_000_000_000 },
	});
	// Weekly alone is enough; a 5-hour window alone is not a quota.
	assert.deepEqual(parseCodexSubscriptionUsagePayload({ rate_limit: { primary_window: { used_percent: 37, limit_window_seconds: 7 * 24 * 3600 } } }), {
		provider: "openai-codex",
		usedPercent: 37,
	});
	assert.equal(parseCodexSubscriptionUsagePayload({ rate_limit: { primary_window: { used_percent: 90, limit_window_seconds: 5 * 3600 } } }), null);
});

test("Anthropic payloads report utilization in percent and carry the five-hour window when present", () => {
	// Shape and units as served by api.anthropic.com/api/oauth/usage.
	const usage = parseAnthropicSubscriptionUsagePayload({
		five_hour: { utilization: 28, resets_at: "2026-09-10T12:09:59.984212+00:00", limit_dollars: null, locked_reason: null },
		seven_day: { utilization: 20, resets_at: "2026-09-15T02:59:59.984237+00:00", limit_dollars: null, locked_reason: null },
		seven_day_oauth_apps: null,
	});
	assert.deepEqual(usage, {
		provider: "anthropic",
		usedPercent: 20,
		resetAtMs: Date.parse("2026-09-15T02:59:59.984237+00:00"),
		fiveHour: { usedPercent: 28, resetAtMs: Date.parse("2026-09-10T12:09:59.984212+00:00") },
	});
	assert.deepEqual(parseAnthropicSubscriptionUsagePayload({ seven_day: { utilization: 100 }, five_hour: { utilization: null, resets_at: null } }), {
		provider: "anthropic",
		usedPercent: 100,
	});
	assert.equal(parseAnthropicSubscriptionUsagePayload({ seven_day: { utilization: 101 } }), null);
});

test("an info popup renders once per width, closes on Escape, and reports pointer edges", () => {
	const lines = ["Weekly:  38% used", "5h:      90% used"];
	let closed = 0;
	const popup = new InfoPopup("Usage", lines, (text) => text, plain as never, () => { closed++; });
	const width = infoPopupWidth(lines, 120);
	assert.equal(width, 17 + 2 + 2);
	const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
	const first = popup.render(width);
	assert.deepEqual(first.map(strip), [
		"╭ Usage ────────────╮",
		"│ Weekly:  38% used │",
		"│ 5h:      90% used │",
		"╰───────────────────╯",
	]);
	assert.equal(popup.render(width), first, "same array instance: no re-render at the same width");
	assert.notEqual(popup.render(width + 1), first);

	const seen: string[] = [];
	popup.onPointer = (at) => { seen.push(at); };
	popup.handleMouse({ type: "move", button: "none", x: 0, y: 1, width, height: 4, screenX: 0, screenY: 0 } as never);
	popup.handleMouse({ type: "move", button: "none", x: 3, y: 1, width, height: 4, screenX: 0, screenY: 0 } as never);
	popup.handleMouse({ type: "move", button: "none", x: 3, y: 3, width, height: 4, screenX: 0, screenY: 0 } as never);
	assert.deepEqual(seen, ["edge", "inside", "inside"]);

	popup.handleInput("x");
	assert.equal(closed, 0);
	popup.handleInput("\x1b");
	popup.handleInput("\x1b");
	assert.equal(closed, 1);
	assert.equal(popup.isClosed, true);
});

test("an info popup wraps rather than truncating at narrow widths", () => {
	const lines = ["Weekly:  52% used (18% ahead) | resets in 4d16h"];
	const popup = new InfoPopup("Usage", lines, (text) => text, plain as never, () => {});
	const width = 36;
	const rendered = popup.render(width);
	assert.equal(rendered.length, infoPopupHeight(lines, width));
	assert.deepEqual(rendered.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "")), [
		"╭ Usage ───────────────────────────╮",
		"│ Weekly:  52% used (18% ahead) |  │",
		"│ resets in 4d16h                  │",
		"╰──────────────────────────────────╯",
	]);
	assert.ok(rendered.every((line) => visibleWidth(line) === width));
	assert.ok(rendered.every((line) => !line.includes("…")));
});

test("Anthropic model-scoped weekly limits apply only to the matching model", () => {
	const reset = "2026-12-22T03:00:00+00:00";
	const usage = parseAnthropicSubscriptionUsagePayload({
		seven_day: { utilization: 67, resets_at: reset },
		limits: [
			{ kind: "weekly_all", percent: 67, resets_at: reset, scope: null },
			{ kind: "weekly_scoped", percent: 100, percent_precise: 100, resets_at: reset, scope: { model: { id: null, display_name: "Fable" }, surface: null }, scope_key: "fable" },
			{ kind: "weekly_scoped", percent: 10, resets_at: reset, scope: { model: null, surface: { display_name: "Cowork" } }, scope_key: "cowork" },
		],
	}, "claude-code")!;
	assert.deepEqual(usage.modelLimits, [{ key: "fable", label: "Fable", usedPercent: 100, resetAtMs: Date.parse(reset) }]);
	assert.equal(modelLimitFor(usage, { id: "claude-fable-5-2" })?.label, "Fable");
	assert.equal(modelLimitFor(usage, { id: "claude-opus-5-5", name: "Claude Opus 5.5" }), undefined);
	// The scoped limit binds only when it is the more used one.
	assert.equal(bindingWeeklyWindow(usage, { id: "claude-fable-5-2" }).usedPercent, 100);
	assert.equal(bindingWeeklyWindow(usage, { id: "claude-opus-5-5" }).usedPercent, 67);
	assert.equal(bindingWeeklyWindow({ ...usage, modelLimits: [{ ...usage.modelLimits![0], usedPercent: 5 }] }, { id: "claude-fable-5-2" }).usedPercent, 67);
	// An explicit model id matches that id or its dated variants, not a token.
	const byId = { ...usage, modelLimits: [{ key: "x", label: "X", modelId: "claude-x-1", usedPercent: 50 }] };
	assert.ok(modelLimitFor(byId, { id: "claude-x-1-20261201" }));
	assert.equal(modelLimitFor(byId, { id: "claude-x-10" }), undefined);

	const now = Date.parse(reset) - 3.5 * DAY;
	assert.deepEqual(usagePopupLines(usage, now, plain, { id: "claude-fable-5-2" }), [
		"Weekly:        67% used (17% ahead) | resets in 3d12h",
		"Fable weekly: 100% used (50% ahead) | resets in 3d12h",
	]);
	assert.equal(usagePopupLines(usage, now, plain, { id: "claude-opus-5-5" }).length, 1);
});
