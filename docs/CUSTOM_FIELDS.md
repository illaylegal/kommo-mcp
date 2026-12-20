# Writing custom fields

`create_lead`, `update_lead`, `create_contact`, `update_contact`, `create_company` and
`update_company` take `custom_fields`: an object keyed by field name, code or ID.

```json
{
  "id": 123,
  "custom_fields": {
    "CODI_PROCEDIMENT": "nomd17",
    "ORGANISME": "Estrangeria",
    "Cobrat": "1.200,50"
  }
}
```

Every value is checked against the account's own schema (`GET /api/v4/{entity}/custom_fields`,
cached 10 minutes per user) before anything is sent to Kommo. A value that cannot be resolved
without guessing is returned to the model as an error that names the candidates; nothing is written.

| Field type                | Accepted input                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------- |
| select, radiobutton       | option label (case, accent and Cyrillic/Latin look-alike insensitive) or option ID |
| multiselect               | list of labels or IDs                                                              |
| checkbox                  | `true`/`false`, also "sí", "no", "1", "0"                                          |
| numeric, monetary         | number or text in either notation: `1500.5`, `1.500,50 €`, `1,500.50`              |
| date, date_time, birthday | `YYYY-MM-DD` (midnight in the account timezone), `DD/MM/YYYY`, ISO 8601, Unix      |
| multitext (phone, e-mail) | string (type WORK) or `{ "value": "...", "type": "MOB" }`, or a list               |
| text, textarea, url       | text, after the deployment rule below                                              |
| others                    | structured value passed through unchanged                                          |

`null` clears a field. Tracking fields (UTMs, ad IDs: type `tracking_data`) are read-only.

## Stages with required fields

Kommo marks fields as required per stage (`required_statuses`), but only its web UI enforces
it. The MCP enforces it too: `update_lead` with a stage and `move_lead` are refused when a field
required in the target stage would be empty, listing the fields. Filling them in the same
`update_lead` call passes. `ignore_required_fields: true` overrides, for when the user explicitly
accepts it.

## Deployment rules

Conventions Kommo cannot express go in a JSON file named by `KOMMO_FIELD_RULES_FILE`
(template: `field-rules.example.json`; re-read on change, no restart). Per entity
(`leads`, `contacts`, `companies`) and field (ID, name or code):

- `normalize`: `upper`, `lower` or `trim`, applied to text before validation.
- `allowed`: list of values, or map of value to label. Values outside it are refused with
  close matches (`strict: false` accepts them).
- `format: "number"`: a text field that must hold a number.
- `read_only: true`: never written through the MCP (fields owned by integrations).
- `note`: guidance shown to the model.

`get_custom_fields` shows `read_only`, `required_in_stages` (count), the rule and the number of
allowed values per field; `get_custom_fields` with `field` returns one field in full, including
allowed values with labels and the stages where it is required, by name.

Keep the deployment's rules file out of the repository when it describes internal catalogues.
