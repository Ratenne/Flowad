"""Compare two explicit OSRM origins on the same ordered public coordinates."""
import argparse
import json
import math
import urllib.request

COURSES = {
    "seoul": "126.978,37.5665;126.99,37.5665;126.978,37.5665",
    "busan": "129.0756,35.1796;129.1587,35.1630;129.0756,35.1796",
    "jeju": "126.5312,33.4996;126.5235,33.5097;126.5312,33.4996",
}


def meters(a, b):
    x1, y1, x2, y2 = map(math.radians, [*a, *b])
    return 12742000 * math.asin(math.sqrt(math.sin((y2-y1)/2)**2 +
        math.cos(y1)*math.cos(y2)*math.sin((x2-x1)/2)**2))


def route(base, coords):
    url = base.rstrip('/')+'/route/v1/driving/'+coords+'?overview=false&generate_hints=false&radiuses=100;100;100'
    with urllib.request.urlopen(url, timeout=25) as response:
        data = json.load(response)
    if data.get('code') != 'Ok':
        raise ValueError('provider returned '+str(data.get('code')))
    stops = data['waypoints']
    legs = data['routes'][0]['legs']
    inputs = [list(map(float, s.split(','))) for s in coords.split(';')]
    valid = len(stops)==len(inputs) and len(legs)==len(inputs)-1 and all(
        0 <= stop['distance'] <= 100 and meters(original,stop['location']) <= 101
        for original,stop in zip(inputs,stops)) and all(
        leg['distance']>0 and leg['duration']>0 for leg in legs)
    return valid, [s['location'] for s in stops], data['routes'][0]['distance']


if __name__ == '__main__':
    args = argparse.ArgumentParser()
    args.add_argument('baseline')
    args.add_argument('candidate')
    options = args.parse_args()
    matches = []
    for city, coords in COURSES.items():
        try:
            a, b = (route(base,coords) for base in (options.baseline, options.candidate))
            delta = round(b[2]-a[2],2)
            snap = round(max(meters(x,y) for x,y in zip(a[1],b[1])),2)
            same = a[0] and b[0] and a[1]==b[1] and a[2]==b[2]
            print(city, json.dumps(dict(valid=[a[0],b[0]],totalMeters=[a[2],b[2]],deltaMeters=delta,maxOrderedSnapDeltaMeters=snap,exact=same)))
        except (ValueError, OSError, KeyError, IndexError) as exc:
            same = False
            print(city, type(exc).__name__, str(exc))
        matches.append(same)
    raise SystemExit(0 if all(matches) else 1)
