import { InvalidInputError } from "./errors.ts";

export type ObjectValue = Record<string, unknown>;
export const isObject = (value: unknown): value is ObjectValue =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const MAX_LIMIT = 25;
const MAX_DOI = 512;
const MAX_TEXT = 500;
const MAX_NAME = 150;
const MAX_AUTHORS = 100;

export function doiIdentifier(value: string, context: "input" | "registry" = "input"): string | null {
  if (typeof value !== "string" || /[\p{Cc}\p{Cs}\p{Cf}]/u.test(value)) return null;
  let id = value.trim();
  let proseSuffixLength = 0;
  if (/^https?:\/\/(?:dx\.)?doi\.org\//i.test(id)) {
    try {
      const path = id.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "");
      if (/[?#]/.test(path)) return null;
      // Trim only literal prose punctuation on user-pasted URLs; percent escapes identify DOI content.
      if (context === "input") proseSuffixLength = /[.,;]+$/.exec(path)?.[0].length ?? 0;
      id = decodeURIComponent(path);
    } catch {
      return null;
    }
  } else {
    id = id.replace(/^doi:\s*/i, "");
  }
  if (id.split("/").some((segment) => segment === "." || segment === "..")) return null;
  if (proseSuffixLength) id = id.slice(0, -proseSuffixLength);
  id = id.toLowerCase();
  return id.length <= MAX_DOI && /^10\.\d{4,}(?:\.\d+)*\/[^\s\p{Cc}\p{Cs}\p{Cf}\\]+$/u.test(id) &&
    !id.split("/").some((segment) => segment === "." || segment === "..") ? id : null;
}

export function openAlexIdentifier(value: string): string | null {
  return /^(?:https:\/\/openalex\.org\/)?(w[1-9]\d{0,19})\/?$/i.exec(value.trim())?.[1]?.toUpperCase() ?? null;
}

export function pmidIdentifier(value: unknown): string | null {
  if (typeof value !== "string" || /[\p{C}]/u.test(value)) return null;
  const raw = value.trim();
  const match = /^(?:(?:pubmed|pmid): *|https?:\/\/(?:pubmed\.ncbi\.nlm\.nih\.gov\/|(?:www\.)?ncbi\.nlm\.nih\.gov\/pubmed\/))?([1-9]\d{0,8})\/?$/i.exec(raw);
  return match?.[1] ?? null;
}

export function urlIdentifier(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048 || /[\p{Cc}\p{Cs}\p{Cf}\\#]/u.test(value)) return null;
  const raw = value.trim();
  if (!/^https?:\/\/[^/@?\s]+(?:[/?]|$)/i.test(raw) || /\s|%(?![\da-f]{2})/i.test(raw)) return null;
  try {
    const url = new URL(raw);
    return url.username || url.password || url.href.length > 2048 ? null : url.href;
  } catch {
    return null;
  }
}

function object(value: unknown, fields: readonly string[], label: string): ObjectValue {
  if (!isObject(value) || Object.keys(value).some((key) => !fields.includes(key))) {
    throw new InvalidInputError(`${label} must be an object with supported fields: ${fields.join(", ")}.`);
  }
  return value;
}

function string(value: unknown, field: string, max = MAX_TEXT): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\p{Cc}\p{Cs}]/u.test(value)) {
    throw new InvalidInputError(`${field} must be non-empty text of at most ${max} characters without control characters.`);
  }
  return value.trim();
}

