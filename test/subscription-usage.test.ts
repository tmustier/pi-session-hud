import assert from "node:assert/strict";
import test from "node:test";
import { parseAnthropicSubscriptionUsagePayload, parseCodexSubscriptionUsagePayload } from "../pi-session-hud.js";
import { claudeCodeConfigDir, claudeCodeKeychainService, parseClaudeCodeAccessToken } from "../subscription-usage.js";

test("treats Codex used_percent as a percentage at the 1% boundary", () => {
	const usage = parseCodexSubscriptionUsagePayload({
		rate_limit: {
			primary_window: {
				used_percent: 1,
				limit_window_seconds: 7 * 24 * 60 * 60,
			},
		},
	});

	assert.equal(usage?.usedPercent, 1);
});

test("reads Claude Code's stored OAuth token only while it is unexpired", () => {
	const raw = (expiresAt: number) => JSON.stringify({ claudeAiOauth: { accessToken: "tok", expiresAt } });
	assert.equal(parseClaudeCodeAccessToken(raw(2_000), 1_000), "tok");
	assert.equal(parseClaudeCodeAccessToken(raw(1_000), 1_000), undefined);
	assert.equal(parseClaudeCodeAccessToken("not json"), undefined);
	assert.equal(parseClaudeCodeAccessToken(JSON.stringify({})), undefined);
});

test("locates Claude Code's keychain item for default and custom config dirs", () => {
	assert.equal(claudeCodeKeychainService(), "Claude Code-credentials");
	assert.match(claudeCodeKeychainService("/tmp/claude"), /^Claude Code-credentials-[0-9a-f]{8}$/);
	assert.equal(claudeCodeConfigDir({ PI_CLAUDE_CODE_CONFIG_DIR: "/a", CLAUDE_CONFIG_DIR: "/b" }), "/a");
	assert.equal(claudeCodeConfigDir({}), undefined);
});

test("attributes Anthropic usage payloads to the claude-code provider", () => {
	const usage = parseAnthropicSubscriptionUsagePayload({
		five_hour: null,
		seven_day: { utilization: 67, resets_at: "2026-12-22T03:00:00+00:00" },
	}, "claude-code");
	assert.equal(usage?.provider, "claude-code");
	assert.equal(usage?.usedPercent, 67);
	assert.equal(usage?.resetAtMs, Date.parse("2026-12-22T03:00:00Z"));
	assert.equal(usage?.fiveHour, undefined);
});
