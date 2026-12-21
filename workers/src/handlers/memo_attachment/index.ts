/**
 * Edge memo attachment handler (#1772).
 *
 * Payment memos arrive from the chain as text, id or hash values. This module
 * normalises them into a reviewable model before they reach the review queue:
 * bounded size, printable text, no hidden directionality characters, and a
 * risk verdict (`clean`, `review` or `reject`) with the reasons that produced
 * it. It imports nothing, so it runs in the edge worker and in tests alike.
 */

export type MemoAttachmentKind = 'none' | 'text' | 'id' | 'hash';

export type MemoRisk = 'clean' | 'review' | 'reject';

export type MemoFlag = 'control_chars' | 'bidi_override' | 'zero_width' | 'url' | 'trailing_space' | 'high_entropy_punctuation';

export interface MemoAttachmentInput {
  memoType?: string;
  memo?: string;
  operationId?: string;
}

export interface MemoAttachmentReview {
  kind: MemoAttachmentKind;
  /** Normalised memo value safe for display and storage. */
  normalized: string;
  byteLength: number;
  flags: MemoFlag[];
  risk: MemoRisk;
  reviewRequired: boolean;
}

export type MemoAttachmentErrorCode = 'INVALID_MEMO' | 'MEMO_TOO_LONG';

export class MemoAttachmentError extends Error {
  readonly code: MemoAttachmentErrorCode;

  constructor(code: MemoAttachmentErrorCode, message: string) {
    super(message);
    this.name = 'MemoAttachmentError';
    this.code = code;
  }
}

export const MAX_MEMO_TEXT_BYTES = 28;
export const MAX_MEMO_ID_DIGITS = 20;
const MAX_MEMO_HASH_BYTES = 32;
const OPERATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const BIDI = /[\u202a-\u202e\u2066-\u2069]/;
const ZERO_WIDTH = /[\u200b-\u200f\u2060\ufeff]/;
const URL = /(?:https?:\/\/|www\.)\S+/i;

export interface MemoAttachmentEvents {
  emit(event: { name: 'memo_attachment.normalized' | 'memo_attachment.rejected'; kind?: string; risk?: string; flags?: string[] }): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createMemoAttachmentEvents(
  write: (line: string) => void = (line) => console.info(line),
): MemoAttachmentEvents {
  const counters = new Map<string, number>();
  return {
    emit(event) {
      const key = event.risk ? `${event.name}.${event.risk}` : event.name;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'memo-attachment', event: name, ...fields }));
      } catch {
        // Observability must never break memo handling.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

function bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function decodeHashHex(memo: string): string | null {
  if (/^[0-9a-fA-F]{64}$/.test(memo)) return memo.toLowerCase();
  try {
    const binary = atob(memo);
    if (binary.length !== MAX_MEMO_HASH_BYTES) return null;
    return Array.from(binary, (char) => char.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

function normalizeText(memo: string): { normalized: string; flags: MemoFlag[] } {
  const flags: MemoFlag[] = [];
  if (CONTROL.test(memo)) flags.push('control_chars');
  if (BIDI.test(memo)) flags.push('bidi_override');
  if (ZERO_WIDTH.test(memo)) flags.push('zero_width');
  const trimmed = memo.trim();
  if (trimmed !== memo) flags.push('trailing_space');
  if (URL.test(trimmed)) flags.push('url');
  const punctuation = (trimmed.match(/[^\p{L}\p{N}\s]/gu) ?? []).length;
  if (trimmed.length >= 12 && punctuation / trimmed.length > 0.6) flags.push('high_entropy_punctuation');
  return { normalized: trimmed, flags };
}

/**
 * Normalise a memo attachment and classify it for review.
 * Throws `MemoAttachmentError` for malformed or oversized input.
 */
export function reviewMemoAttachment(input: MemoAttachmentInput, events: MemoAttachmentEvents = createMemoAttachmentEvents()): MemoAttachmentReview {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new MemoAttachmentError('INVALID_MEMO', 'memo attachment must be an object');
  }
  if (input.operationId !== undefined && !OPERATION_ID.test(String(input.operationId))) {
    throw new MemoAttachmentError('INVALID_MEMO', 'operationId is invalid');
  }
  const rawType = input.memoType ?? 'text';
  const type = String(rawType).toLowerCase();
  const memo = typeof input.memo === 'string' ? input.memo : '';

  let review: MemoAttachmentReview;
  switch (type) {
    case 'none':
      review = { kind: 'none', normalized: '', byteLength: 0, flags: [], risk: 'clean', reviewRequired: false };
      break;
    case 'id': {
      if (!/^[0-9]{1,20}$/.test(memo)) throw new MemoAttachmentError('INVALID_MEMO', 'memo id must be 1-20 digits');
      const normalized = memo.replace(/^0+(?=\d)/, '');
      review = { kind: 'id', normalized, byteLength: normalized.length, flags: [], risk: 'clean', reviewRequired: false };
      break;
    }
    case 'hash': {
      const hex = decodeHashHex(memo.trim());
      if (!hex) throw new MemoAttachmentError('INVALID_MEMO', 'memo hash must be 32 bytes base64 or 64 hex characters');
      review = { kind: 'hash', normalized: `hash:${hex}`, byteLength: MAX_MEMO_HASH_BYTES, flags: [], risk: 'clean', reviewRequired: false };
      break;
    }
    case 'text':
    case 'return': {
      if (bytes(memo) > MAX_MEMO_TEXT_BYTES) {
        events.emit({ name: 'memo_attachment.rejected', kind: type, risk: 'reject', flags: ['too_long'] });
        throw new MemoAttachmentError('MEMO_TOO_LONG', `memo text exceeds ${MAX_MEMO_TEXT_BYTES} bytes`);
      }
      const { normalized, flags } = normalizeText(memo);
      const risk: MemoRisk = flags.some((flag) => flag === 'control_chars' || flag === 'bidi_override') ? 'reject'
        : flags.length > 0 ? 'review' : 'clean';
      review = {
        kind: 'text',
        normalized,
        byteLength: bytes(normalized),
        flags,
        risk,
        reviewRequired: risk !== 'clean',
      };
      break;
    }
    default:
      throw new MemoAttachmentError('INVALID_MEMO', `unsupported memo type: ${type.slice(0, 16)}`);
  }

  events.emit({ name: 'memo_attachment.normalized', kind: review.kind, risk: review.risk, flags: review.flags });
  return review;
}

/** Parse a JSON payload and review its memo attachment. */
export function reviewMemoAttachmentJson(rawBody: string, events?: MemoAttachmentEvents): MemoAttachmentReview {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new MemoAttachmentError('INVALID_MEMO', 'memo attachment body is not valid JSON');
  }
  return reviewMemoAttachment(parsed as MemoAttachmentInput, events);
}
