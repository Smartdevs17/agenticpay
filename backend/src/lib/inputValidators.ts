/**
 * Input validators for hardening against fuzz-tested adversarial inputs.
 * These validators ensure that untrusted inputs are rejected before they
 * enter business logic or storage layers.
 */

export interface ValidationResult {
  valid: boolean;
  error?: string;
}

/**
 * Validate agent ID format and length bounds.
 * Agent IDs must be non-empty strings under 256 characters, alphanumeric + hyphens/underscores.
 */
export function validateAgentId(agentId: unknown): ValidationResult {
  if (typeof agentId !== 'string') {
    return { valid: false, error: 'Agent ID must be a string' };
  }

  if (agentId.trim().length === 0) {
    return { valid: false, error: 'Agent ID cannot be empty' };
  }

  if (agentId.length > 256) {
    return { valid: false, error: 'Agent ID exceeds maximum length of 256 characters' };
  }

  if (!/^[a-zA-Z0-9_-]+$/.test(agentId)) {
    return { valid: false, error: 'Agent ID contains invalid characters' };
  }

  return { valid: true };
}

/**
 * Validate user ID format and bounds.
 */
export function validateUserId(userId: unknown): ValidationResult {
  if (typeof userId !== 'string') {
    return { valid: false, error: 'User ID must be a string' };
  }

  if (userId.trim().length === 0) {
    return { valid: false, error: 'User ID cannot be empty' };
  }

  if (userId.length > 256) {
    return { valid: false, error: 'User ID exceeds maximum length of 256 characters' };
  }

  if (!/^[a-zA-Z0-9_-@.]+$/.test(userId)) {
    return { valid: false, error: 'User ID contains invalid characters' };
  }

  return { valid: true };
}

/**
 * Validate token ID format for receipts.
 */
export function validateTokenId(tokenId: unknown): ValidationResult {
  if (typeof tokenId !== 'string') {
    return { valid: false, error: 'Token ID must be a string' };
  }

  if (tokenId.trim().length === 0) {
    return { valid: false, error: 'Token ID cannot be empty' };
  }

  if (tokenId.length > 128) {
    return { valid: false, error: 'Token ID exceeds maximum length of 128 characters' };
  }

  if (!/^[A-Z0-9-]+$/.test(tokenId)) {
    return { valid: false, error: 'Token ID contains invalid characters' };
  }

  return { valid: true };
}

/**
 * Validate payment ID format.
 */
export function validatePaymentId(paymentId: unknown): ValidationResult {
  if (typeof paymentId !== 'string') {
    return { valid: false, error: 'Payment ID must be a string' };
  }

  if (paymentId.trim().length === 0) {
    return { valid: false, error: 'Payment ID cannot be empty' };
  }

  if (paymentId.length > 128) {
    return { valid: false, error: 'Payment ID exceeds maximum length of 128 characters' };
  }

  if (!/^[a-zA-Z0-9_-]+$/.test(paymentId)) {
    return { valid: false, error: 'Payment ID contains invalid characters' };
  }

  return { valid: true };
}

/**
 * Validate transaction hash format (hex string).
 */
export function validateTxHash(txHash: unknown): ValidationResult {
  if (typeof txHash !== 'string') {
    return { valid: false, error: 'Transaction hash must be a string' };
  }

  if (txHash.trim().length === 0) {
    return { valid: false, error: 'Transaction hash cannot be empty' };
  }

  if (txHash.length > 256) {
    return { valid: false, error: 'Transaction hash exceeds maximum length of 256 characters' };
  }

  if (!/^0x[a-fA-F0-9]+$/.test(txHash) && !/^[a-fA-F0-9]+$/.test(txHash)) {
    return { valid: false, error: 'Transaction hash must be a valid hex string' };
  }

  return { valid: true };
}

/**
 * Validate Ethereum address format.
 */
export function validateEthereumAddress(address: unknown): ValidationResult {
  if (typeof address !== 'string') {
    return { valid: false, error: 'Address must be a string' };
  }

  if (address.trim().length === 0) {
    return { valid: false, error: 'Address cannot be empty' };
  }

  if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
    return { valid: false, error: 'Invalid Ethereum address format' };
  }

  return { valid: true };
}

/**
 * Validate amount is a safe positive number within bounds.
 */
export function validateAmount(amount: unknown, maxAmount: number = 1_000_000): ValidationResult {
  const numericAmount = typeof amount === 'string' ? Number(amount) : amount;

  if (typeof numericAmount !== 'number') {
    return { valid: false, error: 'Amount must be a number' };
  }

  if (!Number.isFinite(numericAmount)) {
    return { valid: false, error: 'Amount must be a finite number' };
  }

  if (numericAmount <= 0) {
    return { valid: false, error: 'Amount must be positive' };
  }

  if (numericAmount > maxAmount) {
    return { valid: false, error: `Amount exceeds maximum of ${maxAmount}` };
  }

  if (!Number.isSafeInteger(numericAmount * 100)) {
    return { valid: false, error: 'Amount has too many decimal places' };
  }

  return { valid: true };
}

/**
 * Validate ISO 8601 timestamp.
 */
export function validateTimestamp(timestamp: unknown): ValidationResult {
  if (typeof timestamp !== 'string') {
    return { valid: false, error: 'Timestamp must be a string' };
  }

  if (timestamp.trim().length === 0) {
    return { valid: false, error: 'Timestamp cannot be empty' };
  }

  const time = Date.parse(timestamp);
  if (isNaN(time)) {
    return { valid: false, error: 'Invalid timestamp format' };
  }

  const date = new Date(time);
  if (date.getTime() < 0) {
    return { valid: false, error: 'Timestamp cannot be before epoch' };
  }

  if (date.getTime() > Date.now() + 60000) {
    return { valid: false, error: 'Timestamp cannot be more than 1 minute in the future' };
  }

  return { valid: true };
}

/**
 * Validate content length is within acceptable bounds.
 */
export function validateContentLength(contentLength: unknown, maxBytes: number): ValidationResult {
  const numericLength = typeof contentLength === 'string' ? Number(contentLength) : contentLength;

  if (typeof numericLength !== 'number') {
    return { valid: false, error: 'Content length must be a number' };
  }

  if (!Number.isFinite(numericLength)) {
    return { valid: false, error: 'Content length must be finite' };
  }

  if (numericLength < 0) {
    return { valid: false, error: 'Content length cannot be negative' };
  }

  if (numericLength > maxBytes) {
    return { valid: false, error: `Content length exceeds maximum of ${maxBytes} bytes` };
  }

  return { valid: true };
}

/**
 * Validate TTL (time-to-live) value in seconds.
 */
export function validateTtl(ttlSeconds: unknown, minSeconds: number = 1, maxSeconds: number = 3600): ValidationResult {
  if (typeof ttlSeconds !== 'number') {
    return { valid: false, error: 'TTL must be a number' };
  }

  if (!Number.isInteger(ttlSeconds)) {
    return { valid: false, error: 'TTL must be an integer' };
  }

  if (ttlSeconds < minSeconds) {
    return { valid: false, error: `TTL must be at least ${minSeconds} seconds` };
  }

  if (ttlSeconds > maxSeconds) {
    return { valid: false, error: `TTL cannot exceed ${maxSeconds} seconds` };
  }

  return { valid: true };
}
