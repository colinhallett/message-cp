# Running the server by hand

This is for a run that starts `message-cp serve` itself, to try a change against a live server or for dashboard screenshots.

Start it with `MESSAGE_CP_HTTP_TOKEN=<any value> node dist/cli.js serve --port <port> > /tmp/serve.log 2>&1 & echo $! > /tmp/serve.pid`, and send the same value as `Authorization: Bearer <value>`. Without a non-empty `MESSAGE_CP_HTTP_TOKEN`, `serve` exits 2 (`src/cli.ts`), and since it runs in the background only /tmp/serve.log shows it, so read the log before using the server. Stop it with `kill "$(cat /tmp/serve.pid)"`. Keep the stop command in a tool call of its own.
