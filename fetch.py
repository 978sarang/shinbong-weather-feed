"""신봉동 날씨 피드: 기상청 단기예보·초단기실황과 에어코리아 실측 미세먼지를 받아 weather.json 하나로 정리한다.

인증키는 GitHub Secrets의 DATA_GO_KR_KEY에서 읽는다. 코드와 결과 파일에는 키가 들어가지 않는다.
기상청 자료가 하나도 오지 않으면 기존 weather.json을 그대로 두고 실패로 끝낸다(위젯은 Open-Meteo로 돌아간다).
"""
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

KST = timezone(timedelta(hours=9))
NX, NY = 61, 122  # 용인시 수지구 신봉동 (기상청 5km 격자)
# 가까운 순서로 시도할 에어코리아 측정소
STATIONS = ["수지", "신봉동", "풍덕천동", "상현동", "성복동", "죽전동", "동천동"]
OUT = "weather.json"

KMA = "https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/"
AIR = "https://apis.data.go.kr/B552584/ArpltnInforInqireSvc/getCtprvnRltmMesureDnsty"


def key():
    k = os.environ.get("DATA_GO_KR_KEY", "").strip()
    if not k:
        sys.exit("DATA_GO_KR_KEY 비밀값이 없습니다 (Settings > Secrets and variables > Actions).")
    # 포털의 Encoding 키를 넣어도 되도록 한 번 풀어 둔다 (urlencode가 다시 인코딩한다)
    return urllib.parse.unquote(k)


DEADLINE = time.time() + float(os.environ.get("FEED_SECONDS", "140"))  # 한 번 실행의 시간 한도
# 이어받기: 받은 응답을 임시 파일에 모아 두고, 다시 실행하면 받은 것은 건너뛴다 (키는 저장하지 않음)
CACHE = os.environ.get("FEED_CACHE", "")
PARTIAL = []  # 이번에 못 받은 것 (응답이 늦거나 끊겨서)


def net(e):
    """연결 문제(시간 초과 등)면 True: 다시 시도할 가치가 있음. 자료 없음 같은 응답 오류는 False."""
    return isinstance(e, (TimeoutError, urllib.error.URLError, ConnectionError, OSError))


