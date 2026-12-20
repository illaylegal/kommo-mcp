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

## Stage moves of leads with a sale

For a lead whose Sale (`price`) is above 0 after the write, `update_lead` with a stage and
`move_lead` are refused while a field Kommo marks as required in the target stage
(`required_statuses`, which Kommo enforces only in its web UI) is empty, or while any
rule-checked field holds an invalid value. The error lists both. Filling or fixing them in the
same `update_lead` call passes. Leads with Sale = 0 move freely. There is no override.

On every stage move, stored rule-checked text values that are valid but not in their
canonical form (country "España" -> "ES", procedure code "rm1" -> "RM1", tax ID with spaces)
are corrected in the same write, and the result lists them under `corrected`.

## Deployment rules

Conventions Kommo cannot express go in a JSON file named by `KOMMO_FIELD_RULES_FILE`
(`field-rules.json` in this repository; re-read on change, no restart). Per entity
(`leads`, `contacts`, `companies`) and field (ID, name or code):

- `normalize`: `upper`, `lower` or `trim`, applied to text before validation.
- `allowed`: list of values, or map of value to label. Values outside it are refused with
  close matches (`strict: false` accepts them).
- `format: "number"`: a text field that must hold a number.
- `read_only: true`: never written through the MCP (fields owned by integrations).
- `note`: guidance shown to the model.
- `allowed_from: "eina_process_types"`: the allowed values are the SKUs of the active process
  types in l'Eina (`GET {EINA_URL}/api/external/v1/process-types`, key `EINA_API_KEY` with the
  `process_types:read` scope; cached one hour). When l'Eina cannot be read, the static
  `allowed` list of the same rule is used; without one, the field is not written.
- `validate`: real-value check, one of
  - `tax_id`: a Spanish DNI, NIE or CIF with a valid checksum, or a passport or foreign ID
    (5-20 letters/digits). A DNI/NIE-shaped value with a wrong control letter is refused as a
    typo. Stored in upper case without spaces or dots. With `context.legal_form`, a valid
    Spanish ID must match it (company: CIF; natural person: DNI/NIE).
  - `postal_code`: 5 digits with a valid province prefix in Spain, matching
    `context.province` when given.
  - `province`: a Spanish province (Spanish, Catalan or Basque/Galician names) in Spain.
  - `country`: a country name in Spanish, Catalan or English, or an ISO code; stored as the
    ISO 3166-1 alpha-2 code ("España", "Espanya", "Spain", "ESP" -> "ES"). Refused when no
    single country can be inferred (e.g. a nationality adjective such as "española").
  - `text`: refuses placeholders ("x", "-", "test", "n/a", "0000", ...).
  - `url`: an `https://` link.
- `context`: related fields of the same entity (ID, name or code) for `validate`. Changing a
  related field re-checks the stored value it affects.
- `min`, `min_exclusive`, `max_field`: numeric bounds; `max_field` names another numeric field
  of the same entity that the value must not exceed (e.g. collected ≤ budget).

`get_custom_fields` shows `read_only`, `required_in_stages` (count), the rule and the number of
allowed values per field; `get_custom_fields` with `field` returns one field in full, including
allowed values with labels and the stages where it is required, by name.

Illay's rules are versioned in `field-rules.json` at the repository root, keyed by field ID (the account's field schema is stable), and Docker Compose mounts it by default.
