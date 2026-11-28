"""One bounded wake measurement. Run once on an isolated candidate."""
import sys, time, json, urllib.request, urllib.error
from urllib.parse import urlsplit
url=sys.argv[1].rstrip('/')
assert urlsplit(url).scheme=='https'
path='/route/v1/driving/126.978,37.5665;126.99,37.5665?overview=false&radiuses=100;100'
start=time.monotonic()
while time.monotonic()-start<360:
    try:
        with urllib.request.urlopen(url+path,timeout=15) as r:
            data=json.load(r)
        if data.get('code')=='Ok' and len(data['waypoints'])==2 and data['routes'][0]['distance']>0:
            print('first valid route after',round(time.monotonic()-start,2),'seconds',flush=True)
            break
    except urllib.error.HTTPError as e:
        print(round(time.monotonic()-start,1),e.code,flush=True)
        if e.code not in (502,503,504) or e.headers.get('Retry-After'): raise
    except (TimeoutError,urllib.error.URLError,ValueError) as e:
        print(round(time.monotonic()-start,1),type(e).__name__,flush=True)
    time.sleep(10)
else:
    sys.exit('No valid route within measurement window')
