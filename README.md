# Tokscript board

The Apple TV KPI board as one web page. A GitHub Actions job reads Lemon Squeezy on a roughly ten-minute cycle, encrypts the board (AES-256-GCM, padded to a fixed size) into `site/data.enc`, and GitHub Pages serves it. The page decrypts it in the browser; the repo and the Pages site hold no readable numbers.

## Data and refresh timing

MRR uses unique subscriptions with live status, including past-due subscriptions. It is the monthly equivalent of plan prices times quantities, before discounts and tax. ARR annualizes the same plan values. Both round only after adding the full portfolio. Expired, unpaid, suspended and cancelled subscriptions do not contribute. All time uses the store revenue total.

Plan mix counts live annual and monthly subscriptions by billing interval, plus paid Lifetime units from the two verified Tokscript products. Past due is a payment status within those subscriptions. Lifetime excludes free, refunded and test purchases, and never contributes to recurring revenue or projected renewals. These are plans, not unique people. Recent orders are reconciled on the usual cycle and older purchases are checked daily.

The store day ends at 4 PM fixed PST (midnight UTC). Record revenue uses completed store days and complete months in the paid sales ledger. Peak coverage counts overlapping recorded subscription terms through their access end, including paid-through cancellations. Unknown ends for non-live subscriptions are excluded. This is a reconstructed count of subscription terms, not a historical count of unique people or renewals.

The public GitHub environment `board-refresh` has a seven-minute wait timer. After the fetch and cache save, a separate job with no project secrets waits before dispatching one follow-up. A missing or shortened timer stops the chain. Each chain is capped at 144 follow-ups, with an off-peak schedule as a fallback. Runs are serialized, and GitHub queue times vary. Set the repository variable `PAUSE_BOARD_TIMER` to `true` to leave only the schedule, or pass `remaining=0` for a single manual refresh. The browser and TV check for a new snapshot every minute while open.

## The link is a password
Open `https://<pages-url>/#k=<DATA_KEY as base64url>`. The `#k=` part is the key: anyone with the full link can read the board, so share it only like a password. The part after `#` is never sent to a server. The page keeps it in the address bar, so bookmarks and home-screen icons work, and also remembers it on each device once it has opened the board.

## Secrets
- `LS_KEY`: the Lemon Squeezy API key (read access to the store).
- `DATA_KEY`: 32 random bytes, base64 (`openssl rand -base64 32`).

## Rotating
- `DATA_KEY`: set a new value in the repo secrets and run the `board` workflow by hand. The old state no longer decrypts, so that run does a full first fetch (a few minutes). Then open the new link once on each device; old links stop working.
- `LS_KEY`: create a new key in Lemon Squeezy, replace the secret, delete the old key. Nothing else changes.
- The current Lemon Squeezy key expires on 2027-03-04, and Lemon Squeezy closes on 2027-03-31. The board stops updating at whichever comes first.

## Local
- Tests: `node --test fetch/` on Node 20 (on Node 22+ use `node --test 'fetch/*.test.mjs'`).
- Preview with invented numbers: `node fetch/fixture.mjs`, then `python3 -m http.server 8765 --directory site` and open the printed `?fixture=1#k=...` link.
