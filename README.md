# valt-charger

Starts charging on a Vålt car charger as soon as the car is plugged in, and tells
your phone. It runs on Cloudflare's free plan: no server and no app to install.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/victorarias/valt-charger)

## Set it up

You need a Vålt account that has **exactly one** charger, and a free
[GitHub](https://github.com/signup) account. The button copies this code into it.

1. Click **Deploy to Cloudflare** above. Sign in to Cloudflare, or make a free
   account, and connect your GitHub account when it asks.
2. Fill in your Vålt email and password, then click **Deploy**.
3. When it finishes, Cloudflare shows your Worker's address, such as
   `https://valt-charger.<your-name>.workers.dev`. You can always find it again
   under **Workers & Pages → valt-charger** in the Cloudflare dashboard.

From then on, every plug-in starts charging within about three minutes.

### Notifications on your phone

Open your Worker's address on your phone.

- **iPhone** (iOS 16.4 or newer): in Safari, tap **Share → Add to Home Screen**,
  then open **Car charger** from your Home Screen.
- **Android**: open it in Chrome.

Type your Vålt password, tap **Turn on notifications**, and allow them. A
notification arrives right away. **Send a test notification** checks it at any
time, and **Turn off notifications** stops them on that phone. You can turn
them on for more than one phone.

You'll hear:

- **Car connected. Charging started.** when it started charging for you.
- **Car unplugged.**
- **Charging could not be started**, with the reason. It keeps trying every 10
  minutes; start it in the Vålt app meanwhile.
- **The charger has not been readable for 15 minutes**, if Vålt's site is down
  or has changed, and again when it recovers.

### Try it without starting anything

In the Cloudflare dashboard, open **valt-charger → Settings → Variables and
Secrets**, set `DRY_RUN` to `1`, and deploy. It then finds the start button,
tells you, and leaves it alone. Set it back to `0` to let it start charging.

### Remove it

Delete the Worker under **valt-charger → Settings → Delete**. That stops
everything and removes your password from Cloudflare.

## How it works

Vålt's app is a website (`affinity.vålt.se`) built with .NET Blazor Server. A
page like that has no API: the browser keeps a WebSocket open, the server sends
it changes to the page, and the browser sends back clicks. This Worker speaks
that protocol itself, so it needs no browser.

```
cron, every minute
  └─ Charger (Durable Object: plug-in state, login cookies, phones)
       ├─ open the home page's Blazor circuit       src/circuit.ts
       │    (log in first if the cookies expired)   src/valt.ts
       ├─ rebuild the page from render batches      src/renderbatch.ts
       ├─ read the charger card's status line
       ├─ decide: idle / start / unplugged          src/decide.ts
       └─ on start: open the charger sheet, press "Start…", notify phones
                                                    src/push.ts (Web Push)
public/  the phone page and its service worker
```

The start rule: a car has to look connected for 2 minutes, start is pressed once
per plug-in, a failed start retries every 10 minutes, and "No cable connected"
for 5 minutes ends the plug-in. "Not connected" (the charger itself briefly
offline) is ignored.

Your Vålt password stays in your Cloudflare account as a secret. The phone page
asks for it before it turns notifications on, and five wrong tries lock that for
an hour. Logs and notifications show the charger status with its numbers hidden.

## Cost

Nothing, on Cloudflare's free plan. Over its first two days one copy ran 2,627
polls a minute apart, and Cloudflare stopped none of them. An idle poll uses
6–13 ms of CPU, a login about 40 ms and pressing Start about 35 ms. Each poll
is two requests (the cron and the Durable Object), about 2,900 a day of the
free plan's 100,000.

## Develop

```sh
npm install
npm test                 # start rule, Web Push encryption and signing
npm run check            # typecheck
cp .dev.vars.example .dev.vars   # fill in a Vålt login
npx wrangler dev --test-scheduled
curl 'http://localhost:8787/__scheduled?cron=*+*+*+*+*'
```

Wrangler expands `$` in `.dev.vars`, even inside quotes, so write a `$` in
the password as `\$`. Secrets set in the dashboard or with
`wrangler secret put` are taken as typed.

`npx wrangler tail` shows one line a minute, such as
`poll: idle: No cable connected [since …: ok 812, blind 0, killed 0]`. The
counts run from the first poll: `blind` is a poll that could not read the
site, and `killed` one that Cloudflare stopped. `wrangler tail` prints nothing
without a terminal; under a script, run it through `script -q`.

## When Vålt changes the site

The Worker depends on the login form (email and password inputs and a "Login"
button), the charger card (`button.station-button`, status on its last line),
and the sheet's button whose label starts with "Start" (or "Stop"/"End" while
charging). A change shows up as the "not readable" notification, or as a
failed start that lists the buttons it saw.
