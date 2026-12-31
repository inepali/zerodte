# Deploy to a Hostinger VPS

You need a Hostinger **VPS** (the smallest is enough) and an address for it. Shared, Business and Cloud web hosting are not covered: the bot must run all day and keep its files through updates.

## 1. Prepare

1. In hPanel, set the VPS up with the **Docker** template (Ubuntu with Docker).
2. Point an address at it: in your domain's DNS add an **A record**, for example `trade` to the VPS's IP address. Wait until `ping trade.yourdomain.com` shows that IP.
3. If you use Hostinger's VPS firewall, allow ports **22, 80 and 443** only.
4. Nothing else on the VPS may use ports 80 and 443. If you already run Traefik or Nginx there, remove the `web` service and point your proxy at `bot:8787`.

## 2. Install

Copy the zip up from your computer, then sign in:

    scp zerodte-server.zip root@YOUR_VPS_IP:/opt/
    ssh root@YOUR_VPS_IP

On the server:

    cd /opt && apt-get update && apt-get install -y unzip && unzip -o zerodte-server.zip && cd zerodte
    cp .env.server.example .env && chmod 600 .env
    nano .env
    docker compose up -d --build
    docker compose ps

`bot` should say `healthy` within a minute or two.

## 3. Connect

1. **Stop the bot on your computer** (Ctrl+C). Two bots would both alert you, and each would only know the fills you give it.
2. Open `https://trade.yourdomain.com` and sign in with your password.
3. Tap **Get the sign-in link** and follow the two steps to connect Robinhood.
4. Test everything: `docker compose exec bot node --disable-warning=ExperimentalWarning src/check.ts`

Do this on a day when you hold no trade.

## Keep your records from your computer (optional)

Do this before connecting Robinhood, with the bot stopped on both sides. On your computer, start the new version once so it makes the database, stop it with Ctrl+C, then:

    scp data/zerodte.db root@YOUR_VPS_IP:/opt/zerodte/

On the server:

    docker compose stop bot
    docker compose run --rm --no-deps -u root --cap-add CHOWN --cap-add DAC_OVERRIDE -v ./zerodte.db:/in.db:ro bot sh -c "rm -f data/zerodte.db-wal data/zerodte.db-shm && cp /in.db data/zerodte.db && chown node:node data/zerodte.db"
    docker compose start bot && rm zerodte.db

Never copy `robinhood.json`. Sign in again on the server instead.

## Day to day

| To | Run in /opt/zerodte |
|---|---|
| See what it's doing | `docker compose logs -f --tail 100 bot` |
| See your results | `docker compose exec bot node --disable-warning=ExperimentalWarning src/report.ts` |
| Update | Copy up the new zip, `cd /opt && unzip -o zerodte-server.zip && cd zerodte && docker compose up -d --build` |
| Restart | `docker compose restart bot` |
| Download a backup | `docker compose cp bot:/app/data/backups ./backups` |

Update after the close, or when you hold nothing. Nothing watches your trade while it restarts.

## The database

One SQLite file, `zerodte.db`, on the Docker volume `data`. It has every event (`journal`), each day's state (`days`) and your real trades (`trades`). It is copied every day after 5 PM ET, and the last 14 copies are kept **on the same server**, so download one now and then or turn on Hostinger's VPS backups.

`docker compose down -v` deletes the database. Leave out the `-v`.

## Security

- The dashboard can close trades, so use a long password. Five wrong tries block that visitor for a minute.
- The Robinhood sign-in is on the server (`robinhood.json`, not in the database or its backups). Anyone with root on the VPS could trade with it. Use SSH keys, turn off password logins, and keep the system updated.
- If the server is ever compromised, disconnect the agent in the Robinhood app first.
