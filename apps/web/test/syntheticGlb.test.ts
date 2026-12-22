import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  SYNTHETIC_ENTITIES,
  SYNTHETIC_FIELDS,
  SYNTHETIC_MODEL,
  syntheticFieldAttribute,
  unionBounds,
} from '@scenepilot/protocol';
import { loadGlbModel } from '@scenepilot/viewer';
import { attachSyntheticFields } from '../src/data/synthetic.js';

const glbPath = fileURLToPath(new URL('../public/models/synthetic-aircraft.glb', import.meta.url));

function readGlb(): ArrayBuffer {
  const file = readFileSync(glbPath);
  return file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
}

async function loadAircraft() {
  const bundle = await loadGlbModel({
    glb: readGlb(),
    model: { id: SYNTHETIC_MODEL.id, name: SYNTHETIC_MODEL.name },
    entities: SYNTHETIC_ENTITIES,
    fields: SYNTHETIC_FIELDS,
  });
  for (const item of bundle.entities) attachSyntheticFields(item.geometry, item.entity.id);
  return bundle;
}

function expectClose(actual: ArrayLike<number>, expected: ArrayLike<number>, epsilon: number): void {
  expect(actual.length).toBe(expected.length);
  let maxDelta = 0;
  for (let i = 0; i < actual.length; i += 1) {
    maxDelta = Math.max(maxDelta, Math.abs(actual[i] - expected[i]));
  }
  expect(maxDelta).toBeLessThanOrEqual(epsilon);
}

describe('bundled synthetic aircraft GLB', () => {
  it('is a self-describing glTF 2.0 binary with four entity nodes', () => {
    const glb = readGlb();
    const view = new DataView(glb);
    expect(view.getUint32(0, true)).toBe(0x46546c67);
    expect(view.getUint32(4, true)).toBe(2);
    expect(view.getUint32(8, true)).toBe(glb.byteLength);
    const jsonLength = view.getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, jsonLength))) as {
      asset: { version: string; extras: Record<string, unknown> };
      nodes: { name: string; extras: Record<string, unknown> }[];
    };
    expect(json.asset.version).toBe('2.0');
    expect(json.asset.extras).toMatchObject({
      modelId: SYNTHETIC_MODEL.id,
      name: SYNTHETIC_MODEL.name,
      unit: 'm',
      upAxis: 'Z',
    });
    expect(json.nodes.map((node) => node.name)).toEqual(SYNTHETIC_ENTITIES.map((entity) => entity.id));
    expect(json.nodes.map((node) => node.extras.entityId)).toEqual(
      SYNTHETIC_ENTITIES.map((entity) => entity.id),
    );
  });

  it('loads through GLTFLoader into the same geometry as the exporter', async () => {
    const bundle = await loadAircraft();
    const { buildAircraftGeometry } = (await import('../../../scripts/export-aircraft-glb.mjs')) as {
      buildAircraftGeometry(entityId: string): import('three').BufferGeometry;
    };

    expect(bundle.model).toMatchObject({
      id: SYNTHETIC_MODEL.id,
      name: SYNTHETIC_MODEL.name,
      unit: 'm',
      upAxis: 'Z',
      triangleCount: 11050,
      vertexCount: 5712,
    });
    expect(bundle.model.bounds).toEqual(unionBounds(SYNTHETIC_ENTITIES.map((entity) => entity.bounds)));
    expect(bundle.entities.map((item) => item.entity.id)).toEqual(
      SYNTHETIC_ENTITIES.map((entity) => entity.id),
    );

    let faceOffset = 0;
    for (const item of bundle.entities) {
      const expected = buildAircraftGeometry(item.entity.id);
      const position = item.geometry.getAttribute('position');
      const normal = item.geometry.getAttribute('normal');
      const expectedPosition = expected.getAttribute('position');
      const expectedNormal = expected.getAttribute('normal');
      expect(Array.from(position.array as ArrayLike<number>)).toEqual(
        Array.from(expectedPosition.array as ArrayLike<number>),
      );
      // GLTFExporter re-normalises normals in float64 before writing float32,
      // so they can differ from computeVertexNormals() by a few ULPs.
      expectClose(normal.array as ArrayLike<number>, expectedNormal.array as ArrayLike<number>, 1e-5);
      expect(Array.from(item.geometry.index!.array as ArrayLike<number>)).toEqual(
        Array.from(expected.getIndex()!.array as ArrayLike<number>),
      );
      const triangles = expected.getIndex()!.count / 3;
      expect(item.entity.faceRange).toEqual([faceOffset, faceOffset + triangles]);
      faceOffset += triangles;
      expect(item.entity.bounds).toEqual(SYNTHETIC_ENTITIES.find((entity) => entity.id === item.entity.id)!.bounds);
      expected.dispose();
    }
    expect(faceOffset).toBe(11050);
  });

  it('attaches analytic field attributes to the loaded geometry', async () => {
    const bundle = await loadAircraft();
    for (const item of bundle.entities) {
      const position = item.geometry.getAttribute('position');
      SYNTHETIC_FIELDS.forEach((field, fieldIndex) => {
        const attribute = item.geometry.getAttribute(`a_field_${fieldIndex}`);
        expect(attribute).toBeDefined();
        expect(attribute.count).toBe(position.count);
        expect(attribute.itemSize).toBe(4);
        for (const vertex of [0, Math.floor(position.count / 2), position.count - 1]) {
          const expected = syntheticFieldAttribute(item.entity.id, field.name, [
            position.getX(vertex),
            position.getY(vertex),
            position.getZ(vertex),
          ]);
          expect([
            attribute.getX(vertex),
            attribute.getY(vertex),
            attribute.getZ(vertex),
            attribute.getW(vertex),
          ]).toEqual(expected.map(Math.fround));
        }
      });
    }
  });

  it('rejects a GLB that does not contain a requested entity mesh', async () => {
    await expect(
      loadGlbModel({
        glb: readGlb(),
        model: { id: SYNTHETIC_MODEL.id, name: SYNTHETIC_MODEL.name },
        entities: [...SYNTHETIC_ENTITIES, { ...SYNTHETIC_ENTITIES[0], id: 'e_missing', name: 'Missing' }],
        fields: SYNTHETIC_FIELDS,
      }),
    ).rejects.toThrow(/e_missing/);
  });

  it('parses with a bare GLTFLoader without app-specific helpers', async () => {
    // Guards the asset itself: any standards-compliant glTF 2.0 loader should
    // see four named meshes even without ScenePilot's wrapper code.
    const gltf = await new GLTFLoader().parseAsync(readGlb(), '');
    const names: string[] = [];
    gltf.scene.traverse((object) => {
      if ((object as { isMesh?: boolean }).isMesh) names.push(object.name);
    });
    expect(names).toEqual(SYNTHETIC_ENTITIES.map((entity) => entity.id));
  });
});
