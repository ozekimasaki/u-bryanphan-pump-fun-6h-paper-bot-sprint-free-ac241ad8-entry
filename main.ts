// Entry point for the Pump.fun 6H Paper Bot Sprint entry.
//
// All trading logic lives in strategy.ts; this file only wires that strategy
// into the vendored agent-fun/replay/v2 shim, which owns the stdin/stdout
// protocol with the harness. Run by the grader as `node main.ts` on Node 22.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
