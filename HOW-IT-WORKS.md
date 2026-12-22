# How it works: Acceptance checks for Jira

**A story's acceptance criteria, turned into runnable API checks by a Rovo agent.** The checks run from the Jira
issue against your own services, and the team's knowledge (service addresses, routes, auth) lives in Confluence as a
key-value store that people and agents both read.

Built on Atlassian Forge for Codegeist 2026: a Jira issue panel, a Rovo agent with 15 actions, and a Confluence
knowledge store. Forge app id `bae918eb-5695-4fcc-a0e1-8272f404effa`. To install and try it, see the [README](README.md).

## Capabilities

| | What you can do |
|---|---|
| **Write checks from criteria** | Ask the Acceptance agent "Write the acceptance checks for SHOP-1": it reads the story's criteria and the knowledge store, asks about cases the criteria leave open, and saves the checks onto the issue. They appear live in the panel |
| **HTTP checks with assertions** | Each check is a request (`POST shop/orders`) plus assertions: `status == 201`, `state == "created"`, `items.length > 0`, `matches`, `exists`, `is number` … Click a value in a response to add an assertion for it |
| **Variations** | One check, many inputs: `run(quantity=0, expect=400)` in Python (Pyodide, in the browser) or JavaScript. Each line sends the request once |
| **Flows** | Checks are linked, and values flow on: the order's `processingId` goes into the next check's URL |
| **Run anywhere** | ▶ Run in the panel sends the requests from your browser to *Local*, *Dev* or *your laptop* (through a tunnel), chosen per run. Results are kept on the issue |
| **Explain and file bugs** | "Explain the last run's results" gives each failure in plain words. "File a bug for the failing check" creates a linked Bug with the request, the expected and the actual response |
| **Knowledge store in Confluence** | One page per project, a Key/Value/Note table: service addresses per environment, routes with example bodies (from Swagger), OAuth2 clients (never secrets), gateways. Edit it like a spreadsheet; every ticket in the project reads it |
| **Share and reuse** | Share an issue's checks as a Confluence page (`session.<name>`), open them in any other issue, and make new tickets start from them (`template.story`) |
| **Reports** | Publish an issue's checks and last run as a Confluence page, linked from the issue |
| **Local services** | One command (`local/start.sh` or `release/start-demo.sh`) starts a gateway and a tunnel, and puts your laptop's address in the store as one row |

## Architecture

```
 Confluence                       Atlassian cloud (Forge)                 Browser              Developer's laptop
┌──────────────────────┐        ┌────────────────────────────┐        ┌──────────────┐      ┌──────────────────────┐
│ <PROJECT> knowledge  │◄──────►│ Forge functions (Node 22)  │◄──────►│ Acceptance   │─────►│ tunnel (Cloudflare)  │
│ store: Key|Value|Note│  REST  │  · panel resolver           │ invoke │ checks panel │ HTTPS│        │             │
│ session pages        │  API v2│  · 15 Rovo agent actions    │        │ (Custom UI)  │      │ gateway :8090        │
│ run reports          │        │  · issue-created trigger    │        │  board, runs,│      │  /shop    → :8085    │
└──────────────────────┘        │  · Forge storage (KVS)      │        │  variations, │      │  /kitchen → :8086    │
            ▲                   └──────────────┬─────────────┘        │  assertions  │      │ your services        │
            │                                  │ REST                 └──────────────┘      └──────────────────────┘
            │                   ┌──────────────▼─────────────┐
            └──── reads docs ───│ Jira issue: the checks     │◄──── Rovo: the Acceptance agent calls the actions
                                │ (issue property) + results │
                                └────────────────────────────┘
```

- **Atlassian keeps the knowledge and the results; the developer's browser runs the checks.** Requests never go
  through Atlassian's cloud, so they reach services on your laptop or a private dev network.
- **Forge functions** (`forge/src/index.js`) answer the panel and the agent: they read and write the issue's checks
  (a Jira issue property), results and a copy of the graph (Forge storage), and Confluence pages (REST API v2, as the
  user).
- **The panel** (`feclient/`) is a browser-only app with no framework or build step: board, cards, the run engine
  (chains, variations, assertions, extraction), and the knowledge graph that turns `shop/orders` into an address.
