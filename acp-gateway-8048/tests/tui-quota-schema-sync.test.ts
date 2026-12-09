import { expect, test } from 'bun:test';
import { hasFlagshipModelAccess, parseUsageOutput } from '../src/accounts/quota';
import { expandToolSchema } from '../src/acp/schema-expand';
import { sanitizeInputSchema, sanitizeToolDeclarations } from '../src/acp/schema-sanitizer';
import { DEFAULT_TOOL_TOKEN_BUDGET, estimateMcpToolTokens, fitTools } from '../src/acp/tool-budget';
import { budgetToolsWithReport, sanitizeAndBudgetTools } from '../src/tui/mcp-bridge';

test('parseUsageOutput parses agy usage command.data.groups[].buckets[] with model attribution and orchestrator skip', () => {
  const report = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            displayName: 'Gemini 4 Argon',
            description: 'Models within this group: Gemini 4 Argon',
            buckets: [
              {
                bucketId: 'gemini-5h',
                displayName: '5 hours',
                window: '5h',
                remaining: { case: 'remainingFraction', value: 0.9 },
                resetTime: '2030-01-01T05:00:00Z',
              },
              {
                bucketId: 'gemini-weekly',
                displayName: 'Weekly',
                window: 'weekly',
                remainingFraction: 0.7,
                resetTime: '2030-01-07T00:00:00Z',
              },
            ],
          },
          {
            displayName: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash and Orchestrator (Argon)',
            buckets: [
              {
                bucketId: 'gemini-5h',
                window: 'session',
                remaining: { remainingFraction: 0.85 },
                resetTime: 1893456000,
              },
              {
                bucketId: 'disabled-bucket',
                window: 'weekly',
                disabled: true,
                remainingFraction: 0.1,
              },
            ],
          },
          {
            displayName: 'Claude and GPT Models',
            models: ['claude-opus-5-5-high', 'claude-sonnet-4-6', 'gpt-oss-120b'],
            buckets: [
              {
                bucket_id: 'claude-5h',
                window: 'five_hour',
                remaining_fraction: 0.55,
                reset_time: '2030-01-01T04:00:00Z',
              },
              {
                bucket_id: 'claude-weekly',
                window: 'seven_days',
                remainingFraction: 0.4,
                resetTime: '2030-01-07T00:00:00Z',
              },
            ],
          },
        ],
      },
    },
  });

  const snapshot = parseUsageOutput(report, { projectId: 'proj-1' });
  expect(snapshot.projectId).toBe('proj-1');

  // Generic bucketId "gemini-5h" inside "Gemini 4 Argon" must stay in gemini_flagship
  expect(snapshot.pools.gemini_flagship).toMatchObject({
    percentage: 70,
    window5h: 90,
    windowWeekly: 70,
    bottleneckModel: 'gemini-4-argon',
    modelCount: 1,
  });

  // Orchestrator (Argon) must be excluded so Gemini Models stays in gemini_flash
  expect(snapshot.pools.gemini_flash).toMatchObject({
    percentage: 85,
    window5h: 85,
    windowWeekly: null,
    modelCount: 2,
  });
  expect(snapshot.pools.gemini_flash?.models.map(m => m.id)).toEqual(['gemini-4-hydrogen', 'gemini-3-8-flash']);
  expect(snapshot.pools.gemini_flash?.window5hResetTime).toBe(new Date(1893456000 * 1000).toISOString());

  expect(snapshot.pools.third_party).toMatchObject({
    percentage: 40,
    window5h: 55,
    windowWeekly: 40,
    modelCount: 3,
    bottleneckModel: 'claude-opus-5-5',
  });
  expect(hasFlagshipModelAccess(snapshot)).toBe(true);
});

test('parseUsageOutput accepts data.groups[].buckets[] and rejects non-SUCCESS usage envelopes', () => {
  const dataWrapped = JSON.stringify({
    data: {
      groups: [
        {
          displayName: 'Claude and GPT Models',
          models: ['claude-sonnet-4-6', 'gpt-oss-120b'],
          buckets: [{ bucketId: 'claude-5h', remainingFraction: 0.62, resetTime: '2030-02-01T00:00:00Z' }],
        },
      ],
    },
  });
  const snapshot = parseUsageOutput(dataWrapped);
  expect(snapshot.pools.third_party).toMatchObject({
    percentage: 62,
    window5h: 62,
    modelCount: 2,
  });
  expect(hasFlagshipModelAccess(snapshot)).toBe(false);

  expect(() => parseUsageOutput(JSON.stringify({
    status: 'ERROR',
    command: { name: 'usage' },
    response: 'not signed in',
  }))).toThrow('not signed in');

  expect(() => parseUsageOutput(JSON.stringify({
    status: 'SUCCESS',
    command: { name: 'usage', data: { groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'g', disabled: true, remainingFraction: 0.5 }] }] } },
  }))).toThrow('no quota entries found');
});

