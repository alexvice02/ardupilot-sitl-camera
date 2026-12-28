# Vehicle model: network, training pictures, training, scores. Usage: train.py MINUTES (see README.md)
import cv2,json,sys,time,glob,os,numpy as np,torch,torch.nn as nn,torch.nn.functional as F
cv2.setNumThreads(0); SRC=.1218; GSD=.25; N=192; VAL=['dickson','woden_b','fysh_b']
class B(nn.Module):
  def __init__(s,a,b,st=1):
    super().__init__(); s.c=nn.Sequential(nn.Conv2d(a,b,3,st,1,bias=False),nn.BatchNorm2d(b),nn.ReLU(True),nn.Conv2d(b,b,3,1,1,bias=False),nn.BatchNorm2d(b)); s.s=nn.Identity() if a==b and st==1 else nn.Sequential(nn.Conv2d(a,b,1,st,bias=False),nn.BatchNorm2d(b))
  def forward(s,x): return F.relu(s.c(x)+s.s(x))
class Net(nn.Module): # out, stride 2: heat, cos2a, sin2a, log(L/4.5), log(W/1.9)
  def __init__(s,w=24):
    super().__init__(); s.a=B(3,w,2); s.b=B(w,2*w,2); s.c=B(2*w,3*w,2); s.d=nn.Sequential(B(3*w,4*w,2),B(4*w,4*w))
    s.uc=B(7*w,3*w); s.ub=B(5*w,2*w); s.ua=B(3*w,2*w); s.h=nn.Conv2d(2*w,5,1); s.h.bias.data[0]=-4
  def forward(s,x):
    u=lambda t:F.interpolate(t,scale_factor=2,mode='nearest')
    a=s.a(x);b=s.b(a);c=s.c(b);d=s.d(c); c=s.uc(torch.cat([u(d),c],1)); b=s.ub(torch.cat([u(c),b],1)); return s.h(s.ua(torch.cat([u(b),a],1)))
def degrade(im,r,g=None): # im at .125 m/px -> looks like a coarser, processed satellite photo, back at GSD
  g=g or r.uniform(.28,.55); f=im.astype(np.float32); f=cv2.GaussianBlur(f,(0,0),g/.125*r.uniform(.4,.75)); n=int(round(im.shape[0]*.125/g)); f=cv2.resize(f,(n,n),interpolation=cv2.INTER_AREA)
  f+=r.uniform(0,1.5)*(f-cv2.GaussianBlur(f,(0,0),r.uniform(.8,1.6))); f=np.clip(f,0,255)/255; m=f.mean(2,keepdims=True); f=np.clip(m+(f-m)*r.uniform(.7,1.7),0,1)**r.uniform(.8,1.9)
  f=np.clip(f*r.uniform(.8,1.25)*r.uniform(.92,1.08,3),0,1)*255+r.normal(0,r.uniform(0,3),f.shape); f=np.clip(f,0,255).astype(np.uint8)
  if r.random()<.8: f=cv2.imdecode(cv2.imencode('.jpg',f,[1,int(r.integers(45,95))])[1],1)
  o=int(round(im.shape[0]*.125/GSD)); return cv2.resize(f,(o,o),interpolation=cv2.INTER_CUBIC)
