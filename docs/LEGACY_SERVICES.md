# Legacy service tools

Two optional tools call the firm's existing services instead of reimplementing them.
Each is registered only when its service is configured, and both are write tools: they
honour `MCP_READ_ONLY`, the `kommo:write` scope and `confirm=true`.

| Tool | Service route | Writes in Kommo |
| --- | --- | --- |
| `create_lead_drive_folder` | `POST {ILLAY_FOLDER_URL}/folder/create-shared-folder/<lead_id>` | the lead's folder-link field |
| `create_data_confirmation_links` | `POST {ILLAY_CONFIRM_URL}/client/<contact_id>/set_confirmation_link` | each contact's confirmation-link field |

Both tools read Kommo first, with the caller's own token, and call the service only when
the field is empty, so a repeated call changes nothing. The service writes the field with
its own integration, so that write is attributed to the service, not to the caller's agent.

## Configuration

| Variable | Meaning |
| --- | --- |
| `ILLAY_FOLDER_URL` | Base URL of the folder service (https; http only for loopback or a Docker service name) |
| `ILLAY_FOLDER_LINK_FIELD_ID` | Kommo lead field that holds the folder link; required with `ILLAY_FOLDER_URL` |
| `ILLAY_CONFIRM_URL` | Base URL of the confirmation app |
| `ILLAY_CONFIRM_LINK_FIELD_ID` | Kommo contact field that holds the confirmation link; required with `ILLAY_CONFIRM_URL` |
| `ILLAY_LEGACY_API_KEY` | Optional shared key, sent as `Authorization: Bearer` to both services |
| `ILLAY_LEGACY_TIMEOUT_MS` | Request timeout, default 60000 (folder creation runs several Drive calls) |

Network egress: the two configured hosts only. Only lead and contact ids are sent.
Redirects are never followed.
