// Fresh-momentum paper bot — entrypoint for agent-fun/replay/v2.
//
// The harness speaks the protocol on stdin/stdout: a `hello` handshake first,
// then one `batch` per slot (events, marks, fills, account), and this bot answers
// each batch with its `orders`. The shim in vendor/makefun-bot.ts owns the wire;
// strategy.ts owns every trading decision. Deterministic by construction: no
// clock, no randomness, no environment reads — the same replay always yields the
// same action log.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
