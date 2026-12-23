import * as THREE from 'three/webgpu';
import { attribute, floor, mod, vec3 } from 'three/tsl';
import type { ScreenPoint } from '../types.js';
import type { EntityIndex } from '../scene/entityIndex.js';

export interface PickPassResult {
  entityIndex: number;
  mesh: THREE.Mesh;
  faceIndex: number | null;
  point: THREE.Vector3 | null;
}

/**
 * GPU entity picking on WebGPURenderer: render entity indices into an
 * offscreen RenderTarget with a TSL ID material, then read back the single
 * pixel under the cursor asynchronously. Face index + world point are resolved
 * with a raycast against the picked mesh only (never the whole scene).
 *
 * WebGPU and the WebGL2 fallback differ in RenderTarget row order, which is
 * normalised here before reading.
 */
export class PickPass {
  private target: THREE.RenderTarget;
  private targetWidth = 0;
  private targetHeight = 0;
  private readonly idMaterial: THREE.MeshBasicNodeMaterial;
  private readonly raycaster = new THREE.Raycaster();
  private readonly ndc = new THREE.Vector2();
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(
    private readonly renderer: THREE.WebGPURenderer,
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.PerspectiveCamera,
    private readonly index: EntityIndex,
  ) {
    this.target = this.createTarget(1, 1);
    const entityIndex = attribute('a_entityIndex', 'float');
    const id = entityIndex.add(1.0);
    const red = mod(id, 256.0).div(255.0);
    const green = floor(id.div(256.0)).div(255.0);
    this.idMaterial = new THREE.MeshBasicNodeMaterial({
      toneMapped: false,
      depthTest: true,
      depthWrite: true,
      side: THREE.DoubleSide,
    });
    this.idMaterial.name = 'scenepilot-id-material';
    this.idMaterial.colorNode = vec3(red, green, 0.0);
  }

  private createTarget(width: number, height: number): THREE.RenderTarget {
    const target = new THREE.RenderTarget(width, height, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
      generateMipmaps: false,
    });
    target.texture.name = 'scenepilot-pick-target';
    target.texture.colorSpace = THREE.NoColorSpace;
    this.targetWidth = width;
    this.targetHeight = height;
    return target;
  }

  private ensureTarget(width: number, height: number): void {
    if (this.targetWidth === width && this.targetHeight === height) return;
    this.target.dispose();
    this.target = this.createTarget(width, height);
  }

  /** Serialise picks so a newer request cannot overwrite a target mid-readback. */
  pick(screen: ScreenPoint, viewport: { width: number; height: number }): Promise<PickPassResult | null> {
    const run = this.queue.then(() => this.performPick(screen, viewport));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async performPick(
    screen: ScreenPoint,
    viewport: { width: number; height: number },
  ): Promise<PickPassResult | null> {
    if (this.disposed || viewport.width <= 0 || viewport.height <= 0) return null;

    const renderer = this.renderer;
    const drawSize = renderer.getDrawingBufferSize(new THREE.Vector2());
    const width = Math.max(1, Math.floor(drawSize.x));
    const height = Math.max(1, Math.floor(drawSize.y));
    const px = Math.min(width - 1, Math.max(0, Math.floor((screen.x / viewport.width) * width)));
    const py = Math.min(height - 1, Math.max(0, Math.floor((screen.y / viewport.height) * height)));
    this.ensureTarget(width, height);
    const target = this.target;

    const previousTarget = renderer.getRenderTarget();
    const previousOverride = this.scene.overrideMaterial;
    const previousBackground = this.scene.background;
    const previousClearColor = renderer.getClearColor(new THREE.Color());
    const previousClearAlpha = renderer.getClearAlpha();
    const previousLayers = this.camera.layers.mask;

    try {
      this.camera.layers.set(0);
      renderer.setRenderTarget(target);
      renderer.setClearColor(0x000000, 1);
      renderer.clear(true, true, true);
      // The gradient background must not leak into the ID buffer.
      this.scene.background = null;
      this.scene.overrideMaterial = this.idMaterial;
      renderer.render(this.scene, this.camera);
    } finally {
      this.scene.overrideMaterial = previousOverride;
      this.scene.background = previousBackground;
      renderer.setRenderTarget(previousTarget);
      renderer.setClearColor(previousClearColor, previousClearAlpha);
      this.camera.layers.mask = previousLayers;
    }

    const backend = renderer.backend as unknown as { isWebGLBackend?: boolean };
    // WebGL's readPixels origin is bottom-left; WebGPU render-target copies use
    // top-left texture coordinates.
    const readY = backend.isWebGLBackend === true ? height - 1 - py : py;
    const data = await renderer.readRenderTargetPixelsAsync(target, px, readY, 1, 1);
    if (this.disposed) return null;
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const id = (bytes[0] ?? 0) + (bytes[1] ?? 0) * 256;
    if (id === 0) return null;
    const entityIndex = id - 1;
    const mesh = this.index.meshAt(entityIndex);
    if (!mesh) return null;

    this.ndc.set((screen.x / viewport.width) * 2 - 1, -(screen.y / viewport.height) * 2 + 1);
    this.raycaster.setFromCamera(this.ndc, this.camera);
    const hit = this.raycaster.intersectObject(mesh, false)[0];

    return {
      entityIndex,
      mesh,
      faceIndex: hit?.faceIndex ?? null,
      point: hit?.point ?? null,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.target.dispose();
    this.idMaterial.dispose();
  }
}
