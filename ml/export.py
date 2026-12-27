import torch,sys,train as s
net=s.Net(); net.load_state_dict(torch.load('weights/student.pt')); net.eval()
d={'image':{2:'h',3:'w'},'maps':{2:'h2',3:'w2'}}
torch.onnx.export(net,torch.rand(1,3,512,512),sys.argv[1],input_names=['image'],output_names=['maps'],opset_version=17,dynamo=False,dynamic_axes=d)
