// The TypeScript work-package encoder must match jam-types 0.2.0 exactly.
// Inputs mirror rust/crates/plugport-vectors/tests/work_package.rs.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { toHex } from '../src/bytes.js';
import { type WorkItem, type WorkPackage, encodeEnvelope, encodeWorkPackage, natural } from '../src/package.js';

const vectors = JSON.parse(readFileSync(new URL('../../../../test-vectors/work-package-v1.json', import.meta.url), 'utf8'));
const h = (b: number) => new Uint8Array(32).fill(b);

const item = (service: number, payload: Uint8Array, exportCount: number, refine: bigint, acc: bigint): WorkItem => ({
    service,
    codeHash: h(0xc0),
    refineGasLimit: refine,
    accumulateGasLimit: acc,
    exportCount,
    payload,
});

const pkg = (items: WorkItem[], prerequisites: Uint8Array[]): WorkPackage => ({
    authCodeHost: 0,
    authorizerCodeHash: h(0xa0),
    authorizerConfig: new Uint8Array(),
    authorization: new Uint8Array(),
    context: {
        anchor: h(0x01),
        anchorSlot: 1234,
        stateRoot: h(0x02),
        beefyRoot: h(0x03),
        lookupAnchor: h(0x04),
        lookupAnchorSlot: 1233,
        lookupAnchorStateRoot: h(0x05),
        prerequisites,
    },
    items,
});

const cases: Record<string, WorkPackage> = {
    'one small item': pkg([item(42, new TextEncoder().encode('hello'), 1, 5_000_000_000n, 10_000_000n)], []),
    'payload over 128 and 16384 bytes, many exports': pkg([item(42, new Uint8Array(20_000).fill(0xab), 6, 1n << 40n, 1n << 20n)], []),
    'two items and a prerequisite': pkg([item(42, new Uint8Array(200).fill(1), 2, 7n, 8n), item(7, new Uint8Array(), 0, 9n, 10n)], [h(0x99)]),
    'envelope payload with three extrinsics': pkg(
        [
            {
                ...item(42, encodeEnvelope(3, 256), 70, 1_000_000_000n, 10_000_000n),
                extrinsics: [new Uint8Array(100_000).fill(0x11), new Uint8Array(100_000).fill(0x22), new Uint8Array(62_144).fill(0x33)],
            },
        ],
        [],
    ),
};

describe('work package encoding', () => {
    for (const v of vectors.cases) {
        it(`matches jam-types: ${v.name}`, () => {
            const p = cases[v.name];
            expect(p, `no TS input for "${v.name}"`).toBeDefined();
            expect(toHex(encodeWorkPackage(p!))).toBe(v.encoded);
        });
    }

    it('encodes naturals at each width boundary', () => {
        expect(toHex(natural(0))).toBe('00');
        expect(toHex(natural(127))).toBe('7f');
        expect(toHex(natural(128))).toBe('8080');
        expect(toHex(natural(16383))).toBe('bfff');
        expect(toHex(natural(16384))).toBe('c00040');
        expect(toHex(natural(2n ** 64n - 1n))).toBe('ff' + 'ff'.repeat(8));
    });
});
