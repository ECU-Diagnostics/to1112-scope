# a2-dual: two-channel stream above 400k per channel (check on hardware)

## Hypothesis (found in code, not yet measured)
`StreamSession::step` waited `period - (now - last_t)` where `last_t` is set when the reply
ARRIVES. So the cycle was round trip + period, not max(round trip, period).
Per lane at 500k: period = min(10 ms, 3500/500k = 7 ms) = 7 ms. With a G round trip of
~3.7 ms (SPI 1.8 + USB 1.5 + circle 0.4, ideas-link.md) the cycle was ~10.7 ms, n = 5350 > NMAX 5000
-> daemon overrun (flag bit0, `last = p - 5000`) -> ~6.5% loss; at 600k: 9.5 ms, n = 5700, ~12% loss.
Observed 4% / 10%. One lane has a 10000 cap: at 1.2M, period 2.9 ms + RT ~2.5 ms = 5.4 ms -> 6500 < 10000, no loss.
(sr in step() is the effective rate, STREAM_NOMINAL_X applies; the numbers above are per delivered lane rate.)

Fix (rust/scoped/src/stream.rs): the period is now start-to-start (`poll_t0` set before `ask("G")`,
helper `poll_period`). Daemon unchanged (1 lane identical by construction).
Expected: cycle = max(RT, period); dual loss gone up to about 5000 / RT
(RT 6.4 ms -> ~780k per lane, RT 3.7 ms -> ~1.3M; SPI/USB sum is the limit then).

## Steps (lead; scoped rebuilt with this change, daemon as is)
1. Deploy the new scoped build. Leave dual_sr at 400000. Run sr8.py at 400k: must still be gapless
   (regression check); polls/s rises a little.
2. Raise dual_sr stepwise via ws `{"type":"stream_opts","dual_sr":N}` (what sr8.py does):
   500000, 600000, 700000, 800000, 1000000. At each: 10 s stream, count gaps (flag bit0 / index jumps),
   delivered S/s per channel = sum of chunk n / time.
3. Success: 500k and 600k with 0 gaps and delivered == requested. Find the highest dual_sr with 0 gaps over
   30 s, keep ~15% margin as the default.
4. If 500k still loses after the fix, the cause is NOT the period: log per poll dt (start to start) and n.
   Expected dt ~ 7 ms, n ~ 3500 at 500k. n > 5000 or flags&1 = daemon cap/jitter; dt far above 10 ms =
   host stalls (browser clients, libusb). Compare with `C 1` (one lane) at the same byte rate.
5. Daemon-side follow-ups, only if step 3 saturates below ~800k (not implemented): raise NMAX per lane
   (ideas-link idea 3, keep write < 15000 B), GS push (idea 1).
6. Rollback: dual_sr back to 400000 via stream_opts; redeploy the previous scoped.

## Where the time goes (2 lanes, per poll of n samples per lane)
SPI transactions per G: rreg 0F, one bulk per lane (n <= 4080; n > 4080 gives 2 per lane), rreg 0D, rreg 0E
= 5 (7 above 4080). Wire ~2n bytes at ~47 MHz (n=3500: ~1.2 ms), USB ~2n bytes, circle 0.37 ms.
Lanes live at different chadd, so they cannot share one bulk; no cheaper single-pass read without a ring
layout change (unverified, needs the `H` ring experiment from ideas-link.md).
