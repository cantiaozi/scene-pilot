export interface TileInput {
  canvas: HTMLCanvasElement;
  label: string;
}

export function composeTiles(
  tiles: TileInput[],
  columns: number,
  width: number,
  height: number,
  background = '#f3f5f5',
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  ctx.fillStyle = background;
  ctx.fillRect(0, 0, width, height);

  const rows = Math.max(1, Math.ceil(tiles.length / columns));
  const gap = Math.max(2, Math.round(Math.min(width, height) * 0.006));
  const outer = gap * 2;
  const tileWidth = Math.floor((width - outer * 2 - gap * (columns - 1)) / columns);
  const tileHeight = Math.floor((height - outer * 2 - gap * (rows - 1)) / rows);

  tiles.forEach((tile, i) => {
    const col = i % columns;
    const row = Math.floor(i / columns);
    const x = outer + col * (tileWidth + gap);
    const y = outer + row * (tileHeight + gap);

    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, tileWidth, tileHeight);
    ctx.clip();
    ctx.drawImage(tile.canvas, x, y, tileWidth, tileHeight);
    ctx.restore();

    ctx.strokeStyle = 'rgba(35, 37, 48, 0.16)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, tileWidth - 1, tileHeight - 1);

    const label = tile.label;
    ctx.font = `600 ${Math.max(12, Math.round(height * 0.018))}px "Segoe UI", "Microsoft YaHei", sans-serif`;
    const padding = Math.round(height * 0.014);
    const textWidth = ctx.measureText(label).width;
    const chipHeight = Math.round(height * 0.038);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.88)';
    ctx.fillRect(x + padding, y + padding, textWidth + padding * 2, chipHeight);
    ctx.strokeStyle = 'rgba(35, 37, 48, 0.18)';
    ctx.strokeRect(x + padding + 0.5, y + padding + 0.5, textWidth + padding * 2 - 1, chipHeight - 1);
    ctx.fillStyle = '#232530';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, x + padding * 2, y + padding + chipHeight / 2);
  });

  return canvas;
}

export function canvasToPngBase64(canvas: HTMLCanvasElement): string {
  const dataUrl = canvas.toDataURL('image/png');
  const comma = dataUrl.indexOf(',');
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}
