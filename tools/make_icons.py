"""Draws the extension icons: a short feed (three bars) and a small hourglass, because the next batch waits for you.

    python3 tools/make_icons.py icons [store/assets] [--svg docs/site/icon.svg]
    (needs Pillow; the PNGs and the SVG are committed, nobody needs to re-run this)

16, 32 and 48 px have their own pixel-snapped layouts so that their edges stay crisp; 128 px and the 300 px store logo
are scaled from the 128 px layout. The corners are transparent. The SVG is the 128 px drawing as a vector; the project
website uses it as its logo and favicon.
"""
import sys
from PIL import Image, ImageDraw

SIZES = [16, 32, 48, 128]
TILE = (18, 19, 23, 255)       # near black, #121317
BARS = (242, 245, 249, 255)    # #F2F5F9
GLASS = (0, 166, 235, 255)     # #00A6EB, close to the accent of the extension's own interface
K = 16                         # supersampling factor

# Layout on a 128 px grid. bars: (x, y, width). glass: the hourglass box (x, y, width, height).
BASE = dict(radius=28, bar_h=14, bars=[(20, 26, 76), (20, 57, 50), (20, 88, 44)],
            glass=(78, 57, 30, 45), cap=6, inset=4, nh=2.2, cap_r=2)
# Hand-tuned layouts in pixels of the small sizes (every edge sits on the pixel grid).
TUNED = {
    48: dict(radius=11, bar_h=6, bars=[(8, 10, 28), (8, 21, 18), (8, 32, 16)],
             glass=(28, 21, 12, 17), cap=2, inset=1.5, nh=1.0, cap_r=0.5),
    32: dict(radius=7, bar_h=4, bars=[(5, 6, 17), (5, 14, 11), (5, 22, 9)],
             glass=(18, 14, 9, 12), cap=2, inset=1.0, nh=0.8, cap_r=0),
    16: dict(radius=3.5, bar_h=2, bars=[(2, 3, 8), (2, 7, 5), (2, 11, 4)],
             glass=(8, 6, 7, 7), cap=1, inset=1.0, nh=0.5, cap_r=0),
}


def layout(size):
    if size in TUNED:
        return TUNED[size]
    f = size / 128
    b = BASE
    return dict(radius=b["radius"] * f, bar_h=b["bar_h"] * f,
                bars=[(x * f, y * f, w * f) for x, y, w in b["bars"]],
                glass=tuple(v * f for v in b["glass"]), cap=b["cap"] * f, inset=b["inset"] * f,
                nh=b["nh"] * f, cap_r=b["cap_r"] * f)


def draw(size):
    lay = layout(size)
    big = size * K                                   # supersample, then downscale for clean edges
    img = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    def box(x, y, w, h, r, fill):
        d.rounded_rectangle([x * K, y * K, (x + w) * K - 1, (y + h) * K - 1], radius=r * K, fill=fill)

    box(0, 0, size, size, lay["radius"], TILE)
    for x, y, w in lay["bars"]:
        box(x, y, w, lay["bar_h"], lay["bar_h"] / 2, BARS)

    # the hourglass: a cap on top and at the bottom, and a glass that narrows to a neck
    gx, gy, gw, gh = lay["glass"]
    box(gx, gy, gw, lay["cap"], lay["cap_r"], GLASS)
    box(gx, gy + gh - lay["cap"], gw, lay["cap"], lay["cap_r"], GLASS)
    y1, y2 = gy + lay["cap"], gy + gh - lay["cap"]
    ym, cx = (y1 + y2) / 2, gx + gw / 2
    i, nh = lay["inset"], lay["nh"]
    glass = [(gx + i, y1), (gx + gw - i, y1), (cx + nh, ym), (gx + gw - i, y2), (gx + i, y2), (cx - nh, ym)]
    d.polygon([(x * K, y * K) for x, y in glass], fill=GLASS)
    return img.resize((size, size), Image.BOX)


def hex_of(c):
    return "#%02X%02X%02X" % c[:3]


def svg():
    """The 128 px drawing as a vector."""
    b = BASE
    gx, gy, gw, gh = b["glass"]
    y1, y2 = gy + b["cap"], gy + gh - b["cap"]
    ym, cx = (y1 + y2) / 2, gx + gw / 2
    i, nh = b["inset"], b["nh"]
    pts = [(gx + i, y1), (gx + gw - i, y1), (cx + nh, ym), (gx + gw - i, y2), (gx + i, y2), (cx - nh, ym)]
    path = "M" + " L".join(f"{x:g} {y:g}" for x, y in pts) + " Z"
    bars = "".join(f'<rect x="{x:g}" y="{y:g}" width="{w:g}" height="{b["bar_h"]:g}" rx="{b["bar_h"] / 2:g}"/>'
                   for x, y, w in b["bars"])
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">\n'
            f'<rect width="128" height="128" rx="{b["radius"]}" fill="{hex_of(TILE)}"/>\n'
            f'<g fill="{hex_of(BARS)}">{bars}</g>\n'
            f'<g fill="{hex_of(GLASS)}"><rect x="{gx}" y="{gy}" width="{gw}" height="{b["cap"]}" rx="{b["cap_r"]}"/>'
            f'<rect x="{gx}" y="{gy + gh - b["cap"]}" width="{gw}" height="{b["cap"]}" rx="{b["cap_r"]}"/>'
            f'<path d="{path}"/></g>\n</svg>\n')


if __name__ == "__main__":
    args = sys.argv[1:]
    svg_path = None
    if "--svg" in args:
        k = args.index("--svg")
        svg_path = args[k + 1]
        del args[k:k + 2]
    out = args[0]
    for n in SIZES:
        draw(n).save(f"{out}/icon{n}.png", optimize=True)
    print("icons written to", out)
    if len(args) > 1:                                # the 300x300 logo the Edge Add-ons listing asks for
        draw(300).save(f"{args[1]}/logo-300.png", optimize=True)
        print("store logo written to", args[1])
    if svg_path:
        with open(svg_path, "w", encoding="utf-8", newline="\n") as f:
            f.write(svg())
        print("vector logo written to", svg_path)
