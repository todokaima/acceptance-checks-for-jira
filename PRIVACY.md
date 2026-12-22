# Privacy policy: Acceptance checks for Jira

Last updated: 22 December 2026

"Acceptance checks for Jira" (the Forge app "restgraph") is a hackathon project for Codegeist 2026. This policy says
what data the app handles and where it goes.

## The developer collects nothing
The app has no servers of its own. It sends no data to its developer: no analytics, no tracking, no telemetry.

## What the app stores, and where
Everything the app keeps stays inside your Atlassian site:

| Data | Where it is kept |
|---|---|
| An issue's acceptance checks (requests, assertions) | A Jira issue property on that issue |
| The last run's results | Forge app storage (Atlassian's hosting), per issue |
| The project's knowledge graph (service addresses, routes) | Forge app storage, and the Confluence page "<PROJECT> knowledge store" |
| Shared checks and reports | Confluence pages the app creates in your space, as the user who asked |
| Bugs filed for failing checks | Jira issues created as the user who asked |

You can delete any of it: uninstalling the app removes its app storage, and pages, issues and properties can be
deleted like any other Jira or Confluence content.

## What stays in your browser only
Addresses you type in the panel (☰ → Addresses) and secrets for your services (such as OAuth2 client secrets) are kept
in your browser's local storage. They never leave your browser except in the requests you run, and are never written to
Jira, Confluence or the knowledge store. The app refuses to store values that look like secrets in Confluence.

## Data that leaves Atlassian
- **Your own services.** When you press Run, the panel sends the checks' requests from your browser to the addresses
  you configured, for example your local services through a Cloudflare tunnel (`*.trycloudflare.com`). The app's
  backend may also read a service's OpenAPI (Swagger) document from such a public address.
- **cdn.jsdelivr.net.** The panel loads the Pyodide Python runtime from this CDN to run Python variations.

## Rovo
The Acceptance agent runs in Rovo, Atlassian's AI. What you write in Rovo chat, and the issue, knowledge store and
results the agent reads through the app's actions, are processed by Atlassian under Atlassian's own terms and privacy
policy.

## Permissions
The app asks for Jira and Confluence permissions to read and write issues and pages, and to store its data in Forge
app storage. It acts as the signed-in user, except when it sets up a new ticket from a template.

## Contact
Questions or requests: https://github.com/todokaima/acceptance-checks-for-jira/issues
