#!/usr/bin/env node
/**
 * Export the built-in ScenePilot aircraft as a binary glTF 2.0 (.glb) asset.
 *
 * Geometry is still authored procedurally here (same dimensions as the
 * analytic field functions in packages/protocol/src/demo/synthetic.ts), but
 * the browser now loads the exported asset with GLTFLoader instead of
 * rebuilding it at runtime. Re-run after editing the geometry:
 *
 *   pnpm export:glb
 *
 * Coordinates are stored Z-up in metres (ScenePilot's convention, also used
 * by the external `?glb=&meta=&fields=&bin=` data path).
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..');

export const AIRCRAFT_GLB_PATH = join(projectRoot, 'apps/web/public/models/synthetic-aircraft.glb');

const FUSELAGE_RINGS = 96;
const FUSELAGE_SEGMENTS = 40;
const WING_SPAN = 36;
const WING_CHORD = 22;
const TAIL_SPAN = 18;
const TAIL_CHORD = 16;

function buildFuselage() {
  const positions = [];
  const indices = [];
  for (let i = 0; i < FUSELAGE_RINGS; i += 1) {
    const t = i / (FUSELAGE_RINGS - 1);
    const x = -2.35 + 4.7 * t;
    const envelope = Math.sin(Math.PI * Math.min(1, Math.max(0.001, t))) ** 0.55;
    const radius = 0.53 * envelope;
    for (let j = 0; j < FUSELAGE_SEGMENTS; j += 1) {
      const theta = (j / FUSELAGE_SEGMENTS) * Math.PI * 2;
      positions.push(x, radius * Math.cos(theta), radius * 0.92 * Math.sin(theta));
    }
  }
  for (let i = 0; i < FUSELAGE_RINGS - 1; i += 1) {
    for (let j = 0; j < FUSELAGE_SEGMENTS; j += 1) {
      const next = (j + 1) % FUSELAGE_SEGMENTS;
      const a = i * FUSELAGE_SEGMENTS + j;
      const b = (i + 1) * FUSELAGE_SEGMENTS + j;
      const c = (i + 1) * FUSELAGE_SEGMENTS + next;
      const d = i * FUSELAGE_SEGMENTS + next;
      indices.push(a, c, b, a, d, c);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function buildWing(sign) {
  const positions = [];
  const indices = [];
  for (let j = 0; j < WING_SPAN; j += 1) {
    const s = j / (WING_SPAN - 1);
    for (let i = 0; i < WING_CHORD; i += 1) {
      const c = i / (WING_CHORD - 1);
      const y = sign * (0.48 + s * 2.78);
      const leading = 1.02 - 1.3 * s ** 1.15;
      const chord = 1.42 - 0.7 * s;
      const x = leading - chord * c;
      const camber = 0.055 * (1 - 0.5 * s) * Math.sin(Math.PI * c);
      const z = 0.035 + 0.08 * Math.sin(Math.PI * s * 0.6) + camber;
      positions.push(x, y, z);
    }
  }
  for (let j = 0; j < WING_SPAN - 1; j += 1) {
    for (let i = 0; i < WING_CHORD - 1; i += 1) {
      const a = j * WING_CHORD + i;
      const b = j * WING_CHORD + i + 1;
      const c = (j + 1) * WING_CHORD + i + 1;
      const d = (j + 1) * WING_CHORD + i;
      indices.push(a, c, b, a, d, c);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function buildTail() {
  const positions = [];
  const indices = [];
  for (let j = 0; j < TAIL_SPAN; j += 1) {
    const s = j / (TAIL_SPAN - 1);
    for (let i = 0; i < TAIL_CHORD; i += 1) {
      const c = i / (TAIL_CHORD - 1);
      const z = 0.4 + s * 0.92;
      const leading = -1.4 - s * 0.55;
      const chord = 0.85 - 0.4 * s;
      const x = leading - chord * c;
      const y = 0.032 * Math.sin(Math.PI * c) * Math.sin(Math.PI * s * 0.7);
      positions.push(x, y, z);
    }
  }
  for (let j = 0; j < TAIL_SPAN - 1; j += 1) {
    for (let i = 0; i < TAIL_CHORD - 1; i += 1) {
      const a = j * TAIL_CHORD + i;
      const b = j * TAIL_CHORD + i + 1;
      const c = (j + 1) * TAIL_CHORD + i + 1;
      const d = (j + 1) * TAIL_CHORD + i;
      indices.push(a, c, b, a, d, c);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

const GEOMETRY_BUILDERS = new Map([
  ['e_fuselage', buildFuselage],
  ['e_wing_left', () => buildWing(1)],
  ['e_wing_right', () => buildWing(-1)],
  ['e_tail', buildTail],
]);

/** Build one entity's geometry exactly as it is stored in the exported GLB. */
export function buildAircraftGeometry(entityId) {
  const builder = GEOMETRY_BUILDERS.get(entityId);
  if (!builder) throw new Error(`Unknown synthetic aircraft entity: ${entityId}`);
  return builder();
}