class Data(torch.utils.data.IterableDataset):
  def __init__(s,areas): s.areas=areas
  def __iter__(s):
    w=torch.utils.data.get_worker_info(); r=np.random.default_rng(int(time.time()*1000)%2**31+w.id*9973)
    D=[(cv2.imread(f'act/{a}_z20.png'),np.array(json.load(open(f'act/{a}.json'))).reshape(-1,6)) for a in s.areas]
    while True:
      im,L=D[r.integers(len(D))]; H,W=im.shape[:2]; S=L[L[:,5]>=.35]
      if len(S) and r.random()<.7: c=S[r.integers(len(S)),:2]+r.uniform(-120,120,2)
      else: c=r.uniform(250,[W-250,H-250])
      a=r.uniform(0,2*np.pi); k=SRC/.125*r.uniform(.9,1.1); fl=r.choice([-1,1]); M=k*np.array([[np.cos(a)*fl,-np.sin(a)],[np.sin(a)*fl,np.cos(a)]]); t=N-M@c
      x=degrade(cv2.warpAffine(im,np.c_[M,t],(2*N,2*N),flags=cv2.INTER_AREA,borderMode=cv2.BORDER_REFLECT),r)
      n=N//2; y=np.zeros((5,n,n),np.float32); reg=np.zeros((n,n),np.float32); wt=np.ones((n,n),np.float32); yy,xx=np.mgrid[:n,:n]
      for b in L:
        p=(M@b[:2]+t)/4-.5  # .125 m -> stride-2 cell (.5 m)
        if not(-4<p[0]<n+4 and -4<p[1]<n+4): continue
        d2=(xx-p[0])**2+(yy-p[1])**2
        if b[5]<.35: wt[d2<16]=0; continue
        y[0]=np.maximum(y[0],np.exp(-d2/2)); i,j=int(round(p[1])),int(round(p[0]))
        if 0<=i<n and 0<=j<n:
          v=M@[np.cos(b[4]),np.sin(b[4])]; q=2*np.arctan2(v[1],v[0]); s_=k*.125; q2=(np.cos(q),np.sin(q),np.log(b[2]*s_/4.5),np.log(b[3]*s_/1.9))
          for e in range(max(0,i-1),min(n,i+2)):
            for f in range(max(0,j-1),min(n,j+2)): y[1:,e,f]=q2; reg[e,f]=1
          y[0,i,j]=1
      yield torch.from_numpy(x[:,:,::-1].copy()).permute(2,0,1).float()/255,torch.from_numpy(y),torch.from_numpy(reg),torch.from_numpy(wt)
def loss(o,y,reg,wt):
  p=torch.sigmoid(o[:,0].float()).clamp(1e-5,1-1e-5); h=y[:,0]; pos=(h>.999).float(); n=pos.sum().clamp(min=1)
  l=-(pos*(1-p)**2*p.log()+(1-pos)*(1-h)**4*p**2*(1-p).log())*wt; return l.sum()/n+.5*(F.l1_loss(o[:,1:],y[:,1:],reduction='none').sum(1)*reg).sum()/reg.sum().clamp(min=1)
def detect(net,im,thr=.1): # BGR at GSD -> [x,y (m), angle, L, W, score]
  h,w=im.shape[:2]; H,W=(h+15)//16*16,(w+15)//16*16; x=torch.from_numpy(cv2.copyMakeBorder(im,0,H-h,0,W-w,cv2.BORDER_REFLECT)[:,:,::-1].copy()).permute(2,0,1)[None].float()/255
  with torch.no_grad(): o=net(x)[0]
  p=torch.sigmoid(o[0]); m=(p==F.max_pool2d(p[None],3,1,1)[0])&(p>thr); i,j=torch.nonzero(m,as_tuple=True); R=[]
  for a,b in sorted(zip(i.tolist(),j.tolist()),key=lambda q:-p[q[0],q[1]]):
    c,s,L,Wd=o[1:,a,b].tolist(); q=[(b+.5)*.5,(a+.5)*.5,.5*np.arctan2(s,c),4.5*np.exp(L),1.9*np.exp(Wd),float(p[a,b])]
    if q[0]<w*GSD and q[1]<h*GSD and all(np.hypot(q[0]-r[0],q[1]-r[1])>1.6 for r in R): R.append(q)
  return R
def score(D,T,I,thr,tol=2.):
  D=[d for d in D if d[5]>=thr]; used=set(); tp=fp=0
  for d in D:
    e=[(np.hypot(d[0]-t[0],d[1]-t[1]),i) for i,t in enumerate(T) if i not in used]; b=min(e,default=(9,0))
    if b[0]<tol: used.add(b[1]); tp+=1
    elif not any(np.hypot(d[0]-t[0],d[1]-t[1])<tol+.5 for t in I): fp+=1
  return tp,fp,len(T)-tp