test('expandToolSchema and sanitizeToolDeclarations do not mirror non-string/empty/null const into enum', () => {
  expect(expandToolSchema({ const: 42 })).toEqual({ type: 'integer', const: 42 });
  expect(expandToolSchema({ const: true })).toEqual({ type: 'boolean', const: true });
  expect(expandToolSchema({ const: '' })).toEqual({ type: 'string', const: '' });
  expect(expandToolSchema({ const: null })).toEqual({ description: 'Must be null.' });
  expect(expandToolSchema({ const: 'create' })).toEqual({ type: 'string', enum: ['create'] });
  expect(expandToolSchema({ anyOf: [{ const: 1 }, { const: 2 }] })).toEqual({
    type: 'integer',
    description: 'Allowed values: 1, 2',
  });

  const decl = {
    name: 'const_test',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        numConst: { const: 42 },
        boolConst: { const: false },
        emptyStrConst: { const: '' },
        objConst: { const: { mode: 'strict' } },
        nullConst: { const: null },
        strConst: { const: 'ok' },
      },
    },
  };

  const acpResult = sanitizeToolDeclarations([decl]).tools[0]!.inputSchema;
  const tuiResult = sanitizeAndBudgetTools([decl])[0]!.inputSchema;

  for (const schema of [acpResult, tuiResult]) {
    const props = schema.properties as Record<string, Record<string, unknown>>;
    expect(props.numConst).toMatchObject({ type: 'integer', description: 'Must equal: 42' });
    expect(props.numConst.enum).toBeUndefined();
    expect(props.numConst.const).toBeUndefined();

    expect(props.boolConst).toMatchObject({ type: 'boolean', description: 'Must equal: false' });
    expect(props.boolConst.enum).toBeUndefined();
    expect(props.boolConst.const).toBeUndefined();

    expect(props.emptyStrConst).toMatchObject({ type: 'string', description: 'Must equal: ""' });
    expect(props.emptyStrConst.enum).toBeUndefined();
    expect(props.emptyStrConst.const).toBeUndefined();

    expect(props.objConst).toMatchObject({ type: 'object', description: 'Must equal: {"mode":"strict"}' });
    expect(props.objConst.enum).toBeUndefined();
    expect(props.objConst.const).toBeUndefined();

    expect(props.nullConst).toMatchObject({ description: 'Must be null.' });
    expect(props.nullConst.type).toBeUndefined();
    expect(props.nullConst.enum).toBeUndefined();
    expect(props.nullConst.const).toBeUndefined();

    expect(props.strConst).toEqual({ type: 'string', enum: ['ok'] });
  }
});

