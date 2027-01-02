"""Generate multi-size Verbatim desktop icon (desktop/verbatim.ico)."""
from pathlib import Path
from PIL import Image, ImageDraw

OUT_ICO = Path(__file__).resolve().parent / "verbatim.ico"


def generate_icon() -> Path:
    size = 256
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # Arctic Sage rounded square base (#F4F7F2) with forest border (#2E6248)
    draw.rounded_rectangle([12, 12, 244, 244], radius=52, fill=(244, 247, 242, 255), outline=(46, 98, 72, 255), width=14)

    # Four corner bracket accents
    c = (46, 98, 72, 255)
    w = 14
    # Top-left, Top-right, Bottom-left, Bottom-right
    draw.line([(54, 82), (54, 54), (88, 54)], fill=c, width=w)
    draw.line([(202, 82), (202, 54), (168, 54)], fill=c, width=w)
    draw.line([(54, 174), (54, 202), (88, 202)], fill=c, width=w)
    draw.line([(202, 174), (202, 202), (168, 202)], fill=c, width=w)

    # Verification checkmark (#526F70)
    draw.line([(78, 134), (114, 170), (182, 92)], fill=(82, 111, 112, 255), width=22, joint="curve")

    sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
    img.save(OUT_ICO, format="ICO", sizes=sizes)
    print(f"Generated Verbatim desktop icon: {OUT_ICO} ({OUT_ICO.stat().st_size} bytes)")
    return OUT_ICO


if __name__ == "__main__":
    generate_icon()