function integer(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new InvalidInputError(`${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function doi(value: unknown): string {
  const id = doiIdentifier(string(value, "doi", MAX_DOI + 30));
  if (!id) throw new InvalidInputError("doi must be a valid DOI or doi.org URL.");
  return id;
}

export interface Claim {
  doi?: string;
  title?: string;
  authors?: string[];
  year?: number;
  venue?: string;
}

export function claimInput(input: unknown): Claim {
  const value = object(input, ["doi", "title", "authors", "year", "venue"], "Citation");
  const claim: Claim = {};
  if (value.doi !== undefined) claim.doi = doi(value.doi);
  if (value.title !== undefined) claim.title = string(value.title, "title");
  if (value.venue !== undefined) claim.venue = string(value.venue, "venue");
  if (value.year !== undefined) claim.year = integer(value.year, "year", 1, 9999);
  if (value.authors !== undefined) {
    if (!Array.isArray(value.authors) || value.authors.length < 1 || value.authors.length > MAX_AUTHORS) {
      throw new InvalidInputError(`authors must contain 1–${MAX_AUTHORS} names.`);
    }
    claim.authors = value.authors.map((name) => string(name, "author name", MAX_NAME));
  }
  if (!claim.doi && !claim.title) throw new InvalidInputError("Provide a DOI or a title to identify the citation.");
  return claim;
}

export function searchInput(input: unknown) {
  const value = object(input, ["query", "limit"], "Search");
  return { query: string(value.query, "query"), limit: value.limit === undefined ? 10 : integer(value.limit, "limit", 1, MAX_LIMIT) };
}

export function graphInput(input: unknown) {
  const value = object(input, ["doi", "openalex_id", "limit"], "Citation graph");
  if ((value.doi === undefined) === (value.openalex_id === undefined)) {
    throw new InvalidInputError("Provide exactly one of doi or openalex_id.");
  }
  const id = value.doi === undefined
    ? openAlexIdentifier(string(value.openalex_id, "openalex_id", 64))
    : doi(value.doi);
  if (!id) throw new InvalidInputError("openalex_id must be a Work ID such as W2741809807.");
  return { id, limit: value.limit === undefined ? 10 : integer(value.limit, "limit", 1, MAX_LIMIT) };
}

export function referencesInput(input: unknown): Claim[] {
  // Keep the public validator convenient for direct callers while accepting the
  // object-shaped tool payload used by transports.
  const references = Array.isArray(input)
    ? input
    : object(input, ["references"], "Reference list").references;
  if (!Array.isArray(references) || references.length < 1 || references.length > MAX_LIMIT) {
    throw new InvalidInputError(`references must contain 1–${MAX_LIMIT} citations.`);
  }
  return references.map((reference, index) => {
    try {
      return typeof reference === "string" ? { doi: doi(reference) } : claimInput(reference);
    } catch (error) {
      if (error instanceof InvalidInputError) throw new InvalidInputError(`references[${index}]: ${error.message}`);
      throw error;
    }
  });
}

const textSchema = { type: "string", minLength: 1, maxLength: MAX_TEXT };
const doiSchema = { type: "string", minLength: 1, maxLength: MAX_DOI + 30, description: "DOI or doi.org URL" };
const limitSchema = { type: "integer", minimum: 1, maximum: MAX_LIMIT, default: 10 };
export const claimSchema = {
  type: "object",
  additionalProperties: false,
  anyOf: [{ required: ["doi"] }, { required: ["title"] }],
  properties: {
    doi: doiSchema,
    title: textSchema,
    authors: { type: "array", minItems: 1, maxItems: MAX_AUTHORS, items: { ...textSchema, maxLength: MAX_NAME } },
    year: { type: "integer", minimum: 1, maximum: 9999 },
    venue: textSchema,
  },
};
export const searchSchema = {
  type: "object", additionalProperties: false, required: ["query"], properties: { query: textSchema, limit: limitSchema },
};
export const graphSchema = {
  type: "object", additionalProperties: false,
  oneOf: [{ required: ["doi"] }, { required: ["openalex_id"] }],
  properties: { doi: doiSchema, openalex_id: { type: "string", minLength: 1, maxLength: 64 }, limit: limitSchema },
};
export const referencesSchema = {
  type: "object", additionalProperties: false, required: ["references"],
  properties: { references: { type: "array", minItems: 1, maxItems: MAX_LIMIT, items: { oneOf: [doiSchema, claimSchema] } } },
};
