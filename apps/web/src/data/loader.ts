import {
  isFieldsFile,
  isSceneMetaFile,
  loadGlbModel,
  loadGltfBundle,
  type FieldsFile,
  type ModelBundle,
  type SceneMetaFile,
} from '@scenepilot/viewer';
import {
  SYNTHETIC_ENTITIES,
  SYNTHETIC_FIELDS,
  SYNTHETIC_MODEL,
  syntheticStreamlinePositions,
} from '@scenepilot/protocol';
import { attachSyntheticFields } from './synthetic.js';

export interface LoadedModel {
  bundle: ModelBundle;
  source: 'builtin-glb' | 'gltf';
}

/** Bundled aircraft model, served from apps/web/public/models. */
export const DEFAULT_MODEL_URL = `${import.meta.env.BASE_URL}models/synthetic-aircraft.glb`;

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`加载失败 ${url}: HTTP ${response.status}`);
  return response.json();
}

async function fetchBuffer(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`加载失败 ${url}: HTTP ${response.status}`);
  return response.arrayBuffer();
}

async function loadBuiltinAircraft(): Promise<ModelBundle> {
  const bundle = await loadGlbModel({
    glb: await fetchBuffer(DEFAULT_MODEL_URL),
    model: { id: SYNTHETIC_MODEL.id, name: SYNTHETIC_MODEL.name },
    entities: SYNTHETIC_ENTITIES,
    fields: SYNTHETIC_FIELDS,
  });
  for (const item of bundle.entities) attachSyntheticFields(item.geometry, item.entity.id);
  bundle.streamlines = syntheticStreamlinePositions();
  return bundle;
}

/**
 * Default: bundled synthetic-aircraft GLB loaded with GLTFLoader. Optional
 * FR-01 path for external data:
 *   ?glb=model.glb&meta=scene.meta.json&fields=fields.json&bin=fields.bin
 */
export async function loadModelBundle(): Promise<LoadedModel> {
  const params = new URLSearchParams(window.location.search);
  const glb = params.get('glb');
  if (!glb) {
    return { bundle: await loadBuiltinAircraft(), source: 'builtin-glb' };
  }

  const metaUrl = params.get('meta');
  const fieldsUrl = params.get('fields');
  const binUrl = params.get('bin');
  if (!metaUrl || !fieldsUrl || !binUrl) {
    throw new Error('使用 glTF 模式需要同时提供 ?glb= &meta= &fields= &bin= 四个地址');
  }

  const [metaRaw, fieldsRaw, fieldsBin] = await Promise.all([
    fetchJson(metaUrl),
    fetchJson(fieldsUrl),
    fetchBuffer(binUrl),
  ]);
  if (!isSceneMetaFile(metaRaw)) throw new Error('scene.meta.json 格式不合法');
  if (!isFieldsFile(fieldsRaw)) throw new Error('fields.json 格式不合法');
  const meta = metaRaw as SceneMetaFile;
  const fields = fieldsRaw as FieldsFile;
  const name = params.get('name') ?? glb.split('/').pop()?.replace(/\.[^.]+$/, '') ?? 'glTF model';
  const bundle = await loadGltfBundle({
    glb: await fetchBuffer(glb),
    meta,
    fields,
    fieldsBin,
    model: { id: name, name },
  });
  return { bundle, source: 'gltf' };
}
