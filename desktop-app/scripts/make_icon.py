"""
Makes the Mac app's icon from the iOS app's: the same art in the macOS icon shape (an 824 px
rounded square with continuous corners on a 1024 canvas, with Apple's drop shadow), as
assets/icon.png (the Dock icon of an unpackaged run) and assets/icon.icns.

Run from desktop-app/ when the iOS icon changes:  python3 scripts/make_icon.py
Needs Pillow, and macOS for iconutil.
"""
import pathlib
import subprocess
import tempfile

from PIL import Image, ImageChops, ImageDraw, ImageFilter

ROOT = pathlib.Path(__file__).resolve().parent.parent
IOS_ICON = ROOT.parent / "IOS App" / "AI Wrapper" / "Assets.xcassets" / "AppIcon.appiconset" / "AppIcon-1024.png"
CANVAS, SHAPE = 1024, 824
SUPERSAMPLE = 4
# A superellipse this round matches the continuous corners of macOS icons.
EXPONENT = 5.0
ICONSET = [(16, 1), (16, 2), (32, 1), (32, 2), (128, 1), (128, 2), (256, 1), (256, 2), (512, 1), (512, 2)]


def shape_mask(size: int) -> Image.Image:
    big = size * SUPERSAMPLE
    half = big / 2
    mask = Image.new("L", (big, big), 0)
    draw = ImageDraw.Draw(mask)
    for y in range(big):
        dy = abs((y + 0.5 - half) / half)
        if dy > 1:
            continue
        dx = (1 - dy ** EXPONENT) ** (1 / EXPONENT)
        draw.line([(half - dx * half, y), (half + dx * half - 1, y)], fill=255)
    return mask.resize((size, size), Image.LANCZOS)


def mac_icon() -> Image.Image:
    art = Image.open(IOS_ICON).convert("RGBA").resize((SHAPE, SHAPE), Image.LANCZOS)
    mask = shape_mask(SHAPE)
    art.putalpha(ImageChops.multiply(art.getchannel("A"), mask))
    offset = (CANVAS - SHAPE) // 2
    shadow = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    shadow_alpha = Image.new("L", (CANVAS, CANVAS), 0)
    shadow_alpha.paste(mask.point(lambda v: v * 0.3), (offset, offset + 10))
    shadow.putalpha(shadow_alpha.filter(ImageFilter.GaussianBlur(10)))
    icon = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    icon.alpha_composite(shadow)
    icon.alpha_composite(art, (offset, offset))
    return icon


def main() -> None:
    icon = mac_icon()
    icon.save(ROOT / "assets" / "icon.png")
    with tempfile.TemporaryDirectory() as tmp:
        iconset = pathlib.Path(tmp) / "icon.iconset"
        iconset.mkdir()
        for size, scale in ICONSET:
            name = f"icon_{size}x{size}{'@2x' if scale == 2 else ''}.png"
            icon.resize((size * scale, size * scale), Image.LANCZOS).save(iconset / name)
        subprocess.run(["iconutil", "-c", "icns", str(iconset), "-o", str(ROOT / "assets" / "icon.icns")], check=True)
    print("Wrote assets/icon.png and assets/icon.icns")


if __name__ == "__main__":
    main()
