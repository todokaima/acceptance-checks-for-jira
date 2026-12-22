# Acceptance flows (feclient)

Interactive acceptance criteria: a PO or BA writes the requests a feature must answer (method, `app/path`, payload,
variations) and what each response must be (assertions); a developer runs them against **local** or **dev** from the
browser while building it. Each flow is a session file in a folder: people edit it here, agents edit the file, and the
page shows each change as it happens. Next: a Jira issue panel (Forge) that opens the issue's flow.

```bash
./serve.sh                     # http://localhost:39993, sessions from ../sessions
./serve.sh --folder ~/flows    # another folder
```

`serve.py` only serves the page and shares one folder (read, watch, save). Every request to the services goes out
from the browser. In Chrome / Edge / Opera, **Files → Open a folder…** works without it (File System Access API).

## The pieces

- **Knowledge graph** (`graph.json` next to the sessions): the apps, their local / dev urls (own port, or a route on
  the API gateway), aliases, routes with example payloads, OAuth2 / bearer / basic auth per app and environment, and
  who calls whom. Written once by admins and developers, reused by every session. **◈ Graph** draws it.
- **A card**: method, `app/path` (`shop/orders`: the graph places it; `→ http://localhost:8085/orders` shows under
  it), environment chips (local, dev, or several at once), payload, **variations** (python or javascript: each
  `run(...)` is one version of the request, e.g. `run(quantity=0, expect=400)`), **assertions** (`status == 201`,
  `state == "created"`, `items.length > 0`, `headers.location exists`; click a value in the response to add one),
  the values passed on to the next cards, an after script.
- **Links**: always / if a condition on the variables / ⏸ manual stop. **▶ Run flow** runs from every card no link
  leads to. Each card shows pass / fail per environment and variation; `<session>.run.json` keeps the last run.
- **Auth**: tokens are fetched (OAuth2 client credentials or password) and cached; secrets are typed in the side
  panel and stay in this browser, never in the graph or the sessions.
- **Watching agents**: the page polls the session file every second. A change made there glows on its card, with a
  badge saying what changed, and goes in the activity list; edits made here are merged (per card and field) and saved.

The formats are in [AGENTS.md](AGENTS.md). The example is `../sessions/browser testclient.json` with
`../sessions/graph.json`, for the testclient stack (`debugEditor-link/link/testlink/testclient`).

## CORS

The page calls the services from another origin, so each service (and the identity provider, for tokens) has to
allow `http://localhost:39993`, the methods, and the headers the cards send (`Content-Type`, `Authorization`,
`X-Link-Run`, `traceparent`, `X-Link-Card`). From inside Jira the origin will be the Forge app's, and Chrome will
also want `Access-Control-Allow-Private-Network: true` on requests to localhost.