async function loadProtocol() {
  const entry = join(projectRoot, 'packages/protocol/dist/index.js');
  if (!existsSync(entry)) {
    throw new Error('packages/protocol/dist is missing - run `pnpm build:libs` before exporting the GLB');
  }
  return import(pathToFileURL(entry).href);
}

/**
 * Some three.js exporters still rely on the browser FileReader API for binary
 * output. Node has Blob/ArrayBuffer but no FileReader, so provide the minimal
 * readAsArrayBuffer implementation used by GLTFExporter.
 */
function ensureFileReader() {
  if (typeof globalThis.FileReader !== 'undefined') return;
  globalThis.FileReader = class FileReader {
    result = null;
    onloadend = null;

    readAsArrayBuffer(blob) {
      blob.arrayBuffer().then((buffer) => {
        this.result = buffer;
        this.onloadend?.();
      });
    }
  };
}

const GLB_MAGIC = 0x46546c67;
const GLB_CHUNK_JSON = 0x4e4f534a;

/** Add asset-level metadata to an exported GLB without touching its BIN chunk. */
function annotateGlb(glb, extras) {
  const view = new DataView(glb);
  if (glb.byteLength < 20 || view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== 2) {
    throw new Error('GLTFExporter did not return a valid glTF 2.0 binary');
  }
  const totalLength = view.getUint32(8, true);
  const jsonLength = view.getUint32(12, true);
  const jsonType = view.getUint32(16, true);
  if (totalLength !== glb.byteLength || jsonType !== GLB_CHUNK_JSON) {
    throw new Error('Unexpected GLB layout returned by GLTFExporter');
  }

  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, jsonLength)));
  json.asset.generator = `ScenePilot export-aircraft-glb (three.js GLTFExporter r${THREE.REVISION})`;
  json.asset.extras = { ...json.asset.extras, ...extras };

  const encoded = new TextEncoder().encode(JSON.stringify(json));
  const paddedJsonLength = Math.ceil(encoded.length / 4) * 4;
  const rest = new Uint8Array(glb, 20 + jsonLength);
  const output = new Uint8Array(20 + paddedJsonLength + rest.length);
  const outputView = new DataView(output.buffer);
  outputView.setUint32(0, GLB_MAGIC, true);
  outputView.setUint32(4, 2, true);
  outputView.setUint32(8, output.byteLength, true);
  outputView.setUint32(12, paddedJsonLength, true);
  outputView.setUint32(16, GLB_CHUNK_JSON, true);
  output.set(encoded, 20);
  output.fill(0x20, 20 + encoded.length, 20 + paddedJsonLength);
  output.set(rest, 20 + paddedJsonLength);
  return output.buffer;
}

/** Generate the binary glTF 2.0 asset for the built-in synthetic aircraft. */
export async function buildAircraftGlb() {
  const { SYNTHETIC_ENTITIES, SYNTHETIC_MODEL } = await loadProtocol();
  const material = new THREE.MeshStandardMaterial({
    name: 'aircraft-skin',
    color: 0x9fb3c8,
    roughness: 0.55,
    metalness: 0.15,
  });
  const scene = new THREE.Scene();
  scene.name = SYNTHETIC_MODEL.id;

  let triangles = 0;
  let vertices = 0;
  for (const entity of SYNTHETIC_ENTITIES) {
    const geometry = buildAircraftGeometry(entity.id);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = entity.id;
    mesh.userData = {
      entityId: entity.id,
      entityName: entity.name,
      entityType: entity.type,
    };
    scene.add(mesh);
    vertices += geometry.getAttribute('position').count;
    triangles += geometry.getIndex().count / 3;
  }

  ensureFileReader();
  const exporter = new GLTFExporter();
  const raw = await exporter.parseAsync(scene, { binary: true, onlyVisible: true });
  if (!(raw instanceof ArrayBuffer)) throw new Error('GLTFExporter did not return binary output');

  const glb = annotateGlb(raw, {
    modelId: SYNTHETIC_MODEL.id,
    name: SYNTHETIC_MODEL.name,
    unit: SYNTHETIC_MODEL.unit,
    upAxis: SYNTHETIC_MODEL.upAxis,
  });

  for (const entity of SYNTHETIC_ENTITIES) {
    scene.getObjectByName(entity.id)?.geometry.dispose();
  }
  material.dispose();

  return { glb, stats: { entities: SYNTHETIC_ENTITIES.length, triangles, vertices } };
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  (process.platform === 'win32'
    ? resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
    : resolve(process.argv[1]) === fileURLToPath(import.meta.url));

if (invokedDirectly) {
  try {
    const { glb, stats } = await buildAircraftGlb();
    mkdirSync(dirname(AIRCRAFT_GLB_PATH), { recursive: true });
    writeFileSync(AIRCRAFT_GLB_PATH, new Uint8Array(glb));
    const displayPath = relative(projectRoot, AIRCRAFT_GLB_PATH).replaceAll('\\', '/');
    console.log(
      `[glb] wrote ${displayPath}: ${(glb.byteLength / 1024).toFixed(1)} KiB, ` +
        `${stats.entities} entities, ${stats.vertices} vertices, ${stats.triangles} triangles`,
    );
  } catch (error) {
    console.error(`[glb] export failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
