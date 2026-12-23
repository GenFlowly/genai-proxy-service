import type { NativeImage } from 'electron';
import { dockIcon, GRAY_ICON_TARGETS, grayscaleBitmap, ImageTools } from './dockIcon';

/** Two BGRA pixels: pure red at full alpha, pure blue at half alpha (premultiplied). */
const pixels = Buffer.from([0, 0, 255, 255, 128, 0, 0, 128]);

function fakeImages(): ImageTools & { fromBitmap: Buffer[] } {
  const fromBitmap: Buffer[] = [];
  const image = (bitmap: Buffer) =>
    ({ getSize: () => ({ width: 2, height: 1 }), toBitmap: () => bitmap }) as unknown as NativeImage;
  return {
    fromBitmap,
    createFromPath: () => image(pixels),
    createFromBitmap: (buffer, { width, height }) => {
      fromBitmap.push(buffer);
      expect({ width, height }).toEqual({ width: 2, height: 1 });
      return image(buffer);
    },
  };
}

describe('grayscaleBitmap', () => {
  it('writes each pixel\'s luminance to its color channels and keeps its alpha', () => {
    const gray = grayscaleBitmap(pixels);
    expect([...gray]).toEqual([76, 76, 76, 255, 15, 15, 15, 128]);
  });

  it('leaves the original alone', () => {
    const copy = Buffer.from(pixels);
    grayscaleBitmap(copy);
    expect(copy).toEqual(pixels);
  });
});

describe('dockIcon', () => {
  it('is the app icon as it is for the targets that keep it', () => {
    for (const target of ['local', 'development', 'production'] as const) {
      const images = fakeImages();
      expect(GRAY_ICON_TARGETS).not.toContain(target);
      expect(dockIcon(target, 'icon.png', images).toBitmap()).toBe(pixels);
      expect(images.fromBitmap).toHaveLength(0);
    }
  });

  it('is the app icon in grayscale for prod-local', () => {
    const images = fakeImages();
    expect(GRAY_ICON_TARGETS).toContain('prod-local');
    const icon = dockIcon('prod-local', 'icon.png', images);
    expect(images.fromBitmap).toHaveLength(1);
    expect([...icon.toBitmap()]).toEqual([76, 76, 76, 255, 15, 15, 15, 128]);
  });
});