def dsp(l,col): return [((x*2072/1932-(6 if col==0 else 1042))/2*.1949,(y*2072/1932-6)/2*.1949) for x,y in l]
ROAD=dsp([(1052,357),(1220,358),(1368,361),(1492,362),(1608,362),(1750,364),(1675,356),(1820,354),(1090,388),(1250,428),(1460,424),(1728,456)],1)
PARK=dsp([(239,161),(342,161),(362,161),(388,161),(405,161),(428,161),(462,161),(504,163),(530,165),(557,165),(578,165),(602,165),(628,170),(703,168),(732,168),(783,195),(783,225),(783,258),(780,295),(780,328),(783,383),(782,430),(780,465),(772,500),(775,555),(196,208),(190,262),(190,402),(192,435),(192,475),(192,510),(120,380),(113,420),(320,322),(322,378),(322,432),(320,465),(325,500),(340,545),(645,305),(650,335),(655,370),(648,455),(645,487),(643,515),(632,562),(197,606),(197,632),(195,720),(200,770),(605,660),(775,655)],0)
def vinn(x,y): z=cv2.imread('tiles/vin_square_z18.png')[y:y+256,x:x+256]; n=int(round(256*.3898/GSD)); return cv2.resize(z,(n,n),interpolation=cv2.INTER_CUBIC)
def evaluate(net):
  net.eval(); S={'vin_road':[(detect(net,vinn(400,200)),ROAD,[])],'vin_park':[(detect(net,vinn(660,350)),PARK,[])],'act':[]}; r=np.random.default_rng(1)
  for a in VAL:
    im=cv2.imread(f'act/{a}_z20.png'); L=json.load(open(f'act/{a}.json')); n=int(im.shape[0]*SRC/.125)//32*32; x=degrade(cv2.resize(im,(n,n),interpolation=cv2.INTER_AREA),r,.39); k=im.shape[0]*SRC/n/.125
    S['act'].append((detect(net,x),[(b[0]*SRC/k,b[1]*SRC/k) for b in L if b[5]>=.35],[(b[0]*SRC/k,b[1]*SRC/k) for b in L if b[5]<.35]))
  out=[]
  for k,v in S.items():
    for t in (.2,.3,.4): tp,fp,fn=np.sum([score(*q,t) for q in v],0); out.append(f"{k}@{t} P{tp/max(1,tp+fp):.2f} R{tp/max(1,tp+fn):.2f}")
  return ' | '.join(out)
if __name__=='__main__':
  mins=float(sys.argv[1]); torch.set_num_threads(6); areas=[l.split(',')[0] for l in open('areas.txt')]; tr=[a for a in areas if a not in VAL]
  net=Net(); print('params',sum(p.numel() for p in net.parameters()),flush=True)
  dl=iter(torch.utils.data.DataLoader(Data(tr),batch_size=16,num_workers=5,prefetch_factor=4)); T=time.time(); opt=torch.optim.AdamW(net.parameters(),2e-3,weight_decay=1e-3); it=0; run=0; nxt=1.5
  while (e:=(time.time()-T)/60)<mins:
    for g in opt.param_groups: g['lr']=2e-3*min(1,(it+1)/100)*(.5+.5*np.cos(np.pi*min(1,e/mins)))+2e-5
    b=next(dl); net.train(); l=loss(net(b[0]),*b[1:]); opt.zero_grad(); l.backward(); nn.utils.clip_grad_norm_(net.parameters(),5); opt.step(); it+=1; run=.98*run+.02*l.item() if it>1 else l.item()
    if e>nxt: nxt+=2; print(f'{e:.1f} min it {it} loss {run:.2f}',evaluate(net),flush=True); torch.save(net.state_dict(),'weights/student.pt')
  torch.save(net.state_dict(),'weights/student.pt'); print('final',it,evaluate(net))
