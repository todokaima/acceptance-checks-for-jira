# Working on acceptance flows (for agents and people)

A **session** is one acceptance flow: HTTP requests (cards), each with its payload and what its response must be,
linked into a chain. It's a JSON file in a folder; the page (feclient) watches that file. When you change it, the
page shows the change as it happens: the card glows, the activity list says what changed. Edits made in the page are
written back to the same file, so write whole valid JSON in one go (write to a temp file and rename if you can).

The **knowledge graph** (`graph.json`, next to the sessions) says where each app is. Cards name apps, not hosts.

## Session file

```json
{
  "name": "Order a dish from the menu",
  "graph": "graph.json",
  "env": "local",
  "by": "agent-name (optional: shown in the page's activity list)",
  "variables": { "quantity": "2" },
  "headers": "X-Tenant: acme",
  "tabs": [
    {
      "id": "order", "kind": "http", "label": "place an order",
      "method": "POST", "url": "shop/orders",
      "body": "{\"product\": \"$(product)\", \"quantity\": $(quantity)}",
      "envs": ["local", "dev"],
      "before": "run(quantity=2, expect=201)\nrun(quantity=0, expect=400)",
      "beforeLanguage": "python",
      "asserts": [ { "path": "status", "op": "==", "expected": "$(expect)" } ],
      "extractor": "processingId",
      "extracts": [ { "path": "orderState = state" } ],
      "after": "set(\"total\", prev[\"json\"][\"quantity\"] * 2)",
      "note": "PO: an order of 0 must be refused",
      "layout": "640,40,520,"
    }
  ],
  "links": [
    { "from": "menu", "to": "order", "when": "exists product" },
    { "from": "order", "to": "check", "when": "ok && exists processingId", "stop": true }
  ]
}
```

| field | meaning |
|---|---|
| `id` | the card's handle, unique in the session; links use it. Keep it stable when you edit a card |
| `url` | `app/path` (the app's `id` or an alias from the graph, then the path) or a full `http://...` url. `$(name)` fills in a variable |
| `envs` | where to send it: environment names from the graph. Empty or missing: the session's `env` |
| `body`, `headers` | the payload; extra headers, `Name: value` per line. `$(name)` works in both |
| `before` | **variations**: each `run(name=value, ...)` is one version of the request with those variables (python; `beforeLanguage` can be `javascript`). No `run(...)`: it's sent once. `set(name, value)` passes a variable on |
| `asserts` | `path` `op` `expected`, all must hold for the card to pass. `path`: `status`, `body`, `ms`, `headers.<name>`, or a JSON path into the response (`data.items[0].id`, `items.length`, `[0].name`). `op`: `==` `!=` `contains` `!contains` `exists` `!exists` `matches` (regex) `>` `>=` `<` `<=` `is` (`string`, `number`, `boolean`, `object`, `array`, `null`). `expected` is JSON when it parses (`201`, `"created"`, `{"state": "created"}`), else text; `$(name)` fills in. With an assertion on `status`, the assertions alone decide (a 404 can be what's expected) |
| `extractor`, `extracts` | values passed on to the next cards as variables: a JSON path (the variable is named after its last field) or `name = path` |
| `after` | a script on the first response (`prev["status"]`, `prev["json"]`), `set(...)` passes variables on |
| `layout` | `x,y,width,height` on the board; leave it out and the page places the card |
| `links[].when` | a condition on the variables so far: `ok`, `status`, extracted names. `state == "done" && exists orderId`, `count > 0`, `not (status >= 500)` |
| `links[].stop` | the run waits there until someone presses Continue |

After a run, the page writes `<session>.run.json` next to the session: each card's results per environment and
variation (status, time, assertions with the actual values, the response). Read it to see what passed and why.

## Knowledge graph (graph.json)

```json
{
  "name": "my project",
  "environments": { "local": { "label": "Local" }, "dev": { "label": "Dev", "gateway": "https://api.dev.example.com" } },
  "defaults": { "headers": { "Accept": "application/json", "Content-Type": "application/json" } },
  "auth": {
    "keycloak": { "type": "oauth2", "grant": "client_credentials",
                  "env": { "dev": { "tokenUrl": "https://sso.dev.example.com/realms/x/protocol/openid-connect/token", "clientId": "acceptance", "scope": "openid" } } }
  },
  "apps": [
    { "id": "registration", "name": "Registration", "aliases": ["reg"], "prefix": "/registration", "auth": "keycloak",
      "env": { "local": { "baseUrl": "http://localhost:8081", "auth": "none" } },
      "openapi": "/v3/api-docs",
      "routes": [ { "method": "POST", "path": "/parties", "name": "register a party", "body": { "name": "ACME" } } ] }
  ],
  "edges": [ { "from": "registration", "to": "billing", "label": "POST /accounts" } ]
}
```

- `registration/parties` on **local** is `env.local.baseUrl` + `/parties` = `http://localhost:8081/parties`.
- With no `baseUrl` for an environment it goes through that environment's `gateway`, plus the app's `prefix`
  (default `/<id>`): on **dev**, `https://api.dev.example.com/registration/parties`.
- `auth` (per app, or per app and environment in `env.<name>.auth`) names an entry of `auth`: `oauth2`
  (`client_credentials` or `password`; the token is fetched and cached), `bearer` (`token`), `basic`, `header`
  (`name`, `value`), or `none`. **No secrets in the graph**: client secrets, passwords and tokens are typed in the
  page (Auth, in the side panel) and stay in that browser.
- `routes` are suggestions for the url box, with an example payload; the page can also read them from the running
  app's OpenAPI (`openapi`). `edges` draw who calls whom in the graph view.
