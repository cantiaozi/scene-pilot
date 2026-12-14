import {
  isFieldsFile,
  isSceneMetaFile,
  loadGltfBundle,
  type FieldsFile,
  type ModelBundle,
  type SceneMetaFile,
} from '@scenepilot/viewer';
import { buildSyntheticBundle } from './synthetic.js';

export interface LoadedModel {
  bundle: ModelBundle;
  source: 'synthetic' | 'gltf';
}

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

/**
 * Default: synthetic model. Optional FR-01 path:
 *   ?glb=model.glb&meta=scene.meta.json&fields=fields.json&bin=fields.bin
 */
export async function loadModelBundle(): Promise<LoadedModel> {
  const params = new URLSearchParams(window.location.search);
  const glb = params.get('glb');
  if (!glb) {
    return { bundle: buildSyntheticBundle(), source: 'synthetic' };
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
