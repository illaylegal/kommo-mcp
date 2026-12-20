/**
 * Value validators for invoicing-grade custom fields, referenced from the
 * deployment rules file by `validate`. They reject placeholders and values
 * that cannot be real (bad Spanish tax ID checksum, postal code of another
 * province, unknown country) instead of letting a model invent them.
 *
 * Each validator gets the value already coerced to text and, where the rule
 * names them, the related fields (country, legal form, province) as they will
 * be after the write. It returns the canonical value to store, or throws.
 */

export type ValidatorKind = 'tax_id' | 'postal_code' | 'province' | 'country' | 'text' | 'url';

export const VALIDATOR_KINDS: ValidatorKind[] = [
  'tax_id',
  'postal_code',
  'province',
  'country',
  'text',
  'url',
];

export interface ValidationContext {
  /** Country of the same entity, as text (may be undefined when empty). */
  country?: string;
  /** Legal form, e.g. "Persona física" / "Persona Jurídica". */
  legalForm?: string;
  /** Province, as text. */
  province?: string;
}

export class ValidationError extends Error {}

function fold(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase().replace(/\s+/g, ' ');
}

// --- Placeholders -----------------------------------------------------------

const PLACEHOLDERS = new Set(
  [
    'x',
    'xx',
    'xxx',
    '-',
    '--',
    '.',
    '?',
    'na',
    'n/a',
    'n.a.',
    'none',
    'null',
    'undefined',
    'nil',
    'test',
    'testing',
    'prueba',
    'proba',
    'asdf',
    'qwerty',
    'fake',
    'tbd',
    'pending',
    'pendiente',
    'pendent',
    'sin datos',
    'sense dades',
    'no data',
    'desconocido',
    'desconegut',
    'unknown',
    'lorem ipsum',
    'nombre',
    'name',
    'example',
    'ejemplo',
    'exemple',
    'john doe',
    'jane doe',
    'foo',
    'bar',
  ].map(fold),
);

export function isPlaceholder(value: string): boolean {
  const text = fold(value);
  if (text.length < 2) return true;
  if (PLACEHOLDERS.has(text)) return true;
  if (!/[\p{L}\p{N}]/u.test(text)) return true; // punctuation only
  const compact = text.replace(/[\s.\-/]/g, '');
  if (compact.length > 1 && /^(.)\1+$/.test(compact)) return true; // "aaaa", "0000"
  if (/^(0123456789|123456789|12345678|1234567|123456|12345|1234|123)$/.test(compact)) return true;
  return false;
}

// --- Country ----------------------------------------------------------------

// Region codes Intl knows that are not ISO 3166-1 alpha-2 countries
// (EU, UN, pseudo-locales and exceptional reservations such as IC Canarias, EA Ceuta/Melilla, UK).
const NOT_COUNTRIES = new Set([
  'EU',
  'EZ',
  'UN',
  'QO',
  'XA',
  'XB',
  'ZZ',
  'AC',
  'CP',
  'DG',
  'EA',
  'IC',
  'TA',
  'UK',
]);
let countryIndex: Map<string, string> | undefined;

/** Folded country name (es, ca, en) or ISO alpha-2 code -> ISO alpha-2 code. */
function countries(): Map<string, string> {
  if (countryIndex) return countryIndex;
  const index = new Map<string, string>();
  const names = ['es', 'ca', 'en'].map(
    (locale) => new Intl.DisplayNames([locale], { type: 'region' }),
  );
  for (let a = 65; a <= 90; a += 1) {
    for (let b = 65; b <= 90; b += 1) {
      const code = String.fromCharCode(a, b);
      if (NOT_COUNTRIES.has(code)) continue;
      const localized = names.map((display) => display.of(code)).filter(Boolean) as string[];
      if (localized.length === 0 || localized.every((name) => name === code)) continue;
      index.set(fold(code), code);
      for (const name of localized) index.set(fold(name), code);
    }
  }
  const aliases: Record<string, string> = {
    eeuu: 'US',
    'ee.uu.': 'US',
    usa: 'US',
    'estados unidos de america': 'US',
    uk: 'GB',
    'gran bretana': 'GB',
    inglaterra: 'GB',
    england: 'GB',
    holanda: 'NL',
    rusia: 'RU',
    espanya: 'ES',
    esp: 'ES',
    'islas canarias': 'ES',
    canarias: 'ES',
    'illes canaries': 'ES',
    ceuta: 'ES',
    melilla: 'ES',
    gbr: 'GB',
    fra: 'FR',
    deu: 'DE',
    ita: 'IT',
    prt: 'PT',
    mar: 'MA',
    arg: 'AR',
    bra: 'BR',
    col: 'CO',
    mex: 'MX',
    ven: 'VE',
    rus: 'RU',
    ukr: 'UA',
    chn: 'CN',
    'costa de marfil': 'CI',
    'republica checa': 'CZ',
    chequia: 'CZ',
  };
  for (const [alias, code] of Object.entries(aliases)) index.set(fold(alias), code);
  countryIndex = index;
  return index;
}

