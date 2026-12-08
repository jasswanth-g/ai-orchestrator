#!/usr/bin/env bun
/**
 * PreToolUse hook for the Teams send call. The code has already checked the
 * chat is a 1:1 with someone on the auto-reply list and fixed the exact text;
 * this blocks the send unless the tool call matches both, byte for byte, with
 * no mentions. Exit 2 = blocked (stderr goes back to Claude).
 *
 * Expected values come from the environment of the claude process:
 * TEAMS_GUARD_CHAT, TEAMS_GUARD_BODY (base64).
 */
export {};
const SEND = 'mcp__claude_ai_Microsoft_365__teams_send_chat_message';

const input = JSON.parse(await Bun.stdin.text()) as { tool_name?: string; tool_input?: Record<string, unknown> };
const chat = process.env.TEAMS_GUARD_CHAT ?? '';
const body = Buffer.from(process.env.TEAMS_GUARD_BODY ?? '', 'base64').toString('utf8');

const block = (why: string) => {
  console.error(`Blocked by the Teams guard: ${why}`);
  process.exit(2);
};

if (input.tool_name !== SEND) block(`only ${SEND} may run here`);
const t = input.tool_input ?? {};
if (!chat || !body) block('no approved message');
if (t.chatId !== chat) block('that is not the approved chat');
if (t.body !== body) block('the message differs from the approved text');
if (t.mentions !== undefined) block('mentions are not allowed');
if (t.bodyType !== undefined && t.bodyType !== 'text') block('only plain text');
process.exit(0);
