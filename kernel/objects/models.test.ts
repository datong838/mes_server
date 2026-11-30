import { describe, expect, it } from 'vitest';

import {
  ObjectErrorCode,
  ObjectModelError,
  bumpObjectVersion,
  createObject,
  createObjectEvent,
  createObjectLink,
  createObjectType,
  isObjectStatus,
  isUuid,
  objectIdempotencyKey,
} from './models.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const TYPE = '22222222-2222-4222-8222-222222222222';
const OBJ_A = '33333333-3333-4333-8333-333333333333';
const OBJ_B = '44444444-4444-4444-8444-444444444444';

function fixedDeps() {
  let counter = 0;
  return {
    now: () => '2024-01-01T00:00:00.000Z',
    newId: () => {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    },
  };
}

describe('createObjectType', () => {
  it('creates a valid object type with defaults', () => {
    const deps = fixedDeps();
    const type = createObjectType(
      { tenantId: TENANT, name: 'work_order', displayName: 'Work Order' },
      deps,
    );
    expect(type.tenantId).toBe(TENANT);
    expect(type.name).toBe('work_order');
    expect(type.schemaVersion).toBe(1);
    expect(type.description).toBeNull();
    expect(isUuid(type.id)).toBe(true);
    expect(type.createdAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects a blank name', () => {
    expect(() =>
      createObjectType({ tenantId: TENANT, name: '   ', displayName: 'X' }, fixedDeps()),
    ).toThrowError(ObjectModelError);
    try {
      createObjectType({ tenantId: TENANT, name: '', displayName: 'X' }, fixedDeps());
    } catch (err) {
      expect((err as ObjectModelError).code).toBe(ObjectErrorCode.INVALID_INPUT);
    }
  });

  it('rejects an invalid tenant id', () => {
    expect(() =>
      createObjectType({ tenantId: 'nope', name: 'a', displayName: 'A' }, fixedDeps()),
    ).toThrowError(ObjectModelError);
  });
});

describe('createObject', () => {
  it('creates an active object with version 1', () => {
    const obj = createObject(
      { tenantId: TENANT, objectTypeId: TYPE, attributes: { code: 'A-1' } },
      fixedDeps(),
    );
    expect(obj.status).toBe('active');
    expect(obj.version).toBe(1);
    expect(obj.attributes).toEqual({ code: 'A-1' });
    expect(obj.externalKey).toBeNull();
  });

  it('rejects an unknown status', () => {
    expect(() =>
      createObject(
        {
          tenantId: TENANT,
          objectTypeId: TYPE,
          // @ts-expect-error deliberately invalid status
          status: 'bogus',
        },
        fixedDeps(),
      ),
    ).toThrowError(ObjectModelError);
  });

  it('rejects non-object attributes', () => {
    expect(() =>
      createObject(
        {
          tenantId: TENANT,
          objectTypeId: TYPE,
          // @ts-expect-error deliberately invalid attributes
          attributes: [1, 2, 3],
        },
        fixedDeps(),
      ),
    ).toThrowError(ObjectModelError);
  });

  it('is idempotent for the same external key', () => {
    const keyA = objectIdempotencyKey(TENANT, 'EXT-1');
    const keyB = objectIdempotencyKey(TENANT, 'EXT-1');
    expect(keyA).toBe(keyB);
    expect(objectIdempotencyKey(TENANT, null)).toBe(`${TENANT}:`);
  });
});

describe('createObjectLink', () => {
  it('creates a directed link', () => {
    const link = createObjectLink(
      { tenantId: TENANT, fromObjectId: OBJ_A, toObjectId: OBJ_B, relation: 'depends_on' },
      fixedDeps(),
    );
    expect(link.relation).toBe('depends_on');
    expect(link.fromObjectId).toBe(OBJ_A);
    expect(link.toObjectId).toBe(OBJ_B);
  });

  it('rejects self links', () => {
    expect(() =>
      createObjectLink(
        { tenantId: TENANT, fromObjectId: OBJ_A, toObjectId: OBJ_A, relation: 'self' },
        fixedDeps(),
      ),
    ).toThrowError(ObjectModelError);
  });

  it('rejects a blank relation', () => {
    expect(() =>
      createObjectLink(
        { tenantId: TENANT, fromObjectId: OBJ_A, toObjectId: OBJ_B, relation: '  ' },
        fixedDeps(),
      ),
    ).toThrowError(ObjectModelError);
  });
});

describe('createObjectEvent', () => {
  it('creates an event with an empty payload by default', () => {
    const evt = createObjectEvent(
      { tenantId: TENANT, objectId: OBJ_A, eventType: 'created' },
      fixedDeps(),
    );
    expect(evt.eventType).toBe('created');
    expect(evt.payload).toEqual({});
  });

  it('rejects a blank event type', () => {
    expect(() =>
      createObjectEvent({ tenantId: TENANT, objectId: OBJ_A, eventType: '' }, fixedDeps()),
    ).toThrowError(ObjectModelError);
  });

  it('rejects an invalid object id', () => {
    expect(() =>
      createObjectEvent({ tenantId: TENANT, objectId: 'x', eventType: 'updated' }, fixedDeps()),
    ).toThrowError(ObjectModelError);
  });
});

describe('bumpObjectVersion', () => {
  it('increments version and merges attributes', () => {
    const obj = createObject(
      { tenantId: TENANT, objectTypeId: TYPE, attributes: { a: 1 } },
      fixedDeps(),
    );
    const next = bumpObjectVersion(obj, { attributes: { b: 2 }, status: 'archived' }, fixedDeps());
    expect(next.version).toBe(2);
    expect(next.status).toBe('archived');
    expect(next.attributes).toEqual({ a: 1, b: 2 });
  });

  it('rejects an invalid status patch', () => {
    const obj = createObject({ tenantId: TENANT, objectTypeId: TYPE }, fixedDeps());
    expect(() =>
      bumpObjectVersion(
        obj,
        // @ts-expect-error deliberately invalid status
        { status: 'nope' },
        fixedDeps(),
      ),
    ).toThrowError(ObjectModelError);
  });

  it('is idempotent when no patch is supplied', () => {
    const obj = createObject({ tenantId: TENANT, objectTypeId: TYPE }, fixedDeps());
    const next = bumpObjectVersion(obj, {}, fixedDeps());
    expect(next.attributes).toEqual(obj.attributes);
    expect(next.status).toBe(obj.status);
    expect(next.version).toBe(obj.version + 1);
  });
});

describe('guards', () => {
  it('validates uuids', () => {
    expect(isUuid(TENANT)).toBe(true);
    expect(isUuid('not-a-uuid')).toBe(false);
    expect(isUuid(42)).toBe(false);
  });

  it('validates statuses', () => {
    expect(isObjectStatus('active')).toBe(true);
    expect(isObjectStatus('deleted')).toBe(true);
    expect(isObjectStatus('bogus')).toBe(false);
  });
});