export function countryCode(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return countries().get(fold(value));
}

/** Spain, or no country given (the default for this account). */
function isSpainOrUnknown(context: ValidationContext): boolean {
  return !context.country || countryCode(context.country) === 'ES';
}

// --- Spanish tax IDs ----------------------------------------------------------

const DNI_LETTERS = 'TRWAGMYFPDXBNJZSQVHLCKE';

export type SpanishIdKind = 'DNI' | 'NIE' | 'NIF_KLM' | 'CIF';

/** Kind of a valid Spanish tax ID (checksum verified), else undefined. */
export function spanishTaxIdKind(id: string): SpanishIdKind | undefined {
  let match = /^(\d{8})([A-Z])$/.exec(id);
  if (match) return DNI_LETTERS[Number(match[1]) % 23] === match[2] ? 'DNI' : undefined;
  match = /^([XYZ])(\d{7})([A-Z])$/.exec(id);
  if (match) {
    const number = Number(`${'XYZ'.indexOf(match[1])}${match[2]}`);
    return DNI_LETTERS[number % 23] === match[3] ? 'NIE' : undefined;
  }
  match = /^([KLM])(\d{7})([A-Z])$/.exec(id);
  if (match) return DNI_LETTERS[Number(match[2]) % 23] === match[3] ? 'NIF_KLM' : undefined;
  match = /^([ABCDEFGHJNPQRSUVW])(\d{7})([0-9A-J])$/.exec(id);
  if (match) {
    const digits = match[2].split('').map(Number);
    let sum = 0;
    digits.forEach((digit, index) => {
      if (index % 2 === 1) sum += digit;
      else {
        const doubled = digit * 2;
        sum += Math.floor(doubled / 10) + (doubled % 10);
      }
    });
    const control = (10 - (sum % 10)) % 10;
    const letter = 'JABCDEFGHI'[control];
    const given = match[3];
    const lettersOnly = 'PQRSNW'.includes(match[1]);
    const digitsOnly = 'ABEH'.includes(match[1]);
    const ok = (given === String(control) && !lettersOnly) || (given === letter && !digitsOnly);
    return ok ? 'CIF' : undefined;
  }
  return undefined;
}

function legalFormIsCompany(legalForm: string | undefined): boolean | undefined {
  if (!legalForm) return undefined;
  const text = fold(legalForm);
  if (/juridica|company|empresa|sociedad|societat/.test(text)) return true;
  if (/fisica|individual|particular|natural/.test(text)) return false;
  return undefined;
}

function validateTaxId(raw: string, context: ValidationContext): string {
  const id = raw.toUpperCase().replace(/[\s.\-/]/g, '');
  if (isPlaceholder(raw) || isPlaceholder(id)) {
    throw new ValidationError(`"${raw}" is a placeholder, not a tax ID.`);
  }
  // "ES" VAT prefix on a Spanish ID.
  const spanish = id.startsWith('ES') && spanishTaxIdKind(id.slice(2)) ? id.slice(2) : id;
  const kind = spanishTaxIdKind(spanish);
  const company = legalFormIsCompany(context.legalForm);
  if (kind) {
    if (company === true && kind !== 'CIF') {
      throw new ValidationError(
        `"${raw}" is a personal ${kind === 'NIF_KLM' ? 'NIF' : kind}, but the legal form is a company (needs a CIF).`,
      );
    }
    if (company === false && kind === 'CIF') {
      throw new ValidationError(
        `"${raw}" is a company CIF, but the legal form is a natural person (needs a DNI/NIE).`,
      );
    }
    return spanish;
  }
  // Spanish DNI/NIE shapes with a wrong control letter are typos, not passports.
  if (/^\d{8}[A-Z]$/.test(spanish) || /^[XYZKLM]\d{7}[A-Z]$/.test(spanish)) {
    throw new ValidationError(`"${raw}" has a wrong DNI/NIE control letter.`);
  }
  if (company === true && /^[ABCDEFGHJNPQRSUVW]\d{7}[0-9A-J]$/.test(spanish)) {
    throw new ValidationError(`"${raw}" has a wrong CIF control character.`);
  }
  // Passport, foreign ID or foreign VAT number: shape only.
  if (!/^[A-Z0-9]{5,20}$/.test(id) || !/\d/.test(id)) {
    throw new ValidationError(
      `"${raw}" does not look like a DNI, NIE, CIF, passport or foreign tax ID (5-20 letters/digits).`,
    );
  }
  return id;
}

// --- Spanish provinces and postal codes ---------------------------------------

