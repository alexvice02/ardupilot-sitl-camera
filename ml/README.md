# The model that finds vehicles in the photos

You do not need this folder to run the viewer: the trained model is in `models/vehicles.onnx` (3 MB).

Ready-made YOLO11-OBB / YOLO26 see almost nothing in Mapbox photos, which are too blurry. So:

1. `photos.mjs` collects sharp open photos of Canberra (ACT, CC BY, zoom 20) for the areas in `areas.txt`;
2. `label.py` labels the vehicles in them with three ready-made YOLO-OBB models (confident at ≥ 0.35; 0.08–0.35 is ignored in training);
3. `train.py` degrades the photos to 0.28–0.55 m/pixel (blur, sharpening, colours, JPEG) and trains a small network on them
   (740 thousand parameters): a map of centres, axis, length, width;
4. `export.py` saves it as ONNX.

Mapbox photos are not used for training, only for checking.

```sh
python3 -m venv venv && venv/bin/pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
venv/bin/pip install ultralytics onnx                       # yolo11n/yolo11s/yolo26s-obb.pt weights go in weights/
node photos.mjs 20 12 $(tr '\n' ' ' < areas.txt)            # needs ImageMagick
venv/bin/python label.py $(cut -d, -f1 areas.txt)
venv/bin/python train.py 20                                 # minutes; a CPU is enough
venv/bin/python export.py ../models/vehicles.onnx
```

`train.py` also checks itself against `tiles/vin_square_z18.png`: 4×4 z18 tiles from 151764/89764 (a car park and an avenue in Vinnytsia,
64 vehicles labelled by hand). The picture is not in this repository, and the scoring step fails without it: make your own from those tiles
or remove that check. The first weights: avenue 12 of 12, car park 48 of 52 plus 9 false ones. After replacing the model,
increase `VERSION` in `src/vehicles.js` so that the cache is recomputed.

## Ground materials

`textures.py` makes `web/textures/*.jpg` from CC0 scans: Poly Haven (`asphalt_04`, `dirt_floor`, `stadium_limestone_gravel_floor`,
`pavement_03`, `aerial_asphalt_01`, `aerial_grass_rock`, `aerial_ground_rock`; files `*_diff_1k.jpg` as `<name>.jpg` and `*_nor_gl_1k.jpg` as `<name>_n.jpg`)
and ambientCG (`Grass004_1K-JPG`). Only the ratio to the mean colour is kept, lit from the side of the scene's sun (`SUN_DIR` in `web/scene.js`):

    python -I ml/textures.py <Poly Haven folder> <ambientCG folder> web/textures 0.45,0.65,0.6
