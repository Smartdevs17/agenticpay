import { describe, expect, it } from 'vitest';
import {
  MemoAttachmentError,
  createMemoAttachmentEvents,
  reviewMemoAttachment,
  reviewMemoAttachmentJson,
} from './index';

describe('memo attachment review model', () => {
  it('normalises clean text, id, hash and none memos', () => {
    expect(reviewMemoAttachment({ memoType: 'text', memo: 'invoice 42' })).toEqual({
      kind: 'text',
      normalized: 'invoice 42',
      byteLength: 10,
      flags: [],
      risk: 'clean',
      reviewRequired: false,
    });
    expect(reviewMemoAttachment({ memoType: 'id', memo: '000123' })).toMatchObject({ kind: 'id', normalized: '123', risk: 'clean' });
    expect(reviewMemoAttachment({ memoType: 'hash', memo: 'a'.repeat(64) })).toMatchObject({
      kind: 'hash',
      normalized: `hash:${'a'.repeat(64)}`,
      byteLength: 32,
    });
    expect(reviewMemoAttachment({ memoType: 'none', memo: 'ignored' })).toMatchObject({ kind: 'none', normalized: '', risk: 'clean' });
  });

  it('flags review and reject cases', () => {
    expect(reviewMemoAttachment({ memo: 'check https://evil.test' })).toMatchObject({ risk: 'review', flags: ['url'] });
    expect(reviewMemoAttachment({ memo: ' spaced ' })).toMatchObject({ risk: 'review', flags: ['trailing_space'] });
    expect(reviewMemoAttachment({ memo: 'pay\u202eive' })).toMatchObject({ risk: 'reject', flags: ['bidi_override'] });
    expect(reviewMemoAttachment({ memo: 'a\u0000b' })).toMatchObject({ risk: 'reject', flags: ['control_chars'] });
  });

  it('rejects oversized, malformed and unsupported memos and logs decisions', () => {
    const lines: string[] = [];
    const events = createMemoAttachmentEvents((line) => lines.push(line));
    expect(() => reviewMemoAttachment({ memo: 'x'.repeat(29) }, events)).toThrow(MemoAttachmentError);
    expect(() => reviewMemoAttachment({ memoType: 'id', memo: 'abc' })).toThrow(/digits/);
    expect(() => reviewMemoAttachment({ memoType: 'hash', memo: 'short' })).toThrow(/32 bytes/);
    expect(() => reviewMemoAttachment({ memoType: 'memo' })).toThrow(/unsupported/);
    expect(() => reviewMemoAttachmentJson('{bad')).toThrow(/JSON/);

    expect(JSON.parse(lines[0])).toMatchObject({ event: 'memo_attachment.rejected' });
    expect(events.snapshot()['memo_attachment.rejected.reject']).toBe(1);
    const ok = reviewMemoAttachmentJson('{"memoType":"text","memo":"note"}', events);
    expect(ok.risk).toBe('clean');
    expect(events.snapshot()['memo_attachment.normalized.clean']).toBe(1);
  });
});
