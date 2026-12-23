import type { NativeImage } from 'electron';
import type { BuildTarget } from './config';

/**
 * The targets whose icon is the app icon in grayscale, so the Dock tells the build from the
 * installed app. scripts/targetIcon.js grays the bundled .icns of a packaged build by the same list.
 */
export const GRAY_ICON_TARGETS: readonly BuildTarget[] = ['prod-local'];

/** The pieces of Electron's nativeImage a Dock icon is made with. */
export interface ImageTools {
  createFromPath(file: string): NativeImage;
  createFromBitmap(buffer: Buffer, options: { width: number; height: number }): NativeImage;
}

/**
 * A copy of a BGRA bitmap in grayscale: each pixel's Rec. 601 luminance in its three color
 * channels, its alpha as it was. Premultiplied alpha survives, since the mix is linear.
 */
export function grayscaleBitmap(bitmap: Buffer): Buffer {
  const gray = Buffer.from(bitmap);
  for (let i = 0; i + 3 < gray.length; i += 4) {
    const luminance = Math.round(0.114 * gray[i] + 0.587 * gray[i + 1] + 0.299 * gray[i + 2]);
    gray[i] = luminance;
    gray[i + 1] = luminance;
    gray[i + 2] = luminance;
  }
  return gray;
}

/**
 * The Dock icon of an unpackaged run. Such a run is Electron.app (or scripts/devApp.js's clone of
 * it) and sets its own icon: the app icon, in grayscale for GRAY_ICON_TARGETS like the packaged
 * build's, so `npm run start:prod` looks like `npm run package:prod` in the Dock.
 */
export function dockIcon(target: BuildTarget, iconPng: string, images: ImageTools): NativeImage {
  const icon = images.createFromPath(iconPng);
  if (!GRAY_ICON_TARGETS.includes(target)) return icon;
  const { width, height } = icon.getSize();
  return images.createFromBitmap(grayscaleBitmap(icon.toBitmap()), { width, height });
}
