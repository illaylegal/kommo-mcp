import fs from 'node:fs';

/**
 * Deployment-level domain notes: free text (Markdown) describing how this
 * company reads its Kommo account, e.g. which pipelines and stages count as
 * "processing", "sales" or "appointments", and internal vocabulary.
 *
 * The text is sent to every MCP client as the server's `instructions` and is
 * also readable as the `kommo://domain-notes` resource, so Claude, other
 * clients and local models all start from the same definitions. It is
 * guidance for the model, not an enforced filter.
 *
 * The file is re-read when its modification time changes; no restart needed.
 */

export const DOMAIN_NOTES_MAX_BYTES = 32 * 1024;

export class DomainNotes {
  private text = '';
  private loadedMtimeMs = -1;
  private lastCheckMs = 0;

  constructor(
    private readonly path: string,
    private readonly onWarn: (message: string) => void = () => undefined,
    private readonly recheckIntervalMs = 2_000,
  ) {
    this.reload();
  }

  private reload(): void {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.path);
    } catch {
      if (this.loadedMtimeMs !== -2) this.onWarn(`domain notes file ${this.path} not found`);
      this.text = '';
      this.loadedMtimeMs = -2;
      return;
    }
    if (stat.mtimeMs === this.loadedMtimeMs) return;
    this.loadedMtimeMs = stat.mtimeMs;
    if (stat.size > DOMAIN_NOTES_MAX_BYTES) {
      this.onWarn(
        `domain notes file ${this.path} exceeds ${DOMAIN_NOTES_MAX_BYTES} bytes and was ignored`,
      );
      this.text = '';
      return;
    }
    this.text = fs.readFileSync(this.path, 'utf8').trim();
  }

  get(): string {
    const now = Date.now();
    if (now - this.lastCheckMs >= this.recheckIntervalMs) {
      this.lastCheckMs = now;
      this.reload();
    }
    return this.text;
  }
}

/** Server instructions: the generic preamble plus the deployment's own notes. */
export function buildInstructions(notes: string): string | undefined {
  if (!notes) return undefined;
  return [
    'Kommo CRM MCP server. The deployment notes below define how this company interprets its',
    'Kommo account (pipelines, stages, vocabulary). Apply them when choosing filters and when',
    'naming categories in answers. Use get_pipelines to map names to IDs. If a request',
    'conflicts with these notes, say so instead of guessing. Custom fields of leads, contacts',
    'and companies appear in results under custom_fields keyed by field name; call',
    'get_custom_fields (or read kommo://custom-fields) for the full list, types and options.',
    '',
    '--- Deployment notes ---',
    notes,
  ].join('\n');
}
