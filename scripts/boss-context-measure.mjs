#!/usr/bin/env node
// Context per request and compactions in Claude Code transcripts (card 2394's measurement).
// Usage: node scripts/boss-context-measure.mjs <transcript.jsonl>...
// Requests are deduped by requestId (a message streams as several rows); context per
// request = input + cache read + cache creation tokens. Compactions are the
// compact_boundary rows: trigger "manual" is a typed /compact, "auto" is the CLI's own.
import fs from 'node:fs';

const OVER_TOKENS = 150_000;

for (const f of process.argv.slice(2)) {
  const byRequest = new Map();
  const compacts = [];
  const models = new Set();
  let first = null;
  let last = null;
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.timestamp) { first ??= o.timestamp; last = o.timestamp; }
    if (o.type === 'system' && o.subtype === 'compact_boundary') {
      compacts.push({ at: o.timestamp, trigger: o.compactMetadata?.trigger, preTokens: o.compactMetadata?.preTokens });
    }
    const u = o.type === 'assistant' ? o.message?.usage : undefined;
    if (!u) continue;
    if (o.message.model) models.add(o.message.model);
    const ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    byRequest.set(o.requestId || o.message.id || o.uuid, ctx);
  }
  const ctx = [...byRequest.values()].filter((v) => v > 0);
  const mean = ctx.length ? Math.round(ctx.reduce((a, b) => a + b, 0) / ctx.length) : 0;
  console.log(JSON.stringify({
    file: f.split('/').pop(), first, last, models: [...models], requests: ctx.length, meanContext: mean,
    maxContext: ctx.length ? Math.max(...ctx) : 0, over150k: ctx.filter((v) => v > OVER_TOKENS).length, compacts
  }));
}
