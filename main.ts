// Entry point: hand the Demand-Ladder Patient Harvester to the vendored
// agent-fun/replay/v2 shim, which owns the stdin/stdout wire protocol.
import { runBot } from "./vendor/makefun-bot.ts";
import { createStrategy } from "./strategy.ts";

await runBot(createStrategy());