const PROVINCES: Record<string, string[]> = {
  '01': ['Álava', 'Araba', 'Araba/Álava'],
  '02': ['Albacete'],
  '03': ['Alicante', 'Alacant'],
  '04': ['Almería'],
  '05': ['Ávila'],
  '06': ['Badajoz'],
  '07': ['Illes Balears', 'Islas Baleares', 'Baleares', 'Balears'],
  '08': ['Barcelona'],
  '09': ['Burgos'],
  '10': ['Cáceres'],
  '11': ['Cádiz'],
  '12': ['Castellón', 'Castelló', 'Castellón de la Plana'],
  '13': ['Ciudad Real'],
  '14': ['Córdoba'],
  '15': ['A Coruña', 'La Coruña', 'Coruña'],
  '16': ['Cuenca'],
  '17': ['Girona', 'Gerona'],
  '18': ['Granada'],
  '19': ['Guadalajara'],
  '20': ['Gipuzkoa', 'Guipúzcoa'],
  '21': ['Huelva'],
  '22': ['Huesca', 'Osca'],
  '23': ['Jaén'],
  '24': ['León'],
  '25': ['Lleida', 'Lérida'],
  '26': ['La Rioja', 'Rioja'],
  '27': ['Lugo'],
  '28': ['Madrid'],
  '29': ['Málaga'],
  '30': ['Murcia'],
  '31': ['Navarra', 'Nafarroa'],
  '32': ['Ourense', 'Orense'],
  '33': ['Asturias'],
  '34': ['Palencia'],
  '35': ['Las Palmas', 'Palmas'],
  '36': ['Pontevedra'],
  '37': ['Salamanca'],
  '38': ['Santa Cruz de Tenerife', 'Tenerife'],
  '39': ['Cantabria'],
  '40': ['Segovia'],
  '41': ['Sevilla'],
  '42': ['Soria'],
  '43': ['Tarragona'],
  '44': ['Teruel'],
  '45': ['Toledo'],
  '46': ['Valencia', 'València'],
  '47': ['Valladolid'],
  '48': ['Bizkaia', 'Vizcaya'],
  '49': ['Zamora'],
  '50': ['Zaragoza', 'Saragossa'],
  '51': ['Ceuta'],
  '52': ['Melilla'],
};

function provincePrefix(value: string): string | undefined {
  const wanted = fold(value);
  for (const [prefix, names] of Object.entries(PROVINCES)) {
    if (names.some((name) => fold(name) === wanted)) return prefix;
  }
  return undefined;
}

function validateProvince(raw: string, context: ValidationContext): string {
  const text = raw.trim();
  if (isPlaceholder(text)) throw new ValidationError(`"${raw}" is a placeholder, not a province.`);
  if (isSpainOrUnknown(context) && !provincePrefix(text)) {
    throw new ValidationError(
      `"${raw}" is not a Spanish province. If the client is billed abroad, set the billing country first.`,
    );
  }
  return text;
}

function validatePostalCode(raw: string, context: ValidationContext): string {
  const text = raw.trim().toUpperCase();
  if (isSpainOrUnknown(context)) {
    if (!/^\d{5}$/.test(text)) {
      throw new ValidationError(`"${raw}" is not a Spanish postal code (5 digits).`);
    }
    const prefix = text.slice(0, 2);
    if (!PROVINCES[prefix] || isPlaceholder(text)) {
      throw new ValidationError(`"${raw}" is not a valid Spanish postal code.`);
    }
    const provinceOfContext = context.province ? provincePrefix(context.province) : undefined;
    if (provinceOfContext && provinceOfContext !== prefix) {
      throw new ValidationError(
        `Postal code ${text} belongs to ${PROVINCES[prefix][0]}, not ${context.province}.`,
      );
    }
    return text;
  }
  if (!/^[A-Z0-9][A-Z0-9 -]{1,9}$/.test(text) || isPlaceholder(text)) {
    throw new ValidationError(`"${raw}" does not look like a postal code.`);
  }
  return text;
}

/**
 * ISO 3166-1 alpha-2 code, the form stored in Kommo ("España", "Espanya",
 * "Spain", "ESP" -> "ES"). Refused when no single country can be inferred.
 */
function validateCountry(raw: string): string {
  const code = countryCode(raw.trim());
  if (!code) {
    throw new ValidationError(
      `cannot infer an ISO alpha-2 country code from "${raw}". Give the country name ` +
        '(Spanish, Catalan or English, e.g. "Marruecos") or its code (e.g. "MA").',
    );
  }
  return code;
}

function validateText(raw: string): string {
  const text = raw.trim().replace(/\s+/g, ' ');
  if (isPlaceholder(text)) throw new ValidationError(`"${raw}" is a placeholder, not real data.`);
  return text;
}

function validateUrl(raw: string): string {
  const text = raw.trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ValidationError(`"${raw}" is not a URL.`);
  }
  if (url.protocol !== 'https:' || !url.hostname.includes('.')) {
    throw new ValidationError(`"${raw}" must be an https:// link.`);
  }
  return text;
}

export function runValidator(
  kind: ValidatorKind,
  value: string,
  context: ValidationContext,
): string {
  switch (kind) {
    case 'tax_id':
      return validateTaxId(value, context);
    case 'postal_code':
      return validatePostalCode(value, context);
    case 'province':
      return validateProvince(value, context);
    case 'country':
      return validateCountry(value);
    case 'text':
      return validateText(value);
    case 'url':
      return validateUrl(value);
  }
}
