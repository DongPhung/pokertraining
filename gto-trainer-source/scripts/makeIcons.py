# Generates the PWA icons into pwa-public/ (run once; output is committed with the source).
from PIL import Image, ImageDraw, ImageFont
import math

def icon(size, maskable=False):
    S = size * 4  # supersample
    im = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    bg = (11, 19, 16, 255)
    if maskable:
        d.rectangle([0, 0, S, S], fill=bg)
    else:
        d.rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.22), fill=bg)
    pad = S * (0.2 if maskable else 0.1)
    # felt disc with rail
    d.ellipse([pad, pad, S - pad, S - pad], fill=(43, 29, 18, 255))
    r = S * 0.035
    d.ellipse([pad + r, pad + r, S - pad - r, S - pad - r], fill=(20, 90, 60, 255))
    # chip-edge ticks
    cx = cy = S / 2
    R = (S - 2 * pad) / 2
    for i in range(16):
        a = i / 16 * 2 * math.pi
        x1, y1 = cx + math.cos(a) * (R - r * 0.2), cy + math.sin(a) * (R - r * 0.2)
        x2, y2 = cx + math.cos(a) * (R - r * 1.0), cy + math.sin(a) * (R - r * 1.0)
        d.line([x1, y1, x2, y2], fill=(230, 180, 80, 255), width=int(S * 0.012))
    # card
    cw, ch = R * 0.95, R * 1.3
    card = Image.new('RGBA', (int(cw), int(ch)), (0, 0, 0, 0))
    cd = ImageDraw.Draw(card)
    cd.rounded_rectangle([0, 0, cw - 1, ch - 1], radius=int(cw * 0.12), fill=(247, 245, 239, 255))
    f = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', int(ch * 0.5))
    cd.text((cw / 2, ch * 0.52), '♠', font=f, fill=(28, 28, 28, 255), anchor='mm')
    card = card.rotate(-10, resample=Image.BICUBIC, expand=True)
    im.alpha_composite(card, (int(cx - card.width / 2), int(cy - card.height / 2)))
    return im.resize((size, size), Image.LANCZOS)

for s in (192, 512):
    icon(s).save(f'pwa-public/icon-{s}.png')
icon(512, maskable=True).save('pwa-public/icon-maskable-512.png')
icon(180).save('pwa-public/apple-touch-icon.png')
print('ok')
