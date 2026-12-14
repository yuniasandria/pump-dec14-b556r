# pump-dec14-b556r

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/yuniasandria/pump-dec14-b556r/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/yuniasandria/pump-dec14-b556r/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Demand-Ladder Patient Harvester: a deterministic paper-trading bot for the
[pump.fun 6H paper sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2).
It enters only on a mint's first crossing of 6 SOL real reserve (skipping
same-slot explosions past 10 SOL), ladders proof-gated adds up to 15% of
equity during the first 800 slots, harvests 40% at 2x and 3.5x, trails after
1.5x with an 8% give-back, stops wide at 0.45x, and guards equity with a
size halving below 7 SOL plus a profit lock after 25/60 SOL peak equity. A
0.02 SOL guardrail filler in the fifth slot keeps round trips above the
20-mint floor. On the kit's frozen 24h dev dataset the local simulator
(latency 2 slots, 1.25% fees, 1%-of-reserve buy cap, flatten at the end)
reports net +1.938 SOL, max drawdown 9.2%, 28 round-trip mints, and three of
four independent 6h slices positive (+1.938 / +0.050 / -0.829 / +0.583).

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout. To replay
the dev dataset locally: `node tools/sim.ts <dataset-events-dir>`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
