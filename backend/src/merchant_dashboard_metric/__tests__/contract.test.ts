import { describe, expect, it } from 'vitest';
import { describeIssues, merchantDashboardMetricRequestSchema } from '../contract.js';
import { OpenAPIGenerator } from '../../lib/openapi-generator.js';
import { registerRoutesFromRegistry } from '../../lib/openapi-registry.js';

const parse = (body: unknown) => merchantDashboardMetricRequestSchema.safeParse(body);

describe('merchant dashboard metric contract', () => {
  it('accepts both actions and defaults months to 6', () => {
    expect(parse({ action: 'getSummary' })).toMatchObject({ success: true, data: { action: 'getSummary' } });
    expect(parse({ action: 'getRevenueSeries' })).toMatchObject({
      success: true,
      data: { action: 'getRevenueSeries', months: 6 },
    });
    expect(parse({ action: 'getRevenueSeries', months: 24 })).toMatchObject({ success: true, data: { months: 24 } });
  });

  it.each([
    ['an unknown action', { action: 'dropTables' }],
    ['a missing action', {}],
    ['zero months', { action: 'getRevenueSeries', months: 0 }],
    ['too many months', { action: 'getRevenueSeries', months: 25 }],
    ['fractional months', { action: 'getRevenueSeries', months: 2.5 }],
    ['months as a string', { action: 'getRevenueSeries', months: '6' }],
    ['unexpected keys', { action: 'getSummary', tenantId: 'someone-else' }],
    ['a non-object body', ['getSummary']],
  ])('rejects %s', (_label, body) => {
    expect(parse(body).success).toBe(false);
  });

  it('describes issues by path for the error details', () => {
    const result = parse({ action: 'getRevenueSeries', months: 0 });
    if (result.success) throw new Error('expected a validation failure');
    expect(describeIssues(result.error)).toEqual([{ path: 'months', message: expect.any(String) }]);
  });
});

type SpecOperation = { requestBody: { content: Record<string, { schema: { oneOf: unknown[] } }> } };

describe('merchant dashboard metric OpenAPI entry', () => {
  it('documents the request body of both actions', () => {
    const generator = new OpenAPIGenerator({ title: 'test', version: '0.0.0' });
    registerRoutesFromRegistry(generator);
    const spec = generator.getSpec() as unknown as { paths: Record<string, { post: SpecOperation }> };

    const { schema } = spec.paths['/merchant-dashboard-metric'].post.requestBody.content['application/json'];

    expect(schema.oneOf).toMatchObject([
      { properties: { action: { enum: ['getSummary'] } } },
      { properties: { action: { enum: ['getRevenueSeries'] }, months: { type: 'integer', minimum: 1, maximum: 24, default: 6 } } },
    ]);
  });
});
