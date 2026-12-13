"""WiX installer art: the dialog image (493x312; the left 164 px is the picture, the rest sits under
WiX's black text and stays white) and the banner (493x58; the title is drawn on its left, so it stays light)."""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont
here = Path(__file__).parent; png = here / 'png'

def vgrad(w, h, top, bottom):
    im = Image.new('RGB', (w, h)); d = ImageDraw.Draw(im)
    for y in range(h):
        t = y / max(1, h - 1); d.line([(0, y), (w, y)], fill=tuple(round(a + (b - a) * t) for a, b in zip(top, bottom)))
    return im

dlg = Image.new('RGB', (493, 312), (255, 255, 255))
panel = vgrad(164, 312, (16, 37, 82), (4, 10, 29)).convert('RGBA')
glow = Image.new('RGBA', (164, 312), (0, 0, 0, 0)); gd = ImageDraw.Draw(glow)
for r in range(90, 0, -3): gd.ellipse([82 - r, 120 - r, 82 + r, 120 + r], fill=(79, 195, 255, max(0, 5 - r // 30)))
panel.alpha_composite(glow)
panel.alpha_composite(Image.open(png / 'frost-logo-140.png'), (12, 48))
font = ImageFont.truetype('C:/Windows/Fonts/segoeuisl.ttf', 30) if Path('C:/Windows/Fonts/segoeuisl.ttf').exists() else ImageFont.load_default()
ImageDraw.Draw(panel).text((82, 214), 'Frost', font=font, fill=(214, 246, 255), anchor='mm')
dlg.paste(panel.convert('RGB'), (0, 0))
ImageDraw.Draw(dlg).line([(164, 0), (164, 312)], fill=(200, 225, 245))
dlg.save(here / 'installer-dialog.bmp')

ban = vgrad(493, 58, (255, 255, 255), (238, 246, 253)).convert('RGBA')
ban.alpha_composite(Image.open(png / 'frost-logo-small-52.png'), (493 - 58, 3))
ban.convert('RGB').save(here / 'installer-banner.bmp')
print('dialog', dlg.size, 'banner', ban.size)
