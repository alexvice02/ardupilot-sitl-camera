# Модель, що шукає машини на знімках

Для роботи програми ця папка не потрібна: готова модель лежить у `models/vehicles.onnx` (3 МБ).

Готові YOLO11-OBB / YOLO26 на знімках Mapbox не бачать майже нічого: ті розмиті. Тому:

1. `photos.mjs` збирає чіткі відкриті знімки Канберри (ACT, CC BY, zoom 20) для районів з `areas.txt`;
2. `label.py` розмічає на них машини трьома готовими YOLO-OBB (впевнено ≥ 0,35; 0,08–0,35 при навчанні ігнорується);
3. `train.py` псує знімки до 0,28–0,55 м/піксель (розмиття, різкість, кольори, JPEG) і вчить на них маленьку мережу
   (740 тис. параметрів): карта центрів, вісь, довжина, ширина;
4. `export.py` зберігає її в ONNX.

Знімки Mapbox у навчанні не використовуються, лише для перевірки.

```sh
python3 -m venv venv && venv/bin/pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
venv/bin/pip install ultralytics onnx                       # ваги yolo11n/yolo11s/yolo26s-obb.pt — у weights/
node photos.mjs 20 12 $(tr '\n' ' ' < areas.txt)            # потрібен ImageMagick
venv/bin/python label.py $(cut -d, -f1 areas.txt)
venv/bin/python train.py 20                                 # хвилин; вистачає процесора
venv/bin/python export.py ../models/vehicles.onnx
```

`train.py` звіряється також з `tiles/vin_square_z18.png`: 4×4 плитки z18 від 151764/89764 (парковка й проспект у Вінниці,
64 машини, позначені вручну). Перші ваги: проспект 12 з 12, парковка 48 з 52 і 9 зайвих. Після заміни моделі
збільш `VERSION` у `src/vehicles.js`, щоб кеш перерахувався.
