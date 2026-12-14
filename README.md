# pump-dec14-paper-sprint-20261214

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/bexjeh/pump-dec14-paper-sprint-20261214/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/bexjeh/pump-dec14-paper-sprint-20261214/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic dip-bounce paper-trading bot for make.fun's Pump.fun 6H Paper Sprint (Dec 14). It waits for a deeply liquid coin (at least 45 SOL of real reserve) to fall 30–48% from its peak, print a trough, and bounce at least 8% on broad net buying before entering. Initial size builds toward 2.0 SOL under the 100 bps real-reserve order cap; further adds toward 4.5 SOL happen only while the position is already up at least 2%, never into a loser. Exits are a −5% hard stop, +100% take profit, a trailing stop armed at +50% with a 15-point give-back, and a 400-slot stall exit. Small 0.02 SOL probe round trips keep the distinct-coin guardrail covered. Paper money only; no real funds are traded.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout through the vendored SDK shim in `vendor/makefun-bot.ts`. It reads no clock, environment, or randomness, so two runs on the same replay produce identical action logs.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
