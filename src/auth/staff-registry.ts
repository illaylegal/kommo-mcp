import fs from 'node:fs';

/**
 * Staff registry: maps a Google Workspace email to that person's own Kommo
 * integration ("Agente de <Name>") long-lived token and role.
 *
 * The file is the allow-list. A Workspace login that is not listed is refused,
 * and removing an entry revokes that person on their next request: the file
 * is re-read whenever its modification time changes.
 *
 * Format (JSON, keep it chmod 600 and outside the repository):
 * {
 *   "ana@example.com": { "agent_name": "Agente de Ana", "kommo_token": "...", "write": true }
 * }
 */

export interface StaffMember {
  email: string;
  agentName: string;
  kommoToken: string;
  canWrite: boolean;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+$/;

export function parseStaffRegistry(raw: string): Map<string, StaffMember> {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('staff registry must be a JSON object keyed by email');
  }
  const members = new Map<string, StaffMember>();
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const email = key.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(email)) throw new Error(`invalid email in staff registry: ${key}`);
    if (!value || typeof value !== 'object') throw new Error(`invalid entry for ${email}`);
    const entry = value as Record<string, unknown>;
    if (typeof entry.kommo_token !== 'string' || entry.kommo_token.length < 16) {
      throw new Error(`kommo_token missing or too short for ${email}`);
    }
    if (typeof entry.agent_name !== 'string' || !entry.agent_name.trim()) {
      throw new Error(`agent_name missing for ${email}`);
    }
    if (entry.write !== undefined && typeof entry.write !== 'boolean') {
      throw new Error(`write must be a boolean for ${email}`);
    }
    members.set(email, {
      email,
      agentName: entry.agent_name.trim(),
      kommoToken: entry.kommo_token,
      canWrite: entry.write === true,
    });
  }
  return members;
}

export class StaffRegistry {
  private members = new Map<string, StaffMember>();
  private loadedMtimeMs = -1;
  private lastCheckMs = 0;

  constructor(
    private readonly path: string,
    private readonly onWarn: (message: string) => void = () => undefined,
    private readonly recheckIntervalMs = 2_000,
  ) {
    this.reload(true);
  }

  private reload(initial: boolean): void {
    const stat = fs.statSync(this.path);
    if (stat.mtimeMs === this.loadedMtimeMs) return;
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      this.onWarn(`staff registry ${this.path} is readable by group/others; run chmod 600`);
    }
    try {
      this.members = parseStaffRegistry(fs.readFileSync(this.path, 'utf8'));
      this.loadedMtimeMs = stat.mtimeMs;
    } catch (error) {
      if (initial) throw error;
      // Fail closed: a broken edit must not keep stale grants alive.
      this.members = new Map();
      this.loadedMtimeMs = stat.mtimeMs;
      this.onWarn(
        `staff registry reload failed, all staff access suspended: ${(error as Error).message}`,
      );
    }
  }

  get(email: string): StaffMember | undefined {
    const now = Date.now();
    if (now - this.lastCheckMs >= this.recheckIntervalMs) {
      this.lastCheckMs = now;
      try {
        this.reload(false);
      } catch {
        this.members = new Map();
        this.onWarn('staff registry unreadable, all staff access suspended');
      }
    }
    return this.members.get(email.trim().toLowerCase());
  }

  get size(): number {
    return this.members.size;
  }
}
