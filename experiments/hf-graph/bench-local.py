"""Time a fresh local container, including docker run, through its first real route."""
import json
import subprocess
import time
import urllib.error
import urllib.request
import uuid

name = 'flowad-graph-bench-'+uuid.uuid4().hex[:8]
started = time.monotonic()
try:
    subprocess.run(['docker','run','-d','--name',name,'-p','127.0.0.1::7860','flowad-graph:candidate'],check=True,stdout=subprocess.DEVNULL)
    origin = subprocess.check_output(['docker','port',name,'7860/tcp'],text=True).strip()
    for attempt in range(300):
        try:
            path = '/route/v1/driving/126.978,37.5665;126.99,37.5665?overview=false&radiuses=100;100'
            with urllib.request.urlopen('http://'+origin+path,timeout=2) as response:
                data=json.load(response)
            if data['code']=='Ok' and len(data['waypoints'])==2 and data['routes'][0]['distance']>0:
                print(json.dumps({'containerToRouteSeconds':round(time.monotonic()-started,3),'pollIntervalSeconds':0.1,'distanceMeters':data['routes'][0]['distance']}))
                break
        except (OSError,ValueError):
            pass
        if time.monotonic()-started>30:
            raise RuntimeError('no valid local route within 30 seconds')
        time.sleep(.1)
    else:
        raise RuntimeError('no valid local route')
finally:
    subprocess.run(['docker','rm','-f',name],stdout=subprocess.DEVNULL,check=False)
