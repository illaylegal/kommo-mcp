# Chat conversation search (convosaver)

Kommo's REST API does not return chat text. The Kommo Mirror from the
`convosaver` project (`kommo-chats/`) keeps it instead: a client on a staff Mac
reads the lead feeds through the Kommo web interface, Kommo webhooks add new
client messages, and everything is stored in the mirror's Postgres database.
When this server is given the mirror's address and a read key, it adds two
read-only tools:

| Tool                   | What it does                                                                                                                                                                                                |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search_conversations` | Full-text search over archived messages, newest first. Filters: `kind` (`external` client chats, `internal` employee messages inside a card, or `all`), one card (`entity_type` + `entity_id`), date range. |
| `get_conversation`     | Every archived message of one lead, contact or company, oldest first, with the same `kind` and date filters.                                                                                                |

Each message comes back with its time (ISO 8601 in the account timezone), kind,
direction (`incoming`, `outgoing` or `internal`), author, recipient, channel,
text, attachment names, and the card it belongs to. Attachment download links
are not returned.

## What is not covered

- Kommo **Team chat** (direct and group messages between employees outside a
  card) is not archived by the mirror, and Kommo offers no API for it.
- Client messages from before the mirror's webhook was registered exist only
  if the Mac client has already read that card.
- The archive is only as fresh as the last Mac client run and webhook delivery.

## Who can see what

Every staff member who can sign in to this MCP server can search every archived
message, client and internal. This was decided by the account owner. Kommo's
per-user view rights are **not** applied to these two tools, so access to the
MCP server itself (Google Workspace OAuth and `staff.json`) is the only gate.

## Configuration

1. In the mirror, open **Admin → API keys** and create a key with the **read**
   scope (not "Chat upload from Mac"). Give it an expiry and a name such as
   `kommo-mcp`.
2. Add to `.env`:

   ```dotenv
   CONVOSAVER_URL=http://api:8000          # or https://<mirror host>
   CONVOSAVER_API_KEY=<the read key>
   # CONVOSAVER_TIMEOUT_MS=15000
   ```

   Plain `http` is accepted only for loopback or a single-label Docker service
   name; any other host must use `https`. Redirects are never followed, so the
   key cannot be sent to another host.

3. Restart the server. `/ready` reports an invalid configuration; the Kommo
   tools keep working without the conversation tools.

### Same host as the mirror

The mirror publishes its API on the host's `127.0.0.1:8000`, which is not
reachable as `127.0.0.1` from inside the kommo-mcp container. Attach kommo-mcp
to the mirror's Compose network instead, so the traffic never leaves Docker:

```yaml
# compose.override.yaml
services:
  kommo-mcp:
    networks: [default, kommo-mirror]
networks:
  kommo-mirror:
    external: true
    name: kommo-mirror_default
```

and set `CONVOSAVER_URL=http://api:8000`.

### Different host

Use the mirror's public HTTPS address. This adds the mirror host as an
outbound destination of the MCP server.

## Data flow

Message text goes from the mirror to this server and on to the MCP client
(the model). The server calls Kommo only to read the account timezone for date
filters. The audit log records the tool name and numeric ids (such as
`entity_id`), never search terms or message text.
