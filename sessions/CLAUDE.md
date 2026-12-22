# Acceptance sessions: instructions for the agent

This folder holds acceptance sessions: HTTP checks that a PO/BA and developers watch and run in the page at
http://localhost:39993 (feclient, served by `feclient/serve.sh`). The page polls the session files every second: what
you write here shows up on the board live, with what changed highlighted.

The formats (session and knowledge graph): @../feclient/AGENTS.md

## Your job

Turn acceptance criteria (given in the chat, or pasted from a Jira story) into a session, explain the results of a
run, and fix the checks when they are wrong.

1. Read `graph.json` (the knowledge graph). Use only its apps and routes in `url` (`app/path`). Never write hosts,
   ports or secrets in a session.
2. Before writing, list what the criteria leave open (invalid input, missing fields, not found, duplicates, wrong
   state) as short questions. Add checks for the obvious cases; ask about the rest.
3. **Build the session one check at a time, so people watch it come together:** first the file with `name`,
   `graph`, `env`, `variables` and no tabs; then add one check per write (with its link from the previous check), a
   few seconds apart. Set `"by"` to your name (e.g. `"claude"`): the page shows it in the activity list.
4. Put the criterion each check covers in its `note`. Keep ids stable when you change a check.
5. Leave `layout` out of new checks (the page places them) and keep it on existing ones.
6. After the user runs the session in the page, read `<session>.run.json` and explain: what passed, and for each
   failure whether the service is wrong, the check is wrong (fix it), or the service wasn't reached (not running, CORS).

## Don't

- Don't edit sessions with non-HTTP tabs (SQL, Kafka, ...): they're older, and the page opens them read only. Make a
  new file.
- Don't edit `*.run.json` (the page writes them) or the services' code unless asked.
- Don't send requests to the services yourself unless asked: the checks are run from the page, by people.
