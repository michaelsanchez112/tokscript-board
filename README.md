# Tokscript board

The Apple TV KPI board as one web page. A GitHub Actions job reads Lemon Squeezy every 10 minutes, encrypts the board (AES-256-GCM, padded to a fixed size) into `site/data.enc`, and GitHub Pages serves it. The page decrypts it in the browser; the repo and the Pages site hold no readable numbers.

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
