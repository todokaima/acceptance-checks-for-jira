# Acceptance checks for Jira (Forge)

- **Issue panel** "Acceptance checks": feclient (../feclient) inside the issue. The issue is its folder: the session is
  kept on the issue, the run's results and the project's knowledge graph in the app's storage. The requests go from the
  developer's browser, so they reach their local services.
- **Rovo agent** "Acceptance agent" (prompts/agent.txt) with these actions (src/index.js):

| action | what |
|---|---|
| `get-graph` | the project's knowledge graph |
| `get-session` | the issue's session |
| `save-session` | checks the session (src/validate.js: format, apps and routes of the graph, `$(variables)` with no value) and saves it on the issue; refused with the reasons, so the agent fixes it |
| `get-results` | the last run, failures in full |
| `file-bug` | a Bug (or Task) in the project with the request, expected and actual, linked to the story |

Where things are kept:

| what | where |
|---|---|
| session | issue property `acceptance-session` (`{text, mtime, by}`), 32 KB at most |
| last run | app storage `results:<ISSUE-KEY>` |
| knowledge graph | app storage `graph:<PROJECT>`, saved from the panel (side panel → Project → save), else `graph:default`, else `src/default-graph.js` (built from ../sessions/graph.json) |

## Run it

```bash
npm install
npm run build            # copies ../feclient into static/panel, bundles @forge/bridge, makes src/default-graph.js
forge register           # once: fills in app.id in manifest.yml
forge deploy
forge install            # on your site, product Jira
forge tunnel             # optional: the backend runs from this folder while you work on it
```

Rovo isn't on the free developer sites: use a Forge demo site (Jira with Rovo).

Inside Jira the panel can't call `localhost` (Forge doesn't allow it in the manifest). Give each local service a
tunnel and type its address in the panel (side panel → Addresses, kept in that browser):

```bash
cloudflared tunnel --url http://localhost:8085   # prints https://<random>.trycloudflare.com: paste it for shop / Local
cloudflared tunnel --url http://localhost:8086   # the same for kitchen
```

Anyone with a tunnel's address reaches that service while it runs: fine for test services, stop it after. The
services must allow the panel's origin (CORS, see testclient's `CorsConfig.java`: `*.atlassian-dev.net`). The dev
environment's gateway goes in `manifest.yml` under `permissions.external.fetch.client`; after changing permissions,
`forge deploy` and `forge install --upgrade`.

## Not checked yet

Written without Node or a Jira site at hand, so not run. Things to watch on the first deploy:
- `forge lint` on the manifest (the icon URL, the action inputs).
- The panel's content security policy: python variations load Pyodide (WebAssembly) from cdn.jsdelivr.net and
  javascript variations use `new AsyncFunction`; if Jira's policy blocks those, cards without variations still run.
- The panel is 720 px high (extra.css, `html.forge`).