def _cache():
    try:
        with open(CACHE, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def get(url, params, tries=2):
    q = urllib.parse.urlencode(params)
    ck = url + "?" + urllib.parse.urlencode({k: v for k, v in params.items() if k != "serviceKey"})
    if CACHE:
        c = _cache()
        if ck in c:
            print("이어받기:", ck.split("/")[-1][:60])
            return c[ck]
    req = urllib.request.Request(url + "?" + q, headers={"User-Agent": "shinbong-weather-feed"})
    # 공공데이터포털은 해외(GitHub) 서버에서 가끔 응답이 늦다: 다시 시도
    for n in range(tries):
        try:
            left = DEADLINE - time.time()
            if left < 3:
                raise TimeoutError("시간 초과: 이번 실행은 여기까지")
            with urllib.request.urlopen(req, timeout=min(15, left)) as r:
                body = r.read().decode("utf-8")
            break
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            if n == tries - 1:
                raise
            print("다시 시도:", type(e).__name__)
            time.sleep(3)
    try:
        j = json.loads(body)
    except json.JSONDecodeError:
        # 키 오류 등은 XML로 온다: 키를 지운 앞부분만 로그에 남긴다
        raise RuntimeError("JSON이 아닌 응답: " + body[:200])
    code = str(j.get("response", {}).get("header", {}).get("resultCode", "00"))
    if CACHE and code == "00":
        c = _cache()
        c[ck] = j
        with open(CACHE, "w", encoding="utf-8") as f:
            json.dump(c, f, ensure_ascii=False)
    return j


def kma(op, base, rows=1000):
    j = get(KMA + op, {"serviceKey": KEY, "pageNo": 1, "numOfRows": rows, "dataType": "JSON",
                       "base_date": base.strftime("%Y%m%d"), "base_time": base.strftime("%H%M"), "nx": NX, "ny": NY})
    head = j.get("response", {}).get("header", {})
    if head.get("resultCode") != "00":
        raise RuntimeError(f"{op} {base:%Y%m%d %H%M}: {head.get('resultCode')} {head.get('resultMsg')}")
    return j["response"]["body"]["items"]["item"]


def wmo(sky, pty):
    """기상청 하늘상태(SKY)·강수형태(PTY)를 위젯이 쓰는 WMO 날씨 코드로 바꾼다."""
    pty = int(pty or 0)
    if pty:
        return {1: 61, 2: 61, 3: 71, 4: 80, 5: 51, 6: 51, 7: 71}.get(pty, 61)
    return {1: 0, 3: 2, 4: 3}.get(int(sky or 1), 2)


def feels(t, wsd):
    """기상청 겨울철 체감온도: 기온 10도 이하, 풍속 1.3m/s 이상일 때. 그 밖에는 기온 그대로."""
    try:
        v = float(wsd) * 3.6  # m/s -> km/h
    except (TypeError, ValueError):
        return t
    if t > 10 or v < 4.68:
        return t
    p = v ** 0.16
    return round(13.12 + 0.6215 * t - 11.37 * p + 0.3965 * p * t, 1)


def is_day(dt):
    return 7 <= dt.hour < 18


def ms(dt):
    return int(dt.timestamp() * 1000)


def stamp(item):
    return datetime.strptime(item["fcstDate"] + item["fcstTime"], "%Y%m%d%H%M").replace(tzinfo=KST)


def vilage_base(now):
    """가장 최근 단기예보 발표(02,05,...,23시, 10분 뒤 제공)."""
    t = now - timedelta(minutes=15)
    h = max([x for x in (2, 5, 8, 11, 14, 17, 20, 23) if x <= t.hour], default=None)
    if h is None:
        return (t - timedelta(days=1)).replace(hour=23, minute=0, second=0, microsecond=0)
    return t.replace(hour=h, minute=0, second=0, microsecond=0)


def main():
    now = datetime.now(KST)
    old = {}
    if os.path.exists(OUT):
        try:
            with open(OUT, encoding="utf-8") as f:
                old = json.load(f)
        except Exception:
            old = {}

    # 1) 초단기실황: 지금 실측 기온 (정시 자료가 40분 뒤 나옴)
    ncst_base = (now - timedelta(minutes=45)).replace(minute=0, second=0, microsecond=0)
    ncst = {}
    for back in (0, 1):  # 이번 정시가 안 되면 한 시간 전 실황
        try:
            b = ncst_base - timedelta(hours=back)
            ncst = {i["category"]: i["obsrValue"] for i in kma("getUltraSrtNcst", b, 50)}
            ncst_base = b
            break
        except Exception as e:
            print("초단기실황 실패:", e)
            net(e) and PARTIAL.append("실황")

    # 2) 초단기예보: 앞으로 6시간 하늘상태 (30분 발표, 45분 뒤 제공)
    uf_base = (now - timedelta(minutes=50))
    uf_base = uf_base.replace(minute=30, second=0, microsecond=0)
    grid = {}
    try:
        for i in kma("getUltraSrtFcst", uf_base, 200):
            grid.setdefault(stamp(i), {})[i["category"]] = i["fcstValue"]
    except Exception as e:
        print("초단기예보 실패:", e)
        net(e) and PARTIAL.append("초단기예보")

    # 3) 단기예보: 시간별 3일 + 최고/최저. 오늘 최저·최고는 이른 발표(02시 또는 전날 23시)에만 있다
    late = vilage_base(now)
    early = now.replace(hour=2, minute=0, second=0, microsecond=0)
    if now < early + timedelta(minutes=15):
        early = (now - timedelta(days=1)).replace(hour=23, minute=0, second=0, microsecond=0)
    extremes = {}
    vil = {}
    for base in ([early, late] if early != late else [late]):
        try:
            for i in kma("getVilageFcst", base, 2000):
                t = stamp(i)
                c, v = i["category"], i["fcstValue"]
                if c in ("TMX", "TMN"):
                    extremes.setdefault(t.date(), {})[c] = float(v)  # 늦은 발표가 덮어씀
                else:
                    vil.setdefault(t, {})[c] = v
        except Exception as e:
            print("단기예보 실패:", base, e)
            net(e) and PARTIAL.append("단기예보")
    if not vil and not grid:
        raise RuntimeError("기상청 예보를 하나도 받지 못함")

    # 시간별: 단기예보 위에 초단기예보(더 최신)를 덮는다
    hours = {}
    for t, d in vil.items():
        if "TMP" in d:
            hours[t] = {"temp": float(d["TMP"]), "sky": d.get("SKY"), "pty": d.get("PTY"), "wsd": d.get("WSD"), "reh": d.get("REH")}
    for t, d in grid.items():
        h = hours.setdefault(t, {})
        if "T1H" in d:
            h["temp"] = float(d["T1H"])
        for a, b in (("WSD", "wsd"), ("REH", "reh")):
            if d.get(a) not in (None, ""):
                h[b] = d[a]
        if "SKY" in d:
            h["sky"] = d["SKY"]
        if "PTY" in d:
            h["pty"] = d["PTY"]
    start = now.replace(minute=0, second=0, microsecond=0) - timedelta(hours=1)
    def hour_obj(t, h):
        o = {"at": ms(t), "temp": round(h["temp"], 1), "code": wmo(h.get("sky"), h.get("pty")), "day": is_day(t),
             "feels": feels(h["temp"], h.get("wsd"))}
        if h.get("reh") not in (None, ""):
            o["hum"] = round(float(h["reh"]))
        return o
    hour_list = [hour_obj(t, h) for t, h in sorted(hours.items()) if t >= start and "temp" in h][:48]
    # 일부만 받아 시간표가 짧아졌으면, 뒷부분은 지난 파일의 예보로 채운다 (잘리지 않게)
    last = hour_list[-1]["at"] if hour_list else ms(start) - 1
    hour_list += [h for h in old.get("hours", []) if h.get("at", 0) > last][: 48 - len(hour_list)]

    # 일별: 오늘·내일·모레
    days = []
    old_days = {d.get("at"): d for d in old.get("days", [])}
    for k in range(3):
        d = (now + timedelta(days=k)).date()
        temps = [h["temp"] for t, h in hours.items() if t.date() == d and "temp" in h]
        ex = extremes.get(d, {})
        hi = ex.get("TMX", max(temps) if temps else None)
        lo = ex.get("TMN", min(temps) if temps else None)
        daytime = [h for t, h in hours.items() if t.date() == d and 6 <= t.hour <= 21]
        rain = [h for h in daytime if int(h.get("pty") or 0)]
        noon = next((h for t, h in sorted(hours.items()) if t.date() == d and t.hour >= 12), daytime[0] if daytime else {})
        code = wmo(None, rain[0]["pty"]) if rain else wmo(noon.get("sky"), 0)
        midnight = datetime(d.year, d.month, d.day, tzinfo=KST)
        od = old_days.get(ms(midnight))
        if od:  # 기상청 최고·최저를 이번에 못 받았으면 지난 파일 값을 쓴다
            if "TMX" not in ex and od.get("hi") is not None:
                hi = od["hi"] if hi is None else max(hi, od["hi"])
            if "TMN" not in ex and od.get("lo") is not None:
                lo = od["lo"] if lo is None else min(lo, od["lo"])
        if hi is not None and lo is not None:
            days.append({"at": ms(midnight), "hi": hi, "lo": lo, "code": code})

    # 지금: 실황 기온에 가장 가까운 예보의 하늘상태
    cur_t, cur = min(hours.items(), key=lambda kv: abs((kv[0] - now).total_seconds())) if hours else (now, {})
    if "T1H" not in ncst:  # 실황이 없으면 가장 가까운 시각의 예보로
        print("실황 없음: 예보 값으로 대신함")
        ncst = {"T1H": cur["temp"], "WSD": cur.get("wsd"), "REH": cur.get("reh"), "PTY": cur.get("pty")}
        ncst_base = cur_t
    now_obj = {"at": ms(ncst_base), "temp": float(ncst["T1H"]),
               "code": wmo(cur.get("sky"), ncst.get("PTY", cur.get("pty"))), "day": is_day(now)}
    now_obj["feels"] = feels(now_obj["temp"], ncst.get("WSD"))
    if ncst.get("REH") not in (None, ""):
        now_obj["hum"] = round(float(ncst["REH"]))
    if ncst.get("WSD") not in (None, ""):
        now_obj["wind"] = float(ncst["WSD"])

    # 4) 에어코리아 실측 미세먼지
    dust = old.get("dust")
    try:
        j = get(AIR, {"serviceKey": KEY, "returnType": "json", "numOfRows": 300, "pageNo": 1, "sidoName": "경기", "ver": "1.0"})
        items = {i["stationName"]: i for i in j["response"]["body"]["items"]}
        num = lambda v: float(v) if v not in (None, "", "-") and str(v).replace(".", "").isdigit() else None
        for s in STATIONS:
            i = items.get(s)
            if i and num(i.get("pm10Value")) is not None:
                dust = {"pm10": num(i.get("pm10Value")), "pm25": num(i.get("pm25Value")), "station": s, "time": i.get("dataTime")}
                break
        else:
            print("측정소를 찾지 못함. 경기 측정소 예:", list(items)[:40])
    except Exception as e:
        print("에어코리아 실패:", e)
        net(e) and PARTIAL.append("미세먼지")

    out = {"source": "kma", "updated": now.isoformat(timespec="minutes"), "updatedMs": ms(now),
           "grid": [NX, NY], "now": now_obj, "hours": hour_list, "days": days, "dust": dust}
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    print("저장:", out["updated"], "기온", now_obj["temp"], "미세먼지", dust)
    if PARTIAL:  # 받은 만큼은 저장했지만, 다시 실행하면 나머지를 이어받는다
        print("못 받은 것:", ", ".join(dict.fromkeys(PARTIAL)))
        sys.exit(3)


if __name__ == "__main__":
    KEY = key()
    main()
