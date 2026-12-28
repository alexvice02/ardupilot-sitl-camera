"""Makes web/textures/*.jpg from CC0 scans (polyhaven.com, ambientcg.com). See ml/README.md.

Keeps only what the photo of the ground lacks: each pixel is the ratio to the local mean colour (102 = no
change), with the relief lit from where the viewer's sun is. usage: textures.py <raw dir> <ambientcg dir> <out>
"""
import sys
import numpy as np
from PIL import Image

RAW, ACG, OUT = sys.argv[1:4]
SUN = np.array([float(v) for v in sys.argv[4].split(',')]); SUN /= np.linalg.norm(SUN)
P = lambda n: (f'{RAW}/{n}.jpg', f'{RAW}/{n}_n.jpg')
G = f'{ACG}/Grass004/Grass004_1K-JPG'
#        name          files                                   flatten (share of the tile), contrast, colour, relief
LAYERS = [('asphalt', P('asphalt_04'), 0.08, 0.8, 0.4, 0.8),
          ('grass', (G + '_Color.jpg', G + '_NormalGL.jpg'), 0.10, 0.85, 0.5, 0.5),
          ('earth', P('dirt_floor'), 0.10, 1.3, 0.7, 1.0),
          ('gravel', P('stadium_limestone_gravel_floor'), 0.10, 1.4, 0.7, 1.0),
          ('paving', P('pavement_03'), 0.30, 0.9, 0.5, 0.8),
          ('far-asphalt', P('aerial_asphalt_01'), 0.15, 0.95, 0.3, 0.7),
          ('far-grass', P('aerial_grass_rock'), 0.10, 0.42, 0.4, 0.5),
          ('far-earth', (f'{RAW}/aerial_ground_rock.jpg', None), 0.10, 0.8, 0.5, 0.0)]


def blur(a, share):  # wraps around, as the texture does
    n = a.shape[0]
    f = np.fft.fftfreq(n)
    g = np.exp(-2 * (np.pi * share * n) ** 2 * (f[:, None] ** 2 + f[None, :] ** 2))
    return np.real(np.fft.ifft2(np.fft.fft2(a, axes=(0, 1)) * g[..., None], axes=(0, 1)))


for name, (colour, normal), flat, contrast, chroma, relief in LAYERS:
    a = (np.asarray(Image.open(colour).convert('RGB').resize((1024, 1024)), float) / 255) ** 2.2 + 0.004
    if normal and relief:
        n = np.asarray(Image.open(normal).convert('RGB').resize((1024, 1024)), float) / 127.5 - 1
        light = np.clip(n[..., 0] * SUN[0] - n[..., 1] * SUN[2] + n[..., 2] * SUN[1], 0.1, None)
        a *= (1 - relief + relief * light / light.mean())[..., None]
    r = a / np.maximum(blur(a, flat), 1e-3)
    grey = r.mean(-1, keepdims=True)
    r = np.clip(1 + contrast * (grey + chroma * (r - grey) - 1), 0.12, 2.4)
    r /= r.mean((0, 1))
    Image.fromarray(np.clip(r * 102, 0, 255).round().astype(np.uint8)).save(f'{OUT}/{name}.jpg', quality=86, subsampling=0)
    print(name, 'contrast', r.std().round(3))
