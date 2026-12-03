/**
 * Text in the 3D office (pod names, the whiteboard, the red "?", the zzz) is drawn with a 2D canvas `fillText`
 * into a texture: it is pixels, never markup, so project names and ticket ids cannot become HTML.
 */
import { CanvasTexture, LinearFilter, Sprite, SpriteMaterial, SRGBColorSpace } from 'three';

const LABEL_FONT_PX = 40;
const LABEL_PADDING_PX = 12;
const LABEL_FONT = `600 ${LABEL_FONT_PX}px system-ui, sans-serif`;
/** World units per canvas pixel for labels. */
const LABEL_WORLD_PER_PX = 0.012;
const MAX_LABEL_CHARS = 32;
/** Drawn after the room. */
const LABEL_RENDER_ORDER = 10;
const PLATE_FILL = 'rgba(15, 20, 32, 0.78)';
const GLYPH_CANVAS_PX = 64;
const GLYPH_FONT = 'bold 52px system-ui, sans-serif';
/** Glyphs sit a touch below the canvas middle: most fonts' visual centre is above the em box's. */
const GLYPH_BASELINE_NUDGE_PX = 2;

export function newCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export function context2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('office: no 2D canvas context');
  return context;
}

export function canvasTexture(canvas: HTMLCanvasElement): CanvasTexture {
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.minFilter = LinearFilter;
  return texture;
}

function cssColor(color: number): string {
  return `#${color.toString(16).padStart(6, '0')}`;
}

function clip(text: string): string {
  return text.length > MAX_LABEL_CHARS ? `${text.slice(0, MAX_LABEL_CHARS - 1)}…` : text;
}

/** A camera-facing text label, `color` text on a dark rounded plate. It hangs below the sprite's origin. */
export function textSprite(text: string, color: number): Sprite {
  const shown = clip(text);
  const measure = context2d(newCanvas(1, 1));
  measure.font = LABEL_FONT;
  const width = Math.ceil(measure.measureText(shown).width) + LABEL_PADDING_PX * 2;
  const height = LABEL_FONT_PX + LABEL_PADDING_PX * 2;
  const canvas = newCanvas(width, height);
  const context = context2d(canvas);
  context.fillStyle = PLATE_FILL;
  context.beginPath();
  context.roundRect(0, 0, width, height, LABEL_PADDING_PX);
  context.fill();
  context.font = LABEL_FONT;
  context.fillStyle = cssColor(color);
  context.textBaseline = 'middle';
  context.fillText(shown, LABEL_PADDING_PX, height / 2);
  // Labels hang below the floor's front corner, so they are drawn over the room rather than depth-tested.
  const sprite = new Sprite(new SpriteMaterial({ map: canvasTexture(canvas), depthWrite: false, depthTest: false }));
  sprite.scale.set(width * LABEL_WORLD_PER_PX, height * LABEL_WORLD_PER_PX, 1);
  sprite.center.set(0.5, 1);
  sprite.renderOrder = LABEL_RENDER_ORDER;
  return sprite;
}

/** A single glyph (the red "?", a "z") with no plate. */
export function glyphSprite(glyph: string, color: number, size: number): Sprite {
  const canvas = newCanvas(GLYPH_CANVAS_PX, GLYPH_CANVAS_PX);
  const context = context2d(canvas);
  context.font = GLYPH_FONT;
  context.fillStyle = cssColor(color);
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillText(glyph, GLYPH_CANVAS_PX / 2, GLYPH_CANVAS_PX / 2 + GLYPH_BASELINE_NUDGE_PX);
  const sprite = new Sprite(new SpriteMaterial({ map: canvasTexture(canvas), depthWrite: false, transparent: true }));
  sprite.scale.set(size, size, 1);
  return sprite;
}

export function disposeSprite(sprite: Sprite): void {
  sprite.material.map?.dispose();
  sprite.material.dispose();
}
