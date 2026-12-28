# Teacher labels on z20: union of three detectors. >=0.35 = car, 0.08..0.35 = "unsure", ignored in training.
import cv2,torch,sys,json,numpy as np
from ultralytics import YOLO
torch.set_num_threads(4); M=[YOLO(f'weights/{n}.pt') for n in ('yolo11s-obb','yolo26s-obb','yolo11n-obb')]
for a in sys.argv[1:]:
  im=cv2.imread(f'act/{a}_z20.png'); H,W=im.shape[:2]; B=[]
  for y in range(0,H-1023,512 if H<2500 else 683):
    for x in range(0,W-1023,512 if W<2500 else 683):
      c=im[y:y+1024,x:x+1024]
      for k,m in enumerate(M):
        g=c[:,::-1].copy() if k==1 else c
        o=m.predict(g,imgsz=1024,conf=.08,verbose=False)[0].obb
        for q,cf,cl in zip(o.xywhr.numpy(),o.conf.numpy(),o.cls.numpy()):
          if 'vehicle' not in m.names[int(cl)]: continue
          cx,cy,w,h,r=map(float,q)
          if k==1: cx,r=1024-cx,-r
          if min(cx,cy,1024-cx,1024-cy)<12: continue
          if h>w: w,h,r=h,w,r+np.pi/2
          B.append([cx+x,cy+y,w,h,r%np.pi,float(cf)])
  B.sort(key=lambda b:-b[5]); K=[]
  for b in B:
    if all(np.hypot(b[0]-k[0],b[1]-k[1])>max(6,.8*min(b[3],k[3])) for k in K): K.append(b)
  json.dump(K,open(f'act/{a}.json','w')); print(a,sum(b[5]>=.35 for b in K),'cars',sum(b[5]<.35 for b in K),'unsure',flush=True)
