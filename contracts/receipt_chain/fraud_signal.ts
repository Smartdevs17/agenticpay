export type FraudSignalCategory = 'velocity' | 'device' | 'location' | 'identity' | 'behavior';

export interface FraudSignalReceiptInput {
  signalId: string;
  transactionId: string;
  category: FraudSignalCategory;
  severity: 'low' | 'medium' | 'high' | 'critical';
  confidenceBps: number;
  observedAt: number;
  issuer: string;
}

export interface FraudSignalReceipt extends FraudSignalReceiptInput {
  version: 1;
  digest: string;
}

const CATEGORIES: readonly FraudSignalCategory[] = [
  'velocity',
  'device',
  'location',
  'identity',
  'behavior',
];
const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;

export class FraudSignalReceiptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FraudSignalReceiptError';
  }
}

function validateInput(input: FraudSignalReceiptInput): void {
  if (!input || typeof input !== 'object') {
    throw new FraudSignalReceiptError('Invalid fraud signal receipt input');
  }
  if (
    !input.signalId ||
    input.signalId.length > 128 ||
    !input.transactionId ||
    input.transactionId.length > 128 ||
    !input.issuer ||
    input.issuer.length > 128 ||
    !CATEGORIES.includes(input.category) ||
    !SEVERITIES.includes(input.severity) ||
    !Number.isInteger(input.confidenceBps) ||
    input.confidenceBps < 0 ||
    input.confidenceBps > 10_000 ||
    !Number.isSafeInteger(input.observedAt) ||
    input.observedAt <= 0
  ) {
    throw new FraudSignalReceiptError('Invalid fraud signal receipt input');
  }
}

function canonicalPayload(input: FraudSignalReceiptInput): string {
  return JSON.stringify({
    version: 1,
    signalId: input.signalId,
    transactionId: input.transactionId,
    category: input.category,
    severity: input.severity,
    confidenceBps: input.confidenceBps,
    observedAt: input.observedAt,
    issuer: input.issuer,
  });
}

export async function createFraudSignalReceipt(
  input: FraudSignalReceiptInput,
  digest: (data: Uint8Array) => Promise<Uint8Array> = async (data) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', data)),
): Promise<FraudSignalReceipt> {
  validateInput(input);
  const hash = await digest(new TextEncoder().encode(canonicalPayload(input)));
  if (hash.byteLength !== 32) throw new FraudSignalReceiptError('Receipt digest must be SHA-256');
  const digestHex = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return { version: 1, ...input, digest: digestHex };
}

export async function verifyFraudSignalReceipt(
  receipt: unknown,
  digest?: (data: Uint8Array) => Promise<Uint8Array>,
): Promise<boolean> {
  if (
    typeof receipt !== 'object' ||
    receipt === null ||
    Array.isArray(receipt) ||
    !('version' in receipt) ||
    receipt.version !== 1 ||
    !('digest' in receipt) ||
    typeof receipt.digest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(receipt.digest)
  ) return false;
  const { digest: expected, ...input } = receipt as FraudSignalReceipt;
  try {
    const recreated = await createFraudSignalReceipt(input, digest);
    return recreated.digest === expected;
  } catch {
    return false;
  }
}
