"""Generate multi-size Verbatim desktop icon (desktop/verbatim.ico) from web/public/verbatim-logo.png."""
from pathlib import Path
from PIL import Image, ImageDraw

OUT_ICO = Path(__file__).resolve().parent / "verbatim.ico"
SOURCE_PNG = Path(__file__).resolve().parent.parent / "web" / "public" / "verbatim-logo.png"


def generate_icon() -> Path:
    if SOURCE_PNG.exists():
        mark = Image.open(SOURCE_PNG).convert("RGBA")
        sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
        frames = []
        for w, h in sizes:
            canvas = Image.new("RGBA", (w, h), (0, 0, 0, 0))
            draw = ImageDraw.Draw(canvas)
            pad = max(1, round(w * 0.04))
            rad = max(2, round(w * 0.22))
            border_w = max(1, round(w * 0.035))
            draw.rounded_rectangle(
                [pad, pad, w - pad - 1, h - pad - 1],
                radius=rad,
                fill=(244, 247, 242, 255),
                outline=(163, 185, 165, 255),
                width=border_w,
            )
            inner = max(8, round(w * 0.72))
            resized = mark.resize((inner, inner), Image.Resampling.LANCZOS)
            offset = ((w - inner) // 2, (h - inner) // 2)
            canvas.alpha_composite(resized, offset)
            frames.append(canvas)
        frames[-1].save(OUT_ICO, format="ICO", append_images=frames[:-1], sizes=sizes)
        print(f"Generated Verbatim desktop icon from {SOURCE_PNG}: {OUT_ICO} ({OUT_ICO.stat().st_size} bytes)")
        return OUT_ICO

    if OUT_ICO.exists():
        return OUT_ICO
    raise FileNotFoundError(f"Logo source not found at {SOURCE_PNG}")


if __name__ == "__main__":
    generate_icon()
