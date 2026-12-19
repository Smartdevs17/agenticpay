import { describe, expect, it } from 'vitest';
import {
  MEMO_ATTACHMENT_SIGNATURE_HEADER,
  MemoAttachmentWebhookReceiver,
  parseMemoAttachmentSecrets,
  signMemoAttachmentPayload,
  verifyMemoAttachmentSignature,
} from '../memo_attachment.js';

const SECRET = 'm'.repeat(40);
const NOW = 1_800_000_000_000;
const NOW_SECONDS = Math.floor(NOW / 1000);

let nextId = 1;
function delivery(type: string, data: Record<string, unknown>, options: { secret?: string; id?: string; timestamp?: number } = {}) {
  const payload = JSON.stringify({ id: options.id ?? `evt_${nextId++}`, type, data });
  const signature = signMemoAttachmentPayload(options.secret ?? SECRET, payload, options.timestamp ?? NOW_SECONDS);
  return { payload, signature };
}

function setup() {
  const lines: string[] = [];
  const receiver = new MemoAttachmentWebhookReceiver({
    secrets: [SECRET],
    now: () => NOW,
    log: (line) => lines.push(line),
  });
  return { receiver, lines };
}

describe('memo attachment review webhook', () => {
  it('queues a flagged memo and lets a reviewer decide it once', () => {
    const { receiver, lines } = setup();
    const attached = delivery('memo.attached', {
      attachmentId: 'att_1',
      paymentId: 'pay_1',
      operationId: 'op_1',
      memoType: 'text',
      normalizedMemo: 'check https://example.test',
      flags: ['url'],
      risk: 'review',
    }, { id: 'evt_attach' });

    const first = receiver.handle(attached.payload, attached.signature);
    expect(first).toEqual({ status: 200, body: { data: { attachmentId: 'att_1', status: 'pending', risk: 'review' } } });
    expect(receiver.getItem('att_1')).toMatchObject({ paymentId: 'pay_1', status: 'pending', flags: ['url'] });
    expect(receiver.handle(attached.payload, attached.signature)).toMatchObject({ status: 200, duplicate: true });

    const decided = delivery('memo.decided', { attachmentId: 'att_1', decision: 'approved', reviewerId: 'ops_1', reason: 'valid invoice' });
    expect(receiver.handle(decided.payload, decided.signature)).toEqual({
      status: 200,
      body: { data: { attachmentId: 'att_1', status: 'approved' } },
    });
    expect(receiver.getItem('att_1')).toMatchObject({ status: 'approved', reviewerId: 'ops_1' });

    const again = delivery('memo.decided', { attachmentId: 'att_1', decision: 'rejected', reviewerId: 'ops_1' });
    expect(receiver.handle(again.payload, again.signature)).toMatchObject({ status: 409, body: { error: { code: 'ILLEGAL_TRANSITION' } } });
    expect(lines.some((line) => line.includes('memo_attachment.applied'))).toBe(true);
  });

  it('rejects unsafe memos, duplicate attachments and unknown items', () => {
    const { receiver } = setup();
    const unsafe = delivery('memo.attached', {
      attachmentId: 'att_2', paymentId: 'pay_2', memoType: 'text', normalizedMemo: 'bad\u0000memo', flags: [], risk: 'review',
    });
    expect(receiver.handle(unsafe.payload, unsafe.signature)).toMatchObject({ status: 422, body: { error: { code: 'INVALID_EVENT' } } });

    const attached = delivery('memo.attached', {
      attachmentId: 'att_3', paymentId: 'pay_3', memoType: 'text', normalizedMemo: 'ok memo', flags: ['url'], risk: 'review',
    });
    expect(receiver.handle(attached.payload, attached.signature).status).toBe(200);

    const duplicate = delivery('memo.attached', {
      attachmentId: 'att_3', paymentId: 'pay_3', memoType: 'text', normalizedMemo: 'other memo', flags: [], risk: 'review',
    });
    expect(receiver.handle(duplicate.payload, duplicate.signature)).toMatchObject({ status: 409, body: { error: { code: 'ATTACHMENT_EXISTS' } } });

    const missing = delivery('memo.decided', { attachmentId: 'att_missing', decision: 'rejected', reviewerId: 'ops_1' });
    expect(receiver.handle(missing.payload, missing.signature)).toMatchObject({ status: 404, body: { error: { code: 'ATTACHMENT_NOT_FOUND' } } });
  });

  it('rejects bad signatures and supports custom strategies', () => {
    const { receiver } = setup();
    const bad = delivery('memo.attached', {}, { secret: 'x'.repeat(40) });
    expect(receiver.handle(bad.payload, bad.signature).status).toBe(401);
    const stale = delivery('memo.attached', {}, { timestamp: NOW_SECONDS - 1000 });
    expect(receiver.handle(stale.payload, stale.signature).status).toBe(401);

    receiver.registerStrategy({
      type: 'memo.touched',
      apply: (event) => ({ status: 200, body: { data: { attachmentId: String(event.data.attachmentId) } } }),
    });
    const touched = delivery('memo.touched', { attachmentId: 'att_9' });
    expect(receiver.handle(touched.payload, touched.signature)).toEqual({ status: 200, body: { data: { attachmentId: 'att_9' } } });

    const unknown = delivery('memo.unknown', {});
    expect(receiver.handle(unknown.payload, unknown.signature).status).toBe(400);

    const unconfigured = new MemoAttachmentWebhookReceiver({ secrets: [], now: () => NOW, log: () => {} });
    const valid = delivery('memo.decided', { attachmentId: 'att_1', decision: 'approved', reviewerId: 'ops_1' });
    expect(unconfigured.handle(valid.payload, valid.signature).status).toBe(503);
    expect(parseMemoAttachmentSecrets('short')).toEqual([]);
    expect(MEMO_ATTACHMENT_SIGNATURE_HEADER).toBe('x-memo-attachment-signature');
    expect(verifyMemoAttachmentSignature(valid.signature, valid.payload, [SECRET], NOW_SECONDS).ok).toBe(true);
  });
});
