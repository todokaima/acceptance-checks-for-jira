# Acceptance checks for Jira

A story's acceptance criteria, turned into runnable API checks by a Rovo agent. The checks run from the Jira issue
against your own services, and the team's knowledge lives in Confluence as a key-value store.

Built on Atlassian Forge for Codegeist 2026: a Jira issue panel, a Rovo agent with 15 actions, and the Confluence
knowledge store.

## Install

**[Install the app in Jira and Confluence](https://developer.atlassian.com/console/install/bae918eb-5695-4fcc-a0e1-8272f404effa?signature=AYABeAAt9ZrRcU5JTjGLx0Yk1oEAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBoLRAyBdD5ZycW9YNNEv%2B6wAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDK6Ixw%2BArf1UgXDAmgIBEIA7PyFKgyZLXIClPxGpFDIBijvpC3SnUDumEV2jc2oG2OUpzK47rAuuY5IjoQ03gQd1W5D2hgkbbmeG50YAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgGqnf3ONa%2B%2FgVPMqzRCgoH2AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMX1iqQ3skldJwN5NYAgEQgDtIqZJHU0bLn1ubHsL1IItJHMYx0CGtV%2Fy4sta8Wjh6U3c0c7wT2aPsFMICkNAM50qYBX7CUcxSd9shgQAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAaGfpPfkY5%2FHOOzxeR%2BgB%2F8AAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAzormfLQxD4wIfV1OYCARCAO9Vea4vbeQWRT5srQ6mIrUbg9Rg1E%2F33t3nY8laDYeD%2FrOuDDjF%2BP0SWOuEelsN3D3fgllgWttj05B02AgAAAAAMAAAQAAAAAAAAAAAAAAAAAIa%2FXOVzYKmtYDQL%2FXAG8yD%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJCuEIkr9gFixOkIQhSwmccDhSfONf76Mkrnrob2tWQaQBQW7EZTJrKxJMns4KA6MHGbfbRrXlO1xx0W0%2FSZyOnYvw%3D&product=jira&product=confluence)**: opens Atlassian's install page; pick your site.

## What it does

- **The Acceptance checks panel** (on any Jira issue). Each check is an HTTP request with assertions
  (`status == 201`, `state == "created"`). Variations send the same request with other inputs (`run(quantity=0, expect=400)`).
  Checks are chained, and values flow on (`processingId` from an order into the next check). **▶ Run** runs them in your
  browser and keeps the results on the issue.
- **The Acceptance agent** (Rovo). It reads the criteria and the knowledge store, and writes the checks, which appear
  live in the panel. It explains a failed run and files a linked bug.
- **The knowledge store** (Confluence). One page per project, `<PROJECT> knowledge store`, holds a plain
  **Key | Value | Note** table of service addresses, routes (from Swagger), OAuth2 clients (never secrets) and gateways.
  Shared checks are child pages (`session.<name>`), and `template.story` gives new tickets their checks.

## Try it (judges)

### 1. Install
- Install the app from the **installation link** in the submission, for **Jira and Confluence**.
- The agent needs **Rovo** on the site. A Forge demo site has it (`forge site provision`); free developer sites don't.

### 2. Without running any services (about 5 min)
1. Create a Task in a software project, with criteria in its description, for example:
   ```
   AC1: changing a product's price answers 200 with the new price
   AC2: the product list then shows the new price
   AC3: changing the price of a product that doesn't exist is refused (404)
   AC4: a negative price is refused (400)
   AC5: a change without a price is refused (400)
   AC6: a price can't be more than 100 (400)
   ```
2. On the issue, click **Apps** (the hexagon button under the title) → **Acceptance checks**.
3. In the panel: **☰** → open **Knowledge graph** → **+ Create the knowledge store**. A Confluence page
   `<PROJECT> knowledge store` appears, with the demo services (shop, kitchen) as keys and values.
4. Rovo chat → *Change agent* → **Acceptance agent** → "Write the acceptance checks for <KEY>". The checks appear in the
   panel.

If the panel says "Failed to fetch" on its very first load, reload the issue once.

### 3. Run the checks against the demo services (about 5 min, only Docker needed)
```bash
git clone https://github.com/todokaima/acceptance-checks-for-jira && cd acceptance-checks-for-jira
./release/start-demo.sh SHOP        # your Jira project key
```
It pulls the images from Docker Hub (shop, kitchen, their databases, Kafka, the gateway, a Cloudflare tunnel), waits
for the tunnel and prints two rows. Add them to the table on the **knowledge store page** in Confluence:

| Key | Value |
|---|---|
| `env.local-judge.label` | `Judge's laptop` |
| `env.local-judge.gateway` | `https://<the address it printed>` |

(With `local/.env` holding `ATLASSIAN_EMAIL`, `ATLASSIAN_API_TOKEN` and `ATLASSIAN_SITE`, the script adds them itself.)
A new address can take a few minutes to start answering; the script says when it's ready.

In the panel: **☰ → ⟳ Reload from the store**, set the **env** picker to **Judge's laptop**, then **▶ Run flow**.
For the example above, everything passes except **AC6**: the shop accepts a price of 150, a real bug the checks find.
Then ask the agent: "Explain the last run's results" and "File a bug for the failing check".

`docker compose -f release/compose.yaml down` stops everything.

## How the addresses work
A check says `shop/products`, not a URL. The panel resolves it for the chosen environment, in this order:
1. an address typed in ☰ → Addresses (in this browser only)
2. `app.<id>.<env>.url` in the store
3. `env.<env>.gateway` + the app's prefix (`app.shop.prefix` = `/shop`)

So with `env.local-judge.gateway`, `shop/products` becomes `https://<tunnel>/shop/products`. The gateway turns that
into `http://shop:8085/products`.

## Repository layout
| Path | What |
|---|---|
| `forge/` | The Forge app: `manifest.yml`, the backend (`src/index.js`, the store format `src/kv.js`, `src/validate.js`), the agent's prompt (`prompts/agent.txt`) |
| `feclient/` | The panel: a browser-only app with no build step (`js/app.js`, `engine.js`, `graph.js` …); `AGENTS.md` documents the session and graph formats |
| `sessions/graph.json` | The demo services' knowledge graph: the store's first rows |
| `local/` | For developers: `gateway.py` (one port for all services), `start.sh` (gateway + tunnel + the store row), `set_gateway.py` |
| `release/` | The demo services as Docker images: `compose.yaml` (for judges) and `build-and-push.sh` |
| `testclient/` | The demo services' source: shop (`service1`) and kitchen (`service2`), Spring Boot |

## Develop
```bash
cd forge
npm install
npm run test-kv                     # the knowledge store format
npm run build                       # copies feclient into the app
forge deploy -e development && forge install       # Jira and Confluence
```
For local development with your own services: `local/start.sh` starts the gateway and one tunnel, and writes
`env.local-<you>.gateway` into the store. It reads your Atlassian email and API token from `local/.env`
(`ATLASSIAN_EMAIL`, `ATLASSIAN_API_TOKEN`, `ATLASSIAN_SITE`). Never commit that file.

## Limits and next steps
- Inside Jira the panel can't call `localhost`, so local services go through a tunnel (`*.trycloudflare.com` is
  allowed). Quick tunnels change address on every start.
- Next: running checks on dev from the backend, a built-in demo API, fixed per-developer addresses, a Confluence macro
  with live status, and the agent keeping checks in step when the criteria change.
