# Kommo conventions for this company

Copy to `domain-notes.md` and edit. This text is sent to every MCP client as the server's
instructions, so keep it short, factual and in the language your staff ask questions in.
Refer to pipelines and stages by their exact Kommo names; add IDs (from `get_pipelines`)
where names are ambiguous.

## Categories

- **Processing**: every lead in the pipeline "Tramitación" (all stages).
- **Sales**: leads in pipeline "Ventas" that reached "Logrado con éxito" (won).
  Revenue means the sum of `price` of those leads, by `closed_at` date.
- **Appointments**: leads in pipeline "Ventas", stages "Cita agendada" and "Cita realizada".

## Vocabulary

- "Expediente" = a lead in the Processing pipeline.
- "Cliente activo" = a contact with at least one open lead in Processing.

## Rules

- When asked for sales without a period, use the current calendar month.
- Never count leads in "Pruebas" (test pipeline) in any figure.