test('sanitizeInputSchema normalizes multi-type arrays, downgrades invalid enums, and strips incompatible keywords', () => {
  const decl = {
    name: 'normalize_test',
    parametersJsonSchema: {
      type: 'object',
      required: ['nullableStr', 'missingProp'],
      properties: {
        nullableStr: {
          type: ['null', 'string', 'string'],
          minimum: 0,
          maximum: 10,
          exclusiveMinimum: 1,
          exclusiveMaximum: 9,
          multipleOf: 2,
          minLength: 1,
          items: { type: 'string' },
          properties: { stale: { type: 'string' } },
        },
        multiPrim: {
          type: ['string', 'number', 'null'],
          minimum: 5,
          pattern: '^[a-z]+$',
        },
        arrayPreferred: {
          type: ['string', 'array'],
          items: { type: 'integer', minLength: 3, format: 'int64' },
          minItems: 1,
          minLength: 2,
        },
        intWithInvalidEnum: {
          type: 'integer',
          enum: [1, 2, 3],
          minLength: 1,
          pattern: '^\\d+$',
          format: 'email',
        },
        emptyEnumStr: {
          type: 'string',
          enum: [],
        },
        mixedEmptyStrEnum: {
          type: 'string',
          enum: ['fast', ''],
        },
        nullableEnum: {
          anyOf: [{ const: 'a' }, { type: 'null' }],
        },
        validStrEnum: {
          enum: ['read', 'write', 'read'],
        },
        onlyNull: {
          type: ['null'],
        },
      },
    },
  };

  const sanitized = sanitizeToolDeclarations([decl]).tools[0]!.inputSchema;
  const props = sanitized.properties as Record<string, Record<string, unknown>>;

  expect(sanitized.required).toEqual(['nullableStr']);

  expect(props.nullableStr).toEqual({
    type: ['string', 'null'],
    minLength: 1,
  });

  expect(props.multiPrim.type).toEqual(['string', 'null']);
  expect(props.multiPrim.minimum).toBeUndefined();
  expect(props.multiPrim.pattern).toBe('^[a-z]+$');
  expect(props.multiPrim.description).toContain('Accepts types: string | number | null');

  expect(props.arrayPreferred.type).toBe('array');
  expect(props.arrayPreferred.minItems).toBe(1);
  expect(props.arrayPreferred.minLength).toBeUndefined();
  expect(props.arrayPreferred.items).toEqual({ type: 'integer', format: 'int64' });

  expect(props.intWithInvalidEnum.type).toBe('integer');
  expect(props.intWithInvalidEnum.enum).toBeUndefined();
  expect(props.intWithInvalidEnum.minLength).toBeUndefined();
  expect(props.intWithInvalidEnum.pattern).toBeUndefined();
  expect(props.intWithInvalidEnum.format).toBeUndefined();
  expect(props.intWithInvalidEnum.description).toContain('Allowed values: 1, 2, 3');

  expect(props.emptyEnumStr).toEqual({ type: 'string' });

  expect(props.mixedEmptyStrEnum.type).toBe('string');
  expect(props.mixedEmptyStrEnum.enum).toBeUndefined();
  expect(props.mixedEmptyStrEnum.description).toContain('Allowed values: "fast", ""');

  expect(props.nullableEnum.type).toEqual(['string', 'null']);
  expect(props.nullableEnum.enum).toBeUndefined();
  expect(props.nullableEnum.description).toContain('Allowed values: "a", null');

  expect(props.validStrEnum).toEqual({ type: 'string', enum: ['read', 'write'] });

  expect(props.onlyNull).toEqual({ description: 'Must be null.' });

  // Direct sanitizeInputSchema call preserves immutability
  const raw = { type: ['string', 'null'], minimum: 1, enum: [1, 2] };
  const direct = sanitizeInputSchema(raw);
  expect(direct).toEqual({ type: ['string', 'null'], description: 'Allowed values: 1, 2' });
  expect(raw.minimum).toBe(1);
});

test('DEFAULT_TOOL_TOKEN_BUDGET defaults to 18000, respects custom budgets, and preserves schemas on overflow', () => {
  expect(DEFAULT_TOOL_TOKEN_BUDGET).toBe(18_000);

  const bigDescription = 'Detailed documentation sentence. '.repeat(2600);
  const decl = {
    name: 'large_tool',
    description: 'Top-level tool description. ' + 'More detail. '.repeat(200),
    parametersJsonSchema: {
      type: 'object',
      required: ['mode'],
      properties: {
        mode: {
          type: 'string',
          enum: ['fast', 'accurate'],
          description: bigDescription,
        },
      },
    },
  };

  const sanitized = sanitizeToolDeclarations([decl]).tools;
  const rawTokens = estimateMcpToolTokens(sanitized);
  expect(rawTokens).toBeGreaterThan(18_000);
  expect(rawTokens).toBeLessThan(35_000);

  // Default 18,000 budget trims descriptions to fit <= 18,000
  const fittedDefault = fitTools(sanitized);
  expect(fittedDefault.overflow).toBe(false);
  expect(fittedDefault.estimatedTokens).toBeLessThanOrEqual(18_000);
  expect((fittedDefault.tools[0]!.inputSchema.properties as any).mode.enum).toEqual(['fast', 'accurate']);
  expect(fittedDefault.tools[0]!.inputSchema.required).toEqual(['mode']);

  // Custom caller budget higher than rawTokens leaves tools untouched
  const fittedCustom = fitTools(sanitized, rawTokens + 500);
  expect(fittedCustom.overflow).toBe(false);
  expect(fittedCustom.estimatedTokens).toBe(rawTokens);

  // TUI bridge report defaults to 18,000 as well
  const tuiDefault = budgetToolsWithReport([decl]);
  expect(tuiDefault.overflow).toBe(false);
  expect(tuiDefault.estimatedTokens).toBeLessThanOrEqual(18_000);

  // Tiny impossible budget degrades safely without dropping tools or structural schema
  const impossible = fitTools(sanitized, 20);
  expect(impossible.overflow).toBe(true);
  expect(impossible.tools).toHaveLength(1);
  expect(impossible.tools[0]!.mcpName).toBe('large_tool');
  expect((impossible.tools[0]!.inputSchema.properties as any).mode.enum).toEqual(['fast', 'accurate']);
});