- **The Rovo agent** (`forge/prompts/agent.txt` + 15 actions) only acts through those functions. Every session it
  saves is validated first: apps and routes must exist in the store, operators must be known, and every
  `$(variable)` needs a value.
- **The knowledge store** is the source of truth for the project's services. The panel rebuilds its graph whenever
  the page's version changes (`forge/src/kv.js` turns rows into the graph and back, and refuses secrets).

## How it works

1. **A PO writes the criteria** in the story: "AC4: a negative price is refused (400)".
2. **The agent writes the checks.** It reads the issue (`get-issue`), the store (`kv-list`, `get-routes`), and
   saves a session (`save-session`). The open panel polls every 3 s and shows the new cards.
3. **The developer picks an environment and runs.** For each check the panel resolves the address. A check says
   `shop/products`, never a URL. In order:
   1. an address typed in ☰ → Addresses (this browser only)
   2. `app.<id>.<env>.url` in the store
   3. `env.<env>.gateway` + the app's prefix (`/shop`)
4. **Each variation is sent, and its assertions are checked.** Extracted values flow into the next checks. Results
   are saved on the issue.
5. **The agent closes the loop.** It explains failures (`get-results`), files linked bugs (`file-bug`), and shares
   the checks to Confluence (`share-session`).

### The knowledge store's keys
| Key | Example |
|---|---|
| `app.<id>.<env>.url` | `app.shop.local.url = http://localhost:8085` |
| `app.<id>.route.<METHOD> <path>` | `app.shop.route.POST /orders = {"product":"Coffee","quantity":2}` (note: `place an order`) |
| `app.<id>.prefix / openapi / auth / aliases` | `app.shop.prefix = /shop` |
| `env.<env>.label / gateway` | `env.local-teo.gateway = https://….trycloudflare.com` |
| `auth.<id>.type / grant`, `auth.<id>.<env>.tokenUrl / clientId / scope` | OAuth2 client credentials; secrets stay in each browser |
| `header.<Name>` | `header.Accept = application/json` |
| `session.<name>` | a shared session (a child page) |
| `template.<issue type>` | `template.story = session.order-a-dish` |


## Repository layout
| Path | What |
|---|---|
| `forge/manifest.yml` | The Forge modules: `jira:issuePanel`, `rovo:agent`, 15 `action`s, the `trigger`, functions, scopes, egress |
| `forge/src/index.js` | The backend: panel resolver, agent actions, Confluence pages, the knowledge store's page I/O |
| `forge/src/kv.js` | The store format: table rows ↔ knowledge graph, secret refusal (tested by `npm run test-kv`) |
| `forge/src/validate.js` | Checks every session and graph the agent saves |
| `forge/prompts/agent.txt` | The Acceptance agent's instructions |
| `feclient/` | The panel (`js/app.js` board and UI, `engine.js` runs, `graph.js` addresses and auth, `files.js` the issue as a "folder"); `AGENTS.md` documents the session and graph formats |
| `local/` | `gateway.py` (one port for every service), `start.sh` (gateway + tunnel + the store row), `set_gateway.py` |
| `release/` | The demo services on Docker Hub: `compose.yaml`, `start-demo.sh`, `build-and-push.sh` |
| `testclient/` | The demo services' source: shop (`service1`) and kitchen (`service2`), Spring Boot + PostgreSQL + Kafka |
| `sessions/graph.json` | The demo services' knowledge graph: what a new knowledge store starts with |
| `ARCHITECTURE.html` | A visual explainer of the architecture |

## Security and data
- Secrets (client secrets, passwords) are typed in each developer's browser and never stored in Jira or Confluence.
  The store refuses keys and values that look like secrets.
- All data stays in the customer's Atlassian site: issue properties, Forge storage and Confluence pages. Nothing goes
  to the developer. See [PRIVACY.md](PRIVACY.md).
- Requests leave the browser only to the addresses the team configured (their services, through a tunnel), plus
  cdn.jsdelivr.net for the Python runtime.

## Limits and next steps
- Inside Jira the panel can't call `localhost`, so local services go through a tunnel (`*.trycloudflare.com` is
  allowed). Quick tunnels change address on every start; `start.sh` rewrites the store row each time.
- Next: running checks on dev from the backend (no local setup for POs), a built-in demo API, fixed per-developer
  addresses, a Confluence macro with live status, and the agent keeping checks in step when the criteria change.
