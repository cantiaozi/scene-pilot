import * as THREE from 'three';
import type { ScreenPoint } from '../types.js';
import type { EntityIndex } from '../scene/entityIndex.js';

export interface PickPassResult {
  entityIndex: number;
  mesh: THREE.Mesh;
  faceIndex: number | null;
  point: THREE.Vector3 | null;
}

/**
 * GPU entity picking: render entity indices into an offscreen color target,
 * then read back the single pixel under the cursor. Face index + world point
 * are resolved with a raycast against the picked mesh only (never the whole
 * scene), which keeps the hot path to one extra draw + one read.
 */
export class PickPass {
  private target: THREE.WebGLRenderTarget;
  private targetWidth = 0;
  private targetHeight = 0;
  private readonly idMaterial: THREE.ShaderMaterial;
  private readonly raycaster = new THREE.Raycaster();
  private readonly pixel = new Uint8Array(4);
  private readonly ndc = new THREE.Vector2();

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.PerspectiveCamera,
    private readonly index: EntityIndex,
  ) {
    this.target = this.createTarget(1, 1);
    this.idMaterial = new THREE.ShaderMaterial({
      vertexShader: `
        attribute float a_entityIndex;
        varying float vEntityIndex;
        void main() {
          vEntityIndex = a_entityIndex;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        varying float vEntityIndex;
        void main() {
          float id = vEntityIndex + 1.0;
          float r = mod(id, 256.0);
          float g = floor(id / 256.0);
          gl_FragColor = vec4(r / 255.0, g / 255.0, 0.0, 1.0);
        }
      `,
      toneMapped: false,
      depthTest: true,
      depthWrite: true,
      side: THREE.DoubleSide,
    });
  }

  private createTarget(width: number, height: number): THREE.WebGLRenderTarget {
    const target = new THREE.WebGLRenderTarget(width, height, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
    });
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

  pick(screen: ScreenPoint, viewport: { width: number; height: number }): PickPassResult | null {
    if (viewport.width <= 0 || viewport.height <= 0) return null;

    const renderer = this.renderer;
    const drawSize = renderer.getDrawingBufferSize(new THREE.Vector2());
    const width = Math.max(1, Math.floor(drawSize.x));
    const height = Math.max(1, Math.floor(drawSize.y));
    const px = Math.min(width - 1, Math.max(0, Math.floor((screen.x / viewport.width) * width)));
    const py = Math.min(height - 1, Math.max(0, Math.floor((screen.y / viewport.height) * height)));
    this.ensureTarget(width, height);

    const previousTarget = renderer.getRenderTarget();
    const previousOverride = this.scene.overrideMaterial;
    const previousClearColor = renderer.getClearColor(new THREE.Color());
    const previousClearAlpha = renderer.getClearAlpha();
    const previousLayers = this.camera.layers.mask;

    try {
      this.camera.layers.set(0);
      renderer.setRenderTarget(this.target);
      renderer.setClearColor(0x000000, 1);
      renderer.clear(true, true, true);
      this.scene.overrideMaterial = this.idMaterial;
      renderer.render(this.scene, this.camera);
      // WebGL readPixels uses a bottom-left origin.
      renderer.readRenderTargetPixels(this.target, px, height - 1 - py, 1, 1, this.pixel);
    } finally {
      this.scene.overrideMaterial = previousOverride;
      renderer.setRenderTarget(previousTarget);
      renderer.setClearColor(previousClearColor, previousClearAlpha);
      this.camera.layers.mask = previousLayers;
    }

    const id = this.pixel[0] + this.pixel[1] * 256;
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
    this.target.dispose();
    this.idMaterial.dispose();
  }
}
